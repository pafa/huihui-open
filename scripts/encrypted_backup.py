"""Capture a signed Worker snapshot to a private, authenticated offline archive; restore locally."""
import argparse
from contextlib import closing, contextmanager
from datetime import date, datetime, timezone
import fcntl
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import warnings
import zipfile

import cloud_migrate as migration

MANIFEST = "huihui-backup.json"
LEDGER = "huihui-publications.json"
FORMAT = "huihui-backup/1"
require = migration.require


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def transform(mode, source, destination, passphrase):
    node = shutil.which("node")
    require(node, "备份需要本机的 Node.js。")
    tool = Path(__file__).with_name("backup_cipher.mjs")
    result = subprocess.run([node, str(tool), mode, str(source), str(destination)], input=passphrase,
                            env={"PATH":os.defpath}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, "加密档案未通过验证，请核对口令、文件完整性与可用磁盘空间。")


def checked_ledger(ledger):
    require(isinstance(ledger, dict) and isinstance(ledger.get("releases"), list)
            and 0 < len(ledger["releases"]) <= 10000, "快照缺少云端版本清单，请核对导出工具版本。")
    versions = set()
    for entry in ledger["releases"]:
        require(isinstance(entry,dict) and isinstance(entry.get("version"), str)
                and re.fullmatch(r"(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}",entry["version"])
                and entry["version"] not in versions and isinstance(entry.get("date"),str)
                and date.fromisoformat(entry["date"]).isoformat() == entry["date"] and "build" in entry
                and (entry["build"] is None or isinstance(entry["build"],str)
                     and re.fullmatch(r"[a-f0-9]{64}", entry["build"])), "版本、发布日期或构建指纹无效。")
        versions.add(entry["version"])
    require(ledger.get("active") in versions, "版本清单缺少快照当时的启用版本。")
    return ledger


def capture(client, version, directory, seconds):
    initial = client.call("status")
    require(initial.get("active") and initial.get("release") == version, "当前启用的版本与指定版本不同。")
    require(initial.get("runtimeVersion") == version and (not initial.get("activeBuild")
            or initial.get("runtimeBuild") == initial["activeBuild"]), "当前运行包必须与原版本一致，才能在备份后恢复写入。")
    require(not initial.get("frozen") or initial.get("id") == client.id, "已有其他维护操作。")
    started = time.monotonic()
    client.deadline = started + seconds
    def budget_expired(signum, frame):
        raise migration.MigrationError("达到本次冻结预算，已中止导出。")
    previous = signal.signal(signal.SIGALRM, budget_expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        client.call("freeze")
        captured = datetime.now(timezone.utc).isoformat()
        data = migration.download(client, directory)
        ledger = checked_ledger(data["publications"])
        require(ledger["active"] == version, "冻结期间的启用版本不一致。")
    finally:
        # A POST can reach the Worker even if its HTTP acknowledgement is lost.
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        client.deadline = None
        try:
            state = client.call("status")
            if state.get("id") == client.id:
                client.call("resume", release=version)
                state = client.call("status")
            require(not state.get("frozen") and state.get("active") and state.get("release") == version,
                    "未能确认原版本已恢复写入。")
        except Exception as exc:
            raise migration.MigrationError("未能确认恢复写入。请以原操作编号查询状态并恢复本次冻结：" + client.id) from exc
    return {"format":FORMAT, "captureTime":captured, "scope":client.scope, "transfer":client.id,
            "schema":migration.SCHEMA_ID, "publications":ledger, "counts":data["counts"],
            "freezeSeconds":round(time.monotonic()-started,3)}


def prepare_databases(directory, manifest):
    # Only add known, empty extensions to the separately verified recovery copy.
    source_counts = manifest["counts"]
    supported = {t["name"] for t in migration.TABLES}
    missing = supported - set(source_counts)
    batches = {"study_batches", "study_batch_pictures"}
    require(set(source_counts) <= supported and missing - {"session_devices"} in (set(), batches),
            "此档案需要匹配版本的恢复工具。")
    if missing:
        with closing(sqlite3.connect(directory / migration.FILES[0])) as db, db:
            for name in missing:
                require(not db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (name,)).fetchone(),
                        "旧档案和扩展表不一致。")
            for table in migration.TABLES:
                if table["name"] in missing:
                    db.execute(table["sql"])
            if batches <= missing:
                for ddl in migration.SCHEMA["indexes"]:
                    if " ON study_batch_pictures(" in ddl:
                        db.execute(ddl)
    with migration.databases(directory) as pair:
        for table in migration.TABLES:
            db, name = migration.owner(pair, table)
            count = db.execute("SELECT count(*) FROM " + name).fetchone()[0]
            expected = source_counts.get(table["name"], 0)
            require(type(expected) is int and expected == count, "恢复的表行数与快照不符。")


