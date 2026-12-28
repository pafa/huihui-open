"""Administer designated cloud accounts and curriculum labels over the private signed relay."""
import argparse
import base64
import getpass
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
import uuid
import warnings

import batch_question_plan
from cloud_migrate import Client, MigrationError
import accounts


READ_ONLY = {"list", "stages", "operation-report"}
STAGES = ("小学", "初中", "高中", "其他")


def parser():
    cli = argparse.ArgumentParser(description="管理指定的会会账号、会话和题目学段")
    commands = cli.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("prepare-batch-questions", help="离线从已恢复的私有快照和人工核对的逐字转录生成修复计划",
        epilog='草稿 JSON 格式为 {"username":"账号名","batchId":"批次 UUID","items":'
               '[{"itemId":"小题 UUID","question":"人工核准的完整题面","sourcePages":[1,2]}]}。'
               '从原图逐字核对新题面，按原卷页序填写并包含题干起始页。')
    prepare.add_argument("--scope", required=True, help="预期的目标 Worker 环境")
    prepare.add_argument("--data-dir", required=True, type=Path, help="已恢复的私有备份目录")
    prepare.add_argument("--draft", required=True, type=Path, help="经原图核对的私有 JSON 草稿")
    prepare.add_argument("--output", required=True, type=Path, help="私有目录中尚不存在的计划文件")
    help_text = {
        "operation-report": "读取最近七天或此前七天的脱敏操作与重试汇总",
        "list": "列出账号编号、名称和启用状态",
        "add": "新增管理者指定的账号",
        "passwd": "设置新密码并撤销现有会话",
        "disable": "停用账号并撤销现有会话",
        "enable": "重新启用指定账号",
        "revoke": "撤销该账号的现有会话",
        "stages": "查看指定题号已有的学段",
        "set-stage": "确认指定题号的学段",
        "resume-batch-action": "查看暂挂的单题核对，确认模型服务访问恢复后，将原提交重新排队",
        "resume-batch-review": "只读核对因结果不完整暂停的单页作业，指定回执后仅恢复一次",
        "clean-photo-question": "核对并清理一条独立拍照题的题号及难度星标，默认只检查",
        "repair-batch-questions": "按私有计划逐项核对历史错题题面，默认只检查",
    }
    for name, description in help_text.items():
        sub = commands.add_parser(name, help=description)
        sub.add_argument("--endpoint", required=True, help="已认证的 Wrangler 回环入口")
        sub.add_argument("--scope", required=True, help="目标 Worker 的 MIGRATION_SCOPE")
        sub.add_argument("--key-file", type=Path, required=True, help="当前窗口的独立管理员密钥，权限 0600")
        if name not in READ_ONLY:
            sub.add_argument("--operation", type=uuid.UUID, help="同一操作重试时沿用回执中的 UUIDv4")
        if name == "repair-batch-questions":
            sub.add_argument("--plan", type=Path, required=True, help="prepare-batch-questions 生成的私有计划")
            sub.add_argument("--apply", action="store_true", help="应用经核对的题面更正")
            sub.add_argument("--expect-revision", help="限定为上次只读回执中的账号版本")
            sub.add_argument("--expect-plan-sha256", help="限定为上次只读回执中的计划文件摘要")
            continue
        if name == "operation-report":
            sub.add_argument("--period", choices=("current", "previous"), default="current")
        if name not in ("list", "operation-report"):
            sub.add_argument("--username", required=True, help="预期的完整账号名")
        if name not in ("add", "list", "operation-report"):
            sub.add_argument("--user-id", required=True, help="从 list 核实的账号编号")
        if name == "resume-batch-action":
            sub.add_argument("--batch-id", required=True,type=uuid.UUID)
            sub.add_argument("--hold-id", type=uuid.UUID,help="恢复已检查的服务后，指定只读回执中的暂挂编号执行恢复")
        if name == "resume-batch-review":
            sub.add_argument("--batch-id", required=True, type=uuid.UUID)
            sub.add_argument("--apply", action="store_true", help="将只读核对过的这份作业重新排队一次")
            sub.add_argument("--expect-revision", help="只读回执中的账号版本")
            sub.add_argument("--expect-review", help="只读回执中的 reviewToken，10 分钟内有效")
        if name == "clean-photo-question":
            sub.add_argument("--record-id", required=True)
            sub.add_argument("--before-sha256", required=True, help="已核对的旧识别题干摘要")
            sub.add_argument("--after-sha256", required=True, help="仅去除卷面标记后的题干摘要")
            sub.add_argument("--apply", action="store_true")
            sub.add_argument("--expect-revision", help="先行核对返回的账号版本")
        if name in ("stages", "set-stage"):
            sub.add_argument("--record-id", action="append", required=True, help="该账号下的精确题号，可重复传入")
        if name == "set-stage":
            sub.add_argument("--stage", choices=STAGES, required=True)
            sub.add_argument("--expect-current", choices=(*STAGES, "不确定", "未分类"),
                             help="可指定本批每道题必须具备的原学段")
    return cli


