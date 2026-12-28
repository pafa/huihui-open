"""Private per-account archives, including old clients writing during a rollback."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import uuid

import accounts
import classification
import jobs
from scripts import backup
from tutor import TutorError
from test_server import ServerRequests


def new_id():
    return str(uuid.uuid4())


def example(text, *, events=None, **fields):
    return {"id":new_id(), "question":text, "created":1500, "known":False, "events":events or [], **fields}


def answer(text):
    return {"answer":text, "steps":[], "tip":""}


class TrashTest(unittest.TestCase):
    def setUp(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        self.path = Path(store.name)/"shiti.sqlite3"
        for change in (patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=store.name), patch.object(accounts, "ITERATIONS", 1)):
            change.start()
            self.addCleanup(change.stop)
        accounts._owner_change("add", "first", "synthetic archive passphrase")
        self.owner = accounts.authenticate("first", "synthetic archive passphrase")[0]

    def save(self, item):
        accounts.put_record(self.owner, item["id"], item)
        return item["id"]

    def test_private_practice_reference_survives_upgrade_archive_and_backup(self):
        rid = self.save(example("原题"))
        eid, grade_id = new_id(), new_id()
        with sqlite3.connect(self.path) as old:
            old.execute("DROP TABLE practice_references")  # A populated pre-0.5 notebook.
            old.execute("UPDATE record_intents SET kind='question',due=NULL WHERE rid=?", (rid,))
        item = accounts.get_record(self.owner, rid)
        item["events"] = [{"id": eid, "mode": "practice"},
                          {"id": grade_id, "mode": "grade", "practiceId": eid, "message": "我的答案"}]
        accounts.put_record(self.owner, rid, item)
        item["events"][1].update(reveal=True, practiceId=new_id())
        accounts.put_record(self.owner, rid, item)
        grade = accounts.get_record(self.owner, rid)["events"][1]
        self.assertNotIn("reveal", grade)
        self.assertEqual(grade["practiceId"], eid)
        for field in ("practiceId", "relatedPractice"):
            nested = {"id": new_id(), "mode": "practice", field: eid}
            with self.assertRaisesRegex(ValueError, "返回原题"):
                accounts.put_record(self.owner, rid, {**item, "events": [nested]})
        self.assertEqual(len(accounts.get_record(self.owner, rid)["events"]), 2)
        packet = {"question": "合成练习", "referenceAnswer": "私有参考解", "gradingCriteria": "私有评分依据"}
        expected = {key: packet[key] for key in ("referenceAnswer", "gradingCriteria")}
        with self.assertRaises(ValueError):
            accounts.save_turn_reply(self.owner, rid, eid, answer("其他题面"), practice_reference=packet)
        self.assertFalse(accounts.get_record(self.owner, rid)["events"][0].get("reply"))
        self.assertTrue(accounts.save_turn_reply(self.owner, rid, eid, answer(packet["question"]), practice_reference=packet))
        self.assertTrue(accounts.save_turn_reply(self.owner, rid, eid, answer("迟到的回复"),
                                                practice_reference={**packet, "referenceAnswer": "迟到的参考解"}))
        self.assertEqual(accounts.practice_reference(self.owner, rid, eid, packet["question"]), expected)
        self.assertIsNone(accounts.practice_reference(self.owner, rid, eid, "其他题面"))
        self.assertIsNone(accounts.practice_reference("other-user", rid, eid, packet["question"]))
        self.assertNotIn("私有", json.dumps(accounts.list_records(self.owner), ensure_ascii=False))
        accounts.delete_record(self.owner, rid)
        self.assertIsNone(accounts.practice_reference(self.owner, rid, eid, packet["question"]))
        self.assertNotIn("私有", json.dumps(accounts.list_trash(self.owner), ensure_ascii=False))
        snapshot = self.path.parent / "snapshot.sqlite3"
        restored = self.path.parent / "restored"
        backup.copy_snapshot(self.path, snapshot)
        backup.restore(snapshot, restored)
        with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=str(restored)):
            self.assertTrue(accounts.restore_record(self.owner, rid))
            self.assertEqual(accounts.practice_reference(self.owner, rid, eid, packet["question"]), expected)

    def test_original_history_shared_images_partial_classification_and_idempotent_restore(self):
        common, solo = new_id(), new_id()
        jpeg = {common:b"\xff\xd8\xffa",solo:b"\xff\xd8\xffb"}
        for pid, raw in jpeg.items():
            accounts.put_picture(self.owner,pid,raw)
        practice_id = new_id()
        item = example("请看两张图", recognizedQuestion="观察两幅示意图，求相邻两项之差。", known=True, knownUpdated=1900,
                       imageId=solo, imageIds=[solo,common], events=[
                           {"id":new_id(),"mode":"solve","reply":answer("先读图。")},
                           {"id":new_id(),"mode":"followup","message":"这条线在哪里？","reply":answer("两图的交点。")},
                           {"id":practice_id,"mode":"practice","reply":answer("换一个起点。")},
                           {"id":new_id(),"mode":"grade","practiceId":practice_id,"message":"差相等。","reply":answer("正确。")}])
        rid = self.save(item)
        sibling = self.save(example("还有一道图题。",imageIds=[common]))
        with accounts.database() as db:
            label = {"subject":"数学","stage":"高中","stageBasis":"confirmed","topics":["数列"]}
            db.execute("UPDATE records SET body=json_set(body,'$.classification',json(?)) WHERE uid=? AND id=?",
                       (json.dumps(label),self.owner,rid))
            db.execute("UPDATE classification_jobs SET due=123,failures=4 WHERE uid=? AND rid=?",(self.owner,rid))
        before = accounts.get_record(self.owner,rid)
        rev = accounts.records_revision(self.owner)
        for _ in range(2):
            accounts.delete_record(self.owner,rid)
        listed = accounts.list_trash(self.owner)
        self.assertEqual(len(listed),1)
        self.assertEqual(listed[0],{"id":rid,"question":item["recognizedQuestion"],"created":1500,"known":True,
                                    "imageCount":2,"subject":"数学","notebookKind":"question","deletedAt":listed[0]["deletedAt"]})
        self.assertGreater(listed[0]["deletedAt"],1500)
        self.assertEqual([i["id"] for i in accounts.list_records(self.owner)],[sibling])
        self.assertGreater(accounts.records_revision(self.owner),rev)
        self.assertIsNone(accounts.get_picture(self.owner,solo))
        self.assertEqual(accounts.get_picture(self.owner,common),jpeg[common])
        with self.assertRaises(ValueError):
            accounts.put_picture(self.owner,solo,b"\xff\xd8\xffwrong")
        with self.assertRaises(ValueError):
            self.save(dict(item, known=False, knownUpdated=2100))
        accounts.delete_record(self.owner,sibling)
        with accounts.database(startup=True) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM trashed_pictures").fetchone()[0],2)
            self.assertEqual(db.execute("SELECT count(*) FROM trashed_links").fetchone()[0],3)
            self.assertFalse(db.execute("SELECT 1 FROM pictures").fetchone())
            self.assertFalse(db.execute("SELECT 1 FROM classification_jobs").fetchone())
        self.assertFalse(classification.process_intent_next())
        self.assertFalse(classification.process_next())
        with ThreadPoolExecutor(2) as workers:
            self.assertTrue(all(workers.map(lambda _:accounts.restore_record(self.owner,rid),range(2))))
        self.assertEqual(accounts.get_record(self.owner,rid),before)
        self.assertEqual(accounts.notebook_kind(self.owner,rid),"question")
        self.assertEqual([i["id"] for i in accounts.list_trash(self.owner)],[sibling])
        revision = accounts.records_revision(self.owner)
        self.assertTrue(accounts.restore_record(self.owner,rid))
        self.assertEqual(accounts.records_revision(self.owner),revision)
        with accounts.database() as db:
            self.assertEqual(db.execute("SELECT due,failures FROM classification_jobs WHERE uid=? AND rid=?",(self.owner,rid)).fetchone(),(123,4))
            self.assertEqual(db.execute("SELECT pid FROM trashed_pictures").fetchall(),[(common,)])
        self.assertTrue(accounts.restore_record(self.owner,sibling))
        self.assertEqual({pid:accounts.get_picture(self.owner,pid) for pid in jpeg},jpeg)
        with accounts.database() as db:
            self.assertFalse(db.execute("SELECT 1 FROM trashed_pictures").fetchone())
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchone())

    def test_old_delete_after_upgrade_survives_reopen_and_historical_bare_tombstone_stays_absent(self):
        phantom = new_id()
        pics = [new_id(),new_id()]
        for pid in pics:
            accounts.put_picture(self.owner,pid,b"\xff\xd8\xfflegacy")
        rid=self.save(example("",imageIds=pics))
        before=accounts.get_record(self.owner,rid)
        # v0.2.0 writes a tombstone, deletes the record and then removes unreferenced JPEGs.
        with sqlite3.connect(self.path) as legacy:
            self.assertEqual(legacy.execute("PRAGMA user_version").fetchone(),(3,))
            legacy.execute("PRAGMA foreign_keys=ON")
            for key in (phantom,rid):
                legacy.execute("INSERT OR IGNORE INTO removed_records(uid,id) VALUES(?,?)",(self.owner,key))
                legacy.execute("DELETE FROM records WHERE uid=? AND id=?",(self.owner,key))
            for pid in pics:
                legacy.execute("DELETE FROM pictures WHERE uid=? AND id=? AND NOT EXISTS "
                               "(SELECT 1 FROM record_pictures WHERE uid=? AND pid=?)",(self.owner,pid,self.owner,pid))
            self.assertFalse(legacy.execute("SELECT 1 FROM pictures").fetchone())
        self.assertFalse(accounts.restore_record(self.owner,phantom))
        self.assertEqual([(r["id"],r["question"],r["imageCount"]) for r in accounts.list_trash(self.owner)],
                         [(rid,"图片提问",2)])
        self.assertTrue(accounts.restore_record(self.owner,rid))
        self.assertEqual(accounts.get_record(self.owner,rid),before)
        self.assertTrue(all(accounts.get_picture(self.owner,p)==b"\xff\xd8\xfflegacy" for p in pics))
        accounts.delete_record(self.owner,rid)
        self.assertEqual(len(accounts.list_trash(self.owner)),1)

    def test_archived_source_and_child_restore_in_either_order_without_duplicate_or_lost_answer(self):
        for first in ("source","child"):
            turn = {"id":new_id(),"mode":"followup","message":"求 8 与 12 的最大公因数。","created":1001}
            source=example("怎样阅读题目？")
            self.save(source)
            with accounts.database() as db:
                db.execute("UPDATE record_intents SET kind='chat',due=NULL WHERE uid=? AND rid=?",(self.owner,source["id"]))
            source["events"]=[turn]
            self.save(source)
            with accounts.database() as db:
                db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=?",
                           (self.owner,source["id"],turn["id"]))
                accounts.link_question(db,self.owner,source,turn)
            child=accounts.derived_id(self.owner,source["id"],turn["id"])
            accounts.delete_record(self.owner,child)
            updated=accounts.get_record(self.owner,source["id"])
            updated["events"][0]["reply"]=answer("4。")
            self.save(updated)
            accounts.delete_record(self.owner,source["id"])
            order=[source["id"],child] if first=="source" else [child,source["id"]]
            self.assertTrue(accounts.restore_record(self.owner,order[0]))
            self.assertIsNone(accounts.get_record(self.owner,order[1]))
            self.assertTrue(accounts.restore_record(self.owner,order[1]))
            recovered=accounts.get_record(self.owner,child)
            self.assertEqual(recovered["sourceConversationId"],source["id"])
            self.assertEqual(recovered["sourceEventId"],turn["id"])
            self.assertEqual(len(recovered["events"]),1)
            self.assertEqual(recovered["events"][0]["reply"],answer("4。"))
            self.assertNotIn("sourceReplyPending",recovered)

    def test_mid_response_deletion_discards_late_write_without_reviving_or_modifying_archive(self):
        turn={"id":new_id(),"mode":"solve","created":1000}
        record=example("3 加 4 是多少？", events=[turn])
        rid=self.save(record)
        def delayed(_):
            accounts.delete_record(self.owner,rid)
            return answer("7。")
        with patch.object(jobs,"reply",side_effect=delayed),self.assertRaises(ValueError):
            jobs.solve_saved(self.owner,rid,turn["id"],{"mode":"solve"})
        with self.assertRaises(TutorError):
            jobs.saved_status(self.owner,rid,turn["id"])
        self.assertEqual(accounts.list_records(self.owner),[])
        self.assertTrue(accounts.restore_record(self.owner,rid))
        self.assertEqual(accounts.get_record(self.owner,rid),record)
        with patch.object(jobs,"reply",return_value=answer("7。")) as model:
            self.assertEqual(jobs.solve_saved(self.owner,rid,turn["id"],{"mode":"solve"}), answer("7。"))
            model.assert_called_once()

    def test_failed_restore_is_atomic_and_backup_preserves_both_picture_and_archive(self):
        pid = new_id()
        raw = b"\xff\xd8\xffbackup"
        accounts.put_picture(self.owner,pid,raw)
        rid = self.save(example("在备份中恢复题图。", imageIds=[pid]))
        accounts.delete_record(self.owner,rid)
        with accounts.database() as db:
            db.execute("""CREATE TRIGGER fail_restore BEFORE INSERT ON record_pictures BEGIN
                       SELECT RAISE(ABORT,'test interruption'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            accounts.restore_record(self.owner,rid)
        self.assertIsNone(accounts.get_record(self.owner,rid))
        self.assertIsNone(accounts.get_picture(self.owner,pid))
        self.assertEqual([row["id"] for row in accounts.list_trash(self.owner)],[rid])
        with accounts.database() as db:
            self.assertEqual(db.execute("SELECT id FROM removed_records WHERE uid=?",(self.owner,)).fetchall(),[(rid,)])
            db.execute("DROP TRIGGER fail_restore")
        snapshot = self.path.parent/"snapshot.sqlite3"
        backup.copy_snapshot(self.path,snapshot)
        recovered = self.path.parent/"recovered"
        backup.restore(snapshot,recovered)
        with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=str(recovered)):
            self.assertTrue(accounts.restore_record(self.owner,rid))
            self.assertEqual(accounts.get_picture(self.owner,pid),raw)
        self.assertEqual([row["id"] for row in accounts.list_trash(self.owner)],[rid])


