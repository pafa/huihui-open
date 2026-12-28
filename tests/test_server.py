"""HTTP contracts with private temporary notebooks and in-memory requests."""
from http.client import HTTPResponse
from http.cookies import SimpleCookie
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

import accounts
import jobs
import server
from runtime_identity import service_identity
from server import Handler


class ServerRequests(unittest.TestCase):
    def setUp(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        env = patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=store.name)
        env.start()
        self.addCleanup(env.stop)
        assets = frozenset(server.public_assets(server.WEB))
        self.server = SimpleNamespace(secure=True, server_address=("127.0.0.1", 8747),
                                      server_port=8747, assets=assets, identity=service_identity(assets=assets))

    def request(self, method, path, *, data=None, cookie=None, user=None, encoding=None, headers=None):
        content = json.dumps(data).encode() if data is not None else b""
        fields = [f"{method} {path} HTTP/1.0", "Content-Type: application/json", f"Content-Length: {len(content)}"]
        for name, value in (headers if headers is not None else {"Host": "127.0.0.1:8747"}).items():
            fields.append(f"{name}: {value}")
        if cookie:
            fields.append(f"Cookie: {cookie}")
        if user:
            fields.append(f"X-Notebook-User: {user}")
        if encoding:
            fields.append(f"Accept-Encoding: {encoding}")
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.client_address = ("127.0.0.1", 0)
        handler.rfile = BytesIO("\r\n".join(fields).encode() + b"\r\n\r\n" + content)
        handler.wfile = BytesIO()
        handler.log_message = lambda *args: None
        handler.handle()
        handler.wfile.seek(0)
        response = HTTPResponse(SimpleNamespace(makefile=lambda *args: handler.wfile))
        response.begin()
        return response, response.read()


