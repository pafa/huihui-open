from html.parser import HTMLParser
from http.cookies import SimpleCookie
from io import BytesIO
import json
import os
from pathlib import Path
import struct
import tempfile
import threading
import time
from unittest.mock import patch
import uuid

import accounts
import public_origin
from test_server import ServerRequests
from server import Handler
from tutor import TutorError


class PublicOriginTest(ServerRequests):
    def setUp(self):
        super().setUp()
        self.server.public = True
        self.server.secure = False
        self.server.login_limits = public_origin.LoginLimits(accounts.data_directory())
        self.server.public_host = "notebook.example.invalid"
        self.headers = {"Host": self.server.public_host, "X-Forwarded-Proto": "https",
                        "CF-Connecting-IP": "192.0.2.10", "Origin": "https://" + self.server.public_host}
        fast = patch.object(accounts, "ITERATIONS", 2)
        fast.start()
        self.addCleanup(fast.stop)

    def login(self, name):
        accounts._owner_change("add", name, "private fixture")
        response, data = self.request("POST", "/api/login", headers=self.headers,
                                      data={"username": name, "password": "private fixture"})
        self.assertEqual(response.status, 200)
        cookie = SimpleCookie(response.getheader("Set-Cookie"))["__Host-huihui_open_session"]
        self.assertTrue(cookie["secure"] and cookie["httponly"] and not cookie["domain"])
        return {"cookie": cookie.OutputString(attrs=[]), "user": json.loads(data)["userId"], "headers": self.headers}

    def test_exact_origin_and_private_health(self):
        get_headers = dict(self.headers)
        del get_headers["Origin"]
        self.assertEqual(self.request("GET", "/", headers=get_headers)[0].status, 200)
        res, payload = self.request("GET", "/api/health", headers=get_headers)
        self.assertEqual(res.status, 200)
        self.assertEqual(set(json.loads(payload)), {"product", "release"})
        for value, status in ((self.server.identity["instance"], 200), ("another-instance", 412)):
            self.assertEqual(self.request("GET", "/api/health",
                                         headers={**get_headers, "X-Notebook-Instance": value})[0].status, status)
        self.assertEqual(self.request("GET", "/api/records", headers=self.headers)[0].status, 401)
        self.assertEqual(self.request("POST", "/api/login", data={}, headers=get_headers)[0].status, 403)
        for name, value in (("Host", "localhost:8747"), ("Origin", "https://wrong.example"),
                            ("X-Forwarded-Proto", "http"), ("CF-Connecting-IP", "")):
            with self.subTest(name=name):
                wrong = {**self.headers, name: value}
                self.assertEqual(self.request("GET", "/api/session", headers=wrong)[0].status, 403)

    def test_page_and_lazy_assets_follow_the_served_release(self):
        prefix = "/assets/" + self.server.identity["release"] + "/"
        page, html = self.request("GET", "/", headers=self.headers)
        self.assertEqual(page.getheader("Cache-Control"), "no-cache")
        for name in ("style.css", "guest.css", "entry.js"):
            self.assertIn(('"' + prefix + name + '"').encode(), html)
        for name in ("style.css", "entry.js", "main.js", "changelog.js", "changelog.css", "vendor/marked-18.0.9.js"):
            with self.subTest(name=name):
                resource, content = self.request("GET", prefix + name, headers=self.headers)
                original, expected = self.request("GET", "/" + name, headers=self.headers)
                self.assertEqual((resource.status, original.status, content), (200, 200, expected))
                self.assertIn("immutable", resource.getheader("Cache-Control"))
                self.assertIn("private", original.getheader("Cache-Control"))

        # A deployment can change an imported module while the HTML file stays identical.
        new_release = "a" * 64
        self.server.identity["release"] = new_release
        refreshed, new_html = self.request("GET", "/", headers={**self.headers, "If-None-Match": page.getheader("ETag")})
        self.assertEqual(refreshed.status, 200)
        self.assertIn(f'"/assets/{new_release}/entry.js"'.encode(), new_html)
        retry, _ = self.request("GET", prefix + "changelog.js", headers=self.headers)
        self.assertEqual(retry.status, 307)
        self.assertEqual(retry.getheader("Location"), f"/assets/{new_release}/changelog.js")
        self.assertEqual(retry.getheader("Cache-Control"), "no-store")

    def test_public_site_icons_match_the_shell_and_their_native_sizes(self):
        prefix = "/assets/" + self.server.identity["release"] + "/"
        _, html = self.request("GET", "/", headers=self.headers)
        links = {}

        class HeadLinks(HTMLParser):
            def handle_starttag(self, tag, attrs):
                if tag == "link":
                    link = dict(attrs)
                    links[link.get("href")] = link

        HeadLinks().feed(html.decode())
        for name, relation, sizes, mime in (
            ("favicon.ico", "icon", "16x16 32x32 48x48", "image/vnd.microsoft.icon"),
            ("favicon-32.png", "icon", "32x32", "image/png"),
            ("apple-touch-icon.png", "apple-touch-icon", "180x180", "image/png"),
        ):
            with self.subTest(name=name):
                icon = links[prefix + name]
                self.assertEqual((icon["rel"], icon["sizes"], icon["type"]), (relation, sizes, mime))
                response, data = self.request("GET", "/" + name, headers=self.headers, encoding="gzip")
                versioned, content = self.request("GET", prefix + name, headers=self.headers)
                self.assertEqual((response.status, versioned.status, content), (200, 200, data))
                self.assertEqual(response.getheader("Content-Type"), mime)
                self.assertIsNone(response.getheader("Content-Encoding"))
                self.assertIn("no-cache", response.getheader("Cache-Control"))
                self.assertIn("immutable", versioned.getheader("Cache-Control"))
                if name.endswith(".ico"):
                    self.assertEqual(struct.unpack_from("<HHH", data), (0,1,3))
                    self.assertEqual({struct.unpack_from("BB", data, 6+16*n) for n in range(3)}, {(16,16),(32,32),(48,48)})
                else:
                    self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
                    self.assertEqual(struct.unpack_from(">II", data, 16), tuple(map(int, sizes.split("x"))))

    def test_public_parser_error_uses_standard_reason_and_safe_method_in_log(self):
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.wfile = BytesIO()
        handler.request_version = "HTTP/1.1"
        handler.command = "sample-private-value"
        with patch.object(handler, "log_message") as logger:
            handler.send_error(400, "sample-private-parser-detail")
            lines = [args[0] % args[1:] for args, _ in logger.call_args_list]
        self.assertIn("OTHER 400", lines)
        self.assertIn(b"400 Bad Request", handler.wfile.getvalue())
        self.assertNotIn("sample-private", "\n".join(lines))
        self.assertNotIn(b"sample-private", handler.wfile.getvalue())

    def test_proxy_requires_its_own_store_and_explicit_dns_host(self):
        with tempfile.TemporaryDirectory() as root, patch.object(Path, "home", return_value=Path(root)):
            local = accounts.default_data_directory("darwin")
            local.mkdir(parents=True)
            alias = Path(root) / "alias"
            alias.symlink_to(local, target_is_directory=True)
            clean = {"HUIHUI_OPEN_PUBLIC_HOST": self.server.public_host.upper()}
            with patch.dict(os.environ, clean, clear=True):
                for value in ("", "relative", str(local), str(alias), str(alias / "nested")):
                    with self.subTest(value=value), patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=value), self.assertRaises(ValueError):
                        public_origin.check_configuration()
                with patch.dict(os.environ, HUIHUI_OPEN_DATA_DIR=root):
                    self.assertEqual(public_origin.check_configuration(), self.server.public_host)
                    for host in ("", "localhost", "127.0.0.1", "*." + self.server.public_host,
                                 "https://test.invalid", "test.invalid:443", "test.invalid/path",
                                 "test.invalid@other.invalid", "a..invalid", "-a.invalid", "a-.invalid"):
                        with self.subTest(host=host), patch.dict(os.environ, HUIHUI_OPEN_PUBLIC_HOST=host), self.assertRaises(ValueError):
                            public_origin.check_configuration()

    def test_attempt_limits_survive_restart_and_separate_students_and_sources(self):
        limits = self.server.login_limits
        with patch.object(public_origin.time, "time", return_value=10_000):
            for index in range(5):
                limits.reserve("Student", f"192.0.2.{index + 1}")
            reopened = public_origin.LoginLimits(accounts.data_directory())
            with self.assertRaises(TutorError) as blocked:
                reopened.reserve(" ＳＴＵＤＥＮＴ ", "198.51.100.10")
            self.assertEqual(blocked.exception.status, 429)
            ticket = reopened.reserve("classmate", "192.0.2.1")
            reopened.success(ticket)
            for index in range(24):
                reopened.reserve("other-" + str(index), "192.0.2.88")
            with self.assertRaises(TutorError):
                reopened.reserve("different", "192.0.2.88")
            reopened.success(reopened.reserve("different", "192.0.2.89"))
        with patch.object(public_origin.time, "time", return_value=10_901):
            reopened.success(reopened.reserve("student", "192.0.2.1"))

    def test_saved_followup_runs_without_a_second_browser_request(self):
        student = self.login("queued-student")
        rid, first, dormant, eid = (str(uuid.uuid4()) for _ in range(4))
        result = {"answer":"五", "steps":[], "tip":""}
        item = {"id":rid, "question":"二加三", "created":1, "known":False, "events":[
            {"id":first, "mode":"solve", "reply":result},
            {"id":dormant, "mode":"followup", "message":"旧草稿", "recentRequestedAt":2},
            {"id":eid, "mode":"followup", "message":"为什么？", "recentRequestedAt":3}]}
        path = f"/api/records/{rid}"
        def save(marker):
            headers = {**student["headers"], "X-Huihui-Enqueue":marker}
            return self.request("PUT",path,data=item,**{**student,"headers":headers})[0].status
        self.assertEqual(save(f"{eid},{eid}"),400)
        self.assertIsNone(accounts.get_record(student["user"],rid))
        with patch("jobs.reply", return_value=result) as model:
            self.assertEqual(save(eid),200)
            self.assertEqual(save(eid),200)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                saved = accounts.get_record(student["user"],rid)
                if saved["events"][-1].get("reply"):
                    break
                time.sleep(.01)
            self.assertEqual(saved["events"][-1].get("reply"),result)
            self.assertNotIn("reply", saved["events"][1])
            model.assert_called_once()
            data = model.call_args.args[0]
            self.assertEqual((data["message"], data["history"]),("为什么？",[{"role":"assistant","text":"五"}]))

    def test_recent_read_confirmations_belong_to_one_completed_turn_and_one_account(self):
        owner, other = self.login("reader"), self.login("neighbor")
        rid, old, active, follow = (str(uuid.uuid4()) for _ in range(4))
        path = f"/api/records/{rid}"
        receipt = path + "/read/" + active
        answer = {"answer":"5", "tip":"", "steps":[]}
        events = [{"id":old,"mode":"solve","reply":answer},
                  {"id":active,"mode":"followup","recentRequestedAt":11},
                  {"id":follow,"mode":"followup","recentRequestedAt":12,"reply":answer}]
        item = {"id":rid,"question":"2+3?","created":1,"known":False,"events":events}
        self.assertEqual(self.request("PUT",path,data=item,**owner)[0].status,200)
        self.assertEqual(self.request("POST",receipt,data={},headers=self.headers)[0].status,401)
        self.assertEqual(self.request("POST",receipt,data={},**other)[0].status,404)
        self.assertEqual(self.request("POST",path+"/read/"+old,data={},**owner)[0].status,409)
        self.assertEqual(self.request("POST",receipt,data={},**owner)[0].status,409)
        events[1]["error"] = "已中断"
        self.assertEqual(self.request("PUT",path,data=item,**owner)[0].status,200)
        self.assertEqual(self.request("POST",receipt,data={},**owner)[0].status,409)
        # An old client can deliver the reply after a newer device started tracking it.
        del events[1]["recentRequestedAt"], events[1]["error"]
        events[1]["reply"] = answer
        self.assertEqual(self.request("PUT",path,data=item,**owner)[0].status,200)
        self.assertEqual(self.request("POST",receipt,data={},**owner)[0].status,200)
        revision = accounts.records_revision(owner["user"])
        self.assertEqual(self.request("POST",receipt,data={},**owner)[0].status,200)
        self.assertEqual(accounts.records_revision(owner["user"]), revision)
        self.assertEqual(self.request("PUT",path,data=item,**owner)[0].status,200)
        fresh = json.loads(self.request("GET","/api/records",**owner)[1])["records"][0]["events"]
        self.assertEqual(fresh[1]["recentRequestedAt"],11)
        self.assertIs(fresh[1]["recentRead"],True)
        self.assertNotIn("recentRead",fresh[0])
        self.assertNotIn("recentRead",fresh[2])

    def test_pending_generation_returns_immediately_and_is_recoverable_by_its_owner(self):
        first = self.login("student")
        other = self.login("classmate")
        rid, eid = (str(uuid.uuid4()) for _ in range(2))
        path = f"/api/tutor/{rid}/{eid}"
        request = {"recordId": rid, "eventId": eid, "mode": "solve", "question": "2+3?"}
        item = {"id": rid, "question": "2+3?", "known": False, "created": 1, "events": [{"id": eid, "mode": "solve"}]}
        self.assertEqual(self.request("PUT", "/api/records/" + rid, data=item, **first)[0].status, 200)
        self.assertEqual(json.loads(self.request("GET", path, **first)[1])["state"], "interrupted")
        entered, release = threading.Event(), threading.Event()
        answer = {"answer": "5", "steps": [], "tip": ""}

        def generate(data):
            entered.set()
            if not release.wait(3):
                raise RuntimeError("request held open")
            return answer

        with patch("jobs.reply", side_effect=generate) as model:
            try:
                self.assertEqual(self.request("POST", "/api/tutor", data=request, **first)[0].status, 202)
                self.assertTrue(entered.wait(2))
                self.assertEqual(self.request("POST", "/api/tutor", data=request, **first)[0].status, 202)
                self.assertEqual(json.loads(self.request("GET", path, **first)[1])["state"], "pending")
                self.assertEqual(self.request("GET", path, **other)[0].status, 404)
            finally:
                release.set()
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                result = json.loads(self.request("GET", path, **first)[1])
                if result["state"] == "done":
                    break
                time.sleep(.01)
            self.assertEqual(result, {"state": "done", "reply": answer})
            repeat, body = self.request("POST", "/api/tutor", data=request, **first)
            self.assertEqual((repeat.status, json.loads(body)), (200, answer))
            self.assertEqual(model.call_count, 1)

    def test_progress_is_live_scoped_to_login_and_saved_only_after_completion(self):
        first, other = self.login("stream-student"), self.login("another-student")
        rid, eid = (str(uuid.uuid4()) for _ in range(2))
        path = f"/api/tutor/{rid}/{eid}"
        item = {"id": rid, "question": "2+3?", "known": False, "created": 1, "events": [{"id": eid, "mode": "solve"}]}
        payload = {"recordId": rid, "eventId": eid, "mode": "solve", "question": item["question"]}
        self.request("PUT", "/api/records/" + rid, data=item, **first)
        published, release = threading.Event(), threading.Event()
        complete = {"answer": "5，因为 2+3=5。", "steps": [], "tip": ""}

        def generate(_, *, on_delta):
            on_delta("5")
            published.set()
            if not release.wait(5):
                raise RuntimeError("test timeout")
            return complete

        def request_as(account, method, url, name, value, data=None):
            args = {**account, "headers": {**account["headers"], name: value}}
            res, body = self.request(method, url, data=data, **args)
            return res.status, json.loads(body)

        with patch("jobs.reply", side_effect=generate) as model:
            try:
                self.assertEqual(request_as(first, "POST", "/api/tutor", "X-Notebook-Progress", "1", payload),
                                 (202, {"state": "pending", "delivery": "progress"}))
                self.assertTrue(published.wait(3))
                _, update = request_as(first, "GET", path, "X-Notebook-Cursor", "0")
                self.assertEqual((update["state"], update["delta"]), ("pending", "5"))
                self.assertNotIn("reply", accounts.get_record(first["user"], rid)["events"][0])
                self.assertEqual(request_as(other, "GET", path, "X-Notebook-Cursor", update["cursor"])[0], 404)
                self.assertEqual(request_as(first, "GET", path, "X-Notebook-Cursor", "invalid")[0], 400)
                with patch("jobs.WAIT_SECONDS", .01):
                    _, quiet = request_as(first, "GET", path, "X-Notebook-Cursor", update["cursor"])
                self.assertEqual((quiet["cursor"], quiet["delta"]), (update["cursor"], ""))
                self.assertEqual(request_as(first, "POST", "/api/tutor", "X-Notebook-Progress", "1", payload)[0], 202)
                stale_cursor = "1" * 16 + ".9"
                reset = request_as(first, "GET", path, "X-Notebook-Cursor", stale_cursor)[1]
                self.assertEqual((reset["delta"], reset["reset"]), ("5", True))
            finally:
                release.set()
            _, terminal = request_as(first, "GET", path, "X-Notebook-Cursor", update["cursor"])
            self.assertEqual(terminal, {"state": "done", "reply": complete})
            self.assertEqual(accounts.get_record(first["user"], rid)["events"][0]["reply"], complete)
            self.assertEqual(model.call_count, 1)

    def test_interrupted_upstream_discards_the_preview_and_keeps_the_saved_question(self):
        student = self.login("stream-error-fixture")
        rid, eid = (str(uuid.uuid4()) for _ in range(2))
        path = f"/api/tutor/{rid}/{eid}"
        question = "合成题"
        item = {"id": rid, "question": question, "known": False, "created": 1, "events": [{"id": eid, "mode": "solve"}]}
        self.request("PUT", "/api/records/" + rid, data=item, **student)
        payload = {"recordId": rid, "eventId": eid, "mode": "solve", "question": question}
        published, release = threading.Event(), threading.Event()

        def generate(_, *, on_delta):
            on_delta("这段尚未写完")
            published.set()
            if not release.wait(5):
                raise RuntimeError("test timeout")
            raise TutorError(502, "模型返回的回答不完整，请重试。")

        def fetch(cursor):
            headers = {**student["headers"], "X-Notebook-Cursor": cursor}
            resp, body = self.request("GET", path, **{**student, "headers": headers})
            self.assertEqual(resp.status, 200)
            return json.loads(body)

        with patch("jobs.reply", side_effect=generate) as model:
            headers = {**student["headers"], "X-Notebook-Progress": "1"}
            try:
                response, _ = self.request("POST", "/api/tutor", data=payload, **{**student, "headers": headers})
                self.assertEqual(response.status, 202)
                self.assertTrue(published.wait(2))
                live = fetch("0")
                self.assertEqual(live["delta"], "这段尚未写完")
            finally:
                release.set()
            failure = fetch(live["cursor"])
            self.assertEqual(failure, {"state": "failed", "error": "模型返回的回答不完整，请重试。"})
            self.assertEqual(fetch("0"), failure)
            self.assertEqual(model.call_count, 1)
        saved = accounts.get_record(student["user"], rid)
        self.assertEqual(saved["question"], question)
        self.assertNotIn("reply", saved["events"][0])
        self.assertNotIn("这段尚未写完", json.dumps(saved, ensure_ascii=False))

    def test_long_poll_rechecks_a_session_revoked_while_waiting(self):
        first = self.login("another-fixture")
        rid, eid = (str(uuid.uuid4()) for _ in range(2))

        def during(*args, **kwargs):
            accounts._owner_change("disable", "another-fixture")
            return {"state": "pending", "delta": "private fixture answer"}

        headers = {**first["headers"], "X-Notebook-Cursor": "0"}
        with patch("server.saved_status", side_effect=during):
            resp, body = self.request("GET", f"/api/tutor/{rid}/{eid}", **{**first, "headers": headers})
        self.assertEqual(resp.status, 401)
        self.assertNotIn(b"private fixture answer", body)
