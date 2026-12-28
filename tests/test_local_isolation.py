"""Launcher and data checks never touch the developer's home or a running server."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import accounts
import model_settings
import tutor
from runtime_identity import LAN_PORT, LOCAL_PORT, PUBLIC_PORT
from scripts import launch


class LocalIsolationTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        env = patch.dict(os.environ, HOME=home.name, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def test_empty_home_uses_its_own_private_directory(self):
        for system, location in (("darwin", "Library/Application Support/HuihuiOpen"),
                                 ("linux", ".local/share/huihui-open")):
            with self.subTest(system=system), patch.object(sys, "platform", system):
                directory = accounts.data_directory()
                self.assertEqual(directory, self.home / location)
                self.assertEqual(directory.stat().st_mode & 0o077, 0)
                with accounts.database(startup=True) as db:
                    self.assertEqual(db.execute("SELECT count(*) FROM accounts").fetchone()[0], 0)

    def test_legacy_environment_cannot_open_another_notebook_or_enable_model_calls(self):
        other = self.home / "unrelated"
        os.environ.update({"SHITI_DATA_DIR": str(other), "SHITI_PROVIDER": "openai",
                           "OPENAI_API_KEY": "synthetic"})
        model_settings.load_settings()
        self.assertEqual(tutor.validate_provider(), "offline")
        self.assertEqual(accounts.data_directory(), accounts.default_data_directory(sys.platform))
        with accounts.database(startup=True) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM accounts").fetchone()[0], 0)
        self.assertFalse(other.exists())

    def test_no_accidental_current_directory_or_public_data_store(self):
        web = Path(accounts.__file__).resolve().parent / "web"
        for path in ("", "relative", str(web), str(web / "data")):
            with self.subTest(path=path), patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=path), self.assertRaises(ValueError):
                accounts.data_directory()

    def test_occupied_port_cannot_open_or_contact_another_site(self):
        self.assertEqual((LOCAL_PORT, LAN_PORT, PUBLIC_PORT), (8746, 8747, 8886))
        with patch.object(sys, "argv", ["launch.py", "local"]), patch.object(os, "umask"), \
                patch.object(launch.socket, "socket") as socket, patch.object(launch, "database") as store, \
                patch("webbrowser.open") as browser, patch.object(os, "execv") as run:
            probe = socket.return_value.__enter__.return_value
            probe.bind.side_effect = OSError("occupied")
            with self.assertRaisesRegex(ValueError, "--port"):
                launch.main()
            probe.bind.assert_called_once_with(("127.0.0.1", LOCAL_PORT))
            probe.connect.assert_not_called()
            store.assert_not_called()
            browser.assert_not_called()
            run.assert_not_called()