class ServerTest(ServerRequests):
    def test_welcome_media_and_versioned_icon_caching(self):
        image, data = self.request("GET", "/study-cat.webp", encoding="gzip")
        self.assertEqual((image.status, image.getheader("Content-Type")), (200, "image/webp"))
        self.assertEqual(data[8:12], b"WEBP")
        self.assertIsNone(image.getheader("Content-Encoding"))
        prefix = "/assets/" + self.server.identity["release"]
        icon, _ = self.request("GET", prefix + "/favicon.ico")
        self.assertIn("private", icon.getheader("Cache-Control"))
        self.assertIn("immutable", icon.getheader("Cache-Control"))
        self.assertIn("no-cache", self.request("GET", "/favicon.ico")[0].getheader("Cache-Control"))

    def test_only_allowlisted_files_are_served_and_links_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            web = root / "web"
            web.mkdir()
            protected = root / "private.txt"
            protected.write_text("synthetic")
            (web / "extra.json").write_text("synthetic")
            (web / "other.css").symlink_to(web / "extra.json")
            (web / "entry.js").symlink_to(protected)
            self.server.assets = {web / "entry.js"}
            with patch("server.WEB", web):
                for name in ("extra.json", "other.css", "entry.js", "../private.txt", "%2e%2e/private.txt"):
                    with self.subTest(name=name):
                        response, data = self.request("GET", "/" + name)
                        self.assertEqual(response.status, 404)
                        self.assertNotIn(b"synthetic", data)

    def test_bundled_fonts_use_their_native_compression(self):
        font, data = self.request("GET", "/fonts/study-ui.woff2", encoding="gzip")
        self.assertEqual(font.status, 200)
        self.assertEqual(data[:4], b"wOF2")
        self.assertIsNone(font.getheader("Content-Encoding"))
        css, _ = self.request("GET", "/style.css", encoding="gzip")
        self.assertEqual(css.status, 200)
        self.assertEqual(css.getheader("Content-Encoding"), "gzip")

    def test_health_can_identify_a_running_build_and_directory_without_an_account(self):
        response, data = self.request("GET", "/api/health")
        self.assertEqual(response.status, 200)
        identity = json.loads(data)
        self.assertEqual(set(identity), {"product", "release", "instance"})
        self.assertEqual(identity, service_identity())
        self.assertEqual(identity["product"], "huihui")
        with tempfile.TemporaryDirectory() as second, patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=second):
            other = service_identity()
            self.assertEqual(other["release"], identity["release"])
            self.assertNotEqual(other["instance"], identity["instance"])
            self.assertEqual(json.loads(self.request("GET", "/api/health")[1]), identity)

    def test_changelog_requires_login_and_uses_bundled_dates(self):
        version = "0.1.0"
        fixture = {"candidate":version,"releases":[{"version":version,"date":None,"changes":["改进练习。"]}]}
        self.assertEqual(self.request("GET", "/api/changelog")[0].status, 401)
        with tempfile.TemporaryDirectory() as tmp, patch("server.WEB", Path(tmp).resolve()), \
                patch("accounts.get_session", return_value=("student-id", "student")):
            self.server.assets = {server.WEB / "changelog.json"}
            Path(tmp, "changelog.json").write_text(json.dumps(fixture))
            self.assertEqual(json.loads(self.request("GET", "/api/changelog")[1]), fixture)

    def test_local_access_log_omits_identifiers_and_query_strings(self):
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.command = "GET"
        handler.requestline = "GET /private-record?note=sample HTTP/1.1"
        with patch.object(handler, "log_message") as log:
            handler.log_request(200)
        log.assert_called_once_with("%s %s", "GET", 200)

    def test_public_startup_rejects_offline_and_local_cli_before_binding(self):
        for provider in ("offline", "codex"):
            with self.subTest(provider=provider), patch.dict(os.environ, HUIHUI_OPEN_PUBLIC_HOST="test.invalid"), \
                    patch.object(sys, "argv", ["server.py", "--public"]), patch.object(sys, "stderr", StringIO()), \
                    patch("model_settings.load_settings") as load, patch("server.validate_provider", return_value=provider), \
                    patch("server.NotebookServer") as bind, self.assertRaises(SystemExit) as startup:
                server.main()
            self.assertEqual(startup.exception.code, 1)
            load.assert_called_once_with()
            bind.assert_not_called()

    def test_public_startup_validates_before_loading_settings_and_binding(self):
        host = "notebook.example.invalid"
        with patch.object(sys, "argv", ["server.py", "--public"]), patch.object(sys, "stdout", StringIO()), \
                patch.object(sys, "stderr", StringIO()), patch("server.NotebookServer") as listener, \
                patch("server.start_answers") as answers, patch("server.batch_work.start") as batch, \
                patch("server.start_worker") as classify, patch("model_settings.load_settings") as load:
            with patch.dict(os.environ, HUIHUI_OPEN_PUBLIC_HOST=""), self.assertRaises(SystemExit):
                server.main()
            load.assert_not_called()
            listener.assert_not_called()
            settings = {"HUIHUI_OPEN_PROVIDER":"compatible", "HUIHUI_MODEL":"synthetic",
                        "HUIHUI_BASE_URL":"http://127.0.0.1:12345/v1", "HUIHUI_API_KEY":""}
            load.side_effect = lambda: os.environ.update(settings)
            with patch.dict(os.environ, HUIHUI_OPEN_PUBLIC_HOST=host, HUIHUI_OPEN_PROVIDER="offline"):
                server.main()
            listener.assert_called_once_with(("127.0.0.1", 8886), Handler)
            self.assertEqual(listener.return_value.__enter__.return_value.public_host, host)
            for start in (answers, batch, classify):
                start.assert_called_once_with()

    def test_offline_launch_does_not_resume_prior_tasks(self):
        with patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="offline"), patch.object(sys, "argv", ["server.py"]), \
                patch.object(sys, "stdout", StringIO()), patch("server.NotebookServer") as listener, \
                patch("server.start_answers") as answers, patch("server.batch_work.start") as batch, \
                patch("server.start_worker") as classify:
            server.main()
            listener.assert_called_once_with(("127.0.0.1", 8746), Handler)
            for start in (answers, batch, classify):
                start.assert_not_called()

    def test_offline_status_for_guest_and_signed_in_user_has_no_model_credentials(self):
        self.server.offline = True
        guest = json.loads(self.request("GET", "/api/session")[1])
        self.assertTrue(guest["offline"] and guest["localSetup"])
        name, phrase = "offline-reader", "sample notebook phrase"
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", name, phrase)
            res, data = self.request("POST", "/api/login", data={"username":name, "password":phrase})
        self.assertTrue(json.loads(data)["offline"])
        cookie = SimpleCookie(res.getheader("Set-Cookie"))["huihui_open_session"].OutputString(attrs=[])
        self.server.offline = False
        session = json.loads(self.request("GET", "/api/session", cookie=cookie)[1])
        self.assertFalse(session["offline"])
        self.assertTrue({"key","model","provider","endpoint"}.isdisjoint(session))

    def test_voice_access_requires_a_configured_native_provider(self):
        name, phrase = "speaker", "sample notebook phrase"
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", name, phrase)
        for provider, key, allowed in (("openai", "synthetic-voice", True), ("openai", "", False),
                                       ("compatible", "synthetic-voice", False), ("codex", "synthetic-voice", False),
                                       ("offline", "synthetic-voice", False)):
            with self.subTest(provider=provider), patch.dict(os.environ, HUIHUI_OPEN_PROVIDER=provider, OPENAI_API_KEY=key), \
                    patch.object(accounts, "ITERATIONS", 2):
                login, data = self.request("POST", "/api/login", data={"username":name, "password":phrase})
                self.assertEqual(login.status, 200)
                cookie = SimpleCookie(login.getheader("Set-Cookie"))["huihui_open_session"].OutputString(attrs=[])
                for payload in (data, self.request("GET", "/api/session", cookie=cookie)[1]):
                    self.assertIs(json.loads(payload)["voiceEnabled"], allowed)
                    self.assertNotIn(b"synthetic-voice", payload)

    def test_offline_question_is_saved_once_and_can_be_retried(self):
        name, phrase = "learner", "sample notebook phrase"
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", name, phrase)
            user, token = accounts.login_session(name, phrase)
        owner = {"user": user[0], "cookie": "huihui_open_session=" + token}
        rid = str(uuid.uuid4())
        payload = {"id":rid, "question":"2+3=?"}
        self.server.offline = True
        with patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="offline", OPENAI_API_KEY="synthetic"), \
                patch("tutor._request") as request, patch("tutor.codex_output") as cli, \
                patch("jobs.start_answers") as start:
            response, body = self.request("POST", "/api/questions", data=payload, **owner)
            self.assertEqual(response.status, 200)
            record = json.loads(body)["record"]
            self.assertIn("离线", record["events"][0]["error"])
            status = json.loads(self.request("GET", f"/api/tutor/{rid}/{rid}", **owner)[1])
            self.assertEqual(status["state"], "failed")
            self.assertIn("离线", status["error"])
            self.assertEqual(self.request("POST", "/api/questions", data=payload, **owner)[0].status, 200)
            self.assertEqual([item["question"] for item in accounts.list_records(user[0])], [payload["question"]])
            request.assert_not_called()
            cli.assert_not_called()
            start.assert_not_called()
        self.server.offline = False
        headers = {"Host":"127.0.0.1:8747", "X-Huihui-Enqueue":rid}
        with patch("jobs.reply", return_value={"answer":"5","steps":[],"tip":""}) as model:
            # A replay with the original timestamp is ignored. A phone behind
            # the server clock can explicitly retry by advancing it by 1 ms.
            turn = record["events"][0]
            turn["error"] = ""
            path = f"/api/records/{rid}"
            self.assertEqual(self.request("PUT", path, headers=headers, data=record, **owner)[0].status, 200)
            self.assertIn("离线", accounts.get_record(user[0], rid)["events"][0]["error"])
            model.assert_not_called()
            turn["recentRequestedAt"] += 1
            self.assertEqual(self.request("PUT", path, headers=headers, data=record, **owner)[0].status, 200)
            retry = {"recordId":rid, "eventId":rid, "question":payload["question"], "mode":"solve"}
            progress = {"Host":headers["Host"], "X-Notebook-Progress":"1"}
            response, _ = self.request("POST", "/api/tutor", headers=progress, data=retry, **owner)
            self.assertIn(response.status, (200, 202))
            deadline = time.monotonic() + 3
            while jobs._pumps and time.monotonic() < deadline:
                time.sleep(.01)
            status = json.loads(self.request("GET", f"/api/tutor/{rid}/{rid}", headers=progress, **owner)[1])
            self.assertEqual(status["state"], "done")
            model.assert_called_once()
        self.assertEqual(accounts.get_record(user[0], rid)["events"][0]["reply"]["answer"], "5")

    def test_offline_requests_leave_existing_queues_untouched(self):
        with patch.object(accounts, "ITERATIONS", 2):
            accounts._owner_change("add", "learner", "sample notebook phrase")
            user, token = accounts.login_session("learner", "sample notebook phrase")
        owner = {"user":user[0], "cookie":"huihui_open_session=" + token}
        rid, new_id = str(uuid.uuid4()), str(uuid.uuid4())
        payload = {"id":rid, "question":"1+2=?"}
        with patch("jobs.start_answers"):
            self.assertEqual(self.request("POST", "/api/questions", data=payload, **owner)[0].status, 200)
        with jobs._queue(jobs._directory()) as db:
            queued = db.execute("SELECT * FROM pending").fetchall()
        self.assertEqual(len(queued), 1)
        self.server.offline = True
        headers = {"Host":"127.0.0.1:8747", "X-Notebook-Progress":"1"}
        with patch("jobs.start_answers") as start, patch("server.batch_work.start") as batches:
            status = self.request("GET", f"/api/tutor/{rid}/{rid}", headers=headers, **owner)
            self.assertEqual(json.loads(status[1])["state"], "interrupted")
            self.assertEqual(self.request("POST", "/api/questions", data=payload, **owner)[0].status, 200)
            resume = {"recordId":rid, "eventId":rid, "question":payload["question"], "mode":"solve"}
            self.assertEqual(self.request("POST", "/api/tutor", data=resume, headers=headers, **owner)[0].status, 202)
            marker = {**headers, "X-Huihui-Enqueue":rid}
            record = accounts.get_record(user[0], rid)
            response, _ = self.request("PUT", f"/api/records/{rid}", data=record, headers=marker, **owner)
            self.assertEqual(response.status, 200)
            fresh = {"id":new_id, "question":"3+4=?"}
            self.assertEqual(self.request("POST", "/api/questions", data=fresh, **owner)[0].status, 200)
            self.assertIn("离线", accounts.get_record(user[0], new_id)["events"][0]["error"])
            self.assertFalse(accounts.get_record(user[0], rid)["events"][0].get("error"))
            for method, suffix in (("PUT", ""), ("POST", "/actions")):
                response, _ = self.request(method, f"/api/batches/{rid}{suffix}", data={"action":"retry"}, **owner)
                self.assertEqual(response.status, 409)
            batches.assert_not_called()
            start.assert_not_called()
        with jobs._queue(jobs._directory()) as db:
            self.assertEqual(db.execute("SELECT * FROM pending").fetchall(), queued)

    def test_local_host_and_origin_must_match_the_listener(self):
        host = "127.0.0.1:8747"
        for headers in ({"Host":"other.invalid:8747"}, {"Host":host, "Origin":"http://" + host},
                        {"Host":host, "Origin":"https://other.invalid:8747"},
                        {"Host":host, "host":host}, {"Host":host, "Origin":"https://" + host, "origin":"null"}):
            with self.subTest(headers=headers):
                self.assertEqual(self.request("GET", "/api/session", headers=headers)[0].status, 403)
        local = {"Host":host, "Origin":"https://" + host}
        self.assertEqual(self.request("GET", "/api/session", headers=local)[0].status, 200)

    def test_startup_initializes_empty_store_and_refuses_unrelated_database(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "new" / "private"
            with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=str(path)):
                with accounts.database(startup=True):
                    pass
                self.assertFalse(json.loads(self.request("GET", "/api/session")[1])["configured"])
                database = path / "shiti.sqlite3"
                database.unlink()
                with sqlite3.connect(database) as other:
                    other.execute("CREATE TABLE other (name TEXT)")
                other.close()
                database.chmod(0o600)
                with self.assertRaises(sqlite3.DatabaseError), accounts.database(startup=True):
                    self.fail("foreign database opened")
                with sqlite3.connect(database) as check:
                    self.assertEqual(check.execute("SELECT name FROM sqlite_master").fetchall(), [("other",)])
                check.close()

    def test_login_and_switching_accounts_keeps_private_records_separate(self):
        with patch.object(accounts, "ITERATIONS", 2):
            cookies, users = [], []
            for name in ("one", "two"):
                accounts._owner_change("add", name, "sample notebook phrase")
                previous = cookies[-1] if cookies else None
                login, data = self.request("POST", "/api/login", cookie=previous,
                                           data={"username": name, "password": "sample notebook phrase"})
                self.assertEqual(login.status, 200)
                cookie = SimpleCookie(login.getheader("Set-Cookie"))["huihui_open_session"]
                self.assertTrue(cookie["secure"] and cookie["httponly"])
                self.assertEqual(cookie["samesite"], "Strict")
                cookies.append(cookie.OutputString(attrs=[]))
                users.append(json.loads(data)["userId"])
        record_id = str(uuid.uuid4())
        accounts.put_record(users[0], record_id,
                            {"id": record_id, "question": "题", "events": [], "known": False, "created": 1})
        self.assertEqual(self.request("GET", "/api/records", cookie=cookies[0], user=users[0])[0].status, 401)
        self.assertEqual(self.request("GET", "/api/records", cookie=cookies[1], user=users[0])[0].status, 403)
        valid, data = self.request("GET", "/api/records", cookie=cookies[1], user=users[1])
        self.assertEqual(valid.status, 200)
        self.assertEqual(json.loads(data), {"records": []})

    def test_draft_cycle_is_stable_per_session_and_cannot_authenticate(self):
        with patch.object(accounts, "ITERATIONS", 2):
            name, phrase = "draft-student", "sample notebook phrase"
            accounts._owner_change("add", name, phrase)
            cycles = []
            # The two sessions are concurrently valid for the same student.
            for _ in range(2):
                login, result = self.request("POST", "/api/login", data={"username": name, "password": phrase})
                cookie = SimpleCookie(login.getheader("Set-Cookie"))["huihui_open_session"]
                cycle = json.loads(result)["draftCycle"]
                self.assertRegex(cycle, r"^[0-9a-f]{32}$")
                self.assertNotEqual(cycle, accounts._token_digest(cookie.value).hex())
                self.assertIsNone(accounts.get_session(cycle))
                _, session = self.request("GET", "/api/session", cookie=cookie.OutputString(attrs=[]))
                self.assertEqual(json.loads(session)["draftCycle"], cycle)
                cycles.append(cycle)
            self.assertNotEqual(*cycles)
            _, anonymous = self.request("GET", "/api/session")
            self.assertNotIn("draftCycle", json.loads(anonymous))
