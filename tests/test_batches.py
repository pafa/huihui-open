"""Exercise native persistent review, page ownership and account boundaries with synthetic model responses."""
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from http.cookies import SimpleCookie
from pathlib import Path
from unittest.mock import patch

import accounts
import batch_work as batch
import tutor
from tutor import TutorError
from test_server import ServerRequests


class BatchesTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        for ctx in (patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=temporary.name), patch.object(accounts,"ITERATIONS",100)):
            ctx.start()
            self.addCleanup(ctx.stop)
        for name in ("one","two"):
            accounts._owner_change("add",name,"synthetic testing pass")
        self.uid = accounts.authenticate("one","synthetic testing pass")[0]
        self.other = accounts.authenticate("two","synthetic testing pass")[0]
        self.bid = batch.new_id()
        self.pages = [self.photo() for _ in range(5)]

    def photo(self):
        pid = batch.new_id()
        accounts.put_picture(self.uid,pid,b"\xff\xd8\xff\xd9")
        return {"pictureId":pid}

    def step(self, items):
        task, wait = batch._claim()
        self.assertIsNone(wait)
        def reply(_, material, *args, **options):
            owned = material.get("targetStartPages")
            if owned:
                return self.grouped_reply(owned, [row for row in items if row["page"] in owned])
            return json.dumps({"title":"12 月月考","items":items})
        with patch("tutor.model_output", side_effect=reply) as model:
            batch._perform(*task)
        return model

    def action(self, action, **fields):
        body = dict(requestId=batch.new_id(), action=action, **fields)
        before = batch.change(self.uid,self.bid,body)
        self.assertEqual(before,batch.change(self.uid,self.bid,body))
        return before

    @staticmethod
    def result(number="1", status="wrong", page=1, **fields):
        return dict({"page":page,"number":number,"question":"求周长。","studentAnswer":"8","feedback":"应该是 10。",
                     "box":[.4,.35,.2,.1], "status":status},**fields)

    def create(self, pages=None):
        data = {"kind":"exam","title":"","pages":pages or self.pages}
        out = batch.create(self.uid,self.bid,data)
        self.assertEqual(batch.create(self.uid,self.bid,data),out)

    def use_legacy_cursor(self):
        # On upgrade, in-flight jobs predate parallel grading and must resume their original four-page chunks.
        with accounts.database() as db:
            db.execute("UPDATE study_batches SET body=json_remove(body,'$._job.planVersion') WHERE uid=? AND id=?",
                       (self.uid,self.bid))

    def assert_progress(self, expected):
        actual = batch.get(self.uid,self.bid)["progress"]
        self.assertEqual(batch.history(self.uid)[0]["progress"],actual)
        if expected and expected["action"] == "review":
            self.assertIsInstance(actual["startedAt"],int)
            expected = {**expected,"startedAt":actual["startedAt"],"firstReviewedAt":actual["firstReviewedAt"]}
            if "stoppedAt" in expected:
                self.assertIsInstance(actual["stoppedAt"],int)
                expected["stoppedAt"] = actual["stoppedAt"]
        if actual is not None and "queuePosition" in actual:
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")
            expected = {**expected,"queuePosition":1}
        self.assertEqual(actual,expected)

    def test_regional_hold_requires_owner_recovery_and_retains_confirmed_evidence(self):
        self.create(self.pages[:1])
        self.step([self.result(status="uncertain")])
        item = batch.get(self.uid,self.bid)["items"][0]
        details = dict(itemId=item["id"],text="我的原答案")
        self.action("confirm",**details)
        self.action("confirm",**details)
        uid,bid,leased = batch._claim()[0]
        exc=TutorError(503,"访问暂挂",model_category="region_restricted")
        batch._fail(uid,bid,leased["_job"]["token"],exc)
        self.assertEqual(batch.history(uid)[0]["issue"],"access_hold")
        self.assertEqual(self.action("retry")["issue"],"access_hold")
        self.assertEqual(batch._claim(),(None,None))
        with self.assertRaises(TutorError):
            batch.recover_access("two",bid)
        receipt=batch.recover_access("one",bid)
        with self.assertRaises(TutorError):
            batch.recover_access("one",bid,batch.new_id())
        batch.recover_access("one",bid,receipt["holdId"])
        with self.assertRaises(TutorError):
            batch.recover_access("one",bid,receipt["holdId"])
        self.step([self.result(status="wrong")])
        latest=self.action("confirm",**details)
        self.assertEqual(latest["actionState"],"already_updated")
        self.assertTrue(latest["items"][0]["confirmed"])
        self.assertTrue(latest["items"][0]["recordId"])

    def test_cross_page_progress_idempotence_and_confirm(self):
        self.create()
        self.use_legacy_cursor()
        self.assert_progress({"action":"review","fromPage":1,"toPage":4,"retrying":False,"reviewedCount":0})
        with self.assertRaises(TutorError):
            batch.get(self.other,self.bid)
        with self.assertRaises(TutorError):
            batch.create(self.other,self.bid,{"kind":"exam","title":"","pages":self.pages})
        self.assertEqual(batch.history(self.other),[])
        model = self.step([self.result(inkPage=5),self.result("2","uncertain"),self.result("3","suggestion")])
        self.assertEqual(len(model.call_args.args[2]),5)
        early = batch.get(self.uid,self.bid)
        self.assert_progress({"action":"review","fromPage":5,"toPage":5,"retrying":False,"reviewedCount":2})
        self.assertEqual((early["status"],early["pagesCompleted"],early["wrongCount"],early["items"]),("queued",4,0,[]))
        self.assertEqual(accounts.list_records(self.uid),[])
        self.assertNotIn("_job",early)
        self.step([])
        final_items = batch.get(self.uid,self.bid)["items"]
        rid = final_items[0]["recordId"]
        record = accounts.get_record(self.uid,rid)
        self.assertEqual(record["imageIds"],[self.pages[i]["pictureId"] for i in (0,4)])
        self.assertEqual(record["batchSource"]["title"],"12 月月考")
        self.assertFalse(record["known"])
        self.assertEqual(accounts.notebook_kind(self.uid,rid),"question")
        self.assert_progress(None)
        uncertain = final_items[1]["id"]
        proof = self.photo()["pictureId"]
        self.action("confirm",itemId=uncertain,text="我写的是 8。",pictureId=proof)
        self.assert_progress({"action":"confirm","fromPage":1,"toPage":1,"itemNumber":"2","retrying":False})
        self.step([self.result("2","wrong",inkPage=6,box=[0,0,.2,.2])])
        confirmed = batch.get(self.uid,self.bid)["items"][1]
        self.assertEqual(confirmed["box"],final_items[1]["box"])
        self.assertEqual(confirmed["inkPage"],1)
        self.assertIn(proof,accounts.get_record(self.uid,confirmed["recordId"])["imageIds"])
        self.assertEqual(len(accounts.list_records(self.uid)),2)
        self.action("append",pages=[self.photo()])
        self.use_legacy_cursor()
        self.step([self.result(),self.result("2","correct")])
        self.step([])
        reread = batch.get(self.uid,self.bid)
        self.assertEqual(reread["items"][0]["recordId"],rid)
        self.assertEqual(reread["items"][1]["status"],"wrong")
        self.assertEqual(len(accounts.list_records(self.uid)),2)
        self.assertEqual(batch.history(self.uid)[0]["wrongCount"],2)

    def test_original_text_material_and_paginated_source_survive_all_verdicts(self):
        original = "  Read the passage.\n\nA. £1.50   B. £15\n求 x² 的值。  "
        for kind in ("exam","homework"):
            with self.subTest(kind=kind):
                self.bid = batch.new_id()
                batch.create(self.uid,self.bid,{"kind":kind,"title":"综合练习","pages":self.pages[:4]})
                self.use_legacy_cursor()
                self.step([self.result("２","uncertain",2,question=original,
                                       sourcePages=[3,1,2,3],inkPage=4)])
                initial = batch.get(self.uid,self.bid)["items"][0]
                self.assertEqual((initial["sourcePages"],initial["question"]),([1,2,3],original))
                proof = self.photo()["pictureId"]
                self.action("confirm",itemId=initial["id"],text="选 A",pictureId=proof)
                self.step([self.result("2","wrong",2,question="模型复述。",sourcePages=[2],inkPage=5)])
                item = batch.get(self.uid,self.bid)["items"][0]
                rid = item["recordId"]
                original_source = accounts.get_record(self.uid,rid)["batchSource"]
                self.assertEqual(original_source["sourcePages"],[1,2,3])
                self.assertEqual(original_source["pictureId"],self.pages[1]["pictureId"])
                self.assertEqual((original_source["id"],original_source["itemId"]),(self.bid,item["id"]))
                self.assertEqual(accounts.get_record(self.uid,rid)["imageIds"],
                                 [self.pages[i]["pictureId"] for i in (1,0,2,3)] + [proof])
                self.action("correct",itemId=item["id"],text="我改成了 B。")
                self.step([self.result("2","correct",2,question="又一次改写。",sourcePages=[2])])
                self.action("append",pages=self.pages[4:])
                self.use_legacy_cursor()
                self.step([self.result("2","wrong",2,question="替换题目。",sourcePages=[2],inkPage=5)])
                self.step([])
                report = batch.get(self.uid,self.bid)
                reread = report["items"][0]
                record = accounts.get_record(self.uid,rid)
                self.assertEqual((reread["number"],reread["page"],reread["sourcePages"],reread["question"]),
                                 ("２",2,[1,2,3],original))
                self.assertEqual(record["batchSource"],{**original_source, "corrected":True})
                self.assertEqual(record["question"],original)
                self.assertEqual(report["pages"],self.pages)
                self.assertTrue(reread["corrected"])

    def test_append_rereads_grades_without_replacing_legacy_transcript_or_existing_record(self):
        self.create(self.pages[:1])
        self.step([self.result(question="旧批次保存的题意")])
        rid = batch.get(self.uid,self.bid)["items"][0]["recordId"]
        # A pre-upgrade notebook may have its own, distinct saved text and no original image pointer.
        with accounts.database() as db:
            db.execute("""UPDATE records SET body=json_set(json_remove(body,'$.batchSource.pictureId'),
                       '$.question',?) WHERE uid=? AND id=?""",("旧错题本原文",self.uid,rid))
        self.action("append",pages=self.pages[1:2])
        self.step([self.result(question="重读图片给出的新措辞",sourcePages=[1,2],
                               inkPage=2,feedback="最新反馈",studentAnswer="16")])
        item = batch.get(self.uid,self.bid)["items"][0]
        record = accounts.get_record(self.uid,rid)
        self.assertEqual((item["question"],item["studentAnswer"],item["feedback"]),("旧批次保存的题意","16","最新反馈"))
        self.assertNotIn("sourcePages",item)
        self.assertEqual(record["question"],"旧错题本原文")
        self.assertNotIn("sourcePages",record["batchSource"])
        self.assertEqual(record["batchSource"]["pictureId"],self.pages[0]["pictureId"])
        self.assertEqual(record["imageIds"],[p["pictureId"] for p in self.pages[:2]])
        self.assertIn("最新反馈",record["events"][0]["reply"]["answer"])

    def test_outer_labels_are_separate_from_the_question(self):
        cases = json.loads((Path(__file__).parent / "fixtures/question-bodies.json").read_text())
        for text, number, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(tutor.question_body(text,number),expected)
                self.assertEqual(tutor.question_body(expected,number),expected)
        self.create(self.pages[:1])
        self.step([self.result("4（1）",question="4.★★★ 计算：(1) 6/12 ÷ 2")])
        item = batch.get(self.uid,self.bid)["items"][0]
        imported = accounts.get_record(self.uid,item["recordId"])
        self.assertEqual((item["question"], imported["question"]), ("计算：6/12 ÷ 2",)*2)
        self.assertEqual((item["number"], imported["batchSource"]["number"]), ("4（1）",)*2)
        self.assertEqual(imported["batchSource"]["pictureId"], self.pages[0]["pictureId"])

        typed = accounts.start_question(self.uid,batch.new_id(),"8.★★★ 计算 3*4。",[])
        again = accounts.start_question(self.uid,typed["id"],"8.★★★ 计算 3*4。",[])
        self.assertEqual(again["question"],"计算 3*4。")
        self.assertEqual(again["id"],typed["id"])
        typed["recognizedQuestion"] = "13. 若 x=3，计算 x*x。"
        accounts.put_record(self.uid,typed["id"],typed)
        self.assertEqual(accounts.get_record(self.uid,typed["id"])["recognizedQuestion"],"若 x=3，计算 x*x。")

    def test_transcription_budget_and_unreadable_questions_keep_their_originals(self):
        self.create(self.pages[:1])
        self.step([self.result("1","wrong",question="长"*8001,sourcePages=[1]),
                   self.result("2","uncertain",question=" \n ",sourcePages=[1]),
                   self.result("3","correct",question="文"*8000,sourcePages=[1])])
        oversized,unreadable,full = batch.get(self.uid,self.bid)["items"]
        self.assertEqual(oversized["question"],"题面较长，请查看原图。")
        record = accounts.get_record(self.uid,oversized["recordId"])
        self.assertEqual(record["batchSource"]["transcriptionStatus"],"image_only")
        self.assertEqual(record["batchSource"]["pictureId"],self.pages[0]["pictureId"])
        self.assertEqual(unreadable["transcriptionStatus"],"image_only")
        self.assertEqual(unreadable["question"],"题面文字无法辨认，请查看原图。")
        self.assertNotIn("recordId",unreadable)
        self.assertEqual(full["question"],"文"*8000)
        self.assertNotIn("transcriptionStatus",full)

    def test_source_pages_only_refer_to_uploaded_question_material(self):
        for bad in ([], None, [2], [1,True], [1,0], [1,4]):
            with self.subTest(sourcePages=bad), self.assertRaises(ValueError):
                batch._model_item(self.result(sourcePages=bad), [1], 4, 3)
        item = batch._model_item(self.result(sourcePages=[2,3,1,2],inkPage=4), [1], 4, 3)
        self.assertEqual((item["inkPage"],item["sourcePages"]),(4,[1,2,3]))

    def test_source_reference_retains_full_paper_beyond_notebook_attachment_limit(self):
        pages = self.pages + [self.photo() for _ in range(7)]
        self.create(pages)
        self.use_legacy_cursor()
        self.step([])
        self.step([self.result(page=5,sourcePages=list(range(1,12)),inkPage=12)])
        self.step([])
        item = batch.get(self.uid,self.bid)["items"][0]
        record = accounts.get_record(self.uid,item["recordId"])
        source = record["batchSource"]
        self.assertEqual(record["imageIds"][0],pages[4]["pictureId"])
        self.assertEqual(len(record["imageIds"]),8)
        self.assertEqual((source["page"],source["sourcePages"]),(5,list(range(1,12))))
        self.assertEqual(batch.get(self.uid,source["id"])["pages"],pages)
        with self.assertRaises(TutorError):
            batch.get(self.other,source["id"])

    def test_live_rows_stay_private_across_retry_and_publish_once(self):
        page = self.pages[0]
        for kind in ("homework","exam"):
            self.bid = batch.new_id()
            batch.create(self.uid,self.bid,{"kind":kind,"title":"","pages":[page]})
            initial_records = len(accounts.list_records(self.uid))
            first = self.result("1","wrong",inkPage=1,feedback='括号 { } ] 和引号 "x"。')
            other = self.result("2","uncertain",inkPage=1)
            correct = self.result("3","correct",inkPage=1)
            prefix = json.dumps({"title":'标题与 \"items\": [ 文字',"items":[]},ensure_ascii=False).split("[]")[0] + "["
            def publish_then_disconnect(*args,**kwargs):
                feed = kwargs["on_delta"]
                self.assertTrue(kwargs["stream_batch"])
                text = prefix+json.dumps(first,ensure_ascii=False)
                for char in text[:-1]:
                    feed(char)
                self.assertEqual(batch.get(self.uid,self.bid)["progress"]["reviewedCount"],0)
                feed(text[-1])
                feed(","+json.dumps({**first,"number":"１"})+","+json.dumps(other))
                read = batch.get(self.uid,self.bid)
                self.assertEqual((read["items"],read["progress"]["reviewedCount"]),([],1))
                if kind=="homework":
                    self.assertEqual(read["progress"]["verifiedItems"],[
                        {"page":1,"number":"1","status":"wrong","provisional":True},
                        {"page":1,"number":"2","status":"uncertain","provisional":True}])
                else:
                    self.assertNotIn("verifiedItems",read["progress"])
                self.assertEqual(len(accounts.list_records(self.uid)),initial_records)
                raise TimeoutError()
            with patch.object(batch,"now",return_value=2000000000000) as clock:
                with patch("tutor.model_output",side_effect=publish_then_disconnect) as model:
                    batch._perform(*batch._claim()[0])
                self.assertEqual(model.call_count,1)
                if kind=="homework":
                    self.assertEqual(batch.get(self.uid,self.bid)["progress"]["verifiedItems"],[])
                clock.return_value += 4000
                payload = json.loads(self.grouped_reply([1],[first,other,correct]))
                def finish(*args,**kwargs):
                    feed = kwargs["on_delta"]
                    feed(prefix+json.dumps(first))
                    self.assertEqual(batch.get(self.uid,self.bid)["progress"]["reviewedCount"],1)
                    feed(","+json.dumps(other)+","+json.dumps(correct)+"]}")
                    read=batch.get(self.uid,self.bid)
                    self.assertEqual(read["progress"]["reviewedCount"],2)
                    self.assertEqual(read["items"],[])
                    self.assertEqual(len(accounts.list_records(self.uid)),initial_records)
                    clock.return_value += 1000
                    return json.dumps(payload)
                with patch("tutor.model_output",side_effect=finish) as model:
                    batch._perform(*batch._claim()[0])
                self.assertEqual(model.call_count,1)
                complete = batch.get(self.uid,self.bid)
                self.assertEqual((complete["status"],complete["wrongCount"]),("ready",1))
                self.assertEqual(len(accounts.list_records(self.uid)),initial_records+1)
                timing = complete["reviewTiming"]
                self.assertEqual((timing["modelCalls"],timing["imageCount"],timing["imageBytes"]),(2,2,8))
                self.assertGreaterEqual(timing["modelMs"],0)
                self.assertGreaterEqual(timing["queueMs"],0)
                self.assertEqual(complete["reviewTiming"]["firstReviewedAt"],2000000000000)
                self.assertEqual(complete["reviewTiming"]["completedAt"],clock.return_value)
                history_row = next(r for r in batch.history(self.uid) if r["id"]==self.bid)
                self.assertEqual(history_row["reviewTiming"],complete["reviewTiming"])

    def test_timing_write_failure_does_not_repeat_model_or_discard_answer(self):
        self.create(self.pages[:1])
        with accounts.database() as db:
            db.execute("""CREATE TRIGGER reject_model_time BEFORE UPDATE ON study_batches
                          WHEN json_type(NEW.body,'$._job.measurements.modelMs') IS NOT NULL
                          BEGIN SELECT RAISE(ABORT,'timing unavailable'); END""")
        result = self.grouped_reply([1],[self.result("1",inkPage=1)])
        with patch("tutor.model_output",return_value=result) as model:
            batch._perform(*batch._claim()[0])
        complete = batch.get(self.uid,self.bid)
        self.assertEqual((model.call_count,complete["status"],complete["wrongCount"]),(1,"ready",1))
        self.assertNotIn("modelMs",complete["reviewTiming"])

    def test_progress_lock_does_not_discard_model_answer_and_final_publication_is_atomic(self):
        self.create(self.pages[:1])
        results = [self.result("1",inkPage=1),self.result("2",inkPage=1)]
        def streaming(*args,**kwargs):
            text = self.grouped_reply([1],results)
            kwargs["on_delta"](text)
            return text
        original = batch._notebook
        def interrupted(db,uid,document,item):
            if item["number"]=="2":
                raise RuntimeError("synthetic write failure")
            original(db,uid,document,item)
        with patch("tutor.model_output",side_effect=streaming), patch.object(batch,"_notebook",side_effect=interrupted):
            batch._perform(*batch._claim()[0])
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"failed")
        self.assertEqual(batch.get(self.uid,self.bid)["items"],[])
        self.assertEqual(accounts.list_records(self.uid),[])
        self.action("retry")
        with patch("tutor.model_output",side_effect=streaming) as model, \
                patch.object(batch,"_count",side_effect=sqlite3.OperationalError("locked")):
            batch._perform(*batch._claim()[0])
        self.assertEqual(model.call_count,1)
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"ready")
        self.assertEqual(len(accounts.list_records(self.uid)),2)

    def test_append_does_not_store_old_and_new_copies_of_the_same_long_items(self):
        self.create(self.pages[:1])
        # 26 long answers fit under the document limit, two copies would not.
        items = [self.result(str(n),"correct",question="长"*4900) for n in range(26)]
        self.step(items)
        self.action("append",pages=self.pages[1:])
        self.use_legacy_cursor()
        self.step(items)
        with accounts.database() as db:
            body = db.execute("SELECT body FROM study_batches WHERE uid=? AND id=?",(self.uid,self.bid)).fetchone()[0]
        self.assertLess(len(body.encode()),batch.MAX_BYTES)
        self.assertGreater(len(body.encode()),batch.MAX_BYTES//2)
        self.assertEqual(batch.get(self.uid,self.bid)["progress"]["reviewedCount"],26)
        self.step([])
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"ready")

    def test_photo_correction_does_not_change_mastery_and_dismiss_recycles(self):
        self.create(self.pages[:1])
        self.step([self.result()])
        item = batch.get(self.uid,self.bid)["items"][0]
        correction = self.photo()["pictureId"]
        self.action("correct",itemId=item["id"],pictureId=correction)
        self.assert_progress({"action":"correct","fromPage":1,"toPage":1,"itemNumber":"1","retrying":False})
        model = self.step([self.result(status="correct", feedback="订正正确。", inkPage=2)])
        self.assertEqual(len(model.call_args.args[2]),2)
        updated = batch.get(self.uid,self.bid)["items"][0]
        self.assertTrue(updated["corrected"])
        self.assertEqual(updated["recordId"],item["recordId"])
        self.assertEqual(updated["corrections"][0]["pictureId"],correction)
        self.assertFalse(accounts.get_record(self.uid,item["recordId"])["known"])
        self.action("dismiss",itemId=item["id"])
        self.assertEqual(accounts.list_records(self.uid),[])
        self.assertEqual(accounts.list_trash(self.uid)[0]["id"],item["recordId"])
        self.action("append",pages=[self.pages[1]])
        self.step([self.result()])
        self.assertEqual(batch.get(self.uid,self.bid)["items"][0]["status"],"dismissed")
        self.assertEqual(accounts.list_records(self.uid),[])

    def test_failure_keeps_evidence_and_stale_attempt_cannot_overwrite(self):
        self.create(self.pages[:1])
        uid,bid,task = batch._claim()[0]
        abandoned = task["_job"]["token"]
        batch._fail(uid,bid,abandoned,TutorError(403,"请检查凭据。"))
        self.assertEqual(batch.get(uid,bid)["status"],"failed")
        self.action("retry")
        self.step([self.result(status="correct")])
        batch._complete(uid,bid,abandoned,"stale",[self.result()])
        self.assertEqual(accounts.list_records(uid),[])
        self.assertEqual(batch.get(uid,bid)["items"][0]["status"],"correct")

    def test_transient_failures_resume_same_chunk_with_bounded_backoff(self):
        self.create()
        self.use_legacy_cursor()
        self.step([self.result()])
        initial = batch.get(self.uid,self.bid)["progress"]["startedAt"]
        self.assertEqual(accounts.list_records(self.uid),[])
        with patch.object(batch,"now",return_value=100000) as clock:
            for index,delay in enumerate((40,15,60,180,600,None)):
                uid,bid,leased = batch._claim()[0]
                self.assert_progress({"action":"review","fromPage":5,"toPage":5,"retrying":index>0,"reviewedCount":1})
                err = TutorError(429,"private upstream text",model_category="rate_or_quota",
                                 provider_wait=40 if index==0 else 0)
                batch._fail(uid,bid,leased["_job"]["token"],err)
                if delay:
                    self.assertEqual(batch._claim(),(None,delay))
                    self.assert_progress({"action":"review","fromPage":5,"toPage":5,"retrying":True,"reviewedCount":1})
                    clock.return_value += delay*1000
            self.assertEqual(batch._claim(),(None,None))
        self.assert_progress({"action":"review","fromPage":5,"toPage":5,"retrying":False,"stoppedAt":True,"reviewedCount":1})
        final = batch.get(self.uid,self.bid)
        self.assertEqual((final["status"],final["pagesCompleted"],final["items"]),("failed",4,[]))
        self.assertEqual(accounts.list_records(self.uid),[])
        self.assertNotIn("private",final["error"])
        with patch.object(batch,"now",return_value=initial+1200000):
            self.action("retry")
        self.assert_progress({"action":"review","fromPage":5,"toPage":5,"retrying":False,"reviewedCount":1,
                              "resumedAt":initial+1200000})
        self.assertEqual(batch.get(self.uid,self.bid)["progress"]["startedAt"],initial)
        self.step([])
        self.assertEqual(len(accounts.list_records(self.uid)),1)

    def test_broken_output_regenerates_while_transport_replay_keeps_key(self):
        self.create(self.pages[:1])
        calls = []
        def invalid_or_interrupted(*args,**kwargs):
            calls.append(tutor.MODEL_EVENT.get())
            if len(calls) <= 2:
                self.assertNotIn("previousCheck",args[1])
            else:
                self.assertEqual(args[1]["previousCheck"],"整份结果结构不完整")
            self.assertNotIn("private",str(args[1]))
            if len(calls)==1:
                raise TimeoutError()
            return "invalid private model text"
        with patch("tutor.model_output",side_effect=invalid_or_interrupted), patch.object(batch,"now",return_value=100000) as clock:
            for n in range(4):
                batch._perform(*batch._claim()[0])
                clock.return_value += 600000
        self.assertEqual(calls[0],calls[1])
        self.assertEqual(len(set(calls)),3)
        result = batch.get(self.uid,self.bid)
        self.assertEqual((result["status"],result["issue"]),("failed","verification"))
        self.assertNotIn("private",result["error"])
        self.assertEqual(batch._claim(),(None,None))

    def test_permanent_and_long_wait_failures_are_not_replayed(self):
        self.create(self.pages[:1])
        for kind,wait in (("access",0),("quota",0),("refusal",0),("request_rejected",0),("rate_limit",3601)):
            with self.subTest(kind=kind):
                uid,bid,leased = batch._claim()[0]
                batch._fail(uid,bid,leased["_job"]["token"],TutorError(503,"private diagnostic",
                            model_category=kind,provider_wait=wait))
                failed = batch.get(uid,bid)
                self.assertEqual(failed["status"],"failed")
                self.assertNotIn("private",failed["error"])
                expected = {"access":"service","quota":"service","request_rejected":"service","refusal":"material"}
                self.assertEqual(failed["issue"],expected.get(kind,"temporary"))
                self.assertEqual(batch._claim(),(None,None))
                self.action("retry")

    def test_start_recovers_interrupted_job_without_browser_poll(self):
        self.create(self.pages[:1])
        _,_,interrupted = batch._claim()[0]
        old_token = interrupted["_job"]["token"]
        fixture = self.grouped_reply([1],[self.result()])
        with patch("tutor.model_output",return_value=fixture) as model:
            batch.start()
            deadline = time.monotonic() + 3
            while accounts.data_directory().resolve() in batch._workers and time.monotonic() < deadline:
                time.sleep(.02)
        self.assertEqual(model.call_count,1)
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"ready")
        batch._complete(self.uid,self.bid,old_token,"stale",[self.result(status="correct")])
        self.assertEqual(len(accounts.list_records(self.uid)),1)

    def test_background_actions_share_submission_capacity(self):
        self.create(self.pages[:1])
        self.step([self.result()])
        wrong = batch.get(self.uid,self.bid)["items"][0]
        for n in range(batch.MAX_QUEUED):
            batch.create(self.uid,batch.new_id(),{"kind":"exam","title":str(n),"pages":self.pages[:1]})
        with self.assertRaises(TutorError) as refused:
            self.action("correct",itemId=wrong["id"],text="我写的是 10。")
        self.assertEqual(refused.exception.status,429)
        self.action("dismiss",itemId=wrong["id"])
        self.assertEqual(accounts.list_records(self.uid),[])

    def test_recheck_preserves_learning_and_evidence_without_marking_mastery_or_deleting(self):
        self.create(self.pages[:2])
        self.use_legacy_cursor()
        self.step([self.result(sourcePages=[1]), self.result("2","correct",2,sourcePages=[2])])
        first, other = batch.get(self.uid,self.bid)["items"]
        rid = first["recordId"]
        original = accounts.get_record(self.uid,rid)
        original["events"].append({"id":batch.new_id(),"created":batch.now(),"mode":"followup","message":"为什么？"})
        accounts.put_record(self.uid,rid,original)
        self.action("correct",itemId=first["id"],text="10")
        self.step([self.result(status="correct")])
        before = accounts.get_record(self.uid,rid)
        self.assertTrue(before["batchSource"]["corrected"])
        evidence = self.photo()
        command = dict(itemId=first["id"],text="请看第一行手写数字。",**evidence)
        queued = self.action("recheck",**command)
        self.assertEqual(queued["progress"]["action"],"recheck")
        self.assertEqual(queued["items"][0]["status"],"wrong")
        self.assertEqual(self.action("recheck",**command)["status"],"queued")
        model = self.step([self.result(status="correct",inkPage=3,feedback="原作答正确。",studentAnswer="10",question="改写题目")])
        prompt,material,photos = model.call_args.args[:3]
        self.assertIn("独立解题",prompt)
        self.assertNotIn("feedback",material["item"])
        self.assertEqual((material["pageNumbers"],len(photos)),([1,3],2))
        report = batch.get(self.uid,self.bid)
        item = report["items"][0]
        self.assertEqual((report["wrongCount"],report["items"][1]),(0,other))
        self.assertEqual((item["recordId"],item["question"],item["status"]), (rid,first["question"],"correct"))
        self.assertEqual(item["corrections"][0]["text"],"10")
        self.assertEqual(item["rechecks"][0]["pictureId"],evidence["pictureId"])
        self.assertEqual(item["rechecks"][0]["previous"]["feedback"],first["feedback"])
        saved = accounts.get_record(self.uid,rid)
        self.assertTrue(saved["batchSource"]["excluded"])
        self.assertEqual([saved["batchSource"][k] for k in ("currentStatus","currentAnswer","currentFeedback")],
                         ["correct","10","原作答正确。"])
        self.assertFalse(saved["known"])
        self.assertEqual((saved["events"],saved["imageIds"]),(before["events"],before["imageIds"]))
        self.assertEqual(accounts.list_trash(self.uid),[])
        self.assertEqual(self.action("recheck",**command)["actionState"],"already_updated")
        self.action("recheck",itemId=first["id"],text="重看原式。")
        again = self.step([self.result()])
        self.assertEqual(again.call_args.args[1]["pageNumbers"],[1,3])
        self.assertEqual(again.call_args.args[1]["supplementalPages"],[{"page":3,"role":"priorRecheck"}])
        self.assertEqual(accounts.get_record(self.uid,rid)["batchSource"]["currentStatus"],"wrong")
        self.assertFalse(accounts.get_record(self.uid,rid)["batchSource"].get("excluded"))
        self.assertEqual(len(accounts.list_records(self.uid)),1)
        self.assertEqual(len(batch.get(self.uid,self.bid)["items"][0]["rechecks"]),2)

    def test_recheck_limits_evidence_to_confirmation_last_photo_and_current(self):
        self.create(self.pages[:1])
        self.step([self.result(status="uncertain",sourcePages=[1])])
        item_id = batch.get(self.uid,self.bid)["items"][0]["id"]
        for index,action in enumerate(("confirm","correct","recheck","recheck")):
            self.action(action,itemId=item_id,**self.photo())
            result = self.result(status="suggestion" if index==3 else "wrong",inkPage=4 if index==3 else 1)
            model = self.step([result])
        material = model.call_args.args[1]
        self.assertEqual(material["pageNumbers"],[1,2,3,4])
        self.assertEqual([p["role"] for p in material["supplementalPages"]],["confirmation","priorRecheck","current"])
        self.assertEqual(len(model.call_args.args[2]),4)
        item = batch.get(self.uid,self.bid)["items"][0]
        self.assertEqual(item["inkPage"],1)
        self.assertEqual(accounts.get_record(self.uid,item["recordId"])["batchSource"]["currentStatus"],"suggestion")

    def test_recheck_all_verdicts_and_never_revive_deleted_record(self):
        self.create(self.pages[:1])
        self.step([self.result("1","correct",question="",sourcePages=[1]), self.result("2","suggestion"),
                   self.result("3","uncertain")])
        rows = batch.get(self.uid,self.bid)["items"]
        for row in rows:
            self.action("recheck",itemId=row["id"])
            self.step([self.result(row["number"],"wrong",sourcePages=[1])])
        report = batch.get(self.uid,self.bid)
        self.assertEqual(report["wrongCount"],3)
        first = report["items"][0]
        self.assertEqual(first["question"],"求周长。")
        rid = first["recordId"]
        self.action("recheck",itemId=first["id"],text="查看原图")
        self.step([self.result(status="uncertain",feedback="请补拍数字。")])
        ambiguous = batch.get(self.uid,self.bid)["items"][0]
        self.assertEqual((ambiguous["status"],ambiguous["rechecks"][-1]["status"]),("wrong","uncertain"))
        self.assertFalse(accounts.get_record(self.uid,rid)["batchSource"].get("excluded"))
        self.action("recheck",itemId=first["id"],**self.photo())
        accounts.delete_record(self.uid,rid)
        self.step([self.result(status="correct")])
        self.assertTrue(batch.get(self.uid,self.bid)["items"][0]["recordRemoved"])
        self.assertEqual(len(accounts.list_records(self.uid)),2)
        self.assertEqual([row["id"] for row in accounts.list_trash(self.uid)],[rid])
        accounts.restore_record(self.uid,rid)
        self.assertTrue(accounts.get_record(self.uid,rid)["batchSource"]["excluded"])
        self.assertNotIn("recordRemoved",batch.get(self.uid,self.bid)["items"][0])

    def test_recheck_invalid_target_and_non_owner_proof_do_not_change_original(self):
        self.create(self.pages[:1])
        self.step([self.result(),self.result("2","correct")])
        original = batch.get(self.uid,self.bid)["items"]
        foreign = batch.new_id()
        accounts.put_picture(self.other,foreign,b"\xff\xd8\xff\xd9")
        with self.assertRaises(TutorError):
            self.action("recheck",itemId=original[0]["id"],pictureId=foreign)
        self.action("recheck",itemId=original[0]["id"])
        self.step([self.result("2","correct")])
        pending = batch.get(self.uid,self.bid)
        self.assertEqual((pending["status"],pending["items"]),("queued",original))
        self.assertFalse(accounts.get_record(self.uid,original[0]["recordId"])["batchSource"].get("excluded"))

    def test_wrong_model_target_keeps_result_pending(self):
        self.create(self.pages[:1])
        self.step([self.result(status="uncertain")])
        uncertain = batch.get(self.uid,self.bid)["items"][0]
        self.action("confirm",itemId=uncertain["id"],text="我写的 8。")
        self.step([self.result(number="99")])
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")
        self.assertEqual(accounts.list_records(self.uid),[])

    @staticmethod
    def grouped_reply(owned, rows):
        checks = [{"page": page, "numbers": [r["number"] for r in rows if r["page"] == page]}
                  for page in owned]
        return json.dumps({"title": "合成测验", "items": rows, "pageChecks": checks})

    def test_ordered_eight_page_replay_reuses_only_verifiable_evidence(self):
        def submit(change=False):
            self.bid = batch.new_id()
            pages = []
            for p in range(8):
                pid = batch.new_id()
                jpeg = bytes([255,216,255,p]) + bytes(499995) + bytes([int(change and p==7)])
                accounts.put_picture(self.uid,pid,jpeg)
                pages.append({"pictureId":pid})
            self.create(pages)
        def grade(_,material,images,*args,**kwargs):
            rows = []
            for p in material["targetStartPages"]:
                ink = p+1 if p%2 else p-1
                self.assertIn(ink,material["pageNumbers"])
                rows.append(self.result(str(p),"wrong" if p==3 and wrong else "correct",p,sourcePages=[p],inkPage=ink))
            return self.grouped_reply(material["targetStartPages"],rows)
        for wrong,change,images in [(False,False,16),(True,False,8),(False,True,16)]:
            submit(change)
            with patch("tutor.model_output",side_effect=grade):
                batch._perform(*batch._claim()[0])
            result = batch.get(self.uid,self.bid)
            self.assertEqual((result["status"],len(result["items"]),result["wrongCount"]),("ready",8,int(wrong)))
            timing = result["reviewTiming"]
            self.assertEqual((timing["modelCalls"],timing["imageCount"],timing["imageBytes"]),(2,images,images*500000))

    def test_skip_requires_review_against_the_original(self):
        for numbers,completed in [(["1","3"],"2"),(["５（１）","5(3)"],"5(2)"),
                                  (["1(1)","3(1)"],"2"),(["1","3(1)","4"],"2(1)")]:
            sheet = {"page":1,"numbers":numbers}
            keys = {batch._item_key({"page":1,"number":n}) for n in numbers}
            self.assertFalse(batch._checks_match([sheet],[1],keys))
            self.assertTrue(batch._checks_match([sheet],[1],keys,{"page":1,"number":completed}))
            self.assertTrue(batch._checks_match([{**sheet,"jumpVerified":True}],[1],keys))
            self.assertFalse(batch._checks_match([{**sheet,"jumpVerified":True,"complete":False}],[1],keys))

    def test_mixed_question_numbers_keep_subquestion_gaps_and_resume_repair(self):
        self.assertFalse(batch._number_gap(["1","2. （1）","2 (2)","3"]))
        self.assertTrue(batch._number_gap(["1","2. （1）","2 (3)","3"]))
        labels = ["1","2","3(1)","３（２）","3(3)","4(1)","4(2)","5","6"]
        rows = [self.result(n,"correct") for n in labels]
        missing = rows[:3] + rows[4:]
        for count in (1,2):
            with self.subTest(pages=count), patch.object(batch,"now",return_value=100000) as clock:
                self.bid = batch.new_id()
                self.create([self.photo() for _ in range(count)])
                extra = [self.result("7","correct",2)] if count == 2 else []
                for attempt in range(3):
                    model = self.step(missing + extra)
                    call = next(c for c in model.call_args_list if 1 in c.args[1]["targetStartPages"])
                    self.assertEqual(batch.PAGE_REVIEW["retryInstructions"] in call.args[0], attempt > 0)
                    self.assertEqual(call.args[1]["allowExactCalculation"], attempt == 0)
                    self.assertEqual(call.args[1].get("previousCheck"),"存在未经确认的跳号" if attempt else None)
                    self.assertEqual("finalAudit" in call.args[1],attempt == 2)
                    clock.return_value += 60000
                failed = batch.get(self.uid,self.bid)
                self.assertEqual((failed["status"],failed["issue"]),("failed","verification"))
                self.assertNotIn("resumedAt",failed["progress"])
                resumed = self.action("retry")["progress"]
                self.assertEqual((resumed["startedAt"],resumed["resumedAt"]),(100000,280000))
                self.assertNotIn("stoppedAt",resumed)
                for attempt in range(3):
                    model = self.step(rows if attempt == 2 else missing)
                    self.assertEqual(model.call_count,1)
                    self.assertIn(batch.PAGE_REVIEW["retryInstructions"],model.call_args.args[0])
                    self.assertFalse(model.call_args.args[1]["allowExactCalculation"])
                    self.assertEqual(model.call_args.args[1]["previousCheck"],"存在未经确认的跳号")
                    self.assertEqual("finalAudit" in model.call_args.args[1],attempt == 2)
                    clock.return_value += 60000
                complete = batch.get(self.uid,self.bid)
                self.assertEqual(complete["status"],"ready")
                self.assertEqual([r["number"] for r in complete["items"]],labels + (["7"] if extra else []))
                timing = complete["reviewTiming"]
                self.assertEqual((timing["startedAt"],timing["resumedAt"]),(100000,280000))

    def test_parallel_pages_publish_together_and_retry_only_failed_group(self):
        self.create(self.pages[:4])
        barrier = threading.Barrier(2)
        calls, keys = [], []
        original = "  求 "+r"\(\frac{2}{4}\)"+" 所表示的面积。"
        def grade(instructions, material, images, *_, **options):
            self.assertEqual((material["action"], options["reasoning"]), ("review", "xhigh"))
            self.assertEqual(material["pageNumbers"], [1,2,3,4])
            self.assertEqual(len(images), 4)
            owned = tuple(material["targetStartPages"])
            calls.append(owned)
            if calls.count(owned) == 1:
                barrier.wait(timeout=5)
            if owned == (1,3):
                keys.append(tutor.MODEL_EVENT.get())
                if len(keys) == 1:
                    raise TimeoutError()
                rows = [self.result("1","wrong",1,question=original,sourcePages=[1,2],inkPage=4)]
            else:
                self.assertEqual(owned, (2,4))
                rows = [self.result(n,"correct",2,sourcePages=[2],inkPage=3) for n in ("2(1)","2(2)")]
            return self.grouped_reply(owned, rows)
        with patch("tutor.model_output",side_effect=grade),patch.object(batch,"now",return_value=100000) as clock:
            batch._perform(*batch._claim()[0])
            pending = batch.get(self.uid,self.bid)
            self.assertEqual((pending["status"], pending["progress"]["reviewedCount"], pending["items"]), ("queued",2,[]))
            self.assertEqual(accounts.list_records(self.uid),[])
            clock.return_value += 5000
            batch._perform(*batch._claim()[0])
        self.assertCountEqual(calls, [(1,3),(1,3),(2,4)])
        self.assertEqual(keys[0],keys[1])
        rows = batch.get(self.uid,self.bid)["items"]
        self.assertEqual([x["number"] for x in rows],["1","2(1)","2(2)"])
        wrong = accounts.get_record(self.uid,rows[0]["recordId"])
        self.assertEqual(wrong["question"],original)
        self.assertEqual(wrong["imageIds"],[self.pages[i]["pictureId"] for i in (0,1,3)])

    def test_each_original_page_belongs_to_one_group_and_is_visible_in_both(self):
        for count in range(2,13):
            groups = batch._parallel_groups(count)
            all_pages = list(range(1,count+1))
            self.assertEqual(len(groups),2)
            self.assertEqual(sorted(p for g in groups for p in g["targetStartPages"]), all_pages)
            self.assertTrue(all(g["pages"] == all_pages for g in groups))

    def test_compact_homework_falls_back_without_losing_cross_page_evidence(self):
        pages = self.pages[:3]
        batch.create(self.uid,self.bid,{"kind":"homework","pages":pages})
        # Resume an already accepted v3 single-call assignment.
        with accounts.database() as db:
            db.execute("UPDATE study_batches SET body=json_set(body,'$._job.planVersion',3) WHERE id=?", (self.bid,))
        calls = []
        def grade(_, material, images, *args, **kwargs):
            calls.append((material["targetStartPages"],material["allowExactCalculation"]))
            self.assertEqual(material["pageNumbers"],[1,2,3])
            self.assertEqual(len(images),3)
            owned = material["targetStartPages"]
            if len(owned)==3:
                return self.grouped_reply([1,2],[])
            items = [self.result("1","wrong",1,sourcePages=[1,2],inkPage=3)] if 1 in owned else []
            return self.grouped_reply(owned,items)
        with patch("tutor.model_output",side_effect=grade),patch.object(batch,"now",return_value=100000) as clock:
            batch._perform(*batch._claim()[0])
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")
            self.assertEqual(batch.get(self.uid,self.bid)["progress"]["verifiedItems"],[])
            clock.return_value += 5000
            batch._perform(*batch._claim()[0])
        self.assertCountEqual(calls,[([1,2,3],True),([1,3],False),([2],False)])
        b=batch.get(self.uid,self.bid)
        self.assertEqual((b["items"][0]["inkPage"],b["reviewTiming"]["imageCount"]),(3,9))

    def test_confirmed_group_preview_survives_sibling_retry_and_restart(self):
        batch.create(self.uid,self.bid,{"kind":"homework","pages":self.pages})
        with accounts.database() as db:
            db.execute("UPDATE study_batches SET body=json_set(body,'$._job.planVersion',3) WHERE id=?", (self.bid,))
        first = self.result("1","wrong",1,sourcePages=[1,5],inkPage=5)
        second = self.result("2","correct",2,sourcePages=[2],inkPage=2)
        def split(_, material, images, *args, **kwargs):
            if 1 in material["targetPages"]:
                return self.grouped_reply(material["targetPages"],[first])
            kwargs["on_delta"](json.dumps({"items":[second]}))
            raise TimeoutError()
        with patch("tutor.model_output",side_effect=split),patch.object(batch,"now",return_value=100000) as clock:
            batch._perform(*batch._claim()[0])
            b=batch.get(self.uid,self.bid)
            self.assertEqual((b["status"],b["items"]),("queued",[]))
            self.assertEqual(b["progress"]["verifiedItems"],[{"page":1,"number":"1","status":"wrong"}])
            self.assertEqual(accounts.list_records(self.uid),[])
            clock.return_value += 6000
            with patch("tutor.model_output",return_value=self.grouped_reply([2,4],[second])):
                batch._perform(*batch._claim()[0])
        self.assertEqual(len(accounts.list_records(self.uid)),1)
        self.assertEqual(batch.get(self.uid,self.bid)["reviewTiming"]["modelCalls"],3)

    def test_indexed_homework_keeps_the_first_verdict_and_recovers_missing_evidence(self):
        caps = patch.dict(batch.PAGE_REVIEW,compactMaxBytes=0)
        caps.start()
        self.addCleanup(caps.stop)
        batch.create(self.uid,self.bid,{"kind":"homework","pages":self.pages[:3]})
        seed = self.result("1","wrong",1,sourcePages=[1],inkPage=1)
        other = self.result("2","correct",2,sourcePages=[2,3],inkPage=3)
        new = self.result("3","correct",2,sourcePages=[2],inkPage=2)
        plan = [{"page":p,"numbers":numbers,"contextPages":[p]}
                for p,numbers in enumerate([["1"],["2"],[]],1)]
        called = []
        def reply(_, material, photos, schema, **options):
            if material.get("reviewPhase")=="firstItem":
                called.append("first")
                payload = {"title":"作业","items":[seed],"pagePlan":plan}
                options["on_delta"](json.dumps(payload))
                early = batch.get(self.uid,self.bid)
                self.assertEqual(early["progress"]["verifiedItems"],[batch._progress_item(seed)])
                self.assertEqual(early["items"],[])
                self.assertEqual(accounts.list_records(self.uid),[])
                return json.dumps(payload)
            pages = material["targetStartPages"]
            if 1 in pages:
                self.assertEqual(material["completedItem"],{"page":1,"number":"1"})
            rows = [other,new] if 2 in pages else []
            if 2 in pages:
                called.append(tuple(material["pageNumbers"]))
            return self.grouped_reply(pages,rows)
        with patch("tutor.model_output",side_effect=reply),patch.object(batch,"now",return_value=200000) as clock:
            batch._perform(*batch._claim()[0])
            state = batch.get(self.uid,self.bid)
            self.assertEqual(state["status"],"queued")
            self.assertEqual(state["progress"]["verifiedItems"],[batch._progress_item(seed)])
            self.assertEqual(accounts.list_records(self.uid),[])
            clock.return_value += 6000
            batch._perform(*batch._claim()[0])
        final = batch.get(self.uid,self.bid)
        self.assertEqual(called.count("first"),1)
        self.assertEqual(called[-1],(1,2,3))
        self.assertEqual(final["status"],"ready")
        self.assertEqual([r["number"] for r in final["items"]],["1","2","3"])
        self.assertEqual(len(accounts.list_records(self.uid)),1)

    def test_index_requires_every_page_and_seed_but_accepts_unknown_evidence(self):
        rows = [{"page":1,"numbers":["1"],"contextPages":[1,2]},
                {"page":2,"numbers":["2"],"contextPages":[]}]
        seed = self.result("1",sourcePages=[1,2],inkPage=2)
        self.assertEqual(batch._page_index(rows,2,seed)[2][1],set())
        for invalid in (rows[:1], [rows[0],rows[0]],
                        [{**rows[0],"numbers":["1","１"]},rows[1]],
                        [{**rows[0],"contextPages":[1]},rows[1]]):
            self.assertEqual(batch._page_index(invalid,2,seed),{})

    def test_old_two_page_job_recovers_its_original_plan(self):
        batch.create(self.uid,self.bid,{"kind":"homework","pages":self.pages[:2]})
        with accounts.database() as db:
            db.execute("UPDATE study_batches SET body=json_set(body,'$._job.planVersion',2) WHERE uid=? AND id=?",(self.uid,self.bid))
        model=self.step([self.result("1","correct",1,sourcePages=[1],inkPage=1)])
        self.assertEqual(model.call_count,2)
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"ready")

    def test_single_call_coverage_and_weighted_append(self):
        for count in range(2,5):
            groups=batch._parallel_groups(count,homework=True)
            self.assertEqual(len(groups),1)
            self.assertEqual(groups[0]["targetStartPages"],list(range(1,count+1)))
        groups=batch._parallel_groups(5,homework=True,counts=[12,1,1,1,1])
        self.assertEqual([g["targetStartPages"] for g in groups],[[1],[2,3,4,5]])
        self.assertTrue(all(g["pages"]==[1,2,3,4,5] for g in groups))

    def test_queue_is_per_student_and_other_student_gets_next_turn(self):
        other_page=batch.new_id()
        accounts.put_picture(self.other,other_page,b"\xff\xd8\xff\xd9")
        with patch.object(batch,"now",return_value=5000) as clock:
            first=batch.create(self.uid,self.bid,{"kind":"homework","pages":self.pages[:1]})
            self.assertEqual(first["progress"]["queuePosition"],1)
            clock.return_value+=1
            second=batch.create(self.uid,batch.new_id(),{"kind":"homework","pages":self.pages[:1]})
            self.assertEqual(second["progress"]["queuePosition"],2)
            self.step([self.result()])
            clock.return_value+=1
            third=batch.create(self.other,batch.new_id(),{"kind":"homework","pages":[{"pictureId":other_page}]})
            self.assertEqual(third["progress"]["queuePosition"],1)
            self.assertEqual(batch._claim()[0][0],self.other)

    def test_unqualified_forbidden_retries_once_but_permanent_forbidden_never(self):
        exc=TutorError(503,"访问失败",model_category="access",provider_wait=11)
        exc.provider_status=403
        for retry_after in (3,None):
            job={"attempts":1};exc.retry_after=retry_after
            self.assertEqual(batch._retry_delay(job,exc)[0],11000 if retry_after is not None else None)
            self.assertIsNone(batch._retry_delay(job,exc)[0])

    def test_exact_calculation_is_only_allowed_on_first_review_format(self):
        self.create(self.pages[:1])
        initial=self.result("1","calculate",question="1. 计算：0.4+0.2",studentAnswer="0.60",feedback="")
        model=self.step([initial])
        self.assertTrue(model.call_args.args[1]["allowExactCalculation"])
        self.assertEqual(model.call_count,1)
        result=batch.get(self.uid,self.bid)["items"][0]
        self.assertEqual((result["question"],result["studentAnswer"],result["status"]),("计算：0.4+0.2","0.60","correct"))
        self.bid=batch.new_id()
        self.create(self.pages[:1])
        invalid={**initial,"question":"分析这篇文章","studentAnswer":"叙事"}
        with patch.object(batch,"now",return_value=100000) as stamp:
            self.step([invalid])
            stamp.return_value+=5000
            second=self.step([initial])
            self.assertFalse(second.call_args.args[1]["allowExactCalculation"])
            self.assertEqual(second.call_args.args[1]["previousCheck"],"精确验算无法完成")
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")

    def test_each_owned_page_is_checked_and_unreported_questions_require_group_retry(self):
        self.create(self.pages[:2])
        calls = []
        def grade(_, material, images, *args, **kwargs):
            owned = material["targetStartPages"]
            calls.append(owned[0])
            rows = [self.result("1","wrong",1,sourcePages=[1],inkPage=2)] if owned == [1] else []
            reply = json.loads(self.grouped_reply(owned, rows))
            if owned == [1] and calls.count(1) == 1:
                reply["pageChecks"][0]["numbers"].append("2")
            elif owned == [1]:
                self.assertEqual(material["previousCheck"],"清单与结果题号不符")
            return json.dumps(reply)
        with patch("tutor.model_output",side_effect=grade),patch.object(batch,"now",return_value=100000) as clock:
            batch._perform(*batch._claim()[0])
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")
            self.assertEqual(accounts.list_records(self.uid),[])
            clock.return_value += 5000
            batch._perform(*batch._claim()[0])
        self.assertCountEqual(calls,[1,1,2])
        self.assertEqual(batch.get(self.uid,self.bid)["status"],"ready")
        self.assertEqual(len(accounts.list_records(self.uid)),1)

    def test_targeted_evidence_uses_absolute_pages_and_rechecks_all_on_invalid_result(self):
        self.create()
        self.use_legacy_cursor()
        self.step([self.result("2","uncertain",2,sourcePages=[2,4],inkPage=5)])
        self.step([])
        item=batch.get(self.uid,self.bid)["items"][0]
        self.action("confirm",itemId=item["id"],pictureId=self.photo()["pictureId"])
        with patch.object(batch,"now",return_value=100000) as stamp:
            first=self.step([self.result("2","wrong",2,sourcePages=[2,3],inkPage=3)])
            self.assertEqual(first.call_args.args[1]["pageNumbers"],[2,4,5,6])
            self.assertEqual(len(first.call_args.args[2]),4)
            self.assertFalse(first.call_args.args[1]["allowExactCalculation"])
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")
            stamp.return_value+=5000
            second=self.step([self.result("2","wrong",2,sourcePages=[2,4],inkPage=6)])
            self.assertEqual(second.call_args.args[1]["pageNumbers"],[1,2,3,4,5,6])
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"ready")

    def test_correct_source_only_becomes_a_full_original_before_publication_as_wrong(self):
        self.create(self.pages[:1])
        self.step([self.result(status="correct",question="",sourcePages=[1])])
        item=batch.get(self.uid,self.bid)["items"][0]
        self.assertEqual((item["question"],item["transcriptionStatus"]),("","source_only"))
        self.action("append",pages=[self.pages[1]])
        with patch.object(batch,"now",return_value=100000) as stamp:
            self.step([self.result(status="wrong",question="",sourcePages=[1])])
            self.assertEqual(batch.get(self.uid,self.bid)["status"],"queued")
            self.assertEqual(accounts.list_records(self.uid),[])
            stamp.return_value+=5000
            self.step([self.result(status="wrong",question="求 2/8 的结果。",sourcePages=[1,2])])
        filled=batch.get(self.uid,self.bid)["items"][0]
        self.assertNotIn("transcriptionStatus",filled)
        record=accounts.get_record(self.uid,filled["recordId"])
        self.assertEqual((record["question"],record["batchSource"]["sourcePages"]),("求 2/8 的结果。",[1,2]))


