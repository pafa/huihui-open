"""Offline regressions for work that can outlive the browser that started it."""
from concurrent.futures import ThreadPoolExecutor
import os
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

import accounts
from jobs import solve_saved


class NotebookTest(unittest.TestCase):
    def setUp(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        self.enter_patch(patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=store.name))
        self.enter_patch(patch.object(accounts, 'ITERATIONS', 100))
        accounts._owner_change('add', 'student', 'sample notebook phrase')
        self.uid = accounts.authenticate('student', 'sample notebook phrase')[0]
        self.rid, self.eid = (str(uuid.uuid4()) for _ in range(2))
        self.item = {'id':self.rid, 'question':'求 2 + 3。', 'created':1, 'known':False,
                     'events':[{'id':self.eid, 'mode':'solve', 'created':1}]}
        accounts.put_record(self.uid, self.rid, self.item)

    def enter_patch(self, mock):
        mock.start()
        self.addCleanup(mock.stop)

    def test_password_reset_invalidates_login_during_verification(self):
        old_token = accounts.login_session('student', 'sample notebook phrase')[1]
        verified = accounts._verified_account

        def change_after_verification(username, password):
            snapshot = verified(username, password)
            accounts._owner_change('passwd', username, 'changed password')
            return snapshot

        with patch.object(accounts, '_verified_account', side_effect=change_after_verification):
            self.assertIsNone(accounts.login_session('student', 'sample notebook phrase'))
        self.assertIsNone(accounts.get_session(old_token))
        self.assertIsNone(accounts.login_session('student', 'sample notebook phrase'))
        user, token = accounts.login_session('student', 'changed password')
        self.assertEqual(accounts.get_session(token), user)
        accounts._owner_change('disable', 'student')
        self.assertIsNone(accounts.get_session(token))
        self.assertIsNone(accounts.login_session('student', 'changed password'))
        accounts._owner_change('enable', 'student')
        self.assertIsNone(accounts.get_session(token))
        reopened, new_token = accounts.login_session('student', 'changed password')
        self.assertEqual(reopened, user)
        self.assertEqual(accounts.get_session(new_token), user)
        self.assertEqual(accounts.get_record(reopened[0], self.rid), self.item)

    def test_newer_database_is_left_intact(self):
        with accounts.database() as db:
            filename = db.execute('PRAGMA database_list').fetchone()[2]
            db.execute('PRAGMA user_version=42')
        with self.assertRaises(sqlite3.DatabaseError):
            accounts.delete_record(self.uid, self.rid)
        with sqlite3.connect(filename) as raw:
            self.assertEqual(raw.execute('PRAGMA user_version').fetchone()[0], 42)
            self.assertEqual(raw.execute('SELECT id FROM records').fetchall(), [(self.rid,)])
        raw.close()

    def test_reconnect_joins_one_answer_and_persists_it(self):
        entered, release = threading.Event(), threading.Event()
        expected = {'answer':'5', 'steps':[], 'tip':''}

        def compute(data):
            entered.set()
            self.assertTrue(release.wait(5))
            return expected

        def solve():
            return solve_saved(self.uid, self.rid, self.eid, {'mode':'solve'})

        with patch('jobs.reply', side_effect=compute) as model, ThreadPoolExecutor(2) as pool:
            first = pool.submit(solve)
            self.assertTrue(entered.wait(5))
            second = pool.submit(solve)
            release.set()
            self.assertEqual(first.result(), expected)
            self.assertEqual(second.result(), expected)
            self.assertEqual(solve(), expected)
            self.assertEqual(model.call_count, 1)
        self.assertEqual(accounts.get_record(self.uid, self.rid)['events'][0]['reply'], expected)

    def test_deletion_during_model_call_cannot_resurrect_question(self):
        def compute(data):
            accounts.delete_record(self.uid, self.rid)
            return {'answer':'5', 'steps':[], 'tip':''}
        with patch('jobs.reply', side_effect=compute), self.assertRaises(ValueError):
            solve_saved(self.uid, self.rid, self.eid, {'mode':'solve'})
        self.assertIsNone(accounts.get_record(self.uid, self.rid))

    def test_owner_and_attachment_boundaries(self):
        first, second = (str(uuid.uuid4()) for _ in range(2))
        for pid in (first, second):
            accounts.put_picture(self.uid,pid,b'\xff\xd8\xff\xd9')
        other_record = dict(self.item, id=str(uuid.uuid4()), imageIds=[second,first])
        accounts.put_record(self.uid, other_record['id'], other_record)
        self.assertEqual(accounts.get_record(self.uid,other_record['id'])['imageIds'], [second,first])
        self.assertIsNone(accounts.get_picture('another-user', first))
        with self.assertRaises(ValueError):
            accounts.remove_picture(self.uid,first)
        accounts.delete_record(self.uid,other_record['id'])
        self.assertIsNone(accounts.get_picture(self.uid,first))
        self.assertIsNone(accounts.get_picture(self.uid,second))
