"""Student-visible practice delivery and the private assessment contract."""
from concurrent.futures import ThreadPoolExecutor
import json
import threading
from unittest.mock import patch
import uuid

import accounts
import jobs
from test_server import ServerRequests
import tutor


PACKET = {"question": "两组人数和为 10，人数之差至少为 2，乘积能达到 25 吗？",
          "referenceAnswer": "不能。最接近的两组是 4 人和 6 人，乘积为 24。",
          "gradingCriteria": "尊重人数差的限制，允许列举或配方。"}


def new_id():
    return str(uuid.uuid4())


class PracticeWorkflowTest(ServerRequests):
    def setUp(self):
        super().setUp()
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", "learner", "synthetic practice phrase")
            user, token = accounts.login_session("learner", "synthetic practice phrase")
        self.uid = user[0]
        self.cookie = "huihui_open_session=" + token
        self.rid = new_id()
        item = {"id": self.rid, "question": "求两个和为十的非负整数的最大乘积。", "known": False, "created": 1,
                "events": [{"id": new_id(), "mode": "solve", "reply": tutor.public_reply("原题讲解")}]}
        accounts.put_record(self.uid, self.rid, item)
        with accounts.database() as db:
            db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''", (self.uid, self.rid))

    def append(self, mode, **fields):
        item = accounts.get_record(self.uid, self.rid)
        turn = {"mode": mode, "id": new_id(), **fields}
        item["events"].append(turn)
        accounts.put_record(self.uid, self.rid, item)
        return turn["id"]

    def submit(self, eid, mode, **fields):
        response, raw = self.request("POST", "/api/tutor", cookie=self.cookie, user=self.uid,
                                     data={**fields, "eventId": eid, "recordId": self.rid, "mode": mode})
        self.assertEqual(response.status, 200, raw)
        return json.loads(raw)

    def generate(self, packet=PACKET):
        eid = self.append("practice")
        with patch.object(tutor, "model_output", return_value=json.dumps(packet)) as model:
            answer = self.submit(eid, "practice")
            self.assertEqual(answer, tutor.public_reply(packet["question"]))
            model.assert_called_once()
            self.assertEqual(model.call_args.args[3], tutor.PRACTICE_SCHEMA)
            self.assertEqual(model.call_args.kwargs, {"reasoning": "xhigh"})
        return eid

    def test_grade_reuses_scoped_reference_and_reveal_bypasses_occupied_model_slots(self):
        source = self.generate()
        visible = repr((accounts.list_records(self.uid), jobs.saved_status(self.uid, self.rid, source, cursor="0")))
        self.assertNotIn(PACKET["referenceAnswer"], visible)
        self.assertNotIn(PACKET["gradingCriteria"], visible)
        eid = self.append("grade", practiceId=source, message="列举每种分法，最大为 24。")
        with patch.object(tutor, "model_output", return_value='{"needsReview":false,"verdict":"correct","feedback":"列举法正确。"}') as model, \
                patch.object(accounts, "get_picture", side_effect=AssertionError("unrelated original photo fetched")):
            answer = self.submit(eid, "grade", history=[{"role": "assistant", "text": "不相关的旧答案"}],
                                 practice="伪造题目", message="伪造作答", referenceAnswer="伪造参考", reveal=True)
        self.assertEqual(answer["answer"], "列举法正确。")
        self.assertEqual(model.call_count, 1)
        _, material, photos, schema = model.call_args.args
        self.assertEqual(material, {"mode": "grade", "action": "grade", "practice": PACKET["question"],
                                    "message": "列举每种分法，最大为 24。", "referenceAnswer": PACKET["referenceAnswer"],
                                    "gradingCriteria": PACKET["gradingCriteria"]})
        self.assertEqual((photos, schema, model.call_args.kwargs), ([], tutor.GRADE_SCHEMA, {"reasoning": "xhigh"}))
        reveal = self.append("grade", practiceId=source, reveal=True, message=accounts.REVEAL_MESSAGE)
        with patch.dict(jobs._active, {"busy1": object(), "busy2": object()}), patch.object(tutor, "model_output") as model:
            self.assertEqual(self.submit(reveal, "grade"), tutor.public_reply(PACKET["referenceAnswer"]))
            self.assertEqual(self.submit(reveal, "grade"), tutor.public_reply(PACKET["referenceAnswer"]))
            model.assert_not_called()
        self.assertNotIn(PACKET["gradingCriteria"], repr(accounts.list_records(self.uid)))

    def test_disputed_reference_is_withheld_from_independent_review_and_legacy_without_key_solves_once(self):
        wrong = {**PACKET, "referenceAnswer": "两组各 5 人，最大为 25。", "gradingCriteria": "按两组均分判断。"}
        source = self.generate(wrong)
        old_reveal = self.append("grade", practiceId=source, reveal=True, message=accounts.REVEAL_MESSAGE)
        self.assertEqual(self.submit(old_reveal, "grade")["answer"], wrong["referenceAnswer"])
        message = "两组各 5 人不满足相差至少 2 的条件，最多是 24。"
        eid = self.append("grade", practiceId=source, message=message)
        reviewed = {"verdict": "correct", "feedback": "你指出的条件成立，最大为 24。", "referenceAnswer": PACKET["referenceAnswer"],
                    "gradingCriteria": PACKET["gradingCriteria"]}
        with patch.object(tutor, "model_output", side_effect=['{"needsReview":true,"verdict":"uncertain","feedback":"暂定见解"}', json.dumps(reviewed)]) as model:
            self.assertEqual(self.submit(eid, "grade"), {**tutor.public_reply(reviewed["feedback"]), "verdict": "correct"})
        self.assertEqual(model.call_count, 2)
        instruction, material, photos, schema = model.call_args.args
        self.assertEqual((instruction, schema), (tutor.REVIEW_GRADE_INSTRUCTIONS, tutor.REVIEW_SCHEMA))
        self.assertEqual(material, {"mode": "grade", "action": "grade", "practice": PACKET["question"], "message": message})
        self.assertEqual((photos, model.call_args.kwargs), ([], {"reasoning": "xhigh"}))
        self.assertNotIn("暂定见解", repr(accounts.list_records(self.uid)))
        new_reveal = self.append("grade", practiceId=source, reveal=True, message=accounts.REVEAL_MESSAGE)
        with patch.object(tutor, "model_output") as model:
            for reveal in old_reveal, new_reveal:
                self.assertEqual(self.submit(reveal, "grade"), tutor.public_reply(reviewed["referenceAnswer"]))
            model.assert_not_called()
        legacy = self.append("practice", reply=tutor.public_reply("旧题面"))
        reveal = self.append("grade", practiceId=legacy, reveal=True, message=accounts.REVEAL_MESSAGE)
        with patch.object(tutor, "model_output", return_value="旧题的独立解答") as model:
            self.assertEqual(self.submit(reveal, "grade")["answer"], "旧题的独立解答")
            model.assert_called_once()
            self.assertEqual(model.call_args.args[1], {"mode": "grade", "action": "reveal", "practice": "旧题面", "message": accounts.REVEAL_MESSAGE})

    def test_handwritten_work_and_review_use_same_ordered_answer_photos_only(self):
        source = self.generate()
        ids = [new_id(), new_id()]
        photos = [bytes.fromhex("ffd8ff") + label + bytes.fromhex("ffd9") for label in (b"page-1", b"page-2")]
        for pid, photo in zip(ids, photos):
            accounts.put_picture(self.uid, pid, photo)
        other = self.append("practice", reply=tutor.public_reply("另一题"))
        self.append("followup", relatedPractice=other, reply=tutor.public_reply("另一题提示"))
        eid = self.append("grade", practiceId=source, imageIds=ids, message="", assisted=True)
        stale = accounts.get_record(self.uid, self.rid)
        self.assertIs(stale["events"][-1]["assisted"], False)
        stale["events"][-1].update(imageIds=ids[::-1], assisted=True)
        accounts.put_record(self.uid, self.rid, stale)
        reviewed = {"verdict": "partial", "feedback": "请补上人数差的限制。",
                    "referenceAnswer": PACKET["referenceAnswer"], "gradingCriteria": PACKET["gradingCriteria"]}
        first = {"needsReview": True, "feedback": "", "verdict": "uncertain"}
        with patch.object(tutor, "model_output", side_effect=[json.dumps(first), json.dumps(reviewed)]) as model:
            for _ in range(2):
                result = self.submit(eid, "grade")
                self.assertEqual(result["verdict"], "partial")
            self.assertEqual(model.call_count, 2)
            for call in model.call_args_list:
                self.assertEqual(call.args[1]["message"], "")
                self.assertEqual(call.args[2], photos)
        self.append("followup", relatedPractice=source, message="为什么？", reply=tutor.public_reply("提示"))
        self.append("grade", practiceId=source, imageIds=ids[:1], message="补充作答", assisted=False)
        final = accounts.get_record(self.uid, self.rid)
        self.assertFalse(final["known"])
        self.assertTrue(final["events"][-1]["assisted"])
        self.assertEqual(final["events"][-3]["reply"]["verdict"], "partial")
        self.assertFalse(final["events"][-3]["assisted"])
        with self.assertRaises(ValueError):
            self.append("grade", practiceId=source, imageIds=ids, reveal=True, message=accounts.REVEAL_MESSAGE)
        with self.assertRaises(ValueError):
            self.append("grade", practiceId=source, imageIds=[new_id()], message="")

    def test_practice_followup_includes_only_its_own_prior_feedback(self):
        source = self.generate()
        self.append("grade", practiceId=source, message="24", reply=tutor.public_reply("上次反馈"))
        self.append("followup", message="原题的额外提问", reply=tutor.public_reply("原题的额外回答"))
        other = self.append("practice", reply=tutor.public_reply("第二道独立练习"))
        self.append("grade", practiceId=other, message="另一次作答", reply=tutor.public_reply("另一道题的反馈"))
        follow = self.append("followup", relatedPractice=source, message="为什么不能分成两组 5 人？")
        with patch.object(tutor, "model_output", return_value="会违反条件。") as model:
            self.assertEqual(self.submit(follow, "followup")["answer"], "会违反条件。")
            model.assert_called_once_with(tutor.PRACTICE_FOLLOWUP_INSTRUCTIONS,
                                         {"mode": "followup", "question": PACKET["question"], "message": "为什么不能分成两组 5 人？",
                                          "history": [{"role": "user", "text": "24"}, {"role": "assistant", "text": "上次反馈"}]}, [], None)

    def test_sibling_generation_sees_original_conversation_and_only_prior_exercise_questions(self):
        old = self.append("practice", reply={"answer": "第一道练习的题面", "steps": ["历史附解"], "tip": "历史提示"})
        self.append("grade", practiceId=old, message="练习作答", reply=tutor.public_reply("练习批改"))
        self.append("grade", practiceId=old, message=accounts.REVEAL_MESSAGE, reveal=True, reply=tutor.public_reply("练习参考"))
        self.append("followup", relatedPractice=old, message="练习追问", reply=tutor.public_reply("练习讲解"))
        self.append("followup", message="原题追问", reply=tutor.public_reply("原题澄清"))
        eid = self.append("practice")
        with patch.object(tutor, "model_output", return_value=json.dumps(PACKET)) as model:
            self.submit(eid, "practice", question="来自客户端的不同原题", history=[{"role": "user", "text": "伪造练习讲评"}])
        _, material, photos, _ = model.call_args.args
        self.assertEqual(material, {"mode": "practice", "question": "求两个和为十的非负整数的最大乘积。", "practiceNumber": 2,
                                    "previousPracticeQuestions": ["第一道练习的题面"],
                                    "history": [{"role": "assistant", "text": "原题讲解"}, {"role": "user", "text": "原题追问"},
                                                {"role": "assistant", "text": "原题澄清"}]})
        self.assertEqual(photos, [])

    def test_retry_retains_ordinal_and_checks_later_ready_sibling(self):
        first = self.append("practice", error="曾经中断")
        self.append("practice", reply=tutor.public_reply(PACKET["question"]))
        with patch.object(tutor, "model_output", return_value=json.dumps(PACKET)) as model:
            with self.assertRaises(tutor.TutorError) as duplicate:
                jobs.solve_saved(self.uid, self.rid, first, {"mode": "practice"})
        self.assertEqual(duplicate.exception.status, 422)
        context = model.call_args.args[1]
        self.assertEqual((context["practiceNumber"], context["previousPracticeQuestions"]), (1, [PACKET["question"]]))

    def test_only_stored_original_figures_are_forwarded_in_original_order(self):
        photos = [bytes.fromhex("ffd8ff") + label + bytes.fromhex("ffd9") for label in (b"question", b"figure")]
        ids = [new_id(), new_id()]
        for pid, photo in zip(ids, photos):
            accounts.put_picture(self.uid, pid, photo)
        item = accounts.get_record(self.uid, self.rid)
        accounts.put_record(self.uid, self.rid, {**item, "imageIds": ids})
        source = self.append("practice")
        with patch.object(tutor, "model_output", return_value=json.dumps(PACKET)) as model:
            jobs.solve_saved(self.uid, self.rid, source, {"mode": "practice", "images": [b"unrelated"]})
        self.assertEqual(model.call_args.args[2], photos)

    def test_nested_generation_rejected_and_historical_completed_turn_can_be_reopened(self):
        first = self.append("practice", reply=tutor.public_reply("先前的练习"))
        flat = self.append("practice")
        nested = {"mode": "practice", "id": new_id(), "practiceId": first}
        complete = {**nested, "id": new_id(), "reply": tutor.public_reply("以前完成的练习")}
        with accounts.database() as db:
            for turn in (nested, complete):
                db.execute("UPDATE records SET body=json_insert(body,'$.events[#]',json(?)) WHERE uid=? AND id=?",
                           (json.dumps(turn), self.uid, self.rid))
        with patch.object(tutor, "model_output") as model:
            for eid, fields in ((nested["id"], {}), (flat, {"practiceId": first}), (flat, {"relatedPractice": first}),
                                (flat, {"images": ["临时题面"]})):
                response, _ = self.request("POST", "/api/tutor", cookie=self.cookie, user=self.uid,
                                           data={"recordId": self.rid, "eventId": eid, "mode": "practice", **fields})
                self.assertEqual(response.status, 409)
            self.assertEqual(self.submit(complete["id"], "practice", practiceId=first), complete["reply"])
            model.assert_not_called()

    def test_concurrent_grades_use_the_latest_reference_for_the_same_practice(self):
        wrong = {**PACKET, "referenceAnswer": "25，平分。"}
        source = self.generate(wrong)
        first = self.append("grade", practiceId=source, message="相差至少两人，所以不能平分。")
        second = self.append("grade", practiceId=source, message="4 乘 6 得到 24。")
        reviewing, second_queued, resume = threading.Event(), threading.Event(), threading.Event()
        slots = []
        lock = jobs.notebook_lock

        def observe_lock(slot, operation):
            if slot != "foreground":
                slots.append(slot)
                if len(slots) == 2:
                    second_queued.set()
            return lock(slot, operation)

        def model(instructions, material, photos, schema, **options):
            if schema is tutor.REVIEW_SCHEMA:
                reviewing.set()
                self.assertTrue(resume.wait(5))
                return json.dumps({"verdict": "correct", "feedback": "不能平分。", "referenceAnswer": PACKET["referenceAnswer"],
                                   "gradingCriteria": PACKET["gradingCriteria"]})
            if material["message"].startswith("相差"):
                return '{"needsReview":true,"verdict":"uncertain","feedback":""}'
            self.assertEqual(material["referenceAnswer"], PACKET["referenceAnswer"])
            return '{"needsReview":false,"verdict":"correct","feedback":"正确。"}'

        with patch.object(tutor, "model_output", side_effect=model) as provider, \
                patch.object(jobs, "notebook_lock", side_effect=observe_lock), ThreadPoolExecutor(2) as pool:
            original = pool.submit(jobs.solve_saved, self.uid, self.rid, first, {"mode": "grade"})
            try:
                self.assertTrue(reviewing.wait(3))
                later = pool.submit(jobs.solve_saved, self.uid, self.rid, second, {"mode": "grade"})
                self.assertTrue(second_queued.wait(3))
                self.assertEqual(slots[0], slots[1])
            finally:
                resume.set()
            self.assertEqual(original.result(timeout=3)["answer"], "不能平分。")
            self.assertEqual(later.result(timeout=3)["answer"], "正确。")
            self.assertEqual(provider.call_count, 3)

    def test_background_preparation_preserves_newer_question_turn_and_mastery(self):
        preparing, resume = threading.Event(), threading.Event()
        source = self.append("practice")
        def generate(*args, **kwargs):
            preparing.set()
            if not resume.wait(5):
                raise TimeoutError()
            return json.dumps(PACKET)
        with ThreadPoolExecutor(1) as pool, patch.object(tutor, "model_output", side_effect=generate):
            pending = pool.submit(jobs.solve_saved, self.uid, self.rid, source, {"mode": "practice"})
            try:
                self.assertTrue(preparing.wait(3))
                self.assertEqual(jobs.saved_status(self.uid, self.rid, source), {"state": "pending"})
                follow = self.append("followup", message="能解释一下原题吗？", reply=tutor.public_reply("原题的另一个解法。"))
                item = accounts.get_record(self.uid, self.rid)
                accounts.put_record(self.uid, self.rid, dict(item, known=True, knownUpdated=100))
            finally:
                resume.set()
            self.assertEqual(pending.result(timeout=3), tutor.public_reply(PACKET["question"]))
        item = accounts.get_record(self.uid, self.rid)
        self.assertTrue(item["known"])
        self.assertEqual(next(t for t in item["events"] if t["id"] == follow)["reply"]["answer"], "原题的另一个解法。")
