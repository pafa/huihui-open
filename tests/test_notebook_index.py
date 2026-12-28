"""Portable contract for summary reads, student isolation and incremental updates."""
import json
import os
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import accounts


class NotebookIndexTest(unittest.TestCase):
    def test_delta_and_restore_do_not_replace_the_homework_history(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=directory), \
                patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", "student", "synthetic notebook phrase")
            uid = accounts.authenticate("student", "synthetic notebook phrase")[0]
            ids = [str(uuid4()) for _ in range(81)]
            with accounts.database() as db:
                for rid in ids:
                    event = {"id": str(uuid4()), "mode": "solve", "created": 1,
                             "reply": {"answer": "原始讲解", "steps": [], "tip": ""}}
                    body = {"id": rid, "question": "原题", "created": 1, "known": False, "events": [event],
                            "batchSource": {"id": "example", "kind": "homework"}}
                    db.execute("INSERT INTO records(uid,id,body) VALUES(?,?,?)", (uid, rid, json.dumps(body)))
                db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=?", (uid,))
            first = accounts.records_index(uid, "a", focus=ids[0])
            self.assertEqual(len(first["records"]), len(ids))
            self.assertEqual([r["id"] for r in first["records"] if not r.get("summaryOnly")], [ids[0]])
            slim = next(r for r in first["records"] if r.get("summaryOnly"))
            with self.assertRaises(ValueError):
                accounts.put_record(uid, slim["id"], slim)
            self.assertEqual(accounts.list_records("other", slim["id"]), [])
            full, = accounts.list_records(uid, ids[0])
            full.update(known=True, knownUpdated=10)
            accounts.put_record(uid, ids[0], full)
            accounts.delete_record(uid, ids[1])
            delta = accounts.records_index(uid, "b", "a")
            self.assertEqual(delta["removed"], ids[1:2])
            self.assertEqual([r["id"] for r in delta["records"]], ids[:1])
            self.assertNotIn("原始讲解", str(delta))
            accounts.restore_record(uid, ids[1])
            restored = accounts.records_index(uid, "c", "b")
            self.assertEqual([r["id"] for r in restored["records"]], ids[1:2])
            self.assertEqual(accounts.get_record(uid, ids[1])["events"][0]["reply"]["answer"], "原始讲解")
            self.assertEqual(len(accounts.records_index(uid, "d", "a")["records"]), len(ids))
