from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

import accounts


class MigrationTest(unittest.TestCase):
    def fixture(self, version, *, notebook, additional_sql=""):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        path = Path(store.name) / "shiti.sqlite3"
        with closing(sqlite3.connect(path)) as db:
            if notebook:
                db.executescript(accounts.SCHEMA)
                if version == 2:
                    db.executescript(accounts.CLASSIFICATION_SCHEMA)
            else:
                db.execute("CREATE TABLE unrelated(value TEXT)")
                db.execute("INSERT INTO unrelated VALUES('keep me')")
            db.executescript(additional_sql)
            db.execute(f"PRAGMA user_version={version}")
            db.commit()
        path.chmod(0o600)
        return path

    def assert_refused_without_changes(self, path):
        original = path.read_bytes()
        with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=str(path.parent)), patch.object(accounts, "ITERATIONS", 1):
            with self.assertRaises(sqlite3.DatabaseError):
                accounts.has_accounts()
            with self.assertRaises(sqlite3.DatabaseError):
                accounts._owner_change("add", "student", "sample notebook phrase")
            with self.assertRaises(sqlite3.DatabaseError), accounts.database(startup=True):
                self.fail("database unexpectedly opened")
        self.assertEqual(path.read_bytes(), original)

    def test_versioned_foreign_files_and_missing_historical_columns_are_never_modified(self):
        for version in (1, 2):
            with self.subTest(version=version, condition="foreign"):
                self.assert_refused_without_changes(self.fixture(version, notebook=False))
            with self.subTest(version=version, condition="missing column"):
                path = self.fixture(version, notebook=True,
                                    additional_sql="ALTER TABLE pictures RENAME COLUMN jpeg TO legacy;")
                self.assert_refused_without_changes(path)

    def test_failed_final_structure_check_rolls_back_ddl_and_backfill(self):
        # v1 is valid but an incomplete profile table collides with the final migration.
        # Before detecting it, the v2 migration creates its tables and queues this record.
        path = self.fixture(1, notebook=True, additional_sql="""
            INSERT INTO accounts(id,username,lookup,salt,digest) VALUES('u','one','one',X'00',X'00');
            INSERT INTO records(uid,id,body) VALUES('u','q','{"question":"old"}');
            CREATE TABLE profiles(uid TEXT PRIMARY KEY);
        """)
        self.assert_refused_without_changes(path)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (1,))
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='classification_jobs'").fetchone())

    def test_unversioned_core_notebook_keeps_its_original_text_and_image(self):
        path = self.fixture(0, notebook=True, additional_sql="""
            DROP TRIGGER records_added;
            DROP TRIGGER records_changed;
            DROP TRIGGER records_removed;
            DROP TABLE removed_records;
            DROP TABLE record_pictures;
            DROP TABLE notebook_versions;
            INSERT INTO accounts(id,username,lookup,salt,digest) VALUES('u','one','one',X'00',X'00');
            INSERT INTO pictures(uid,id,jpeg) VALUES('u','pic',X'FFD8FFD9');
            INSERT INTO records(uid,id,image_id,body) VALUES('u','q','pic','{"question":"old"}');
        """)
        with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=str(path.parent)), accounts.database() as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (accounts.SCHEMA_VERSION,))
            self.assertEqual(db.execute("SELECT body FROM records").fetchone(), ('{"question":"old"}',))
            self.assertEqual(db.execute("SELECT jpeg FROM pictures").fetchone(), (b"\xff\xd8\xff\xd9",))
            self.assertEqual(db.execute("SELECT uid,rid,pid FROM record_pictures").fetchone(), ("u", "q", "pic"))
            self.assertEqual(db.execute("SELECT uid,rid FROM classification_jobs").fetchone(), ("u", "q"))

    def test_migration_rereads_version_after_waiting_for_another_writer(self):
        path = self.fixture(1, notebook=True)
        waiting = threading.Event()
        connect = sqlite3.connect

        def traced_connect(*args, **kwargs):
            db = connect(*args, **kwargs)
            db.set_trace_callback(lambda sql: waiting.set() if sql == "BEGIN IMMEDIATE" else None)
            return db

        with closing(connect(path)) as upgrader, ThreadPoolExecutor(max_workers=1) as pool:
            upgrader.execute("BEGIN IMMEDIATE")
            upgrader.execute("PRAGMA user_version=42")
            with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=str(path.parent)), patch.object(sqlite3, "connect", traced_connect):
                reader = pool.submit(accounts.has_accounts)
                try:
                    self.assertTrue(waiting.wait(3))
                finally:
                    upgrader.commit()
                expected = path.read_bytes()
                with self.assertRaises(sqlite3.DatabaseError):
                    reader.result(timeout=5)
                self.assertEqual(path.read_bytes(), expected)
            self.assertEqual(upgrader.execute("PRAGMA user_version").fetchone(), (42,))