class BatchRoutesTest(ServerRequests):
    def test_cookie_user_and_batch_ownership(self):
        def session(name):
            phrase = "synthetic notebook phrase"
            accounts._owner_change("add",name,phrase)
            login,result = self.request("POST","/api/login",data={"username":name,"password":phrase})
            cookie = SimpleCookie(login.getheader("Set-Cookie"))["huihui_open_session"].OutputString(attrs=[])
            return {"cookie":cookie,"user":json.loads(result)["userId"]}

        url = "/api/batches/" + batch.new_id()
        self.assertEqual(self.request("GET",url)[0].status,401)
        with patch.object(accounts,"ITERATIONS",100):
            owner,other = session("student-one"),session("student-two")
        pid = batch.new_id()
        accounts.put_picture(owner["user"],pid,b"\xff\xd8\xff\xd9")
        data={"kind":"homework","title":"作业","pages":[{"pictureId":pid}]}
        with patch.object(batch,"start"):
            created,response = self.request("PUT",url,data=data,**owner)
        self.assertEqual(created.status,200)
        self.assertEqual(json.loads(response)["batch"]["status"],"queued")
        self.assertEqual(self.request("GET",url,cookie=other["cookie"],user=owner["user"])[0].status,403)
        self.assertEqual(self.request("GET",url,**other)[0].status,404)
        self.assertEqual(json.loads(self.request("GET","/api/batches",**other)[1]),{"batches":[]})
        self.assertEqual(json.loads(self.request("GET","/api/batches",**owner)[1])["batches"][0]["title"],"作业")
