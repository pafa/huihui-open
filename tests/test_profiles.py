import os
import tempfile
import unittest
from unittest.mock import patch

import accounts
import profiles


class ProfileTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, {"HUIHUI_OPEN_DATA_DIR": directory.name})
        env.start()
        self.addCleanup(env.stop)
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", "student", "sample notebook phrase")
            self.uid = accounts.authenticate("student", "sample notebook phrase")[0]
            accounts._owner_change("add", "classmate", "sample notebook phrase")
            self.other = accounts.authenticate("classmate", "sample notebook phrase")[0]
        self.fields = {"version": 0, "displayName": "小雨", "stage": "高中", "bio": "喜欢几何"}

    def test_upgrade_keeps_login_and_existing_records(self):
        token = accounts.issue_session(self.uid)
        record = {"id": "old", "question": "一道旧题", "created": 1, "known": False, "events": []}
        accounts.put_record(self.uid, record["id"], record)
        with accounts.database() as db:
            db.executescript("DROP TABLE profiles; PRAGMA user_version=2;")
        self.assertEqual(profiles.read(self.uid), {
            "displayName": "", "stage": "", "bio": "", "hasAvatar": False, "version": 0})
        self.assertEqual(accounts.get_session(token), (self.uid, "student"))
        self.assertEqual(accounts.get_record(self.uid, "old")["question"], "一道旧题")

    def test_profile_and_avatar_changes_are_atomic_and_private(self):
        first = profiles.save(self.uid, dict(self.fields, avatar="upload"), b"image bytes")
        second = profiles.save(self.uid, dict(self.fields, version=first["version"], bio="新简介"))
        self.assertEqual(profiles.read_avatar(self.uid), b"image bytes")
        self.assertIsNone(profiles.read_avatar(self.other))
        self.assertEqual(profiles.read(self.other)["displayName"], "")
        with self.assertRaises(profiles.ProfileChanged):
            profiles.save(self.uid, dict(self.fields, avatar=None))
        self.assertEqual(profiles.read(self.uid), second)
        self.assertEqual(profiles.read_avatar(self.uid), b"image bytes")
        profiles.save(self.uid, dict(self.fields, version=second["version"], avatar=None))
        self.assertIsNone(profiles.read_avatar(self.uid))

    def test_profile_cannot_change_login_or_accept_invalid_values(self):
        for invalid in ({"username":"other"}, {"version":False}, {"stage":"unknown"},
                        {"displayName":"a"*33}, {"bio":"a"*121}, {"bio":"a\x07b"}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                profiles.save(self.uid, dict(self.fields, **invalid))
        self.assertEqual(profiles.read(self.uid)["version"], 0)
