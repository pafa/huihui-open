"""Restore prior notebook schemas and verify newer private batch data."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import accounts

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import cloud_migrate as migration
import encrypted_backup as backup


class ArchiveCompatibilityTest(unittest.TestCase):
    def test_restore_before_and_after_batch_upgrade(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=tmp):
            directory = Path(tmp)
            with accounts.database() as db:
                db.execute("DROP TABLE study_batch_pictures")
                db.execute("DROP TABLE study_batches")
            with closing(sqlite3.connect(directory/migration.FILES[1])) as limits:
                limits.execute(f"PRAGMA application_id={migration.HHLL}")
                for ddl in migration.LIMIT_DDL:
                    limits.execute(ddl)
            for name in migration.FILES:
                (directory/name).chmod(0o600)
            counts = {table["name"]:0 for table in migration.TABLES}
            legacy = {k:v for k,v in counts.items() if k not in {"study_batches","study_batch_pictures"}}
            backup.prepare_databases(directory, {"counts":legacy})
            with migration.databases(directory) as (main, _limits):
                self.assertTrue(main.execute("PRAGMA index_info(batch_picture_refs)").fetchall())
            backup.prepare_databases(directory, {"counts":counts})
            with self.assertRaises(migration.MigrationError):
                backup.prepare_databases(directory, {"counts":{**counts,"study_batches":1}})

    def test_health_uses_the_authenticated_capture_time_and_scope_not_file_dates(self):
        now = datetime(2026, 12, 12, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "fixture.huihui"
            archive.touch(mode=0o600)
            manifest = {"scope":"fixture", "publications":{"active":"0.1.0"},
                        "captureTime":(now-timedelta(hours=24)).isoformat()}
            with patch.object(backup, "open_archive", return_value=(manifest, None)):
                self.assertEqual(backup.check_archive(archive, b"", "fixture", now=now)["status"], "fresh")
                expired = backup.check_archive(archive, b"", "fixture", now=now+timedelta(seconds=1))
                self.assertEqual((expired["ageSeconds"], expired["status"]), (86401, "stale"))
                with self.assertRaises(migration.MigrationError):
                    backup.check_archive(archive, b"", "other", now=now)
                for stamp in (now.isoformat(), "2026-12-12T00:00:00"):
                    manifest["captureTime"] = stamp
                    with self.assertRaises(migration.MigrationError):
                        backup.check_archive(archive, b"", "fixture", now=now-timedelta(seconds=1))
            self.assertEqual(list(Path(tmp).iterdir()), [archive])

    def test_simultaneous_retry_cannot_thaw_the_in_progress_capture(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            with backup.capture_lock(directory), self.assertRaises(migration.MigrationError):
                with backup.capture_lock(directory):
                    self.fail("second capture should not start")
            with backup.capture_lock(directory):
                pass

    def test_restore_a_pre_device_archive_adds_only_the_optional_empty_table(self):
        sql = "CREATE TABLE session_devices (digest BLOB PRIMARY KEY REFERENCES sessions(digest) ON DELETE CASCADE, label TEXT NOT NULL)"
        device = next((t for t in migration.TABLES if t["name"]=="session_devices"), {"name":"session_devices", "sql":sql})
        tables = [t for t in migration.TABLES if t["name"] != "session_devices"]
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=tmp):
            directory = Path(tmp)
            with accounts.database() as db:
                db.execute("DROP TABLE IF EXISTS session_devices")
            with closing(sqlite3.connect(directory/migration.FILES[1])) as limits:
                limits.execute(f"PRAGMA application_id={migration.HHLL}")
                for ddl in migration.LIMIT_DDL: limits.execute(ddl)
            for name in migration.FILES: (directory/name).chmod(0o600)
            counts = {t["name"]:0 for t in tables}
            schema = {**migration.SCHEMA, "tables":[t for t in tables if t is not migration.LIMITS]+[device]}
            with patch.object(migration, "TABLES", tables + [device]), patch.object(migration, "SCHEMA", schema):
                backup.prepare_databases(directory, {"counts":counts})
                with migration.databases(directory) as (main, limits):
                    self.assertEqual(main.execute("SELECT count(*) FROM session_devices").fetchone(),(0,))
                with self.assertRaises(migration.MigrationError):
                    backup.prepare_databases(directory, {"counts":counts})


class PrivateStorageTest(unittest.TestCase):
    def test_plain_snapshot_removes_sessions_without_changing_the_live_notebook(self):
        import backup as local
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=tmp):
            directory = Path(tmp)
            self.assertEqual(local.data_directory(), directory)
            with patch.object(accounts, "ITERATIONS", 1):
                accounts._owner_change("add", "sample", "synthetic backup passphrase")
                owner, token = accounts.login_session("sample", "synthetic backup passphrase")
            output = directory / "snapshot.sqlite3"
            local.copy_snapshot(directory / migration.FILES[0], output)
            self.assertEqual(accounts.get_session(token), owner)
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            with closing(local.readonly(output)) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM accounts").fetchone(), (1,))
                for table in ("sessions", "session_devices"):
                    self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone(), (0,))
            with self.assertRaises(FileExistsError):
                local.copy_snapshot(directory / migration.FILES[0], output)

    def test_backup_and_recovery_refuse_public_assets_even_through_a_parent_symlink(self):
        import backup as local
        with tempfile.TemporaryDirectory() as tmp:
            link = Path(tmp) / "alias"
            link.symlink_to(local.ROOT / "web", target_is_directory=True)
            target = link / "sample"
            self.assertFalse(local.private_output(target))
            with self.assertRaisesRegex(ValueError, "仓库外"):
                local.copy_snapshot(Path(tmp) / "missing", target)
            with self.assertRaisesRegex(migration.MigrationError, "仓库外"):
                migration.initialize(target)
            with self.assertRaisesRegex(migration.MigrationError, "仓库外"):
                backup.restore(Path(tmp) / "missing", target, b"")
            with self.assertRaisesRegex(migration.MigrationError, "仓库外"):
                backup.create(None, "0.1.0", target, b"", 30)

    def test_backup_passphrase_never_falls_back_to_echoed_terminal_input(self):
        with patch.object(sys.stdin, "isatty", return_value=True), \
                patch.object(backup.getpass, "getpass", side_effect=backup.getpass.GetPassWarning()), \
                self.assertRaisesRegex(migration.MigrationError, "隐藏输入"):
            backup.read_password(None, True)
