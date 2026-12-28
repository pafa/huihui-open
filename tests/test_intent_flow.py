"""Synthetic acceptance for admission, durable decisions, and questions arising during chat."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

import accounts
import classification
import jobs
from tutor import TutorError


def new_id():
    return str(uuid.uuid4())


def reply(text):
    return {"answer": text, "steps": [], "tip": ""}


def event(mode, message=None, answer=None):
    turn = {"id": new_id(), "created": 1000, "mode": mode}
    if message:
        turn["message"] = message
    if answer:
        turn["reply"] = reply(answer)
    return turn


class IntentFlowTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=directory.name)
        env.start()
        self.addCleanup(env.stop)
        rounds = patch.object(accounts, "ITERATIONS", 1)
        rounds.start()
        self.addCleanup(rounds.stop)
        self.uid = self.new_user("student")

    @staticmethod
    def new_user(name):
        password = "isolated acceptance phrase"
        accounts._owner_change("add", name, password)
        return accounts.authenticate(name, password)[0]

    def make(self, text, events=None, **fields):
        item = {"id":new_id(), "question":text, "created":50, "known":False, "events":events or [], **fields}
        accounts.put_record(self.uid, item["id"], item)
        return item

    def items(self, uid=None):
        return {item["id"]:item for item in accounts.list_records(uid or self.uid)}

    def decide(self, kind):
        with patch.object(classification.intent, "decide_kind", return_value=kind) as model:
            self.assertTrue(classification.process_intent_next())
            model.assert_called_once()
            return model.call_args

    def test_fast_admission_parallel_to_slow_tutor_and_course_labels_wait(self):
        started, release = threading.Event(), threading.Event()
        solve = event("solve")
        q = self.make("判断这个方程的解。", [solve], notebookKind="chat")
        initial = self.items()[q["id"]]
        self.assertEqual((initial["notebookKind"],initial["intentPending"]), ("pending",True))
        self.assertNotIn("confirmableTurns", initial)
        with patch.object(classification, "classify") as labels:
            self.assertFalse(classification.process_next())
            labels.assert_not_called()
        def slow_tutor(*args):
            started.set()
            self.assertTrue(release.wait(4))
            return reply("已解答。")
        with patch.object(jobs, "reply", side_effect=slow_tutor), ThreadPoolExecutor(1) as pool:
            request = pool.submit(jobs.solve_saved, self.uid, q["id"], solve["id"], {"mode":"solve"})
            try:
                self.assertTrue(started.wait(3))
                self.decide("question")
                self.assertEqual(self.items()[q["id"]]["notebookKind"], "question")
            finally:
                release.set()
            self.assertEqual(request.result(timeout=3), reply("已解答。"))
        revision = accounts.records_revision(self.uid)
        with accounts.database() as db:
            db.execute("UPDATE classification_jobs SET due=0")
        with patch.object(classification, "classify", return_value={"subject":"数学"}):
            self.assertTrue(classification.process_next())
        admitted = self.items()[q["id"]]
        self.assertNotIn("intentPending", admitted)
        self.assertEqual(admitted["classification"], {"subject":"数学"})
        self.assertGreater(accounts.records_revision(self.uid), revision)

    def test_error_retries_and_uncertain_waits_for_new_evidence_without_blocking_original(self):
        solve = event("solve")
        pic = new_id()
        raw = b"\xff\xd8\xff\xd9"
        accounts.put_picture(self.uid, pic, raw)
        q = self.make("", [solve], imageIds=[pic])
        with patch.object(classification.intent,"decide_kind",side_effect=TutorError(503,"临时失败")):
            self.assertTrue(classification.process_intent_next())
            self.assertFalse(classification.process_intent_next())
        with accounts.database() as db:
            due, failures = db.execute("SELECT due,failures FROM record_intents WHERE uid=?", (self.uid,)).fetchone()
            self.assertGreater(due, time.time())
            self.assertEqual(failures, 1)
            db.execute("UPDATE record_intents SET due=0 WHERE uid=?", (self.uid,))
        before = accounts.records_revision(self.uid)
        args = self.decide("uncertain")
        self.assertEqual(args.args, ("", [raw]))
        self.assertNotIn("intentPending", self.items()[q["id"]])
        self.assertGreater(accounts.records_revision(self.uid), before)
        with patch.object(jobs, "reply", return_value={**reply("答案是 1。"), "recognizedQuestion":"解方程 x+1=2。"}):
            self.assertEqual(jobs.solve_saved(self.uid, q["id"], solve["id"], {"mode":"solve"})["answer"], "答案是 1。")
        self.assertTrue(self.items()[q["id"]]["intentPending"])
        args = self.decide("question")
        self.assertEqual(args.args, ("解方程 x+1=2。", [raw]))
        self.assertEqual(self.items()[q["id"]]["notebookKind"], "question")

    def test_only_settled_ambiguities_can_be_admitted_and_corrections_respect_owner_and_previous_stage(self):
        root = self.make("如何整理笔记？", [event("solve", answer="分主题即可。")], confirmableTurns=[""])
        rid = root["id"]
        with self.assertRaises(TutorError):
            classification.confirm_record(self.uid, rid, {"turn":""})
        self.decide("chat")
        with self.assertRaises(TutorError):
            classification.confirm_record(self.uid, rid, {"turn":""})
        turn = event("followup", "这段是待定题。", "合成回答。")
        root["events"].append(turn)
        accounts.put_record(self.uid, rid, root)
        self.decide("uncertain")
        self.assertEqual(self.items()[rid]["confirmableTurns"], [turn["id"]])
        stranger = self.new_user("other")
        with self.assertRaises(TutorError) as denied:
            classification.confirm_record(stranger,rid,{"turn":turn["id"]})
        self.assertEqual(denied.exception.status, 404)
        for _ in range(2):
            classification.confirm_record(self.uid,rid,{"turn":turn["id"]})
        items = self.items()
        self.assertEqual(len(items), 2)
        self.assertEqual(items[rid]["notebookKind"], "chat")
        child = next(item["id"] for item in items.values() if item.get("sourceConversationId") == rid)
        with accounts.database() as db:
            labels = {"stage":"不确定","grade":"","stageBasis":"undetermined","subject":"数学"}
            db.execute("UPDATE records SET body=json_set(body,'$.classification',json(?)) WHERE uid=? AND id=?",
                       (json.dumps(labels), self.uid, child))
        change = {"stage":"高中", "expectedStage":"不确定"}
        for _ in range(2): classification.confirm_record(self.uid, child, change)
        self.assertEqual(self.items()[child]["classification"]["stageBasis"], "confirmed")
        with self.assertRaises(TutorError):
            classification.confirm_record(self.uid, child, {**change, "stage":"初中"})
        pending = self.make("这是一条待判原题。")
        self.decide("uncertain")
        self.assertEqual(self.items()[pending["id"]]["confirmableTurns"], [""])
        classification.confirm_record(self.uid,pending["id"],{"turn":""})
        self.assertEqual(self.items()[pending["id"]]["notebookKind"], "question")

    def test_chat_turn_appears_once_with_the_original_answer_in_either_completion_order(self):
        for already_answered in (False,True):
            with self.subTest(already_answered=already_answered):
                chat = self.make("怎样安排复习时间？", [event("solve", answer="可以分段学习。")])
                self.decide("chat")
                old = self.items()[chat["id"]]
                self.assertNotIn("classification", old)
                turn = event("followup", "直角三角形两直角边为 3 和 4，求面积。",
                             "面积为 6。" if already_answered else None)
                chat["events"].append(turn)
                accounts.put_record(self.uid, chat["id"], chat)
                self.assertTrue(self.items()[chat["id"]]["intentPending"])
                args = self.decide("question")
                self.assertEqual(args.args[0], turn["message"])
                self.assertEqual(args.kwargs["prior_text"], chat["question"])
                children = [e for e in self.items().values() if e.get("sourceConversationId")==chat["id"]]
                self.assertEqual(len(children), 1)
                child = children[0]
                self.assertEqual((child["sourceEventId"],child["created"],child["question"],child["notebookKind"]),
                                 (turn["id"],turn["created"],turn["message"],"question"))
                self.assertEqual(self.items()[chat["id"]]["notebookKind"],"chat")
                if not already_answered:
                    self.assertEqual(child["events"], [])
                    self.assertTrue(child["intentPending"] and self.items()[chat["id"]]["intentPending"])
                    with patch.object(jobs,"reply",return_value=reply("面积为 6。")) as solve:
                        jobs.solve_saved(self.uid, chat["id"], turn["id"], {"mode":"followup"})
                        self.assertEqual(solve.call_count,1)
                accounts.put_record(self.uid, chat["id"], chat)  # An older tab resends its saved state.
                final = self.items()[child["id"]]
                self.assertNotIn("intentPending",final)
                self.assertNotIn("intentPending",self.items()[chat["id"]])
                self.assertEqual([(e["mode"],e["reply"]) for e in final["events"]], [("solve",reply("面积为 6。"))])
                self.assertFalse(classification.process_intent_next())
                accounts.delete_record(self.uid, child["id"])
                accounts.put_record(self.uid, chat["id"], chat)
                self.assertNotIn(child["id"],self.items())
                self.assertIn(chat["id"],self.items())

    def test_pending_and_chat_cannot_generate_exercises_and_stale_client_cannot_forge_kind_or_source(self):
        solve = event("solve", answer="请列出下周计划。")
        historical = event("practice", answer="旧练习原样保留。")
        grade = event("grade", "旧作答", "旧讲评。")
        item = self.make("如何制定计划？", [solve,historical,grade], sourceConversationId="fake", sourceEventId="fake")
        for state in ("pending","chat"):
            with self.subTest(state=state):
                if state=="chat":
                    self.decide("chat")
                stale = dict(item, notebookKind="question", intentPending=True, classification={"subject":"数学"})
                accounts.put_record(self.uid,item["id"],stale)
                visible = self.items()[item["id"]]
                self.assertEqual(visible["notebookKind"],state)
                self.assertNotIn("sourceConversationId",visible)
                self.assertNotIn("classification",visible)
                for mode, saved in (("practice",historical),("grade",grade)):
                    with self.assertRaisesRegex(ValueError,"具体题目"):
                        accounts.put_record(self.uid,item["id"],dict(stale,events=item["events"]+[event(mode)]))
                    with patch.object(jobs,"reply") as provider:
                        self.assertEqual(jobs.solve_saved(self.uid,item["id"],saved["id"],{"mode":mode}),saved["reply"])
                        provider.assert_not_called()
                    unfinished = event(mode)
                    with accounts.database() as db:
                        db.execute("UPDATE records SET body=json_insert(body,'$.events[#]',json(?)) WHERE uid=? AND id=?",
                                   (json.dumps(unfinished),self.uid,item["id"]))
                    for background in (False, True):
                        with patch.object(jobs,"reply") as provider, self.assertRaises(TutorError) as rejected:
                            jobs.solve_saved(self.uid,item["id"],unfinished["id"],{"mode":mode},background=background)
                        self.assertEqual(rejected.exception.status,409)
                        provider.assert_not_called()

    def test_inconclusive_discussion_can_supply_a_new_standalone_problem(self):
        ambiguous = self.make("请再讲讲这个。")
        self.decide("uncertain")
        self.assertNotIn("intentPending", self.items()[ambiguous["id"]])
        practice_follow = dict(event("followup", "为什么选 A？"), relatedPractice=new_id())
        concrete = event("followup", "求 5 个边长 3 厘米正方形的总面积。", "45 平方厘米。")
        accounts.put_record(self.uid, ambiguous["id"], dict(ambiguous, events=[practice_follow, concrete]))
        args = self.decide("question")
        self.assertEqual(args.args[0],concrete["message"])
        self.assertFalse(classification.process_intent_next())
        records = self.items()
        self.assertEqual(records[ambiguous["id"]]["notebookKind"],"pending")
        self.assertEqual([r["sourceEventId"] for r in records.values() if r.get("sourceConversationId")],
                         [concrete["id"]])

    def test_two_listeners_share_one_decision_and_stale_sources_cannot_overwrite_owner_confirmation(self):
        q = self.make("如何解题？")
        entered, release = threading.Event(), threading.Event()
        def slow(*args,**kwargs):
            entered.set()
            self.assertTrue(release.wait(4))
            return "chat"
        with patch.object(classification.intent,"decide_kind",side_effect=slow) as model, ThreadPoolExecutor(2) as workers:
            first = workers.submit(classification.process_intent_next)
            try:
                self.assertTrue(entered.wait(3))
                self.assertFalse(workers.submit(classification.process_intent_next).result(timeout=2))
                classification.set_stage(self.uid, [q["id"]], "高中")
            finally:
                release.set()
            self.assertTrue(first.result(timeout=3))
            model.assert_called_once()
        confirmed = self.items()[q["id"]]
        self.assertEqual((confirmed["notebookKind"],confirmed["classification"]["stageBasis"]),("question","confirmed"))
        self.assertFalse(classification.process_intent_next())

    def test_deleted_chat_leaves_readable_sibling_and_one_recoverable_child_without_reviving_parent(self):
        for old_delete in (False, True):
            with self.subTest(legacy_writer=old_delete):
                chat = self.make("怎样安排读书时间？")
                self.decide("chat")
                turn = event("followup", "求 12 与 8 的最大公因数。")
                sibling_turn = event("followup", "请翻译 Three days later.", "三天后。")
                chat["events"] += [turn, sibling_turn]
                accounts.put_record(self.uid, chat["id"], chat)
                self.decide("question")
                self.decide("question")
                children = {i["sourceEventId"]: i for i in self.items().values() if i.get("sourceConversationId")==chat["id"]}
                child, sibling = children[turn["id"]], children[sibling_turn["id"]]
                self.assertEqual(child["events"],[])
                if old_delete:
                    with accounts.database() as old:
                        old.execute("INSERT INTO removed_records(uid,id) VALUES(?,?)", (self.uid,chat["id"]))
                        old.execute("DELETE FROM records WHERE uid=? AND id=?", (self.uid,chat["id"]))
                    with patch.object(classification.intent,"decide_kind") as model:
                        while classification.process_intent_next():
                            pass
                        model.assert_not_called()
                else:
                    accounts.delete_record(self.uid,chat["id"])
                recovered = self.items()[child["id"]]
                self.assertNotIn("intentPending",recovered)
                self.assertEqual(recovered["question"],turn["message"])
                self.assertEqual(len(recovered["events"]),1)
                action = recovered["events"][0]
                self.assertTrue(action["error"])
                self.assertNotEqual(action["id"],turn["id"])
                with patch.object(jobs,"reply",return_value=reply("最大公因数是 4。")) as model:
                    for _ in range(2):
                        self.assertEqual(jobs.solve_saved(self.uid,child["id"],action["id"],{"mode":"solve"}),reply("最大公因数是 4。"))
                    model.assert_called_once()
                self.assertEqual(self.items()[sibling["id"]]["events"],sibling["events"])
                self.assertNotIn(chat["id"],self.items())
                with self.assertRaises(ValueError):
                    accounts.put_record(self.uid,chat["id"],chat)

    def test_parent_deleted_during_answer_and_concurrent_child_retry_share_one_model_call(self):
        chat = self.make("怎样记笔记？")
        self.decide("chat")
        turn = event("followup","12 米和 3 米相差多少米？")
        chat["events"]=[turn]
        accounts.put_record(self.uid,chat["id"],chat)
        self.decide("question")
        child=next(x for x in self.items().values() if x.get("sourceEventId")==turn["id"])
        entered, release=threading.Event(),threading.Event()
        def slow(data):
            self.assertEqual(data["mode"],"followup")
            entered.set()
            self.assertTrue(release.wait(4))
            return reply("相差 9 米。")
        with patch.object(jobs,"reply",side_effect=slow) as model, ThreadPoolExecutor(3) as pool:
            parent_job=pool.submit(jobs.solve_saved,self.uid,chat["id"],turn["id"],{"mode":"followup"})
            try:
                self.assertTrue(entered.wait(3))
                accounts.delete_record(self.uid,chat["id"])
                action=self.items()[child["id"]]["events"][0]
                retries=[pool.submit(jobs.solve_saved,self.uid,child["id"],action["id"],{"mode":"solve"}) for _ in (1,2)]
            finally:
                release.set()
            self.assertEqual(parent_job.result(timeout=3),reply("相差 9 米。"))
            for retry in retries:
                self.assertEqual(retry.result(timeout=3),reply("相差 9 米。"))
            model.assert_called_once()
        final=self.items()[child["id"]]
        self.assertNotIn(chat["id"],self.items())
        self.assertEqual([e["reply"] for e in final["events"]],[reply("相差 9 米。")])
        self.assertNotIn("intentPending",final)

    def test_failed_source_can_be_solved_from_child_and_retried_at_source_without_a_second_generation(self):
        chat=self.make("怎样学物理？")
        self.decide("chat")
        turn=event("followup","电流为 2 安、电阻为 3 欧，电压是多少？")
        chat["events"]=[turn]
        accounts.put_record(self.uid,chat["id"],chat)
        self.decide("question")
        with patch.object(jobs,"reply",side_effect=TutorError(503,"临时失败")),self.assertRaises(TutorError):
            jobs.solve_saved(self.uid,chat["id"],turn["id"],{"mode":"followup"})
        child=next(x for x in self.items().values() if x.get("sourceEventId")==turn["id"])
        self.assertNotIn("intentPending",child)
        action=child["events"][0]
        self.assertTrue(action["error"])
        with patch.object(jobs,"reply",return_value=reply("6 伏。")) as model:
            self.assertEqual(jobs.solve_saved(self.uid,child["id"],action["id"],{"mode":"solve"}),reply("6 伏。"))
            self.assertEqual(jobs.solve_saved(self.uid,chat["id"],turn["id"],{"mode":"followup"}),reply("6 伏。"))
            model.assert_called_once()

    def test_migration_confirmed_questions_are_visible_immediately_and_existing_students_are_isolated(self):
        alternate = self.new_user("second")
        old_chat = self.make("怎样记忆词语？", [event("solve", answer="先认读再复述。")])
        old_question = self.make("导函数怎样计算？", [event("solve", answer="取差商极限。")])
        accounts.put_record(alternate, old_chat["id"], old_chat)
        with accounts.database() as db:
            db.execute("UPDATE records SET body=json_set(body,'$.classification',json(?)) WHERE uid=? AND id=?",
                       (json.dumps({"stage":"高中","stageBasis":"confirmed"}),self.uid,old_question["id"]))
            db.executescript("DROP TRIGGER queue_new_intent; DROP TRIGGER intent_changed; DROP TRIGGER catch_legacy_chat_write;"
                             " DROP TRIGGER preserve_question_source; DROP TRIGGER queue_deleted_source;"
                             " DROP TABLE record_intents; PRAGMA user_version=3;")
        migrated = self.items()
        self.assertEqual(migrated[old_question["id"]]["notebookKind"],"question")
        self.assertEqual(migrated[old_chat["id"]]["notebookKind"],"pending")
        with patch.object(classification.intent,"decide_kind",return_value="chat") as model:
            self.assertTrue(classification.process_intent_next())
            self.assertTrue(classification.process_intent_next())
            self.assertFalse(classification.process_intent_next())
            self.assertEqual(model.call_count,2)
        turn = event("followup", "把八个苹果平均分给两人，每人几个？", "每人 4 个。")
        old_chat["events"].append(turn)
        for owner in (self.uid,alternate):
            accounts.put_record(owner, old_chat["id"], old_chat)
            self.decide("question")
        children = [[e for e in self.items(owner).values() if e.get("sourceEventId")==turn["id"]][0]["id"]
                    for owner in (self.uid,alternate)]
        self.assertNotEqual(*children)
        self.assertIsNone(accounts.get_record(alternate,children[0]))
        accounts.delete_record(self.uid,old_chat["id"])
        self.assertEqual(self.items()[children[0]]["events"][0]["reply"],reply("每人 4 个。"))
        self.assertIn(old_chat["id"],self.items(alternate))

    def test_additive_v3_database_accepts_old_writes_and_reconciles_pending_links_after_rollback(self):
        # Reproduce writes by a v3 server that never calls the new intent helpers.
        chat = self.make("怎么读书？", [event("solve",answer="可以先读目录。")])
        self.decide("chat")
        source = event("followup","翻译 He was here yesterday.")
        chat["events"].append(source)
        accounts.put_record(self.uid,chat["id"],chat)
        self.decide("question")
        child = next(item for item in self.items().values() if item.get("sourceEventId")==source["id"])
        path = Path(os.environ["HUIHUI_OPEN_DATA_DIR"])/"shiti.sqlite3"
        source["reply"] = reply("他昨天在这里。")
        question = {"id":new_id(),"known":False,"created":120,"question":"计算 4 加 6。","events":[]}
        with sqlite3.connect(path) as old:
            self.assertEqual(old.execute("PRAGMA user_version").fetchone(), (3,))
            # An old tab writes a copy omitting all of the candidate's projection fields.
            old.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                        (json.dumps({k:child[k] for k in ("id","known","created","question","events")}),self.uid,child["id"]))
            old.execute("UPDATE records SET body=? WHERE uid=? AND id=?", (json.dumps(chat),self.uid,chat["id"]))
            old.execute("INSERT INTO records(uid,id,body) VALUES(?,?,?)", (self.uid,question["id"],json.dumps(question)))
        with patch.object(classification.intent,"decide_kind") as model:
            self.assertTrue(classification.process_intent_next())
            model.assert_not_called()
        self.decide("question")
        fresh=self.items()
        self.assertEqual((fresh[child["id"]]["sourceConversationId"],fresh[child["id"]]["events"][0]["reply"]),
                         (chat["id"],source["reply"]))
        self.assertEqual(fresh[question["id"]]["notebookKind"],"question")
        after=accounts.records_revision(self.uid)
        with accounts.database(startup=True) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (3,))
        self.assertEqual(accounts.records_revision(self.uid),after)
        with sqlite3.connect(path) as broken:
            broken.execute("DROP TRIGGER intent_changed")
        with self.assertRaisesRegex(sqlite3.DatabaseError,"扩展不完整"):
            accounts.list_records(self.uid)
