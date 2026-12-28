"""Validate the working copy, or guard the actual commits in a Git pre-push."""
import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys

if __package__:
    from . import changelog
else:
    import changelog

ROOT = Path(__file__).resolve().parents[1]
PRIVATE_DIRS = {".local", ".wrangler", "lan-tls", "tunnel-credentials", ".playwright-cli", "node_modules", "__pycache__", ".venv", "test-results"}
PRIVATE_FILE = re.compile(r"(?:\.(?:db|sqlite3?)(?:-(?:wal|shm|journal))?|\.(?:pem|key|p12|pfx|py[co]|huihui|bak|log|sql|jsonl|zip|tgz|har|private[.]jsonc?))$", re.I)
CREDENTIAL = re.compile(rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|"
                        rb"(?<![A-Za-z0-9])(?:sk-(?:(?:proj|svcacct)-)?[A-Za-z0-9_-]{32,}|"
                        rb"gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{35,})|"
                        rb"hooks[.]slack[.]com/services/T[A-Z0-9]{8,}/B[A-Z0-9]{8,}/[a-zA-Z0-9_-]{20,}|"
                        rb"(?<![A-Za-z0-9])(?:xox[baprs]-[a-zA-Z0-9-]{16,}|cfat_[A-Za-z0-9_-]{20,})|"
                        rb'"TunnelSecret"\s*:\s*"[A-Za-z0-9+/]{40,}={0,2}"')


MODEL_FIELDS = ("HUIHUI_API_KEY", "OPENAI_API_KEY", "HUIHUI_CHAT_CONFIG")
MODEL_ASSIGNMENT = re.compile(
    rb"(?m)^[ \t]*(?:export[ \t]+)?(?:" + b"|".join(k.encode() for k in MODEL_FIELDS)
    + rb""")[ \t]*=[ \t]*['"]?[^\s'"]"""
)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def entries(data):
    return [os.fsdecode(value) for value in data.split(b"\0") if value]


def check_name(name):
    p = PurePosixPath(name)
    name_lower = p.name.lower()
    env = (name_lower.endswith(".env") or name_lower.startswith(".env.")) and name_lower != ".env.example"
    if (PRIVATE_DIRS.intersection(part.lower() for part in p.parts)
            or name_lower.startswith(".dev.vars") or env or name_lower in {"models.json", "credentials.json", ".npmrc"}
            or p.parts[:2] == ("cloudflare", "build")
            or PRIVATE_FILE.search(p.name) or p.name == ".DS_Store"):
        raise ValueError(f"私有文件或本机制品进入了源码范围：{name}")


def model_profile(data):
    if not any(field.encode() in data for field in MODEL_FIELDS):
        return False
    if MODEL_ASSIGNMENT.search(data):
        return True
    if data.lstrip().startswith(b"{"):
        try:
            profile = json.loads(data)
        except (ValueError, RecursionError):
            return False
        return any(profile.get(key) for key in MODEL_FIELDS)
    return False


def check_bytes(name, data):
    if (data.startswith(b"SQLite format 3\x00")
            or (b"\0" not in data[:8192] and (CREDENTIAL.search(data) or model_profile(data)))):
        raise ValueError(f"请检查疑似凭据或数据库文件：{name}")


