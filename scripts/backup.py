"""Create, verify and restore private notebook snapshots using SQLite's backup API."""
import argparse
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from contextlib import closing


# Use the same directory selection and ownership checks as the app.
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from accounts import data_directory


def private_output(path):
    """Keep private artifacts out of source trees and browser assets."""
    target = path.resolve()
    return not target.is_relative_to(ROOT) or target.is_relative_to(ROOT / ".local")


def readonly(path):
    if not path.is_file() or path.is_symlink():
        raise ValueError("请选择普通数据库文件。")
    return sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=10)


def verify(db):
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite 完整性检查未通过。")
    if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise ValueError("备份中有无法对应的数据记录。")
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not {"accounts", "sessions", "records", "pictures"} <= tables:
        raise ValueError("这份文件不是会会的错题数据库。")


def copy_snapshot(source, output):
    if not private_output(output):
        raise ValueError("请把快照保存在仓库外的私有目录或 .local 目录。")
    if not source.is_file() or source.is_symlink():
        raise ValueError("找不到数据库文件，或路径指向了符号链接。")
    if output.exists() or output.is_symlink():
        raise FileExistsError(f"目标已存在，请另选名称：{output}")
    # Keep the destination private and publish it only after a complete, checked copy.
    fd, staging = tempfile.mkstemp(prefix=".huihui-backup-", dir=output.parent)
    os.close(fd)
    try:
        with closing(readonly(source)) as src, closing(sqlite3.connect(staging)) as dst:
            src.backup(dst, pages=256)
            # A portable snapshot must open read-only without WAL/SHM sidecars.
            dst.execute("PRAGMA journal_mode=DELETE")
            # Clear the saved login verifiers on the private copy, including when
            # reading an older backup. Never invalidate browsers on the live DB.
            dst.execute("PRAGMA secure_delete=ON")
            dst.execute("PRAGMA foreign_keys=ON")
            with dst:
                dst.execute("DELETE FROM sessions")
            if dst.execute("SELECT 1 FROM sessions LIMIT 1").fetchone() is not None:
                raise ValueError("无法清除快照中的登录会话。")
            verify(dst)
        os.link(staging, output)
    finally:
        os.unlink(staging)


def restore(snapshot, target):
    if not private_output(target):
        raise ValueError("请把数据恢复到仓库外的私有目录或 .local 目录。")
    if target.exists() or target.is_symlink():
        raise FileExistsError("恢复需要一个新的数据目录，请选择尚不存在的目录。")
    with closing(readonly(snapshot)) as db:
        verify(db)
    target.mkdir(mode=0o700)
    try:
        copy_snapshot(snapshot, target / "shiti.sqlite3")
    except BaseException:
        # Only remove the empty directory created by this call.
        if not any(target.iterdir()):
            target.rmdir()
        raise


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description="创建、校验或恢复会会的私有数据库快照")
    sub = parser.add_subparsers(dest="action", required=True)
    create = sub.add_parser("create", help="从当前数据目录创建一致性快照")
    create.add_argument("output", type=Path, help="尚不存在的目标 SQLite 文件")
    check = sub.add_parser("check", help="检查备份完整性")
    check.add_argument("snapshot", type=Path)
    recover = sub.add_parser("restore", help="将快照复制到新的私有数据目录")
    recover.add_argument("snapshot", type=Path)
    recover.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.action == "create":
        copy_snapshot(data_directory() / "shiti.sqlite3", args.output)
        print("备份已校验并保存到", args.output)
    elif args.action == "check":
        with closing(readonly(args.snapshot)) as db:
            verify(db)
        print("备份完整性检查通过。")
    else:
        restore(args.snapshot, args.directory)
        print("已恢复到", args.directory)


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error, ValueError) as exc:
        sys.exit(str(exc))
