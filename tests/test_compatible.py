"""No real keys or network services. Exercise the actual HTTP client against loopback."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import compatible
import intent
import model_settings
import tutor


class CompatibilityTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"OPENAI_API_KEY": "must-stay-native"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.calls = []
        self.status = 200
        self.response = "答案是 4。"
        case = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                case.calls.append((self.path, self.headers.get("Authorization"), request))
                message = {"role": "assistant", "content": case.response, "reasoning_content": "not public"}
                body = json.dumps({"choices": [{"message": message, "finish_reason": "stop"}]}).encode()
                self.send_response(case.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                if case.status == 307:
                    self.send_header("Location", "/redirected")
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        self.settings = {"HUIHUI_OPEN_PROVIDER": "compatible", "HUIHUI_MODEL": "org/model:7b",
                         "HUIHUI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1/", "HUIHUI_API_KEY": ""}

    def test_offline_even_if_an_unrelated_key_exists(self):
        with patch("tutor._request") as send, patch("tutor.codex_output") as cli:
            for call in (lambda: tutor.model_output("test", {}, []), lambda: intent.decide_kind("x", [])):
                with self.assertRaises(tutor.TutorError) as exc:
                    call()
                self.assertEqual(exc.exception.status, 503)
            send.assert_not_called()
            cli.assert_not_called()

    def test_text_and_intent_do_not_need_native_apis(self):
        os.environ.update(self.settings)
        out = tutor.model_output("teach", {"question": "2+2"}, [])
        self.assertEqual(out, "答案是 4。")
        path, auth, body = self.calls[0]
        self.assertEqual(path, "/v1/chat/completions")
        self.assertIsNone(auth)
        self.assertEqual(body["model"], "org/model:7b")
        self.assertEqual(json.loads(body["messages"][1]["content"]), {"question": "2+2"})
        os.environ["HUIHUI_API_KEY"] = "synthetic"
        self.response = '{"kind":"question"}'
        self.assertEqual(intent.decide_kind("2+2", []), "question")
        self.assertEqual(self.calls[1][0:2], (path, "Bearer synthetic"))
        self.assertIn("JSON Schema", self.calls[1][2]["messages"][0]["content"])

    def test_photos_and_nested_grade(self):
        os.environ.update(self.settings)
        self.response = '{"answer":"4","recognizedQuestion":"2+2"}'
        jpg = Path("cloudflare/tests/fixtures/geometry/diagram.jpg").read_bytes()
        with patch("tutor.verified_photo"):
            raw = tutor.model_output("photo", {}, [jpg, jpg], tutor.PHOTO_SOLVE_SCHEMA)
        self.assertEqual(json.loads(raw)["answer"], "4")
        items = self.calls[0][2]["messages"][1]["content"]
        self.assertEqual([p["type"] for p in items], ["text", "image_url", "image_url"])
        self.assertTrue(items[1]["image_url"]["url"].startswith("data:image/jpeg;base64,"))
        self.response = '{"verdict":"correct","feedback":"对","needsReview":"false"}'
        with self.assertRaises(tutor.TutorError):
            tutor.model_output("grade", {}, [], tutor.GRADE_SCHEMA)
        self.assertFalse(compatible.matches([False], {"type": "array", "items": {"type": "integer"}}))

    def test_invalid_config_redirects_and_errors_fail_closed(self):
        os.environ.update(self.settings)
        for bad in ("http://example.org", "https://example.org?key=hidden", "https://user@example.org",
                    "https://example.org/v1/chat/completions", "https://example.org/../host", "https://bad:0/v1"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                model_settings.endpoint(bad)
        with self.assertRaises(ValueError):
            model_settings.compatible_settings({**self.settings, "HUIHUI_BASE_URL": "https://example.org"})
        self.response = "private-error"
        for status in (401, 307, 429):
            self.status = status
            with self.assertRaises(tutor.TutorError) as exc:
                tutor.model_output("test", {}, [])
            self.assertNotIn(self.response, str(exc.exception))
        self.assertEqual(len(self.calls), 3)

    def test_settings_are_private_and_never_merged(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, HOME=home):
            model_settings.save_settings(self.settings)
            target = model_settings.config_path()
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            with patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="offline"):
                model_settings.load_settings()
                self.assertNotIn("HUIHUI_BASE_URL", os.environ)
            target.chmod(0o644)
            with self.assertRaises(ValueError):
                model_settings.load_settings()
            target.chmod(0o600)
            model_settings.load_settings()
            self.assertEqual(tutor.validate_provider(), "compatible")
            self.assertEqual(os.environ["HUIHUI_API_KEY"], "")

    def test_worker_profile_is_atomic_and_independent_of_local_settings(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, HOME=home):
            model_settings.save_settings({"HUIHUI_OPEN_PROVIDER":"offline"})
            private = model_settings.config_path(worker=True)
            for invalid in [self.settings, {**self.settings, "HUIHUI_API_KEY":"synthetic"}]:
                with self.assertRaises(ValueError):
                    model_settings.save_settings(invalid, worker=True)
            self.assertFalse(private.exists())
            remote = {**self.settings, "HUIHUI_BASE_URL":"https://models.example.test/v1",
                      "HUIHUI_API_KEY":"synthetic"}
            model_settings.save_settings(remote, worker=True)
            self.assertEqual(private.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(private.read_text()), remote)
            self.assertEqual(json.loads(model_settings.config_path().read_text()), {"HUIHUI_OPEN_PROVIDER":"offline"})
            self.assertEqual(self.calls, [])
