"""Only a verified selection in a saved explanation uses the shorter reasoning tier."""
from copy import deepcopy
import os
import tempfile
import unittest
from unittest.mock import patch
import uuid

import accounts
import jobs
from tutor import TutorError, checked_input


def new_id():
    return str(uuid.uuid4())


def answer(text):
    return {"answer": text, "steps": [], "tip": ""}


class StepReasoningTest(unittest.TestCase):
    def setUp(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        environment = patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=store.name)
        environment.start()
        self.addCleanup(environment.stop)
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", "learner", "synthetic notebook phrase")
            self.uid = accounts.authenticate("learner", "synthetic notebook phrase")[0]
        self.rid = new_id()
        self.quote = "**代入**后有 \\(x=4\\)。"
        reply = {"answer": "先移项。", "steps": [self.quote], "tip": "可以验算。"}
        self.source = {"id": new_id(), "mode": "solve", "reply": reply}
        self.item = {"id": self.rid, "question": "求 x。", "known": False, "created": 1, "events": [self.source]}
        self.save()
        self.kind("question")
        self.action = self.selection(self.source, self.quote, "原题：求 x。")
        self.request = checked_input({"mode": "followup", "question": self.item["question"],
                                     "history": [{"role": "assistant", "text": "先移项。\n" + self.quote + "\n可以验算。"}],
                                     "message": self.action["message"]})

    def kind(self, value):
        with accounts.database() as db:
            db.execute("UPDATE record_intents SET kind=?, due=NULL WHERE uid=? AND rid=? AND eid=''",
                       (value, self.uid, self.rid))

    def save(self):
        accounts.put_record(self.uid, self.rid, self.item)

    def selection(self, source, quote, context):
        return {"id": new_id(), "mode": "followup", "stepSource": {"eventId": source["id"], "quote": quote},
                "message": f"请用更直白的话解释下面这一步。需要时可以举个例子。\n这一步：{quote}\n{context}"}

    def append(self, turn):
        self.item["events"].append(turn)
        self.save()

    def test_selection_retries_and_streams_at_high_once_per_success(self):
        self.append(self.action)
        key = self.uid, self.rid, self.action["id"]
        response = answer("把该值代回原式。")
        with patch("jobs.reply", side_effect=[TutorError(503, "暂时繁忙"), response]) as provider:
            with self.assertRaises(TutorError):
                jobs.solve_saved(*key, self.request)
            self.assertEqual(provider.call_args.kwargs, {"reasoning": "high"})
            self.assertEqual(jobs.saved_status(*key)["state"], "failed")
            self.assertEqual(jobs.solve_saved(*key, self.request, progress=True), response)
            self.assertEqual(provider.call_args.kwargs["reasoning"], "high")
            self.assertTrue(callable(provider.call_args.kwargs["on_delta"]))
            self.assertEqual(jobs.solve_saved(*key, self.request), response)
            self.assertEqual(provider.call_count, 2)
        self.assertEqual(jobs.saved_status(*key), {"state": "done", "reply": response})

    def test_full_request_must_match_saved_source(self):
        self.append(self.action)
        item, turn = jobs._saved_event(self.uid, self.rid, self.action["id"])
        for changes in ({"mode": "grade"}, {"message": "请另出题"}, {"question": "不同的题"},
                        {"history": []}, {"images": [b"extra"]}):
            with self.subTest(changes=changes):
                self.assertFalse(jobs._is_step_explanation(self.uid, item, turn, {**self.request, **changes}))
        for mode in ("solve", "grade", "practice"):
            self.assertFalse(jobs._is_step_explanation(self.uid, item, {**turn, "mode": mode}, self.request))
        for marker in ({"eventId": new_id(), "quote": self.quote}, {"eventId": turn["id"], "quote": self.quote},
                       {"eventId": self.source["id"], "quote": "另一个要求"}, []):
            self.assertFalse(jobs._is_step_explanation(self.uid, item, {**turn, "stepSource": marker}, self.request))
        reverse = {**item, "events": [turn, self.source]}
        self.assertFalse(jobs._is_step_explanation(self.uid, reverse, turn, self.request))
        self.assertFalse(jobs._is_step_explanation("another-user", item, turn, self.request))
        for kind in ("chat", "pending"):
            self.kind(kind)
            self.assertFalse(jobs._is_step_explanation(self.uid, item, turn, self.request))

    def test_stale_clients_cannot_add_or_change_origin(self):
        freeform = deepcopy(self.action)
        del freeform["stepSource"]
        freeform["label"] = "请讲讲这一步：" + self.quote
        self.append(freeform)
        # Even the exact generated wording and a client-supplied model hint remain ordinary input.
        submitted = checked_input({**self.request, "reasoning": "high", "stepSource": self.action["stepSource"]})
        self.assertNotIn("reasoning", submitted)
        freeform["stepSource"] = self.action["stepSource"]
        self.save()
        with patch("jobs.reply", return_value=answer("作答")) as provider:
            jobs.solve_saved(self.uid, self.rid, freeform["id"], submitted)
            provider.assert_called_once_with(submitted)
        self.assertNotIn("stepSource", accounts.get_record(self.uid, self.rid)["events"][-1])
        self.action["id"] = new_id()
        self.append(self.action)
        marker = deepcopy(self.action.pop("stepSource"))
        self.save()
        self.action["stepSource"] = {"eventId": new_id(), "quote": "不同选段"}
        self.save()
        self.assertEqual(accounts.get_record(self.uid, self.rid)["events"][-1]["stepSource"], marker)

    def test_source_must_already_be_saved_and_complete(self):
        # New records and newly supplied replies in the same PUT have no prior saved source.
        self.rid = self.item["id"] = new_id()
        self.append(self.action)
        self.assertNotIn("stepSource", accounts.get_record(self.uid, self.rid)["events"][-1])
        for state in ({}, {"error": "未完成"}, {"reply": answer("步骤"), "error": "未完成"}):
            source = {"id": new_id(), "mode": "followup", **state}
            self.append(source)
            source["reply"] = answer("步骤")
            turn = self.selection(source, "步骤", "原题：求 x。")
            self.append(turn)
            self.assertNotIn("stepSource", accounts.get_record(self.uid, self.rid)["events"][-1])

    def test_feedback_selection_belongs_to_its_original_practice(self):
        practice = {"id": new_id(), "mode": "practice", "reply": answer("同类题甲。")}
        grade = {"id": new_id(), "mode": "grade", "message": "四", "practiceId": practice["id"],
                 "reply": answer("验算右边。")}
        self.append(practice)
        self.append(grade)
        turn = self.selection(grade, "验算右边。", "同类练习：同类题甲。")
        turn["relatedPractice"] = practice["id"]
        self.append(turn)
        item, event = jobs._saved_event(self.uid, self.rid, turn["id"])
        history = [*self.request["history"], {"role": "assistant", "text": "同类练习：同类题甲。"},
                   {"role": "user", "text": "四"}, {"role": "assistant", "text": "验算右边。"}]
        request = {**self.request, "message": turn["message"], "history": history}
        self.assertTrue(jobs._is_step_explanation(self.uid, item, event, request))
        self.assertFalse(jobs._is_step_explanation(self.uid, item, {**event, "relatedPractice": new_id()}, request))