class TrashHttpTest(ServerRequests):
    def test_owner_origin_idempotence_and_shared_identifiers_over_http(self):
        ids={}
        for name in ("owner","other"):
            accounts._owner_change("add",name,"private synthetic cookie passphrase")
            user,token=accounts.login_session(name,"private synthetic cookie passphrase")
            ids[name]={"user":user[0],"cookie":"huihui_open_session="+token}
        item=example("只给本人恢复的合成问题。")
        rid=item["id"]
        for options in ids.values():
            accounts.put_record(options["user"],rid,item)
        owner,other=ids["owner"],ids["other"]
        trash="/api/trash"
        restore=f"{trash}/{rid}/restore"
        self.assertEqual(self.request("GET",trash)[0].status,401)
        self.assertEqual(self.request("GET",trash,cookie=owner["cookie"],user=other["user"])[0].status,403)
        self.assertEqual(self.request("DELETE","/api/records/"+rid,**owner)[0].status,200)
        self.assertEqual(json.loads(self.request("GET",trash,**other)[1]),{"records":[]})
        self.assertEqual(json.loads(self.request("GET",trash,**owner)[1])["records"][0]["id"],rid)
        self.assertEqual(self.request("POST",restore,**owner,headers={"Host":"127.0.0.1:8747","Origin":"https://other.invalid"})[0].status,403)
        self.assertEqual(self.request("POST",restore,cookie=other["cookie"],user=owner["user"])[0].status,403)
        self.assertEqual(self.request("POST",restore,**other)[0].status,200)  # Their own live item.
        self.assertEqual(len(accounts.list_trash(owner["user"])),1)
        private=example("另一道。")
        accounts.put_record(owner["user"],private["id"],private)
        accounts.delete_record(owner["user"],private["id"])
        self.assertEqual(self.request("POST",f"{trash}/{private['id']}/restore",**other)[0].status,404)
        for _ in range(2):
            self.assertEqual(json.loads(self.request("POST",restore,**owner)[1]),{"ok":True,"id":rid})
