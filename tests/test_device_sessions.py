import os
import tempfile
import unittest
from unittest.mock import patch

import accounts


class DeviceSessionsTest(unittest.TestCase):
    def test_old_and_new_logins_are_visible_and_revoked_individually(self):
        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=path), patch.object(accounts, "ITERATIONS", 2):
            for name in ("learner", "reader"):
                accounts._owner_change("add", name, "private test phrase")
            user, mobile = accounts.login_session("learner", "private test phrase", "iPhone Safari/")
            uid = user[0]
            _, desktop = accounts.login_session("learner", "private test phrase", "Macintosh Chrome/ Safari/")
            other, token = accounts.login_session("reader", "private test phrase")
            rows = accounts.device_sessions(uid, desktop)
            here, away = sorted(rows, key=lambda row: not row["current"])
            self.assertEqual([here["label"], away["label"]], ["Chrome · Mac", "Safari · iPhone"])
            self.assertIsNone(accounts.device_sessions(uid, token, revoke=away["id"]))
            accounts.device_sessions(other[0], token, revoke=away["id"])
            self.assertIsNotNone(accounts.get_session(mobile))
            with self.assertRaises(ValueError):
                accounts.device_sessions(uid, desktop, revoke=here["id"])
            for _ in range(2):
                accounts.device_sessions(uid, desktop, revoke=away["id"])
            self.assertIsNone(accounts.get_session(mobile))
            self.assertEqual(len(accounts.device_sessions(uid, desktop)), 1)
            with accounts.database() as db:
                db.execute("DELETE FROM session_devices")
            self.assertEqual(accounts.device_sessions(uid, desktop)[0]["label"], "设备信息未知")