class FollowupPictureTest(unittest.TestCase):
    def test_order_scope_storage_and_stale_writes(self):
        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=path), patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", "learner", "synthetic notebook phrase")
            uid = accounts.authenticate("learner", "synthetic notebook phrase")[0]
            ids = [new_id() for _ in range(4)]
            photos = [b"\xff\xd8\xff" + bytes([n]) + b"\xff\xd9" for n in range(4)]
            for pid, photo in zip(ids, photos):
                accounts.put_picture(uid, pid, photo)
            original = {"id": new_id(), "mode":"solve", "reply":answer("原题解答")}
            item = {"id":new_id(), "question":"原题", "known":False, "created":1, "imageIds":ids[:1], "events":[original]}
            rid = item["id"]
            accounts.put_record(uid, rid, item)
            with accounts.database() as db:
                db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''", (uid,rid))
            def send(fields, expected, root=True):
                live = accounts.get_record(uid, rid)
                turn = {"id":new_id(), "mode":"followup", "message":"请看看我的解法", **fields}
                live["events"].append(turn)
                accounts.put_record(uid,rid,live)
                if fields.get("imageIds"):
                    del live["events"][-1]["imageIds"]
                    accounts.put_record(uid,rid,live)
                request = {"mode":"followup", "message":turn["message"], "question":"原题", "history":[], "images":photos[:1]} if root else {"mode":"followup"}
                with patch("jobs.reply", return_value=answer("已结合草稿")) as model:
                    jobs.solve_saved(uid, rid, turn["id"], request)
                    data = model.call_args.args[0]
                    self.assertEqual(data["images"], expected)
                    self.assertIn("图片顺序", data)
                return turn["id"]
            first = send({"imageIds":ids[1:3]}, photos[:3])
            send({}, photos[:3])
            live = accounts.get_record(uid,rid)
            exercise = {"id":new_id(),"mode":"practice","reply":answer("另一道题")}
            live["events"].append(exercise)
            accounts.put_record(uid,rid,live)
            send({"relatedPractice":exercise["id"],"imageIds":ids[3:]}, photos[3:], False)
            send({}, photos[:3])
            live = accounts.get_record(uid,rid)
            self.assertEqual(live["imageIds"], ids[:1])
            self.assertEqual(next(e for e in live["events"] if e["id"] == first)["imageIds"], ids[1:3])
            live["events"].append({"id":new_id(),"mode":"followup","message":"无效附件","imageIds":[new_id()]})
            with self.assertRaises(ValueError): accounts.put_record(uid,rid,live)
            accounts.delete_record(uid,rid)
            accounts.restore_record(uid,rid)
            self.assertEqual([accounts.get_picture(uid,pid) for pid in ids], photos)
