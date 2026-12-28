"""Serve the private notebook on this Mac, optionally over LAN HTTPS."""
import argparse
import base64
import gzip
from functools import lru_cache
import hmac
import ipaddress
import json
import mimetypes
import re
import socket
import sqlite3
import ssl
import tempfile
import threading
import time
import webbrowser
from collections import deque
from http.cookies import SimpleCookie, CookieError
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

import accounts
import batch_work
import profiles
import public_origin
import voice
from classification import confirm_record, start_worker
from jobs import CURSOR, QueueFull, saved_status, solve_saved, start_answers
from public_assets import public_assets
from runtime_identity import LAN_PORT, LOCAL_PORT, PUBLIC_PORT, service_identity
from tutor import TutorError, checked_input, decode_photo, validate_provider, verified_photo

WEB = Path(__file__).resolve().parent / "web"
MAX_BODY = 8 * 1024 * 1024
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
BATCH = re.compile(rf"/api/batches/({UUID})(/actions)?")
OBJECT = re.compile(rf"/api/(records|pictures)/({UUID})")
RESTORE = re.compile(rf"/api/trash/({UUID})/restore")
TUTOR_STATUS = re.compile(rf"/api/tutor/({UUID})/({UUID})")
READ_REPLY = re.compile(rf"/api/records/({UUID})/read/({UUID})")
CONFIRM = re.compile(rf"/api/records/({UUID})/confirm")
VERSIONED_ASSET = re.compile(r"/assets/([a-f0-9]{64})/((?:vendor/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:js|css|png|ico))")
SHELL_ASSETS = re.compile(rb'((?:href|src)=")/(?=[a-zA-Z0-9_-]+\.(?:js|css|png|ico)")')
LOGIN_LOCK = threading.Lock()
LOGIN_ATTEMPTS = {}


@lru_cache(maxsize=48)
def static_content(path, version, compress, shell_release=None):
    data = path.read_bytes()
    if shell_release:
        # Relative module imports and lazy styles inherit this same release directory.
        data = SHELL_ASSETS.sub(rb'\g<1>/assets/' + shell_release.encode("ascii") + b'/', data)
    return gzip.compress(data, compresslevel=5, mtime=0) if compress else data


class NotebookServer(ThreadingHTTPServer):
    # Browsers fetch several font subsets and modules together on a cold page.
    request_queue_size = socket.SOMAXCONN