def check_blobs(blobs):
    if not blobs:
        return
    # Batch object reads, including files removed again before the tip of a branch.
    with subprocess.Popen(["git", "cat-file", "--batch"], cwd=ROOT,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            for object_id, name in blobs.items():
                proc.stdin.write(object_id.encode("ascii") + b"\n")
                proc.stdin.flush()
                header = proc.stdout.readline().split()
                if len(header) != 3 or header[1] != b"blob":
                    raise ValueError(f"无法核对源码对象：{name}")
                data = proc.stdout.read(int(header[2]))
                if proc.stdout.read(1) != b"\n":
                    raise ValueError("Git 对象读取中断。")
                check_bytes(name, data)
        finally:
            proc.stdin.close()
        if proc.wait():
            raise ValueError("读取 Git 对象失败。")


def check_revisions(revisions):
    blobs = {}
    for revision in revisions:
        for row in entries(git("ls-tree", "-r", "-z", revision)):
            fields, name = row.split("\t", 1)
            mode, kind, object_id = fields.split()
            if mode not in ("100644", "100755"):
                raise ValueError(f"提交包含特殊文件：{name}")
            check_name(name)
            if kind == "blob":
                blobs[object_id] = name
    check_blobs(blobs)


def check_checkout(base):
    for staged in ([], ["--cached"]):
        subprocess.run(["git", "diff", *staged, "--check"], cwd=ROOT, check=True)
    if base:
        ancestor = git("merge-base", base, "HEAD").decode().strip()
        subprocess.run(["git", "diff", "--check", ancestor, "HEAD", "--"], cwd=ROOT, check=True)
        check_revisions(git("rev-list", ancestor + "..HEAD").decode().splitlines())
    blobs = {}
    for row in entries(git("ls-files", "--stage", "-z")):
        fields, name = row.split("\t", 1)
        mode, object_id, stage = fields.split()
        check_name(name)
        if stage != "0":
            raise ValueError(f"源码存在未解决的合并冲突：{name}")
        if mode not in ("100644", "100755"):
            raise ValueError(f"不接受软链接、子模块或特殊文件：{name}")
        blobs[object_id] = name
    check_blobs(blobs)
    changed = git("ls-files", "--modified", "--others", "--exclude-standard", "-z")
    for name in set(entries(changed)):
        check_name(name)
        path = ROOT / name
        if path.is_symlink():
            raise ValueError(f"请不要提交软链接：{name}")
        if path.exists() and stat.S_ISREG(path.stat().st_mode):
            check_bytes(name, path.read_bytes())


def check_push(remote, lines):
    tips = set()
    for line in lines:
        _, new, ref, old = line.split()
        if ref == "refs/heads/main":
            raise ValueError("main 通过已批准的 PR 合入。请推送任务分支。")
        if ref.startswith("refs/tags/production/"):
            if int(old, 16):
                raise ValueError("生产标签须保留原指向，请为新的发布使用新标签。")
            tag = ref.removeprefix("refs/tags/production/")
            if not tag.startswith("v"):
                raise ValueError("新生产标签使用 production/vX.Y.Z。")
            changelog.version_key(tag[1:])
            if git("cat-file", "-t", new).strip() != b"tag":
                raise ValueError("生产标签需要注释，以便留存发布记录。")
            changelog.check_snapshot(ROOT, new + "^{commit}", tag[1:])
        if int(new, 16):
            tips.add(git("rev-parse", "--verify", new + "^{commit}").decode().strip())
    if not tips:
        return
    revisions = git("rev-list", *sorted(tips), "--not", "--remotes=" + remote).decode().splitlines()
    check_revisions(revisions)


def main():
    parser = argparse.ArgumentParser(description="会会项目检查")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--source-only", action="store_true", help="检查源码边界与 Git 差异")
    modes.add_argument("--pre-push", metavar="REMOTE", help=argparse.SUPPRESS)
    parser.add_argument("--base", help="检查自此合并基线以来的已提交差异")
    args = parser.parse_args()
    if args.pre_push is not None:
        check_push(args.pre_push, sys.stdin)
        return
    check_checkout(args.base)
    changelog.check(ROOT, args.base)
    print("源码和 Git 差异检查通过。", flush=True)
    if not args.source_only:
        node_tests = sorted(str(path.relative_to(ROOT)) for path in (ROOT / "tests").glob("*.test.mjs"))
        for cmd in ([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests", "-q"],
                    ["node", "--test", *node_tests], ["npm", "--prefix", "ui", "run", "check"],
                    [sys.executable, "-B", "scripts/cloud_schema.py", "--check"],
                    [sys.executable, "-B", "cloudflare/scripts/export_learning.py", "--check"],
                    [sys.executable, "-B", "scripts/batch_policy.py", "--check"],
                    ["npm", "--prefix", "cloudflare", "run", "build"], ["npm", "--prefix", "cloudflare", "test"]):
            subprocess.run(cmd, cwd=ROOT, check=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
