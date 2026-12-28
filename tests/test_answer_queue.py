"""Answer intake and dispatch with independent synthetic students; no model calls."""
from concurrent.futures import ThreadPoolExecutor
import os
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

import accounts
import jobs
from tutor import TutorError


class AnswerQueueTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=folder.name)
        env.start()
        self.addCleanup(env.stop)
        fast = patch.object(accounts, "ITERATIONS", 2)
        fast.start()
        self.addCleanup(fast.stop)
        self.users = []
        for name in ("A","B","C"):
            accounts._owner_change("add",name,"synthetic notebook phrase")
            self.users.append(accounts.authenticate(name,"synthetic notebook phrase")[0])

    def tearDown(self):
        self.wait(lambda: not jobs._pumps)

    def wait(self, ready):
        deadline = time.monotonic() + 10
        while not ready():
            if time.monotonic() >= deadline:
                self.fail("isolated queue did not settle")
            time.sleep(.01)

    def test_restart_admission_fairness_and_rejoining(self):
        ids = []
        first, second, third = self.users
        with ThreadPoolExecutor(2) as pool:
            concurrent = list(pool.map(lambda _: accounts.start_question(first,str(uuid.uuid4()),"同题",[]),range(2)))
        self.assertEqual(concurrent[0]["id"],concurrent[1]["id"])
        with patch.object(jobs, "start_answers"):
            for owner,question in [(first,"a1"),(first,"a2"),(second,"b1"),(third,"c1")]:
                rid = accounts.start_question(owner,str(uuid.uuid4()),question,[])["id"]
                data = {"mode":"solve","question":question}
                for _ in range(2):
                    self.assertIsNone(jobs.solve_saved(owner,rid,rid,data,background=True))
                ids.append((owner,rid,rid))
        running, releases = [], {q:threading.Event() for q in ("a1","a2","b1","c1")}
        def answer(data):
            question = data["question"]
            running.append(question)
            if not releases[question].wait(5):
                raise RuntimeError("test did not release slot")
            return {"answer":question,"steps":[],"tip":""}
        with patch("jobs.reply",side_effect=answer):
            jobs.start_answers()
            try:
                self.wait(lambda:len(running)==2)
                self.assertEqual(set(running),{"a1","b1"})
                self.assertEqual(jobs.saved_status(*ids[3]),{"state":"pending","queuePosition":1})
                releases["a1"].set()
                self.wait(lambda:len(running)==3)
                self.assertEqual(running[2],"c1")
            finally:
                for gate in releases.values(): gate.set()
            self.wait(lambda:not jobs._pumps)
        self.assertEqual(len(running),4)
        for k in ids:
            self.assertEqual(jobs.saved_status(*k)["state"],"done")

    def test_seventh_saved_turn_can_rejoin_once_after_capacity_opens(self):
        uid = self.users[0]
        questions = [f"独立提问 {i}" for i in range(7)]
        ids = [accounts.start_question(uid, str(uuid.uuid4()), q, [])["id"] for q in questions]
        requests = {rid: {"mode": "solve", "question": q} for rid, q in zip(ids, questions)}
        with patch.object(jobs, "start_answers"):
            for rid in ids[:6]:
                jobs.solve_saved(uid, rid, rid, requests[rid], background=True)
            for _ in range(2):
                with self.assertRaises(jobs.QueueFull):
                    jobs.solve_saved(uid, ids[6], ids[6], requests[ids[6]], background=True)
        self.assertEqual(len(accounts.get_record(uid, ids[6])["events"]), 1)
        self.assertNotIn("reply", accounts.get_record(uid, ids[6])["events"][0])

        active = []
        release_first = threading.Event()
        release_all = threading.Event()

        def answer(data):
            question = data["question"]
            active.append(question)
            release = release_first if question == questions[0] else release_all
            if not release.wait(5):
                raise RuntimeError("test did not release slot")
            return {"answer": question, "steps": [], "tip": ""}

        with patch("jobs.reply", side_effect=answer):
            jobs.start_answers()
            try:
                self.wait(lambda: len(active) == 2)
                release_first.set()
                self.wait(lambda: len(active) == 3)
                for _ in range(2):
                    jobs.solve_saved(uid, ids[6], ids[6], requests[ids[6]], background=True)
            finally:
                release_first.set()
                release_all.set()
            self.wait(lambda: not jobs._pumps)
        self.assertCountEqual(active, questions)
        record = accounts.get_record(uid, ids[6])
        self.assertEqual(len(record["events"]), 1)
        self.assertEqual(record["events"][0]["reply"]["answer"], questions[6])

    def test_terminal_reply_survives_stale_save_and_needs_a_new_request(self):
        uid = self.users[0]
        rid = str(uuid.uuid4())
        submitted = accounts.start_question(uid, rid, "失败的回执", [])
        data = {"mode": "solve"}
        answer = {"answer": "42", "steps": [], "tip": ""}
        with patch("jobs.reply", side_effect=[TutorError(403, "无权访问"), answer]) as model:
            jobs.solve_saved(uid, rid, rid, data, background=True)
            self.wait(lambda: not jobs._pumps)
            accounts.put_record(uid, rid, submitted)
            jobs.solve_saved(uid, rid, rid, data, background=True)
            self.assertEqual(jobs.saved_status(uid, rid, rid)["state"], "failed")
            self.assertEqual(model.call_count, 1)

            submitted["events"][0]["recentRequestedAt"] += 1
            accounts.put_record(uid, rid, submitted)
            jobs.solve_saved(uid, rid, rid, data, background=True)
            self.wait(lambda: not jobs._pumps)
        self.assertEqual(jobs.saved_status(uid, rid, rid)["reply"], answer)

    def test_unknown_dispatch_can_resume_only_once_after_restart(self):
        owner = self.users[0]
        keys = []
        with patch.object(jobs, "start_answers"):
            for i in range(2):
                rid = str(uuid.uuid4())
                accounts.start_question(owner, rid, str(i), [])
                jobs.solve_saved(owner, rid, rid, {"mode":"solve"}, background=True)
                with jobs._queue(jobs._directory()) as db:
                    db.execute("UPDATE pending SET running=1,tries=? WHERE rid=?", (i, rid))
                keys.append((owner, rid, rid))
        with patch("jobs.reply", return_value={"answer":"完整答案", "steps":[], "tip":""}) as model:
            jobs.start_answers()
            self.wait(lambda: not jobs._pumps)
        self.assertEqual(model.call_count, 1)
        self.assertEqual(jobs.saved_status(*keys[0])["state"], "done")
        self.assertEqual(jobs.saved_status(*keys[1])["state"], "failed")

    def test_short_model_failure_recovers_same_event(self):
        uid=self.users[0]
        rid=accounts.start_question(uid,str(uuid.uuid4()),"重新开始",[])["id"]
        answer={"answer":"42","steps":[],"tip":""}
        with patch("jobs.reply",side_effect=[TutorError(502,"短暂错误",retry_after=0),answer]) as model:
            jobs.solve_saved(uid,rid,rid,{"mode":"solve"},background=True)
            self.wait(lambda:jobs.saved_status(uid,rid,rid).get("retrying"))
            jobs.solve_saved(uid,rid,rid,{"mode":"solve"},background=True)
            self.wait(lambda:jobs.saved_status(uid,rid,rid)["state"]=="done")
        self.assertEqual(model.call_count,2)
        self.assertEqual(len(accounts.get_record(uid,rid)["events"]),1)
