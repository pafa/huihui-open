"""Checks for a loopback listener behind a trusted Cloudflare reverse proxy."""
from contextlib import closing
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import time
import unicodedata

from accounts import default_data_directory
from tutor import TutorError

DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def check_configuration():
    host = os.environ.get("HUIHUI_OPEN_PUBLIC_HOST", "").lower()
    labels = host.split(".")
    if (len(host) > 253 or len(labels) < 2 or labels[-1].isdigit()
            or not all(DNS_LABEL.fullmatch(label) for label in labels)):
        raise ValueError("请用 HUIHUI_OPEN_PUBLIC_HOST 指定本站 HTTPS 域名，不带协议、端口或路径。")
    setting = os.environ.get("HUIHUI_OPEN_DATA_DIR", "")
    path = Path(setting)
    defaults = (default_data_directory("darwin"), default_data_directory("linux"))
    resolved = path.resolve() if path.is_absolute() else None
    if resolved is None:
        raise ValueError("公网服务需要单独指定绝对路径 HUIHUI_OPEN_DATA_DIR。")
    ancestors = (resolved, *resolved.parents)
    for directory in defaults:
        if directory.resolve() in ancestors or (directory.is_dir() and
                any(parent.exists() and parent.samefile(directory) for parent in ancestors)):
            raise ValueError("公网服务不能使用本地学生数据目录。")
    database = path / "shiti.sqlite3"
    if database.is_symlink() or (database.exists() and database.stat().st_nlink != 1):
        raise ValueError("公网数据库需要独立存放。")
    return host


def client_address(headers, peer, method, host):
    # cloudflared overwrites these fields before forwarding to the loopback listener.
    origins = headers.get_all("Origin", [])
    if (not ipaddress.ip_address(peer).is_loopback or headers.get_all("Host", []) != [host]
            or headers.get_all("X-Forwarded-Proto", []) != ["https"]
            or (origins != ["https://" + host] and (origins or method not in ("GET", "HEAD")))):
        raise TutorError(403, "请从会会页面访问。")
    forwarded = headers.get_all("CF-Connecting-IP", [])
    try:
        if len(forwarded) != 1 or "%" in forwarded[0]:
            raise ValueError()
        ip = ipaddress.ip_address(forwarded[0])
    except ValueError:
        raise TutorError(403, "暂时无法确认访问来源。") from None
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped:
            return str(ip.ipv4_mapped)
        # Devices commonly rotate their IPv6 interface address within a local /64.
        return str(ipaddress.ip_network((ip, 64), strict=False))
    return str(ip)


class LoginLimits:
    def __init__(self, directory):
        self.path = directory / "login-limits.sqlite3"
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
                raise ValueError("公网登录记录需要独立的私有文件。")
        finally:
            os.close(fd)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            application = db.execute("PRAGMA application_id").fetchone()[0]
            marker = int.from_bytes(b"HHLL", "big")
            if application == marker:
                db.execute("SELECT id,account,source,stamp FROM attempts LIMIT 0")
            elif application or db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                raise ValueError("公网登录记录文件不匹配。")
            else:
                db.execute("CREATE TABLE attempts(id BLOB PRIMARY KEY, account BLOB NOT NULL, "
                           "source BLOB NOT NULL, stamp INTEGER NOT NULL)")
                db.execute("CREATE INDEX login_account ON attempts(account,stamp)")
                db.execute("CREATE INDEX login_source ON attempts(source,stamp)")
                db.execute("CREATE INDEX login_time ON attempts(stamp)")
                db.execute(f"PRAGMA application_id={marker}")

    def reserve(self, username, source):
        # Match account lookup normalization. All invalid names share a bucket.
        name = unicodedata.normalize("NFKC", username).strip().casefold() if isinstance(username, str) else ""
        account = hashlib.sha256(name.encode()).digest()
        source = hashlib.sha256(source.encode()).digest()
        now = int(time.time())
        ticket = secrets.token_bytes(16)
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM attempts WHERE stamp<=?", (now - 86400,))
            # Count outstanding attempts as well as failures before running the password hash.
            limits = (("account=? AND stamp>?", (account, now - 900), 5),
                      ("account=?", (account,), 16),
                      ("source=? AND stamp>?", (source, now - 900), 24),
                      ("stamp>?", (now - 60,), 120))
            for condition, params, limit in limits:
                if db.execute(f"SELECT 1 FROM attempts WHERE {condition} LIMIT 1 OFFSET ?", (*params, limit - 1)).fetchone():
                    raise TutorError(429, "尝试次数较多，请稍后再登录。")
            db.execute("INSERT INTO attempts VALUES(?,?,?,?)", (ticket, account, source, now))
        return ticket

    def success(self, ticket):
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            db.execute("DELETE FROM attempts WHERE id=?", (ticket,))