def password_fields(operation, scope, lookup, prompt):
    with warnings.catch_warnings():
        # getpass otherwise falls back to echoing on a redirected terminal.
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            password = prompt("新密码（输入隐藏）：")
            accounts._check_new_password(password)
            if password != prompt("再次输入新密码："):
                raise ValueError("两次输入的密码不一致。")
        except (getpass.GetPassWarning, EOFError):
            raise ValueError("请在支持隐藏输入的终端运行此命令。") from None
    # A random UUIDv4 identifies exactly one mutation. The independently scoped
    # salt is reproducible when an operator retries the same lost acknowledgement.
    seed = "\0".join(("huihui/admin-password/v1", scope, str(operation), lookup)).encode()
    salt = hashlib.sha256(seed).digest()[:16]
    digest = accounts._password_digest(password, salt)
    return {"salt": base64.b64encode(salt).decode(), "verifier": base64.b64encode(digest).decode()}


def run(args, client_factory=Client, prompt=getpass.getpass):
    name = args.command
    if name == "prepare-batch-questions":
        return batch_question_plan.prepare(args)
    operation = getattr(args, "operation", None) or uuid.uuid4()
    if operation.version != 4:
        raise ValueError("操作编号必须是 UUIDv4。")
    args.transfer = str(operation)
    client = client_factory(args)
    client.scope += ".admin"
    if name not in READ_ONLY and (name not in ("repair-batch-questions", "clean-photo-question", "resume-batch-review") or args.apply):
        print(f"本次操作编号 {operation}", file=sys.stderr, flush=True)
    if name == "repair-batch-questions":
        if args.apply and not (args.expect_plan_sha256 and args.expect_revision):
            raise ValueError("请先只读核对，再指定回执中的计划摘要和账号版本。")
        plan, digest = batch_question_plan.read_private_json(args.plan)
        batch_question_plan.validate(plan, prepared=True)
        if args.scope != plan["scope"] or (args.expect_plan_sha256 is not None and args.expect_plan_sha256 != digest):
            raise ValueError("目标环境或计划文件摘要与预期不符。")
        if args.expect_revision is not None and not re.fullmatch(r"[0-9a-f]{64}", args.expect_revision):
            raise ValueError("预期账号版本必须是只读回执中的 SHA-256。")
        target = {key:plan[key] for key in ("uid","username")}
        state = client.call("admin", command="inspect", **target)
        if (any(state.get(k) != v for k,v in target.items()) or not isinstance(state.get("revision"),str)
                or not re.fullmatch(r"[0-9a-f]{64}", state["revision"])):
            raise ValueError("账号身份或版本回执有误。")
        # Use the pinned revision for writes as well as checks. The server can replay a prior
        # committed operation before evaluating the version, if the original response was lost.
        revision = args.expect_revision if args.expect_revision is not None else state["revision"]
        result = client.call("admin", command=name, revision=revision, **target,
                             batchId=plan["batchId"], items=plan["items"], dryRun=not args.apply)
        expected = {**target, "batchId":plan["batchId"], "checked":len(plan["items"]),
                    "updated":len(plan["items"]) if args.apply else 0, "dryRun":not args.apply}
        if any(result.get(k) != value or type(result[k]) != type(value) for k,value in expected.items()):
            raise ValueError("修复回执与计划不符。")
        return {k:result[k] for k in ("checked","updated","dryRun")} | {"revision":revision,"planSha256":digest}
    if name == "operation-report":
        return client.call("admin", command=name, period=args.period)
    if name == "list":
        return client.call("admin", command=name)
    username = accounts._name(args.username)
    target = {"uid": args.transfer if name == "add" else args.user_id, "username": username}
    if name == "resume-batch-review":
        if args.apply:
            if not (re.fullmatch(r"[0-9a-f]{64}", args.expect_revision or "") and
                    re.fullmatch(r"[1-9][0-9]{12}\.[0-9a-f]{64}", args.expect_review or "")):
                raise ValueError("请先只读核对，再指定账号版本和作业核对回执。")
            revision = args.expect_revision
        else:
            if args.expect_revision is not None or args.expect_review is not None:
                raise ValueError("只读核对无需传入回执，执行恢复时请指定 --apply。")
            state = client.call("admin", command="inspect", **target)
            revision = state.get("revision")
            if (any(state.get(k) != v for k,v in target.items()) or state.get("enabled") is not True or
                    not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{64}", revision)):
                raise ValueError("账号已停用或身份核对未通过。")
        result = client.call("admin", command=name, **target, revision=revision,
                             batchId=str(args.batch_id), reviewToken=args.expect_review)
        stopped = result.get("stoppedAt")
        if result.get("resumed") is not args.apply or type(stopped) is not int or stopped <= 0:
            raise ValueError("作业恢复回执与预期不符。")
        if args.apply:
            queued = result.get("queuedAt")
            if type(queued) is not int or queued < stopped:
                raise ValueError("恢复后的排队时间无效。")
            return {"resumed":True, "stoppedAt":stopped, "queuedAt":queued}
        token = result.get("reviewToken")
        if not isinstance(token, str) or not re.fullmatch(r"[1-9][0-9]{12}\.[0-9a-f]{64}", token):
            raise ValueError("作业核对回执无效。")
        return {"revision":revision, "resumed":False, "stoppedAt":stopped, "reviewToken":token}
    if name == "resume-batch-action":
        state=client.call("admin",command="inspect",**target)
        return client.call("admin",command=name,**target,revision=state["revision"],
                           batchId=str(args.batch_id),holdId=str(args.hold_id) if args.hold_id else None)
    if name == "clean-photo-question":
        hashes = (args.before_sha256, args.after_sha256)
        if hashes[0] == hashes[1] or not all(re.fullmatch(r"[a-f0-9]{64}", h) for h in hashes):
            raise ValueError("请提供两个不同的已核对题干 SHA-256。")
        if args.apply and not args.expect_revision:
            raise ValueError("请先只读核对，再传入回执中的账号版本。")
        revision = args.expect_revision or client.call("admin", command="inspect", **target)["revision"]
        if not re.fullmatch(r"[a-f0-9]{64}", revision):
            raise ValueError("预期账号版本必须是只读回执中的 SHA-256。")
        result = client.call("admin", command=name, **target, recordId=args.record_id,
                             beforeSha256=hashes[0], afterSha256=hashes[1], revision=revision, dryRun=not args.apply)
        expected = {**target, "checked":1, "updated":int(args.apply), "dryRun":not args.apply}
        if result != expected or any(type(result[k]) is not type(v) for k, v in expected.items()):
            raise ValueError("修复回执与预期不符。")
        return {"revision":revision, "checked":1, "updated":result["updated"], "dryRun":result["dryRun"]}
    if name == "add":
        lookup = username.casefold()
        return client.call("admin", command=name, **target, lookup=lookup,
                           **password_fields(operation, client.scope, lookup, prompt))
    if name in ("stages", "set-stage"):
        records = sorted(set(args.record_id))
        if not 1 <= len(records) <= 128:
            raise ValueError("一次请选择 1 至 128 个精确题号。")
        state = client.call("admin", command="stages", **target, records=records)
        if name == "stages":
            return state
        expected = state["stages"]
        if args.expect_current:
            stage = None if args.expect_current == "未分类" else args.expect_current
            expected = {rid: stage for rid in records}
        return client.call("admin", command=name, **target, records=records, stage=args.stage,
                           expectedStages=expected, revision=state["revision"])
    state = client.call("admin", command="inspect", **target)
    credential = password_fields(operation, client.scope, username.casefold(), prompt) if name == "passwd" else {}
    return client.call("admin", command=name, **target, revision=state["revision"], **credential)


def main():
    args = parser().parse_args()
    try:
        result = run(args)
    except (OSError, sqlite3.Error, UnicodeError) as exc:
        if args.command in ("prepare-batch-questions","repair-batch-questions"):
            raise SystemExit("修复操作未完成。请检查私有快照、输入文件、输出文件是否已存在以及回环连接。") from None
        raise SystemExit(str(exc)) from None
    except (MigrationError, ValueError) as exc:
        raise SystemExit(str(exc)) from None
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