def open_archive(archive, directory, password):
    migration.private(archive)
    raw = directory / "payload.zip"
    transform("decrypt", archive, raw, password)
    restored = directory / "verified"
    restored.mkdir(mode=0o700)
    with zipfile.ZipFile(raw) as payload:
        names = payload.namelist()
        require(sorted(names) == sorted([MANIFEST, *migration.FILES]) and
                payload.getinfo(MANIFEST).file_size <= 2 * 1024**2, "加密档案内容或清单无效。")
        manifest = json.loads(payload.read(MANIFEST))
        require(manifest.get("format") == FORMAT and isinstance(manifest.get("counts"), dict), "不支持这份备份清单。")
        checked_ledger(manifest.get("publications"))
        for name in migration.FILES:
            spec = manifest["files"][name]
            info = payload.getinfo(name)
            require(0 < info.file_size <= 16 * 1024**3 and info.file_size == spec["size"], "数据库文件长度不符。")
            path = restored / name
            with payload.open(name) as source, path.open("xb") as dest:
                shutil.copyfileobj(source, dest, length=1024*1024)
            path.chmod(0o600)
            require(digest(path) == spec["sha256"], "恢复的数据库与冻结时的文件摘要不同。")
    prepare_databases(restored, manifest)
    ledger_path = restored / LEDGER
    ledger_path.write_bytes(migration.jsonbytes(manifest["publications"]))
    ledger_path.chmod(0o600)
    return manifest, restored


