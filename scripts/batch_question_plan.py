"""Prepare an owner-only question repair plan from a restored snapshot and a verified transcription."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import uuid

from cloud_migrate import FILES, private, readonly, require


FORMAT = "huihui-batch-questions/1"
MAX_FILE = 4 * 1024 * 1024


def read_private_json(path):
    private(path.parent, directory=True)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
                "输入必须是当前用户私有的普通文件。")
        raw = f.read(MAX_FILE + 1)
    require(len(raw) <= MAX_FILE, "修复文件过大，请按批次拆分。")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError, RecursionError):
        raise ValueError("修复文件不是有效的 UTF-8 JSON。") from None
    return data, hashlib.sha256(raw).hexdigest()


def write_private_json(path, data):
    private(path.parent, directory=True)
    repo = Path(__file__).resolve().parents[1]
    resolved = path.resolve()
    require(not (repo / ".git").exists() or not resolved.is_relative_to(repo) or
            resolved.is_relative_to(repo / ".local"), "修复计划应存放在仓库外的私有目录或忽略的 .local 目录。")
    raw = json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2).encode() + b"\n"
    require(len(raw) <= MAX_FILE, "修复文件过大，请按批次拆分。")
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "wb") as f:
        try:
            f.write(raw)
            f.flush()
        except OSError:
            path.unlink(missing_ok=True)
            raise
    return hashlib.sha256(raw).hexdigest()


def uuid_string(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def exact(value, keys):
    return isinstance(value, dict) and set(value) == set(keys.split())


def validate(data, *, prepared):
    keys = "username batchId items" + (" format scope uid" if prepared else "")
    require(exact(data, keys) and isinstance(data["username"], str) and data["username"].strip()
            and uuid_string(data["batchId"]), "修复文件的格式、目标账号或批次有误。")
    if prepared:
        require(data["format"] == FORMAT and isinstance(data["scope"],str)
                and re.fullmatch(r"[A-Za-z0-9._-]{1,100}",data["scope"])
                and uuid_string(data["uid"]), "修复计划的版本、环境或账号编号有误。")
    items = data["items"]
    require(isinstance(items,list) and 1 <= len(items) <= 96, "同一批次每次选择 1 至 96 道错题。")
    ids, records = set(), set()
    for item in items:
        keys = "itemId question sourcePages" + (" recordId number page expectedItemSha256 expectedRecordSha256" if prepared else "")
        require(exact(item, keys) and uuid_string(item["itemId"]) and item["itemId"] not in ids,
                "修复文件中的小题字段、编号或去重检查失败。")
        ids.add(item["itemId"])
        question = item["question"]
        require(isinstance(question,str) and question.strip() and len(question) <= 8000, "更正题干须为 1 至 8000 字的完整文字。")
        try:
            question.encode("utf-8")
        except UnicodeError:
            raise ValueError("更正题干包含无效的 Unicode 字符。") from None
        pages = item["sourcePages"]
        require(isinstance(pages,list) and 1 <= len(pages) <= 12, "每道题须指定 1 至 12 个原卷页码。")
        if prepared:
            require(uuid_string(item["recordId"]) and item["recordId"] not in records and
                    isinstance(item["number"],str) and bool(item["number"].strip()) and type(item["page"]) is int,
                    "错题记录或原题编号无效。")
            records.add(item["recordId"])
            for key in ("expectedItemSha256","expectedRecordSha256"):
                require(isinstance(item[key],str) and re.fullmatch("[0-9a-f]{64}",item[key]), "缺少有效的旧题文指纹。")
            for ref in pages:
                require(exact(ref,"page pictureId sha256") and uuid_string(ref["pictureId"])
                        and isinstance(ref["sha256"],str) and re.fullmatch("[0-9a-f]{64}",ref["sha256"]),
                        "缺少有效的原图引用或指纹。")
            pages = [p["page"] for p in pages]
        require(all(type(n) is int and 1 <= n <= 12 for n in pages) and pages == sorted(set(pages)),
                "原卷页码须为严格递增的 1 至 12 的整数。")
        if prepared:
            require(item["page"] in pages, "指定的原卷页码必须含题干起始页。")


def prepare(args):
    draft, _ = read_private_json(args.draft)
    validate(draft, prepared=False)
    private(args.data_dir, directory=True)
    with closing(readonly(args.data_dir / FILES[0])) as db:
        db.execute("BEGIN")
        user = db.execute("SELECT id FROM accounts WHERE username=?", (draft["username"],)).fetchone()
        require(user, "恢复库中找不到指定账号。")
        uid, bid = user[0], draft["batchId"]
        result = db.execute("SELECT body FROM study_batches WHERE uid=? AND id=?",(uid,bid)).fetchone()
        require(result, "恢复库中找不到此账号的指定批次。")
        batch = json.loads(result[0])
        require(batch.get("status") == "ready" and not batch.get("_job"), "只能修复已完成批改的材料。")
        existing = {i["id"]:i for i in batch["items"]}
        plan = {"format":FORMAT, "scope":args.scope,"username":draft["username"],"uid":uid,"batchId":bid,"items":[]}
        pictures = {}
        for change in draft["items"]:
            item = existing.get(change["itemId"])
            require(item and item.get("status") == "wrong" and uuid_string(item.get("recordId")),
                    "所选小题并非这份批次中已收录的错题。")
            rid = item["recordId"]
            row = db.execute("""SELECT r.body FROM records r JOIN record_intents i ON r.uid=i.uid AND r.id=i.rid
                WHERE r.uid=? AND r.id=? AND i.eid='' AND i.kind='question'""", (uid,rid)).fetchone()
            require(row, "指定错题已撤回、未收录或来源已改变。")
            record = json.loads(row[0])
            source = record.get("batchSource",{})
            page, pages = item["page"], change["sourcePages"]
            require(source.get("id")==bid and source.get("itemId")==item["id"] and source.get("page")==page
                    and source.get("number")==item["number"] and page in pages and max(pages)<=len(batch["pages"])
                    and item.get("sourcePages",pages)==pages and source.get("sourcePages",pages)==pages,
                    "原题编号、归属或原卷页码核对失败。")
            refs = []
            for n in pages:
                pid = batch["pages"][n-1]["pictureId"]
                if n not in pictures:
                    photo = db.execute("""SELECT p.jpeg FROM pictures p JOIN study_batch_pictures b
                        ON p.uid=b.uid AND p.id=b.pid WHERE b.uid=? AND b.bid=? AND b.pid=?""",(uid,bid,pid)).fetchone()
                    require(photo, "指定原图未关联到此账号的批次。")
                    pictures[n] = {"page":n, "pictureId":pid, "sha256":hashlib.sha256(photo[0]).hexdigest()}
                if n == page:
                    require(db.execute("SELECT 1 FROM record_pictures WHERE uid=? AND rid=? AND pid=?", (uid,rid,pid)).fetchone(),
                            "原始题干页未关联到此错题。")
                refs.append(pictures[n])
            plan["items"].append({**change, "sourcePages":refs, "recordId":rid, "page":page, "number":item["number"],
                "expectedItemSha256":hashlib.sha256(item["question"].encode()).hexdigest(),
                "expectedRecordSha256":hashlib.sha256(record["question"].encode()).hexdigest()})
    validate(plan, prepared=True)
    return {"prepared":len(plan["items"]), "planSha256":write_private_json(args.output,plan)}