class Handler(BaseHTTPRequestHandler):
    @property
    def public(self):
        return getattr(self.server, "public", False)

    @property
    def offline(self):
        return getattr(self.server, "offline", False)

    def log_request(self, code="-", size="-"):
        # Local terminal logs can also end up in issue reports. Omit user URLs and queries.
        method = self.command if self.command in ("GET", "HEAD", "POST", "PUT", "DELETE") else "OTHER"
        self.log_message("%s %s", method, code)

    def send_error(self, code, message=None, explain=None):
        # The HTTP parser can include the raw request line in an error reason.
        super().send_error(code)

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def respond(self, code, content, mime, cookie=None, cache="no-store", etag=None, gz=False, location=None, retry_after=None):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", cache)
        if retry_after is not None:
            self.send_header("Retry-After", str(retry_after))
        self.send_header("Referrer-Policy", "no-referrer")
        if self.public:
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        pdf_worker = self.path.split("?", 1)[0] == "/vendor/pdfjs-5.6.205/pdf.worker.js"
        worker_policy = "script-src 'self' 'wasm-unsafe-eval'; " if pdf_worker else ""
        self.send_header("Content-Security-Policy", worker_policy + "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; form-action 'self'")
        if etag:
            self.send_header("ETag", etag)
            self.send_header("Vary", "Accept-Encoding")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        if location:
            self.send_header("Location", location)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    def send_json(self, code, result, cookie=None, etag=None, retry_after=None):
        self.respond(code, json.dumps(result, ensure_ascii=False, allow_nan=False).encode(), "application/json; charset=utf-8", cookie, etag=etag, retry_after=retry_after)

    def token(self):
        try:
            name = "__Host-huihui_open_session" if self.public else "huihui_open_session"
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(name)
            return cookie.value if cookie else None
        except CookieError:
            return None

    def session_cookie(self, token):
        name = "__Host-huihui_open_session" if self.public else "huihui_open_session"
        cookie = f"{name}={token}; Path=/; Max-Age={accounts.SESSION_SECONDS if token else 0}; HttpOnly; SameSite=Strict"
        return cookie + ("; Secure" if self.server.secure or self.public else "")

    def body(self, max_bytes=MAX_BODY):
        if self.headers.get_content_type() != "application/json":
            raise TutorError(415, "请使用 JSON 提交。")
        try:
            length = int(self.headers.get("Content-Length", ""))
            if length <= 0 or length > max_bytes:
                raise TutorError(413, "请求过大或为空。")
            data = json.loads(self.rfile.read(length).decode())
            if not isinstance(data, dict):
                raise ValueError()
            # Reject invalid Unicode before it reaches SQLite or an HTTP response.
            json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
            return data
        except (ValueError, RecursionError, socket.timeout):
            raise TutorError(400, "提交内容无效，请重试。") from None

    def login(self):
        data = self.body(32768 if self.public else MAX_BODY)
        if self.public:
            ticket = self.server.login_limits.reserve(data.get("username"), self.visitor_address)
        else:
            ip = self.client_address[0]
            now = time.monotonic()
            with LOGIN_LOCK:
                attempts = LOGIN_ATTEMPTS.setdefault(ip, deque())
                while attempts and now - attempts[0] > 90:
                    attempts.popleft()
                if len(attempts) >= 8:
                    raise TutorError(429, "尝试次数较多，请稍后再登录。")
                attempts.append(now)
        session = accounts.login_session(data.get("username"), data.get("password"), self.headers.get("User-Agent"))
        if not session:
            raise TutorError(401, "账号或密码不正确，或账号已停用。")
        if self.public:
            self.server.login_limits.success(ticket)
        else:
            with LOGIN_LOCK:
                LOGIN_ATTEMPTS.pop(ip, None)
        accounts.end_session(self.token())
        user, token = session
        self.send_json(200, self.session_info(user, token), self.session_cookie(token))

    def session_info(self, user, token=None):
        setup = {} if self.public else {"localSetup": True, "offline": self.offline}
        if not user:
            return {**setup, "userId": None, "username": None, "configured": accounts.has_accounts()}
        # A domain-separated, 128-bit label for tab drafts. Only the validated
        # login secret is the HMAC key. This label is never accepted as a token.
        cycle = hmac.digest(token.encode("ascii"), b"huihui/draft-cycle/v1", "sha256")[:16].hex()
        return {**setup, "userId": user[0], "username": user[1], "configured": True,
                "draftCycle": cycle, "profile": profiles.read(user[0]), "voiceEnabled": voice.enabled()}

    def save_profile(self, uid):
        data = self.body()
        avatar = None
        if data.get("avatar") is not None:
            url = data["avatar"]
            if not isinstance(url, str) or len(url) > 90_000:
                raise TutorError(413, "头像过大，请重新选图。")
            try:
                avatar = decode_photo(url)
                with tempfile.TemporaryDirectory() as work:
                    verified_photo(work, avatar, max_edge=256)
            except TutorError as error:
                raise TutorError(error.status, "头像图片无法读取，请重新选图。") from None
        try:
            return self.send_json(200, profiles.save(uid, data, avatar))
        except profiles.ProfileChanged:
            raise TutorError(409, "资料已在其他页面更新，请重新载入后再修改。") from None

    def asset_path(self, name):
        asset = WEB / name
        if asset not in self.server.assets or asset.resolve() != asset or not asset.is_file():
            raise TutorError(404, "页面不存在。")
        return asset

    def api(self, path):
        verb = self.command
        if verb == "GET" and path == "/api/health":
            if self.public:
                identity = self.server.identity
                expected = self.headers.get("X-Notebook-Instance")
                if expected is not None and not hmac.compare_digest(expected.encode(), identity["instance"].encode()):
                    raise TutorError(412, "服务不匹配。")
                return self.send_json(200, {"product": identity["product"], "release": identity["release"]})
            return self.send_json(200, self.server.identity)
        if path == "/api/login" and verb == "POST":
            return self.login()
        token = self.token()
        user = accounts.get_session(token)
        if path == "/api/session" and verb == "GET":
            return self.send_json(200, self.session_info(user, token))
        if not user:
            raise TutorError(401, "请先登录。")
        uid = user[0]
        if path == "/api/changelog" and verb == "GET":
            return self.send_json(200, json.loads(self.asset_path("changelog.json").read_bytes()))
        # Native <img> requests carry the session cookie. Bind their URL to its owner
        # so that switching accounts cannot show the next student's avatar in an old tab.
        if verb == "GET" and path == f"/api/profile/{uid}/avatar":
            avatar = profiles.read_avatar(uid)
            if avatar is None:
                raise TutorError(404, "该账号使用默认头像。")
            return self.respond(200, avatar, "image/jpeg")
        if self.headers.get("X-Notebook-User") != uid:
            raise TutorError(403, "当前登录账号已变化，请刷新页面。")
        speech = re.fullmatch(r"/api/voice/(dictate|call|check|notes)", path)
        if speech and verb == "POST":
            action = speech.group(1)
            result = voice.run(uid, action, self.body(2800100 if action == "dictate" else 100000))
            if accounts.get_session(token) != user:
                raise TutorError(401, "请先登录。")
            return self.send_json(200, result)
        if path == "/api/batches" and verb == "GET":
            return self.send_json(200, {"batches":batch_work.history(uid)})
        batch_path = BATCH.fullmatch(path)
        if batch_path:
            bid, action = batch_path.groups()
            if not action and verb == "GET":
                return self.send_json(200, {"batch":batch_work.get(uid, bid)})
            if (action and verb == "POST") or (not action and verb == "PUT"):
                payload = self.body(65536)
                if accounts.get_session(token) != user:
                    raise TutorError(401, "请先登录。")
                if self.offline and not (action and payload.get("action") == "dismiss"):
                    raise TutorError(409, "当前为离线模式，请启用模型后再提交批改。")
                batch = (batch_work.change if action else batch_work.create)(uid, bid, payload)
                if not self.offline and batch["status"] in ("queued", "processing"):
                    batch_work.start()
                return self.send_json(200, {"batch":batch})
            raise TutorError(405, "不支持此操作。")
        if path == "/api/devices" and verb == "GET":
            devices = accounts.device_sessions(uid, token)
            if devices is None:
                raise TutorError(401, "请先登录。")
            return self.send_json(200, {"devices":devices})
        device = re.fullmatch(r"/api/devices/([a-f0-9]{32})", path)
        if device and verb == "DELETE":
            if accounts.device_sessions(uid, token, revoke=device.group(1)) is None:
                raise TutorError(401, "请先登录。")
            return self.send_json(200, {"ok":True})
        if path == "/api/profile":
            if verb == "GET":
                return self.send_json(200, profiles.read(uid))
            if verb == "PUT":
                return self.save_profile(uid)
        if verb == "POST" and path == "/api/logout":
            accounts.end_session(self.token())
            return self.send_json(200, {"ok":True}, self.session_cookie(""))
        if verb == "GET" and path == "/api/trash":
            return self.send_json(200, {"records":accounts.list_trash(uid)})
        restore = RESTORE.fullmatch(path)
        if verb == "POST" and restore:
            rid = restore.group(1)
            if not accounts.restore_record(uid, rid):
                raise TutorError(404, "找不到可以恢复的记录。")
            return self.send_json(200, {"ok":True, "id":rid})
        if path == "/api/questions" and verb == "POST":
            data = self.body(65536)
            rid = data.get("id")
            if not isinstance(rid, str) or not re.fullmatch(UUID, rid):
                raise TutorError(400, "题目编号无效。")
            item = accounts.start_question(uid, rid, data.get("question"), data.get("imageIds", []))
            first = next((turn for turn in item["events"] if turn["mode"] == "solve"), None)
            if first and not first.get("reply") and not first.get("error") and not item.get("sourceConversationId"):
                solve_saved(uid, item["id"], first["id"], {"mode":"solve", "fromSavedTurn":True},
                            background=True, progress=True, offline=self.offline)
                if self.offline:
                    item = accounts.get_record(uid, item["id"])
            return self.send_json(200, {"record":item})
        if verb == "GET" and path == "/api/records":
            if detail := self.headers.get("X-Notebook-Item"):
                return self.send_json(200, {"records": accounts.list_records(uid, detail)})
            compact = self.headers.get("X-Notebook-List") == "summary"
            suffix = "-s" if compact else ""
            etag = f'"{uid}-{accounts.records_revision(uid)}{suffix}"'
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "private, no-store")
                self.end_headers()
                return
            result = (accounts.records_index(uid, etag, self.headers.get("If-None-Match"), self.headers.get("X-Notebook-Focus"))
                      if compact else {"records": accounts.list_records(uid)})
            return self.send_json(200, result, etag=etag)
        if verb == "GET":
            status = TUTOR_STATUS.fullmatch(path)
            cursor = self.headers.get("X-Notebook-Cursor")
            if status:
                if cursor is not None and cursor != "0" and not CURSOR.fullmatch(cursor):
                    raise TutorError(400, "请重新连接这段回答。")
                result = saved_status(uid, *status.groups(), cursor=cursor,
                                      progress=self.headers.get("X-Notebook-Progress") == "1", offline=self.offline)
                if cursor is not None and accounts.get_session(token) != user:
                    raise TutorError(401, "请先登录。")
                return self.send_json(200, result)
        if verb == "POST" and (read_turn := READ_REPLY.fullmatch(path)):
            self.body(1024)
            applied = accounts.read_reply(uid, *read_turn.groups())
            if applied is None:
                raise TutorError(404, "找不到这段对话。")
            if not applied:
                raise TutorError(409, "这段回复尚不可标记为已读。")
            return self.send_json(200, {"ok":True})
        if verb == "POST" and (confirmation := CONFIRM.fullmatch(path)):
            change = self.body(1024)
            if accounts.get_session(token) != user:
                raise TutorError(401, "请先登录。")
            confirm_record(uid, confirmation[1], change)
            return self.send_json(200, {"ok":True})
        if verb == "POST" and path == "/api/tutor":
            payload = self.body()
            rid = payload.get("recordId")
            if not isinstance(rid, str):
                raise TutorError(400, "请先保存题目。")
            eid = payload.get("eventId")
            progress = self.headers.get("X-Notebook-Progress") == "1"
            if (self.public or progress) and (not isinstance(eid, str) or not TUTOR_STATUS.fullmatch(f"/api/tutor/{rid}/{eid}")):
                raise TutorError(400, "请先保存这段对话。")
            item = accounts.get_record(uid, rid)
            if not item:
                raise TutorError(404, "找不到这道题。")
            event = next((turn for turn in item["events"] if turn["id"] == eid), None)
            mode = payload.get("mode")
            if mode == "practice":
                if not (event and event.get("reply")):
                    if payload.get("practiceId") or payload.get("relatedPractice"):
                        raise TutorError(409, "请返回原题添加同类练习。")
                    if payload.get("image") or payload.get("images"):
                        raise TutorError(409, "同类练习使用已保存的原题图片，请返回原题添加练习。")
                material = {"mode": mode}
            elif mode == "grade" or (mode == "followup" and event and event.get("relatedPractice")):
                # The saved turn supplies the exercise and student message. Its question is self-contained.
                material = {"mode": mode}
            else:
                ids = accounts.record_picture_ids(item)
                images = [accounts.get_picture(uid, pic_id) for pic_id in ids]
                if not all(images):
                    raise TutorError(409, "原题图片不完整，请检查原图后重试。")
                material = checked_input(payload, stored_images=images)
                if images and material["mode"] == "solve":
                    material["allowDiscussion"] = accounts.notebook_kind(uid, rid) != "question"
            result = solve_saved(uid, rid, eid, material,
                                 background=self.public or progress, progress=progress, offline=self.offline)
            if result is None:
                return self.send_json(202, {"state": "pending", "delivery": "progress"} if progress else {"state": "pending"})
            return self.send_json(200, result)
        match = OBJECT.fullmatch(path)
        if match:
            kind, key = match.groups()
            if kind == "records" and verb == "PUT":
                body = self.body()
                marker = self.headers.get("X-Huihui-Enqueue")
                requested = {}
                if marker is not None:
                    ids = marker.split(",")
                    if (len(ids) > 6 or len(set(ids)) != len(ids) or
                            not all(re.fullmatch(UUID, eid) for eid in ids)):
                        raise TutorError(400, "待处理对话编号无效。")
                    prior = accounts.get_record(uid, key) or {}
                    previous = {turn["id"]:turn for turn in prior.get("events", [])}
                    events = body.get("events") if isinstance(body, dict) else None
                    if isinstance(events, list):
                        for event in events:
                            if isinstance(event, dict) and event.get("id") in ids:
                                stored = previous.get(event["id"], {})
                                if (event.get("reply") or event.get("error")) and not (stored.get("reply") or stored.get("error")):
                                    raise TutorError(409, "这次请求尚未得到后台结果，请刷新后重新提交。")
                                if stored and any(event.get(k) != stored.get(k) for k in
                                                  ("mode", "message", "practiceId", "relatedPractice", "reveal", "imageIds")):
                                    raise TutorError(409, "回合内容已变化，请刷新后重新提交。")
                                stamp = event.get("recentRequestedAt")
                                if type(stamp) is int and 0 < stamp <= 8_640_000_000_000_000:
                                    requested[event["id"]] = stamp
                    if len(requested) != len(ids):
                        raise TutorError(400, "请保存这次对话后再提交。")
                accounts.put_record(uid, key, body)
                if requested:
                    for turn in accounts.get_record(uid, key)["events"]:
                        if (turn["id"] in requested and requested[turn["id"]] == turn.get("recentRequestedAt")
                                and not turn.get("reply") and not turn.get("error")):
                            solve_saved(uid, key, turn["id"], {"mode":turn["mode"], "fromSavedTurn":True},
                                        background=True, progress=True, offline=self.offline)
            elif kind == "records" and verb == "DELETE":
                accounts.delete_record(uid, key)
            elif kind == "pictures" and verb == "PUT":
                raw = decode_photo(self.body().get("url"))
                with tempfile.TemporaryDirectory() as work:
                    verified_photo(work, raw)
                accounts.put_picture(uid, key, raw)
            elif kind == "pictures" and verb == "GET":
                raw = accounts.get_picture(uid, key)
                if raw is None:
                    raise TutorError(404, "找不到这张题图。")
                return self.send_json(200, {"url":"data:image/jpeg;base64," + base64.b64encode(raw).decode()})
            elif kind == "pictures" and verb == "DELETE":
                accounts.remove_picture(uid, key)
            else:
                raise TutorError(405, "不支持此操作。")
            return self.send_json(200, {"ok":True})
        raise TutorError(404, "请求地址不存在。")

    def dispatch(self):
        try:
            if self.public:
                self.visitor_address = public_origin.client_address(
                    self.headers, self.client_address[0], self.command, self.server.public_host)
            else:
                port = self.server.server_port
                hosts = self.headers.get_all("Host", [])
                host = hosts[0].lower() if len(hosts) == 1 else ""
                valid_hosts = {f"{h}:{port}" for h in ("127.0.0.1", "localhost", self.server.server_address[0])}
                protocol = "https" if self.server.secure else "http"
                origins = self.headers.get_all("Origin", [])
                if host not in valid_hosts or origins not in ([], [f"{protocol}://{host}"]):
                    raise TutorError(403, "请从本机错题本页面访问。")
            path = unquote(urlsplit(self.path).path)
            if path.startswith("/api/"):
                return self.api(path)
            if self.command not in ("GET", "HEAD"):
                raise TutorError(405, "不支持此操作。")
            release = self.server.identity["release"]
            versioned = VERSIONED_ASSET.fullmatch(path)
            if versioned:
                requested_release, filename = versioned.groups()
                if requested_release != release:
                    # An open tab may first request a lazy module after a deployment.
                    return self.respond(307, b"", "text/plain", location=f"/assets/{release}/{filename}")
                path = "/" + filename
            asset = self.asset_path(path.lstrip("/") or "index.html")
            mime = mimetypes.guess_type(asset.name)[0] or "application/octet-stream"
            if asset.suffix == ".ico":
                mime = "image/vnd.microsoft.icon"
            elif asset.suffix == ".webp":
                mime = "image/webp"
            if mime.startswith("text/"):
                mime += "; charset=utf-8"
            cache = "no-cache"
            if versioned and self.public:
                cache = "public, max-age=31536000, immutable"
            elif versioned and asset.suffix in (".ico", ".png"):
                # Hash navigation between welcome, login and study reuses these icons.
                cache = "private, max-age=31536000, immutable"
            elif path.startswith("/vendor/"):
                cache = "private, max-age=2592000"
            elif asset.suffix in (".js", ".css", ".png", ".ico"):
                cache = "private, no-cache"
            stat = asset.stat()
            use_gzip = (asset.suffix not in (".woff2", ".png", ".ico", ".webp") and stat.st_size >= 900
                        and "gzip" in self.headers.get("Accept-Encoding", ""))
            version = stat.st_mtime_ns, stat.st_size
            shell_release = release if asset == WEB / "index.html" else None
            etag = f'"{version[0]:x}-{version[1]:x}-{int(use_gzip)}{shell_release or ""}"'
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("Cache-Control", cache)
                self.send_header("ETag", etag)
                self.send_header("Vary", "Accept-Encoding")
                self.end_headers()
                return
            self.respond(200, static_content(asset, version, use_gzip, shell_release), mime, cache=cache, etag=etag, gz=use_gzip)
        except QueueFull as error:
            self.send_json(429, {"error":str(error), "code":"queue_full", "saved":True}, retry_after=2)
        except TutorError as error:
            self.send_json(error.status, {"error":str(error)})
        except (ValueError, TypeError, OverflowError) as error:
            self.send_json(400, {"error":str(error) or "提交内容无效。"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, sqlite3.Error):
            self.send_json(503, {"error":"本机服务暂时无法读写，请稍后重试。"})

    do_HEAD = do_GET = do_POST = do_PUT = do_DELETE = dispatch


def main():
    parser = argparse.ArgumentParser(description="启动会会本地服务")
    parser.add_argument("--port", type=int)
    parser.add_argument("--open", action="store_true")
    parser.add_argument("--public", action="store_true", help="为可信的本机 Cloudflare 代理提供服务，需设置 HUIHUI_OPEN_PUBLIC_HOST")
    parser.add_argument("--lan-ip", help="在指定局域网 IPv4 提供 HTTPS")
    parser.add_argument("--cert", help="设备信任的局域网 TLS 证书")
    parser.add_argument("--key", help="TLS 证书的私钥路径")
    args = parser.parse_args()
    if args.port is None:
        args.port = PUBLIC_PORT if args.public else LAN_PORT if args.lan_ip else LOCAL_PORT
    if args.public and (args.lan_ip or args.cert or args.key or args.open):
        parser.error("公网入口只能由本机可信代理提供 HTTPS。")
    host = args.lan_ip or "127.0.0.1"
    if args.lan_ip:
        addr = ipaddress.IPv4Address(host)
        if not any(addr in ipaddress.ip_network(net) for net in ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16")):
            parser.error("请指定本机的局域网 IPv4 地址。")
        if not args.cert or not args.key:
            parser.error("局域网访问需要 --cert 和 --key 指定内网 HTTPS 证书。")
    try:
        from model_settings import load_settings
        public_host = public_origin.check_configuration() if args.public else None
        load_settings()
        provider = validate_provider()
        if args.public and provider not in ("openai", "compatible"):
            raise ValueError("公网服务需要配置 openai 或 compatible 提供方。")
        with accounts.database(startup=True):
            pass
        assets = frozenset(public_assets(WEB))
        identity = service_identity(assets=assets)
        login_limits = public_origin.LoginLimits(accounts.data_directory()) if args.public else None
    except (OSError, sqlite3.Error, ValueError, TutorError) as error:
        parser.exit(1, f"无法启动会会：{error}\n")
    with NotebookServer((host, args.port), Handler) as server:
        server.secure = bool(args.lan_ip)
        server.public = args.public
        server.offline = provider == "offline"
        server.public_host = public_host
        server.login_limits = login_limits
        server.identity = identity
        server.assets = assets
        if server.secure:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(args.cert, args.key)
            server.socket = context.wrap_socket(server.socket, server_side=True)
        url = f"{'https' if server.secure else 'http'}://{host}:{server.server_port}"
        if args.public:
            print(f"会会代理入口已启动：{url}（访问 https://{public_host}）", flush=True)
        else:
            print(f"会会已启动：{url}", flush=True)
        # An offline launch must not replay prior jobs or poll an unavailable provider.
        if server.offline:
            print("当前为离线模式。如需使用 AI，请运行 python3 -B scripts/configure.py 后重启会会。", flush=True)
        else:
            start_answers()
            batch_work.start()
            start_worker()
        if args.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
