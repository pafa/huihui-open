"""The diagnostic commands must not open a notebook or reveal credentials and replies."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import model_settings
from scripts import configure
import tutor


class ModelSetupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.notebook = self.home / "unused"
        isolated = patch.dict(os.environ, HOME=temp.name, HUIHUI_OPEN_DATA_DIR=str(self.notebook), clear=True)
        isolated.start()
        self.addCleanup(isolated.stop)
        self.secret = "synthetic" + "-setup-value"
        self.profile = {model_settings.PROVIDER: "compatible", "HUIHUI_BASE_URL": "https://model.example.test/v1",
                        "HUIHUI_MODEL": "demo", "HUIHUI_API_KEY": self.secret}
        self.output = StringIO()

    def tearDown(self):
        self.assertFalse(self.notebook.exists())
        self.assertNotIn(self.secret, self.output.getvalue())

    def test_wizard_warns_before_testing_an_environment_override(self):
        with patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="offline"), patch("builtins.input", side_effect=["8", "y"]), \
                redirect_stdout(self.output), patch("tutor.model_output") as call:
            configure.configure()
            message = self.output.getvalue()
            self.assertLess(message.index("unset HUIHUI_OPEN_PROVIDER"), message.index("--status"))
            self.assertLess(message.index("--status"), message.index("--test"))
            self.assertIn("DEMO_DIR", message)
            self.assertEqual(json.loads(model_settings.config_path().read_bytes()), {"HUIHUI_OPEN_PROVIDER": "codex"})
            call.assert_not_called()

    def test_status_does_not_contact_provider_or_load_overridden_file(self):
        model_settings.save_settings(self.profile)
        with patch("tutor.model_output") as call, redirect_stdout(self.output):
            with patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="offline"):
                configure.diagnose()
                with self.assertRaisesRegex(ValueError, "离线模式"):
                    configure.diagnose(test=True)
                self.assertNotIn("HUIHUI_API_KEY", os.environ)
            self.assertIn("进程环境", self.output.getvalue())
            self.assertNotIn("model.example.test", self.output.getvalue())
            configure.diagnose()
            self.assertIn("向导文件", self.output.getvalue())
            self.assertIn("https://model.example.test", self.output.getvalue())
            call.assert_not_called()

    def test_test_mode_uses_only_fixed_text_and_real_practice_schema(self):
        model_settings.save_settings(self.profile)
        packet = {"question": "练习", "referenceAnswer": self.secret, "gradingCriteria": "检查单位"}
        with patch("tutor.model_output", side_effect=["5", json.dumps(packet)]) as call, redirect_stdout(self.output):
            configure.diagnose(test=True)
            self.assertEqual(call.call_count, 2)
            first, second = (entry.args for entry in call.call_args_list)
            self.assertEqual(first[1:], ({"question": "2 加 3 等于多少？"}, []))
            self.assertEqual(second[1]["history"], [])
            self.assertEqual(second[2], [])
            self.assertIs(second[3], tutor.PRACTICE_SCHEMA)
            self.assertIn("练习格式通过", self.output.getvalue())

    def test_access_failure_is_redacted_and_does_not_send_the_next_request(self):
        model_settings.save_settings(self.profile)
        denied = tutor.TutorError(503, self.secret, model_category="access")
        with patch("tutor.model_output", side_effect=denied) as call, redirect_stdout(self.output):
            with self.assertRaisesRegex(ValueError, "文字回答未通过.*核对密钥") as error:
                configure.diagnose(test=True)
            self.assertNotIn(self.secret, str(error.exception))
            call.assert_called_once()

    def test_invalid_answers_do_not_pass_or_leak(self):
        os.environ.update(self.profile)
        for responses, clue in (([self.secret], "数字 5"), (["5", self.secret], "练习格式未通过"),
                                (["5", '{"question":"x","referenceAnswer":"","gradingCriteria":"x"}'], "练习格式未通过")):
            with self.subTest(clue=clue), patch("tutor.model_output", side_effect=responses), redirect_stdout(self.output):
                with self.assertRaisesRegex(ValueError, clue) as error:
                    configure.diagnose(test=True)
                self.assertNotIn(self.secret, str(error.exception))

    def test_corrupt_or_oversized_profile_is_not_silently_accepted(self):
        model_settings.save_settings({"HUIHUI_OPEN_PROVIDER": "offline"})
        for raw in (self.secret, json.dumps(self.profile) + " " * 16384):
            model_settings.config_path().write_text(raw)
            with self.assertRaisesRegex(ValueError, "重新运行") as error:
                configure.diagnose()
            self.assertNotIn(self.secret, str(error.exception))
            self.assertNotIn(model_settings.PROVIDER, os.environ)