def seal(directory, manifest, backup, password, scratch):
    manifest["files"] = {name:{"sha256":digest(directory/name), "size":(directory/name).stat().st_size}
                         for name in migration.FILES}
    raw = scratch / "source.zip"
    with zipfile.ZipFile(raw, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as payload:
        payload.writestr(MANIFEST, migration.jsonbytes(manifest))
        for name in migration.FILES:
            payload.write(directory/name, name)
    encrypted = scratch / "sealed"
    transform("encrypt", raw, encrypted, password)
    verified, _ = open_archive(encrypted, scratch, password)
    require(verified == manifest, "封存后再次读取的清单不同。")
    os.link(encrypted, backup)
    return manifest


@contextmanager
def capture_lock(directory):
    # A simultaneous retry must not unfreeze another copy of the same local export.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise migration.MigrationError("该归档目录已有备份进行中，请稍候重试。") from None
        yield
    finally:
        os.close(fd)


def create(client, version, backup, password, seconds):
    require(migration.private_output(backup), "请把归档保存在仓库外的私有目录或 .local 目录。")
    migration.private(backup.parent, directory=True)
    require(5 <= seconds <= 600, "冻结预算须在 5–600 秒内。")
    with capture_lock(backup.parent), tempfile.TemporaryDirectory(prefix=".huihui-capture-",dir=backup.parent) as temporary:
        scratch = Path(temporary)
        if backup.exists() or backup.is_symlink():
            # A restarted command may only acknowledge its own authenticated archive.
            manifest, _ = open_archive(backup, scratch, password)
            require((manifest["scope"], manifest["transfer"], manifest["publications"]["active"]) ==
                    (client.scope, client.id, version), "目标档案已属于另一次备份。")
            return manifest
        source = scratch / "frozen"
        manifest = capture(client, version, source, seconds)
        return seal(source, manifest, backup, password, scratch)


def check_archive(archive, password, scope, max_age_hours=24, *, now=None):
    """Verify a recoverable copy in private scratch space without contacting the Worker."""
    require(1 <= max_age_hours <= 8760, "备份最长间隔应为 1 至 8760 小时。")
    migration.private(archive.parent, directory=True)
    with tempfile.TemporaryDirectory(prefix=".huihui-check-", dir=archive.parent) as temporary:
        manifest, _ = open_archive(archive, Path(temporary), password)
    require(manifest["scope"] == scope, "归档所属实例与指定实例不一致。")
    captured = datetime.fromisoformat(manifest["captureTime"])
    require(captured.utcoffset() is not None, "快照时间缺少时区。")
    age = ((now or datetime.now(timezone.utc)) - captured).total_seconds()
    require(age >= 0, "快照时间晚于本机时间。")
    return {"verified":True, "version":manifest["publications"]["active"], "captureTime":captured.isoformat(),
            "ageSeconds":int(age), "maxAgeHours":max_age_hours,
            "status":"fresh" if age <= max_age_hours * 3600 else "stale"}


def restore(archive, target, password):
    require(migration.private_output(target), "请把双库恢复到仓库外的私有目录或 .local 目录。")
    require(not target.exists() and not target.is_symlink(), "请选择尚不存在的恢复目录。")
    migration.private(target.parent, directory=True)
    with tempfile.TemporaryDirectory(prefix=".huihui-recover-",dir=target.parent) as temporary:
        manifest, verified = open_archive(archive, Path(temporary), password)
        # Renaming over our own empty reservation publishes both checked databases together.
        target.mkdir(mode=0o700)
        try:
            verified.rename(target)
        except BaseException:
            target.rmdir()
            raise
        return manifest


def read_password(secret, confirm):
    if secret:
        path = migration.private(secret)
        require(path.stat().st_size <= 4098, "口令文件过长。")
        password = path.read_bytes().removesuffix(b"\n").removesuffix(b"\r")
    else:
        require(sys.stdin.isatty(), "请在交互终端输入口令，或指定独立的私有口令文件。")
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            try:
                password = getpass.getpass("备份口令：").encode()
                if confirm:
                    require(password == getpass.getpass("再次输入备份口令：").encode(), "两次备份口令不同。")
            except (getpass.GetPassWarning, EOFError):
                raise migration.MigrationError("请在支持隐藏输入的终端运行此命令。") from None
    require(16 <= len(password) <= 4096, "请使用至少 16 字节的独立备份长口令。")
    return password


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="action", required=True)
    capture_cmd = commands.add_parser("create", help="冻结并取回经证明的双库，恢复写入后在本机加密")
    for flag in ("endpoint", "scope", "transfer", "version"):
        capture_cmd.add_argument("--"+flag, required=True)
    capture_cmd.add_argument("--key-file", type=Path, required=True)
    capture_cmd.add_argument("--freeze-seconds", type=int, default=90)
    restore_cmd = commands.add_parser("restore", help="在新的本机私有目录中恢复并校验")
    restore_cmd.add_argument("--target", type=Path, required=True)
    check_cmd = commands.add_parser("check", help="离线演练双库恢复并按快照取得时间检查新鲜度")
    check_cmd.add_argument("--scope", required=True)
    check_cmd.add_argument("--max-age-hours", type=int, default=24)
    for cmd in (capture_cmd, restore_cmd, check_cmd):
        cmd.add_argument("--archive", type=Path, required=True)
        cmd.add_argument("--passphrase-file", type=Path, help="当前用户拥有的 0600 独立口令文件")
    args = cli.parse_args()
    if args.action == "check":
        try:
            report = check_archive(args.archive, read_password(args.passphrase_file, False), args.scope, args.max_age_hours)
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, zipfile.BadZipFile) as error:
            reason = "missing" if isinstance(error, FileNotFoundError) and not args.archive.exists() else "unverified"
            print(json.dumps({"verified":False, "status":reason}))
            sys.exit(1)
        print(json.dumps(report))
        if report["status"] == "stale":
            sys.exit(3)
        return
    password = read_password(args.passphrase_file, args.action == "create")
    if args.action == "create":
        client = migration.Client(args)
        require(password not in (client.key, args.key_file.read_bytes().strip()), "备份口令应独立于维护密钥。")
        result = create(client, args.version, args.archive, password, args.freeze_seconds)
    else:
        result = restore(args.archive, args.target, password)
    print(json.dumps({"verified":True, "version":result["publications"]["active"], "captureTime":result["captureTime"],
                      "transfer":result["transfer"], "freezeSeconds":result["freezeSeconds"]}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, zipfile.BadZipFile) as error:
        sys.exit("备份操作未完成。" + (str(error) if isinstance(error,migration.MigrationError) else type(error).__name__))
