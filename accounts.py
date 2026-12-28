"""Owner-managed local accounts and private notebooks. Run python3 accounts.py --help."""
import argparse
from contextlib import contextmanager
from functools import lru_cache
import getpass
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import sys
import threading
import time
import unicodedata
import uuid
import warnings

from question_body import question_body

SESSION_SECONDS = 7 * 24 * 3600
ITERATIONS = 600_000
SCHEMA_VERSION = 3
REVEAL_MESSAGE = "请直接给出这道练习题的参考答案和解题步骤。"
intent_ready = threading.Event()
SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, lookup TEXT NOT NULL UNIQUE,
    salt BLOB NOT NULL, digest BLOB NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS sessions (
    digest BLOB PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS records (
    uid TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL, image_id TEXT, body TEXT NOT NULL,
    PRIMARY KEY(uid, id)
);
CREATE TABLE IF NOT EXISTS pictures (
    uid TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL, jpeg BLOB NOT NULL,
    PRIMARY KEY(uid, id)
);
CREATE TABLE IF NOT EXISTS removed_records (
    uid TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL, PRIMARY KEY(uid, id)
);
CREATE TABLE IF NOT EXISTS record_pictures (
    uid TEXT NOT NULL, rid TEXT NOT NULL, pid TEXT NOT NULL, PRIMARY KEY(uid,rid,pid),
    FOREIGN KEY(uid,rid) REFERENCES records(uid,id) ON DELETE CASCADE,
    FOREIGN KEY(uid,pid) REFERENCES pictures(uid,id)
);
CREATE INDEX IF NOT EXISTS picture_references ON record_pictures(uid,pid);
INSERT OR IGNORE INTO record_pictures(uid,rid,pid)
    SELECT r.uid,r.id,p.id FROM records r JOIN pictures p ON p.uid=r.uid AND p.id=r.image_id;
INSERT OR IGNORE INTO record_pictures(uid,rid,pid)
    SELECT r.uid,r.id,p.id FROM records r JOIN json_each(r.body,'$.imageIds') j
    JOIN pictures p ON p.uid=r.uid AND p.id=j.value WHERE j.type='text';
CREATE TABLE IF NOT EXISTS notebook_versions (
    uid TEXT PRIMARY KEY REFERENCES accounts(id), version INTEGER NOT NULL
);
INSERT OR IGNORE INTO notebook_versions(uid,version) SELECT DISTINCT uid,1 FROM records;
CREATE TRIGGER IF NOT EXISTS records_added AFTER INSERT ON records BEGIN
    INSERT INTO notebook_versions(uid,version) VALUES(NEW.uid,1)
    ON CONFLICT(uid) DO UPDATE SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS records_changed AFTER UPDATE OF body ON records WHEN OLD.body<>NEW.body BEGIN
    UPDATE notebook_versions SET version=version+1 WHERE uid=NEW.uid;
END;
CREATE TRIGGER IF NOT EXISTS records_removed AFTER DELETE ON records BEGIN
    UPDATE notebook_versions SET version=version+1 WHERE uid=OLD.uid;
END;
"""

# A job remains in SQLite until its labels are durably attached to the record.
CLASSIFICATION_SCHEMA = """
CREATE TABLE IF NOT EXISTS classification_jobs (
    uid TEXT NOT NULL, rid TEXT NOT NULL, due INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(uid,rid), FOREIGN KEY(uid,rid) REFERENCES records(uid,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS classification_due ON classification_jobs(due);
CREATE TRIGGER IF NOT EXISTS queue_new_questions AFTER INSERT ON records BEGIN
    INSERT OR IGNORE INTO classification_jobs(uid,rid,due)
    VALUES(NEW.uid,NEW.id,CAST(strftime('%s','now') AS INTEGER)+3);
END;
INSERT OR IGNORE INTO classification_jobs(uid,rid,due)
    SELECT uid,id,0 FROM records WHERE json_type(body,'$.classification') IS NULL;
"""

PROFILE_SCHEMA = """
CREATE TABLE IF NOT EXISTS profiles (
    uid TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '', avatar BLOB, version INTEGER NOT NULL DEFAULT 0
);
"""

# Empty eid identifies the first message. A NULL due date on a pending row waits
# for new evidence. A -1 wake-up reconciles a legacy write without a model call.
INTENT_SCHEMA = """
CREATE TABLE IF NOT EXISTS record_intents (
    uid TEXT NOT NULL, rid TEXT NOT NULL, eid TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'pending' CHECK(kind IN ('pending','question','chat')),
    due INTEGER DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(uid,rid,eid), FOREIGN KEY(uid,rid) REFERENCES records(uid,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS intent_due ON record_intents(due) WHERE due IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS queue_new_intent AFTER INSERT ON records BEGIN
    INSERT OR IGNORE INTO record_intents(uid,rid) VALUES(NEW.uid,NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS catch_legacy_chat_write AFTER UPDATE OF body ON records
WHEN OLD.body<>NEW.body BEGIN
    UPDATE record_intents SET due=-1 WHERE uid=NEW.uid AND rid=NEW.id AND eid=''
        AND kind IN ('chat','pending') AND due IS NULL;
    UPDATE record_intents SET kind='pending',due=0,failures=0 WHERE uid=NEW.uid AND rid=NEW.id AND eid=''
        AND kind<>'question' AND (
            json_extract(OLD.body,'$.recognizedQuestion') IS NOT json_extract(NEW.body,'$.recognizedQuestion')
            OR json_extract(OLD.body,'$.imageIds') IS NOT json_extract(NEW.body,'$.imageIds'));
    UPDATE record_intents SET kind='question',due=NULL,failures=0 WHERE uid=NEW.uid AND rid=NEW.id AND eid=''
        AND kind<>'question' AND json_extract(NEW.body,'$.classification.stageBasis')='confirmed';
END;
CREATE TRIGGER IF NOT EXISTS preserve_question_source AFTER UPDATE OF body ON records
WHEN json_type(OLD.body,'$.sourceConversationId')='text' AND (
    json_extract(OLD.body,'$.sourceConversationId') IS NOT json_extract(NEW.body,'$.sourceConversationId')
    OR json_extract(OLD.body,'$.sourceEventId') IS NOT json_extract(NEW.body,'$.sourceEventId')) BEGIN
    UPDATE records SET body=json_set(body,'$.sourceConversationId',json_extract(OLD.body,'$.sourceConversationId'),
                          '$.sourceEventId',json_extract(OLD.body,'$.sourceEventId')) WHERE uid=NEW.uid AND id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS queue_deleted_source AFTER DELETE ON records BEGIN
    UPDATE record_intents SET due=-1 WHERE uid=OLD.uid AND eid='' AND rid IN
        (SELECT id FROM records WHERE uid=OLD.uid AND json_extract(body,'$.sourceConversationId')=OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS intent_changed AFTER UPDATE OF kind,due ON record_intents
    WHEN OLD.kind<>NEW.kind OR ((OLD.due IS NULL)<>(NEW.due IS NULL)) BEGIN
    UPDATE notebook_versions SET version=version+1 WHERE uid=NEW.uid;
END;
INSERT OR IGNORE INTO record_intents(uid,rid,kind,due)
    SELECT uid,id,
           CASE WHEN json_extract(body,'$.classification.stageBasis')='confirmed' THEN 'question' ELSE 'pending' END,
           CASE WHEN json_extract(body,'$.classification.stageBasis')='confirmed' THEN NULL ELSE CAST(strftime('%s','now') AS INTEGER) END
    FROM records;
UPDATE notebook_versions SET version=version+1;
"""

MIGRATIONS = (SCHEMA, CLASSIFICATION_SCHEMA, PROFILE_SCHEMA)

# BEFORE DELETE runs before SQLite cascades and also runs in older v3 writers.
# The archive has its own image storage so legacy removal of active JPEGs is safe.
TRASH_SCHEMA = """
CREATE TABLE IF NOT EXISTS trashed_records (
    uid TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL, deleted_at INTEGER NOT NULL,
    image_id TEXT, body TEXT NOT NULL, intents TEXT NOT NULL, classification_job TEXT,
    PRIMARY KEY(uid,id)
);
CREATE INDEX IF NOT EXISTS trash_by_date ON trashed_records(uid,deleted_at DESC);
CREATE TABLE IF NOT EXISTS trashed_pictures (
    uid TEXT NOT NULL REFERENCES accounts(id), pid TEXT NOT NULL, jpeg BLOB NOT NULL,
    PRIMARY KEY(uid,pid)
);
CREATE TABLE IF NOT EXISTS trashed_links (
    uid TEXT NOT NULL, rid TEXT NOT NULL, pid TEXT NOT NULL, PRIMARY KEY(uid,rid,pid),
    FOREIGN KEY(uid,rid) REFERENCES trashed_records(uid,id) ON DELETE CASCADE,
    FOREIGN KEY(uid,pid) REFERENCES trashed_pictures(uid,pid)
);
CREATE INDEX IF NOT EXISTS trash_picture_refs ON trashed_links(uid,pid);
CREATE TRIGGER IF NOT EXISTS archive_deleted_record BEFORE DELETE ON records BEGIN
    INSERT INTO trashed_records(uid,id,deleted_at,image_id,body,intents,classification_job)
    VALUES(OLD.uid,OLD.id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),OLD.image_id,OLD.body,
        (SELECT json_group_array(json_array(eid,kind,due,failures)) FROM record_intents
         WHERE uid=OLD.uid AND rid=OLD.id),
        (SELECT json_array(due,failures) FROM classification_jobs WHERE uid=OLD.uid AND rid=OLD.id));
    INSERT OR IGNORE INTO trashed_pictures(uid,pid,jpeg)
        SELECT p.uid,p.id,p.jpeg FROM record_pictures l JOIN pictures p ON p.uid=l.uid AND p.id=l.pid
        WHERE l.uid=OLD.uid AND l.rid=OLD.id;
    INSERT INTO trashed_links(uid,rid,pid) SELECT uid,rid,pid FROM record_pictures WHERE uid=OLD.uid AND rid=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS protect_archived_picture BEFORE INSERT ON pictures
WHEN EXISTS(SELECT 1 FROM trashed_pictures WHERE uid=NEW.uid AND pid=NEW.id AND jpeg<>NEW.jpeg) BEGIN
    SELECT RAISE(ABORT,'archived picture ID already used');
END;
CREATE TRIGGER IF NOT EXISTS release_restored_picture AFTER DELETE ON trashed_links BEGIN
    DELETE FROM trashed_pictures WHERE uid=OLD.uid AND pid=OLD.pid
        AND NOT EXISTS(SELECT 1 FROM trashed_links WHERE uid=OLD.uid AND pid=OLD.pid);
END;
"""
# Record deletion archives the record under the same ID. Keep its private key
# throughout that round trip and expose it only while the matching record is active.
PRACTICE_SCHEMA = """
CREATE TABLE IF NOT EXISTS practice_references (
    uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, rid TEXT NOT NULL, eid TEXT NOT NULL,
    question TEXT NOT NULL, reference_answer TEXT NOT NULL, grading_criteria TEXT NOT NULL,
    PRIMARY KEY(uid,rid,eid)
);
"""
DEVICE_SCHEMA = """
CREATE TABLE IF NOT EXISTS session_devices (
    digest BLOB PRIMARY KEY REFERENCES sessions(digest) ON DELETE CASCADE, label TEXT NOT NULL
);
"""
BATCH_SCHEMA = """
CREATE TABLE IF NOT EXISTS study_batches (
    uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(uid,id)
);
CREATE TABLE IF NOT EXISTS study_batch_pictures (
    uid TEXT NOT NULL, bid TEXT NOT NULL, pid TEXT NOT NULL, PRIMARY KEY(uid,bid,pid),
    FOREIGN KEY(uid,bid) REFERENCES study_batches(uid,id) ON DELETE CASCADE,
    FOREIGN KEY(uid,pid) REFERENCES pictures(uid,id)
);
CREATE INDEX IF NOT EXISTS batch_picture_refs ON study_batch_pictures(uid,pid);
"""
EXTENSIONS = ((DEVICE_SCHEMA, "登录设备"), (INTENT_SCHEMA, "提问类型"), (TRASH_SCHEMA, "回收站"), (PRACTICE_SCHEMA, "练习参考解"), (BATCH_SCHEMA, "考卷与作业"))


def _execute_schema(db, script):
    # executescript() would commit the migration's transaction. complete_statement
    # keeps CREATE TRIGGER ... BEGIN ... END together as one SQLite statement.
    statement = ""
    for line in script.splitlines(keepends=True):
        statement += line
        if sqlite3.complete_statement(statement):
            db.execute(statement)
            statement = ""
    if statement.strip():
        raise sqlite3.DatabaseError("Incomplete notebook migration")


def _structure(db):
    objects = set(db.execute("SELECT type,name,tbl_name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'"))
    columns = set(db.execute('SELECT m.name,p.name,upper(p.type),p.pk,p."notnull" '
                             "FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type='table'"))
    return objects, columns


@lru_cache(maxsize=SCHEMA_VERSION)
def _reference_structure(version):
    # Derive requirements from the shipped schema definitions, including composite
    # primary keys and the triggers that maintain revisions and classification jobs.
    reference = sqlite3.connect(":memory:")
    try:
        for script in MIGRATIONS[:version]:
            _execute_schema(reference, script)
        return _structure(reference)
    finally:
        reference.close()


def _check_structure(db, version):
    if not 0 <= version <= SCHEMA_VERSION:
        raise sqlite3.DatabaseError("请用更新的会会打开此数据库。")
    objects, columns = _structure(db)
    if version == 0 and not objects:
        return objects, columns
    required_objects, required_columns = _reference_structure(max(1, version))
    if version == 0:
        # The unversioned notebook predates attachment links and revision counters.
        core = {"accounts", "sessions", "records", "pictures"}
        required_objects = {obj for obj in required_objects if obj[0] == "table" and obj[1] in core}
        required_columns = {col for col in required_columns if col[0] in core}
    if not required_objects <= objects or not required_columns <= columns:
        raise sqlite3.DatabaseError("请选择会会的错题本数据库。")
    return objects, columns


@lru_cache(maxsize=len(EXTENSIONS))
def _extension_structure(script):
    reference = sqlite3.connect(":memory:")
    try:
        for migration in MIGRATIONS:
            _execute_schema(reference, migration)
        if script == TRASH_SCHEMA:
            _execute_schema(reference, INTENT_SCHEMA)
        base_objects, base_columns = _structure(reference)
        _execute_schema(reference, script)
        objects, columns = _structure(reference)
        return objects-base_objects, columns-base_columns
    finally:
        reference.close()


def _has_extension(structure, script, label):
    objects, columns = structure
    expected, fields = _extension_structure(script)
    if expected <= objects and fields <= columns:
        return True
    if {name for _,name,_ in expected} & {name for _,name,_ in objects}:
        raise sqlite3.DatabaseError(f"会会数据库的{label}扩展不完整。")
    return False


def _quick_check(db):
    if db.execute("PRAGMA quick_check(1)").fetchone() != ("ok",):
        raise sqlite3.DatabaseError("错题本数据库未通过检查。")


def _prepare_database(db, startup):
    version = db.execute("PRAGMA user_version").fetchone()[0]
    structure = _check_structure(db, version)
    if version == SCHEMA_VERSION and all(_has_extension(structure, *ext) for ext in EXTENSIONS):
        if startup:
            _quick_check(db)
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        _check_structure(db, version)
        _quick_check(db)
        for script in MIGRATIONS[version:]:
            _execute_schema(db, script)
        # Additive v3 objects keep the same database usable during a program rollback.
        structure = _check_structure(db, SCHEMA_VERSION)
        for script, label in EXTENSIONS:
            if not _has_extension(structure, script, label):
                _execute_schema(db, script)
                structure = _check_structure(db, SCHEMA_VERSION)
                if not _has_extension(structure, script, label):
                    raise sqlite3.DatabaseError(f"会会数据库的{label}扩展未完整安装。")
        if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise sqlite3.DatabaseError("错题本数据库未通过检查。")
        if version < SCHEMA_VERSION:
            db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")


def default_data_directory(platform):
    directory = "Library/Application Support/HuihuiOpen" if platform == "darwin" else ".local/share/huihui-open"
    return Path.home() / directory


def data_directory():
    setting = os.environ.get("HUIHUI_OPEN_DATA_DIR")
    directory = Path(setting).expanduser() if setting is not None else default_data_directory(sys.platform)
    if not directory.is_absolute():
        raise ValueError("HUIHUI_OPEN_DATA_DIR 需要指定独立数据目录的绝对路径。")
    if directory.resolve().is_relative_to(Path(__file__).resolve().parent / "web"):
        raise ValueError("请将私有数据目录放在静态页面目录之外。")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_mode & 0o077:
        raise PermissionError("请使用仅当前用户可访问（0700）的专用数据目录。")
    return directory


@contextmanager
def database(*, startup=False):
    path = data_directory() / "shiti.sqlite3"
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
            raise PermissionError("错题本数据库需要仅当前用户可读写（0600）。")
    finally:
        os.close(fd)
    conn = sqlite3.connect(path, timeout=10)
    try:
        conn.execute("PRAGMA foreign_keys=ON")
        _prepare_database(conn, startup)
        with conn:
            yield conn
    finally:
        conn.close()


def _name(value):
    if not isinstance(value, str):
        raise ValueError("请输入账号名。")
    name = unicodedata.normalize("NFKC", value).strip()
    if not 1 <= len(name) <= 64 or not name.isprintable():
        raise ValueError("账号名应为 1 至 64 个可见字符。")
    return name


def _password_digest(password, salt):
    if not isinstance(password, str) or not 1 <= len(password) <= 1024:
        raise ValueError("请输入 1 至 1024 个字符的密码。")
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS)


def _check_new_password(password):
    if not isinstance(password, str) or not password.strip() or len(password) > 1024:
        raise ValueError("请输入非空密码，最多 1024 个字符。")


def _verified_account(username, password):
    try:
        lookup = _name(username).casefold()
    except ValueError:
        return None
    with database() as db:
        row = db.execute("SELECT id, username, salt, digest FROM accounts WHERE lookup=? AND enabled=1",
                         (lookup,)).fetchone()
    try:
        derived = _password_digest(password, row[2] if row else bytes(16))
    except ValueError:
        return None
    if hmac.compare_digest(derived, row[3] if row else bytes(32)) and row:
        return row
    return None


def authenticate(username, password):
    row = _verified_account(username, password)
    return row[:2] if row else None


def login_session(username, password, user_agent=None):
    row = _verified_account(username, password)
    if row:
        token = issue_session(row[0], verified_salt=row[2], user_agent=user_agent)
        if token:
            return row[:2], token
    return None


def has_accounts():
    with database() as db:
        return db.execute("SELECT 1 FROM accounts WHERE enabled=1 LIMIT 1").fetchone() is not None


def _token_digest(token):
    if not isinstance(token, str) or not token.isascii() or len(token) != 43:
        return None
    return hashlib.sha256(token.encode("ascii")).digest()


def device_label(user_agent):
    agent = (user_agent or "")[:1024]
    platforms = (("iPad", "iPad"), ("iPhone", "iPhone"), ("Android", "Android"), ("Windows", "Windows"),
                 ("Macintosh", "Mac"), ("Linux", "Linux"))
    browsers = (("Edg", "Edge"), ("Firefox/", "Firefox"), ("FxiOS/", "Firefox"), ("Chrome/", "Chrome"),
                ("CriOS/", "Chrome"), ("Safari/", "Safari"))
    platform = next((name for token, name in platforms if token in agent), "")
    browser = next((name for token, name in browsers if token in agent), "")
    return " · ".join(filter(None, (browser, platform))) or "浏览器"


def issue_session(user_id, *, verified_salt=None, user_agent=None):
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    with database() as db:
        db.execute("DELETE FROM sessions WHERE expires <= ?", (now,))
        # Password resets replace the salt. A login already computing the old digest
        # must not create a fresh session after the owner's reset has committed.
        saved = db.execute("INSERT INTO sessions(digest,uid,expires) SELECT ?,id,? FROM accounts "
                           "WHERE id=? AND enabled=1 AND (? IS NULL OR salt=?)",
                           (_token_digest(token), now + SESSION_SECONDS, user_id, verified_salt, verified_salt))
        if not saved.rowcount:
            if verified_salt is not None:
                return None
            raise ValueError("账号已停用。")
        db.execute("INSERT INTO session_devices(digest,label) VALUES(?,?)", (_token_digest(token), device_label(user_agent)))
    return token


def get_session(token):
    digest = _token_digest(token)
    if digest is None:
        return None
    with database() as db:
        return db.execute("SELECT a.id,a.username FROM sessions s JOIN accounts a ON a.id=s.uid "
                          "WHERE s.digest=? AND s.expires>? AND a.enabled=1", (digest, int(time.time()))).fetchone()


def _device_id(digest):
    # Public action handle, distinct from both the login token and its database verifier.
    return hmac.digest(digest, b"huihui/device/v1", "sha256")[:16].hex()


def device_sessions(user_id, token, *, revoke=None):
    current = _token_digest(token)
    with database() as db:
        if revoke is not None:
            db.execute("BEGIN IMMEDIATE")
        rows = db.execute("""SELECT s.digest,s.expires,d.label FROM sessions s
              LEFT JOIN session_devices d ON s.digest=d.digest JOIN accounts a ON s.uid=a.id
              WHERE s.uid=? AND a.enabled=1 AND s.expires>? ORDER BY s.expires DESC,s.digest""",
                          (user_id, int(time.time()))).fetchall()
        if current not in {row[0] for row in rows}:
            return None
        devices = []
        for digest, expires, label in rows:
            handle = _device_id(digest)
            if revoke is not None and handle == revoke:
                if digest == current:
                    raise ValueError("请在侧栏退出当前设备。")
                db.execute("DELETE FROM sessions WHERE uid=? AND digest=?", (user_id, digest))
            devices.append({"id":handle, "label":label or "设备信息未知", "expires":expires,
                            "current":digest == current})
        return devices if revoke is None else True


def end_session(token):
    digest = _token_digest(token)
    if digest is not None:
        with database() as db:
            db.execute("DELETE FROM sessions WHERE digest=?", (digest,))


def _owner_change(action, username, password=None):
    name = _name(username)
    lookup = name.casefold()
    if action in ("add", "passwd"):
        _check_new_password(password)
        salt = secrets.token_bytes(16)
        digest = _password_digest(password, salt)
    with database() as db:
        if action == "add":
            try:
                db.execute("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,?,?)",
                           (str(uuid.uuid4()), name, lookup, salt, digest))
            except sqlite3.IntegrityError:
                raise ValueError("这个账号名已经存在。") from None
            return
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT id FROM accounts WHERE lookup=?", (lookup,)).fetchone()
        if not row:
            raise ValueError("找不到这个账号。")
        uid = row[0]
        if action == "passwd":
            db.execute("UPDATE accounts SET salt=?,digest=? WHERE id=?", (salt, digest, uid))
        elif action == "disable":
            db.execute("UPDATE accounts SET enabled=0 WHERE id=?", (uid,))
        elif action == "enable":
            db.execute("UPDATE accounts SET enabled=1 WHERE id=?", (uid,))
            return
        else:
            raise ValueError("未知的账号管理操作。")
        db.execute("DELETE FROM sessions WHERE uid=?", (uid,))


_indexes = {}
_index_lock = threading.Lock()


def records_index(user_id, tag, previous=None, focus=None):
    items = list_records(user_id)
    with _index_lock:
        cached = _indexes.get(user_id)
    base = cached[1] if cached and cached[0] == previous else None
    hashes, records = {}, []
    for item in items:
        rid = item["id"]
        hashes[rid] = hashlib.sha256(json.dumps(item, ensure_ascii=False).encode()).digest()
        if base is not None and base.get(rid) == hashes[rid]:
            continue
        if (len(items) >= 80 and rid != focus and not item.get("intentPending") and item["events"]
                and all(e.get("reply") and not e.get("error") for e in item["events"])):
            item["summaryOnly"] = True
            for event in item["events"]:
                event.pop("label", None)
                if (event.pop("message", "") or "").strip():
                    event["hasMessage"] = True
                event["reply"] = {k: v for k, v in event["reply"].items() if k in ("title", "verdict")}
        records.append(item)
    with _index_lock:
        if len(_indexes) >= 8 and user_id not in _indexes:
            _indexes.pop(next(iter(_indexes)))
        _indexes[user_id] = tag, hashes
    if base is not None:
        return {"records": records, "base": previous, "removed": sorted(base.keys() - hashes.keys())}
    return {"records": records}


def list_records(user_id, single=None):
    with database() as db:
        # Read state and originals in the same snapshot as the follow-up queue.
        rows = db.execute("""SELECT r.body,i.kind,
            EXISTS(SELECT 1 FROM record_intents t WHERE t.uid=r.uid AND t.rid=r.id
                   AND t.due IS NOT NULL AND (t.kind='pending' OR t.due=-1)),
            (SELECT json_group_array(t.eid) FROM record_intents t WHERE t.uid=r.uid AND t.rid=r.id
                   AND i.kind<>'question' AND t.kind='pending' AND t.due IS NULL)
            FROM records r JOIN record_intents i ON i.uid=r.uid AND i.rid=r.id AND i.eid='' WHERE r.uid=?""" +
                          (" AND r.id=?" if single else ""), (user_id, single) if single else (user_id,)).fetchall()
        items = []
        waiting_chats = set()
        for body, kind, pending, confirmable in rows:
            item = json.loads(body)
            item["notebookKind"] = kind
            if kind != "question":
                item.pop("classification", None)
                if turns := json.loads(confirmable):
                    item["confirmableTurns"] = turns
            waiting_reply = item.pop("sourceReplyPending", False)
            if waiting_reply:
                waiting_chats.add(item["sourceConversationId"])
            if waiting_reply or pending:
                item["intentPending"] = True
            items.append(item)
        if waiting_chats:
            for item in items:
                if item.get("id") in waiting_chats:
                    item["intentPending"] = True
        return items


def notebook_kind(user_id, item_id):
    with database() as db:
        row = db.execute("SELECT kind FROM record_intents WHERE uid=? AND rid=? AND eid=''",
                         (user_id, item_id)).fetchone()
        return row[0] if row else None


def records_revision(user_id):
    with database() as db:
        row = db.execute("SELECT version FROM notebook_versions WHERE uid=?", (user_id,)).fetchone()
        return row[0] if row else 0


def get_record(user_id, item_id):
    with database() as db:
        row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (user_id, item_id)).fetchone()
        return json.loads(row[0]) if row else None


def practice_reference(user_id, item_id, event_id, question):
    with database() as db:
        row = db.execute("""
            SELECT p.reference_answer,p.grading_criteria FROM practice_references p
            JOIN records r ON r.uid=p.uid AND r.id=p.rid
            WHERE p.uid=? AND p.rid=? AND p.eid=? AND p.question=?
        """, (user_id, item_id, event_id, question)).fetchone()
        return {"referenceAnswer": row[0], "gradingCriteria": row[1]} if row else None


def requests_practice_reference(turn):
    message = turn.get("message")
    return turn["mode"] == "grade" and turn.get("reveal") is True and isinstance(message, str) and message.strip() == REVEAL_MESSAGE


def reveal_practice(user_id, item_id, event_id, practice_id, question):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""SELECT r.body,p.reference_answer FROM records r JOIN practice_references p
            ON p.uid=r.uid AND p.rid=r.id WHERE r.uid=? AND r.id=? AND p.eid=? AND p.question=?""",
                         (user_id, item_id, practice_id, question)).fetchone()
        if not row:
            return None
        item = json.loads(row[0])
        turn = next((entry for entry in item["events"] if entry["id"] == event_id), None)
        if not turn or turn.get("practiceId") != practice_id or not requests_practice_reference(turn):
            return None
        if not turn.get("reply"):
            turn.update(reply={"answer": row[1], "steps": [], "tip": ""}, error="")
            db.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                       (json.dumps(item, ensure_ascii=False, allow_nan=False), user_id, item_id))
        return turn["reply"]


def _apply_review(db, uid, item, turn, review):
    if (turn["mode"] != "grade" or not turn.get("practiceId") or requests_practice_reference(turn)
            or not all(isinstance(review.get(k), str) and review[k].strip() for k in
                       ("question", "referenceAnswer", "gradingCriteria", "previousReferenceAnswer", "previousGradingCriteria"))):
        raise ValueError("复核结果和作答不匹配。")
    changed = db.execute("""
        UPDATE practice_references SET reference_answer=?,grading_criteria=?
        WHERE uid=? AND rid=? AND eid=? AND question=? AND reference_answer=? AND grading_criteria=?
    """, (review["referenceAnswer"], review["gradingCriteria"], uid, item["id"], turn["practiceId"],
          review["question"], review["previousReferenceAnswer"], review["previousGradingCriteria"])).rowcount
    if changed:
        for entry in item["events"]:
            if (entry.get("practiceId") == turn["practiceId"] and requests_practice_reference(entry)
                    and (entry.get("reply") or {}).get("answer") == review["previousReferenceAnswer"]):
                entry["reply"]["answer"] = review["referenceAnswer"]


def save_turn_reply(user_id, item_id, event_id, reply, *, practice_reference=None, reviewed_reference=None, error=""):
    """Complete only this turn, atomically committing any server-generated reference."""
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (user_id, item_id)).fetchone()
        if not row:
            return False
        item = json.loads(row[0])
        turn = next((event for event in item["events"] if event["id"] == event_id), None)
        if not turn:
            return False
        if turn.get("reply"):
            return True
        if practice_reference is not None:
            if (turn["mode"] != "practice" or not reply or reply.get("answer") != practice_reference.get("question")
                    or not all(isinstance(practice_reference.get(k), str) and practice_reference[k].strip()
                               for k in ("question", "referenceAnswer", "gradingCriteria"))):
                raise ValueError("练习和参考解不匹配。")
            db.execute("INSERT INTO practice_references(uid,rid,eid,question,reference_answer,grading_criteria) "
                       "VALUES(?,?,?,?,?,?)", (user_id, item_id, event_id, practice_reference["question"],
                                               practice_reference["referenceAnswer"], practice_reference["gradingCriteria"]))
        if reviewed_reference is not None and reply:
            _apply_review(db, user_id, item, turn, reviewed_reference)
        if reply:
            turn["reply"] = reply
        turn["error"] = error
        db.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                   (json.dumps(item, ensure_ascii=False, allow_nan=False), user_id, item_id))
        return True


def read_reply(user_id, item_id, event_id):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""SELECT r.body,t.due FROM records r LEFT JOIN record_intents t
            ON t.uid=r.uid AND t.rid=r.id AND t.eid='' WHERE r.uid=? AND r.id=?""",
                         (user_id, item_id)).fetchone()
        if not row:
            return None
        item = json.loads(row[0])
        turn = next((event for event in item["events"] if event["id"] == event_id), None)
        if not turn:
            return None
        if not turn.get("reply") or turn.get("error") or not turn.get("recentRequestedAt"):
            return False
        if turn.get("recentRead") is not True:
            turn["recentRead"] = True
            db.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                       (json.dumps(item, ensure_ascii=False, allow_nan=False), user_id, item_id))
            if row[1] is None:
                # This metadata-only change must not enqueue a legacy conversation for reinspection.
                db.execute("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1",
                           (user_id, item_id))
        return True


def _timestamp(value):
    return type(value) in (int, float) and 0 <= value <= 8_640_000_000_000_000


def record_picture_ids(item):
    if "imageIds" not in item:
        return [item["imageId"]] if item.get("imageId") else []
    ids = item["imageIds"]
    if not isinstance(ids, list) or not 1 <= len(ids) <= 8:
        raise ValueError("每道图片题可附 1 至 8 张原图。")
    for pid in ids:
        try:
            if not isinstance(pid, str) or str(uuid.UUID(pid)) != pid:
                raise ValueError()
        except ValueError:
            raise ValueError("题图编号无效。") from None
    if len(set(ids)) != len(ids) or (item.get("imageId") and item["imageId"] not in ids):
        raise ValueError("题图编号重复或与原图不一致。")
    return ids


def _record(item_id, item):
    if not isinstance(item, dict) or "summaryOnly" in item or item.get("id") != item_id or not isinstance(item_id, str) or not item_id:
        raise ValueError("题目编号无效。")
    if (not isinstance(item.get("question"), str) or not _timestamp(item.get("created")) or
            not isinstance(item.get("known"), bool) or not _timestamp(item.get("knownUpdated", 0)) or
            not isinstance(item.get("events"), list)):
        raise ValueError("题目记录不完整。")
    if any(not isinstance(item.get(k, ""), str) for k in ("imageId", "recognizedQuestion")):
        raise ValueError("题图信息格式有误。")
    ids = set()
    exercises = set()
    for event in item["events"]:
        if (not isinstance(event, dict) or not isinstance(event.get("id"), str) or not event["id"] or
                event["id"] in ids or event.get("mode") not in ("solve", "followup", "practice", "grade")):
            raise ValueError("题目的对话记录无效。")
        if "recentRequestedAt" in event and not _timestamp(event["recentRequestedAt"]):
            raise ValueError("这次请求的时间无效。")
        photo_answer = (event["mode"] == "grade" and not event.get("reveal")
                        and isinstance(event.get("practiceId"), str) and event["practiceId"] in exercises)
        if "imageId" in event or ("imageIds" in event and event["mode"] != "followup" and not photo_answer):
            raise ValueError("本轮附图只能用于追问或练习作答。")
        record_picture_ids(event)
        ids.add(event["id"])
        reply = event.get("reply")
        if reply is not None and (not isinstance(reply, dict) or not isinstance(reply.get("answer"), str)
                                  or not isinstance(reply.get("steps"), list)
                                  or not all(isinstance(s, str) for s in reply["steps"])
                                  or not isinstance(reply.get("tip"), str)):
            raise ValueError("题目解答格式有误。")
        if event["mode"] == "practice" and reply and reply["answer"].strip() and not event.get("error"):
            exercises.add(event["id"])


def turn_text(turn):
    for key in ("message", "label"):
        value = turn.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def derived_id(uid, pid, eid):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(["huihui-question", uid, pid, eid])))


def source_solve(child, answer=None):
    solve = next((e for e in child["events"] if e["mode"] == "solve"), None)
    if solve and solve.get("reply"):
        return
    if solve is None:
        # A derived solve has its own stable ID. A browser may still be waiting
        # for the source follow-up in the same tab when the parent is removed.
        solve = {"id": str(uuid.uuid5(uuid.UUID(child["id"]), "source-solve")), "mode":"solve", "created":child["created"]}
        child["events"].insert(0, solve)
    if answer:
        solve.update(reply=answer, error="")
    elif not solve.get("error"):
        solve["error"] = "原对话的解答还未保存，可以重新解答这道题。"


def link_question(db, uid, parent, turn):
    """Mirror this user question and its original answer. Neither record owns the other's lifetime."""
    pid, eid = parent["id"], turn["id"]
    cid = derived_id(uid, pid, eid)
    if db.execute("SELECT 1 FROM removed_records WHERE uid=? AND id=?", (uid, cid)).fetchone():
        return
    row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (uid, cid)).fetchone()
    text = turn_text(turn)
    text = question_body(text) or text
    stamp = turn.get("created")
    child = json.loads(row[0]) if row else {
        "id": cid, "sourceConversationId": pid, "sourceEventId": eid, "question": text,
        "created": stamp if _timestamp(stamp) else parent["created"], "known": False, "events": [],
    }
    if child.get("sourceConversationId") != pid or child.get("sourceEventId") != eid:
        return
    if not row and turn.get("imageIds"):
        child["imageIds"] = turn["imageIds"]
    if turn.get("reply") or turn.get("error"):
        source_solve(child, turn.get("reply"))
    if not turn.get("reply") and not turn.get("error") and not any(e["mode"]=="solve" and e.get("reply") for e in child["events"]):
        child["sourceReplyPending"] = True
    else:
        child.pop("sourceReplyPending", None)
    if row:
        if child != json.loads(row[0]):
            db.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                       (json.dumps(child, ensure_ascii=False), uid, cid))
        return
    db.execute("INSERT INTO records(uid,id,body) VALUES(?,?,?)", (uid, cid, json.dumps(child, ensure_ascii=False)))
    db.executemany("INSERT OR IGNORE INTO record_pictures(uid,rid,pid) VALUES(?,?,?)",
                   [(uid, cid, image) for image in record_picture_ids(child)])
    db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''", (uid, cid))


def detached_child(db, uid, child):
    source_solve(child)
    child.pop("sourceReplyPending", None)
    db.execute("UPDATE records SET body=? WHERE uid=? AND id=?", (json.dumps(child, ensure_ascii=False), uid, child["id"]))
    db.execute("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1", (uid, child["id"]))


def _derived_answer(db, uid, rid, eid):
    row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (uid,derived_id(uid,rid,eid))).fetchone()
    child = json.loads(row[0]) if row else {}
    if child.get("sourceConversationId") == rid and child.get("sourceEventId") == eid:
        return next((e["reply"] for e in child["events"] if e["mode"] == "solve" and e.get("reply")), None)
    return None


def derived_answer(uid, rid, eid):
    with database() as db:
        return _derived_answer(db, uid, rid, eid)


def keep_deleted_source_answer(uid, rid, turn):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM removed_records WHERE uid=? AND id=?", (uid, rid)).fetchone():
            return False
        cid = derived_id(uid, rid, turn["id"])
        row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (uid, cid)).fetchone()
        if not row:
            return False
        child = json.loads(row[0])
        if child.get("sourceConversationId") != rid or child.get("sourceEventId") != turn["id"]:
            return False
        source_solve(child, turn["reply"])
        child.pop("sourceReplyPending", None)
        db.execute("UPDATE records SET body=? WHERE uid=? AND id=?", (json.dumps(child, ensure_ascii=False), uid, cid))
        return True


def chat_turns(db, uid, item, events):
    for turn in events:
        if not isinstance(turn, dict) or not isinstance(turn.get("id"), str) or not turn["id"]:
            continue
        if turn.get("mode") != "followup" or turn.get("practiceId") or turn.get("relatedPractice") or not turn_text(turn):
            continue
        key = (uid, item["id"], turn["id"])
        db.execute("INSERT OR IGNORE INTO record_intents(uid,rid,eid) VALUES(?,?,?)", key)
        kind = db.execute("SELECT kind FROM record_intents WHERE uid=? AND rid=? AND eid=?", key).fetchone()[0]
        if kind == "question":
            link_question(db, uid, item, turn)


def start_question(uid, rid, question, image_ids):
    if not isinstance(image_ids, list) or not isinstance(question, str) or len(question) > 8000 or not (question.strip() or image_ids):
        raise ValueError("请填写题目或附上题图。")
    submitted = question.strip()
    question = question_body(submitted) or submitted
    now = int(time.time() * 1000)
    item = {"id": rid, "question": question, "created": now, "known": False,
            "events": [{"id": rid, "mode": "solve", "created": now, "recentRequestedAt": now}]}
    if image_ids:
        item["imageIds"] = image_ids
    ids = record_picture_ids(item)
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (uid, rid)).fetchone()
        if row:
            prior = json.loads(row[0])
            if prior["question"] not in (submitted, question) or record_picture_ids(prior) != ids:
                raise ValueError("这次提交的内容已变化，请重新发送。")
        elif not ids:
            row = db.execute("""SELECT body FROM records WHERE uid=? AND image_id IS NULL
                AND COALESCE(json_array_length(body,'$.imageIds'),0)=0 AND json_extract(body,'$.question')=?
                ORDER BY json_extract(body,'$.created') DESC LIMIT 1""", (uid, question)).fetchone()
        if row:
            item = json.loads(row[0])
        else:
            if db.execute("SELECT 1 FROM removed_records WHERE uid=? AND id=?", (uid, rid)).fetchone():
                raise ValueError("这道题已被删除，请重新提问。")
            for pid in ids:
                if not db.execute("SELECT 1 FROM pictures WHERE uid=? AND id=?", (uid, pid)).fetchone():
                    raise ValueError("未找到这道题的原图，请重新上传。")
            db.execute("INSERT INTO records(uid,id,body) VALUES(?,?,?)", (uid, rid, json.dumps(item, ensure_ascii=False)))
            db.executemany("INSERT INTO record_pictures(uid,rid,pid) VALUES(?,?,?)", ((uid,rid,pid) for pid in ids))
        root = db.execute("SELECT kind,due FROM record_intents WHERE uid=? AND rid=? AND eid=''", (uid,item["id"])).fetchone()
        item["notebookKind"] = root[0]
        item["intentPending"] = root[1] is not None
        return item


def put_record(user_id, item_id, item):
    _record(item_id, item)
    item = dict(item)
    # Completed events below retain their stored copy, including the server's read receipt.
    item["events"] = [{k:v for k,v in turn.items() if k not in ("recentRead", "assisted")} for turn in item["events"]]
    for turn in item["events"]:
        if turn.get("reply") and "verdict" in turn["reply"]:
            turn["reply"] = {k:v for k,v in turn["reply"].items() if k != "verdict"}
    # Classification is server-owned. Older clients also save complete record snapshots.
    for field in ("classification", "notebookKind", "intentPending", "confirmableTurns", "sourceConversationId", "sourceEventId", "sourceReplyPending", "batchSource"):
        item.pop(field, None)
    picture_ids = record_picture_ids(item)
    if item.get("recognizedQuestion"):
        item["recognizedQuestion"] = question_body(item["recognizedQuestion"])
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM removed_records WHERE uid=? AND id=?", (user_id, item_id)).fetchone():
            raise ValueError("这道题已被删除，无法保存旧的更改。")
        row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (user_id, item_id)).fetchone()
        if not row:
            item["question"] = question_body(item["question"]) or item["question"]
        if not row and any(e["mode"] in ("practice", "grade") and not e.get("reply") for e in item["events"]):
            raise ValueError("同类练习仅适用于已经收录的具体题目。")
        if not row and any(e["mode"] == "practice" and (e.get("practiceId") or e.get("relatedPractice")) for e in item["events"]):
            raise ValueError("请返回原题生成同类题。")
        if not row and any("stepSource" in event for event in item["events"]):
            # A first snapshot cannot refer to a previously saved answer in this record.
            item["events"] = [{k:v for k,v in event.items() if k != "stepSource"} for event in item["events"]]
        if row:
            old = json.loads(row[0])
            for field in ("classification", "sourceConversationId", "sourceEventId", "sourceReplyPending", "batchSource"):
                if field in old:
                    item[field] = old[field]
            root = db.execute("SELECT kind,due FROM record_intents WHERE uid=? AND rid=? AND eid=''",
                              (user_id, item_id)).fetchone()
            # A stale single-image client must never unlink a newer attachment.
            picture_ids = list(dict.fromkeys(record_picture_ids(old) + picture_ids))
            if len(picture_ids) > 8:
                raise ValueError("每道图片题最多保存 8 张原图。")
            if "imageIds" in old or "imageIds" in item or len(picture_ids) > 1:
                item["imageIds"] = picture_ids
            # The question and its attachment identify this conversation from its first save.
            for key in ("question", "created", "imageId"):
                if key in old:
                    item[key] = old[key]
            if old.get("recognizedQuestion") and not item.get("recognizedQuestion"):
                item["recognizedQuestion"] = old["recognizedQuestion"]
            if (record_picture_ids(old) != picture_ids or old.get("recognizedQuestion", "") != item.get("recognizedQuestion", "")):
                previous = item.pop("classification", None) or {}
                if isinstance(previous, dict) and previous.get("stageBasis") == "confirmed":
                    # The source stage was confirmed for this question; its other labels can be recomputed.
                    item["classification"] = {"stage": previous["stage"], "grade": "", "stageBasis": "confirmed"}
                db.execute("INSERT INTO classification_jobs(uid,rid,due) VALUES(?,?,?) "
                           "ON CONFLICT(uid,rid) DO UPDATE SET due=excluded.due,failures=0",
                           (user_id, item_id, int(time.time())))
                if root[0] != "question":
                    db.execute("UPDATE record_intents SET kind='pending',due=0,failures=0 "
                               "WHERE uid=? AND rid=? AND eid=''", (user_id,item_id))
            if old.get("knownUpdated", 0) > item.get("knownUpdated", 0):
                item.update(known=old["known"], knownUpdated=old["knownUpdated"])
            events = {event["id"]: event for event in old["events"]}
            saved_events = events.copy() if any("stepSource" in e for e in item["events"]) else {}
            changed_turns = []
            for event in item["events"]:
                prior = events.get(event["id"])
                if prior is None and event["mode"] in ("practice","grade") and root[0] != "question":
                    raise ValueError("同类练习仅适用于已经收录的具体题目。")
                if prior is None and event["mode"] == "practice" and (event.get("practiceId") or event.get("relatedPractice")):
                    raise ValueError("请返回原题生成同类题。")
                if prior is None and event["mode"] == "solve" and old.get("sourceConversationId"):
                    raise ValueError("这道题使用原对话中的解答。")
                if (prior and prior.get("error") and not event.get("reply") and prior.get("recentRequestedAt")
                        and event.get("recentRequestedAt", 0) <= prior["recentRequestedAt"]):
                    # A lost HTTP receipt may replay the pending snapshot after a terminal failure.
                    continue
                if not prior or not prior.get("reply") and event != prior:
                    if prior:
                        # A reply or retry can arrive after the intent worker has
                        # inspected this message. Its identity and student text stay fixed.
                        event = {**event, **{k:prior[k] for k in ("mode", "created", "message", "label") if k in prior}}
                        for key in ("stepSource", "practiceId", "relatedPractice", "reveal", "imageIds", "assisted"):
                            if key in prior:
                                event[key] = prior[key]
                            else:
                                event.pop(key, None)
                        if prior.get("recentRequestedAt", 0) > event.get("recentRequestedAt", 0):
                            event["recentRequestedAt"] = prior["recentRequestedAt"]
                    elif "stepSource" in event:
                        marker = event.get("stepSource")
                        source_id = marker.get("eventId") if isinstance(marker, dict) else None
                        source = saved_events.get(source_id) if isinstance(source_id, str) else None
                        if not source or not source.get("reply") or source.get("error") or event["mode"] != "followup":
                            event = {k:v for k,v in event.items() if k != "stepSource"}
                    if not prior and event["mode"] == "grade" and not event.get("reveal"):
                        pid = event.get("practiceId")
                        event["assisted"] = bool(pid) and any(
                            t.get("reply") and not t.get("error") and (
                                t["mode"] == "followup" and t.get("relatedPractice") == pid
                                or requests_practice_reference(t) and t.get("practiceId") == pid)
                            for t in old["events"])
                    events[event["id"]] = event
                    changed_turns.append(event)
            item["events"] = list(events.values())
            if item == old:
                return
        picture_ids = set(picture_ids)
        for turn in item["events"]:
            picture_ids.update(record_picture_ids(turn))
        for pid in picture_ids:
            if not db.execute("SELECT 1 FROM pictures WHERE uid=? AND id=?", (user_id, pid)).fetchone():
                raise ValueError("未找到这道题的原图，请重新上传。")
        db.execute("INSERT INTO records(uid,id,image_id,body) VALUES(?,?,?,?) "
                   "ON CONFLICT(uid,id) DO UPDATE SET image_id=excluded.image_id,body=excluded.body",
                   (user_id, item_id, item.get("imageId"), json.dumps(item, ensure_ascii=False, allow_nan=False)))
        db.executemany("INSERT OR IGNORE INTO record_pictures(uid,rid,pid) VALUES(?,?,?)",
                       [(user_id, item_id, pid) for pid in picture_ids])
        if row and (root[0] == "chat" or root[0] == "pending" and root[1] in (None,-1)):
            chat_turns(db, user_id, item, item["events"] if root[1] == -1 else changed_turns)
            db.execute("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1", (user_id,item_id))
    intent_ready.set()


def delete_record(user_id, item_id):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        images = db.execute("SELECT pid FROM record_pictures WHERE uid=? AND rid=?", (user_id, item_id)).fetchall()
        # Also cover a question deleted while its first save is still in flight.
        db.execute("INSERT OR IGNORE INTO removed_records(uid,id) VALUES(?,?)", (user_id, item_id))
        db.execute("DELETE FROM records WHERE uid=? AND id=?", (user_id, item_id))
        children = db.execute("SELECT body FROM records WHERE uid=? AND json_extract(body,'$.sourceConversationId')=?",
                              (user_id, item_id)).fetchall()
        for body, in children:
            detached_child(db, user_id, json.loads(body))
        db.executemany("DELETE FROM pictures WHERE uid=? AND id=? AND NOT EXISTS "
                       "(SELECT 1 FROM record_pictures WHERE uid=pictures.uid AND pid=pictures.id) AND NOT EXISTS "
                       "(SELECT 1 FROM study_batch_pictures WHERE uid=pictures.uid AND pid=pictures.id)",
                       [(user_id, pid) for pid, in images])


def list_trash(user_id):
    with database() as db:
        rows = db.execute("""SELECT t.id,t.deleted_at,json_extract(t.body,'$.created'),
            substr(COALESCE(NULLIF(trim(json_extract(t.body,'$.recognizedQuestion')),''),
                            trim(json_extract(t.body,'$.question'))),1,180),
            json_extract(t.body,'$.known'),json_extract(t.body,'$.classification.subject'),
            (SELECT json_extract(j.value,'$[1]') FROM json_each(t.intents) j WHERE json_extract(j.value,'$[0]')=''),
            (SELECT COUNT(*) FROM trashed_links l WHERE l.uid=t.uid AND l.rid=t.id)
            FROM trashed_records t WHERE t.uid=? ORDER BY t.deleted_at DESC,t.rowid DESC""", (user_id,))
        return [{"id":rid, "deletedAt":removed, "created":created,
                 "question":text or ("图片提问" if image_count else "未命名提问"), "known":bool(known),
                 "notebookKind":kind or "pending", "subject":(subject or "") if kind=="question" else "", "imageCount":image_count}
                for rid,removed,created,text,known,subject,kind,image_count in rows]


def _reconnect_source(db, uid, parent, event):
    # A child may have received the original answer while its parent was in the bin.
    if not event.get("reply"):
        answer = _derived_answer(db, uid, parent["id"], event["id"])
        if answer:
            event.update(reply=answer, error="")
            db.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                       (json.dumps(parent, ensure_ascii=False),uid,parent["id"]))
    link_question(db, uid, parent, event)


def restore_record(user_id, item_id):
    key = (user_id, item_id)
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT image_id,body,intents,classification_job FROM trashed_records WHERE uid=? AND id=?",
                         key).fetchone()
        if not row:
            return bool(db.execute("SELECT 1 FROM records WHERE uid=? AND id=?", key).fetchone())
        image_id, body, intents, job = row
        db.execute("""INSERT OR IGNORE INTO pictures(uid,id,jpeg)
            SELECT p.uid,p.pid,p.jpeg FROM trashed_links l JOIN trashed_pictures p ON p.uid=l.uid AND p.pid=l.pid
            WHERE l.uid=? AND l.rid=?""", key)
        db.execute("DELETE FROM removed_records WHERE uid=? AND id=?", key)
        db.execute("INSERT INTO records(uid,id,image_id,body) VALUES(?,?,?,?)", (*key,image_id,body))
        db.execute("INSERT INTO record_pictures(uid,rid,pid) SELECT uid,rid,pid FROM trashed_links WHERE uid=? AND rid=?", key)
        decisions = json.loads(intents)
        db.executemany("""INSERT INTO record_intents(uid,rid,eid,kind,due,failures) VALUES(?,?,?,?,?,?)
            ON CONFLICT(uid,rid,eid) DO UPDATE SET kind=excluded.kind,due=excluded.due,failures=excluded.failures""",
            [(*key,*decision) for decision in decisions])
        if job is None:
            db.execute("DELETE FROM classification_jobs WHERE uid=? AND rid=?", key)
        else:
            db.execute("UPDATE classification_jobs SET due=?,failures=? WHERE uid=? AND rid=?", (*json.loads(job),*key))
        item = json.loads(body)
        if item.get("sourceConversationId"):
            parent = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (user_id,item["sourceConversationId"])).fetchone()
            source = json.loads(parent[0]) if parent else {}
            turn = next((e for e in source.get("events",[]) if e["id"]==item["sourceEventId"]), None)
            if turn:
                _reconnect_source(db, user_id, source, turn)
            elif item.get("sourceReplyPending"):
                detached_child(db, user_id, item)
        else:
            linked = {eid for eid,kind,*_ in decisions if eid and kind=="question"}
            for event in item["events"]:
                if event["id"] in linked:
                    _reconnect_source(db, user_id, item, event)
        db.execute("DELETE FROM trashed_records WHERE uid=? AND id=?", key)
    intent_ready.set()
    return True


def get_picture(user_id, picture_id):
    with database() as db:
        row = db.execute("SELECT jpeg FROM pictures WHERE uid=? AND id=?", (user_id, picture_id)).fetchone()
        return row[0] if row else None


def put_picture(user_id, picture_id, jpeg):
    if not isinstance(jpeg, bytes) or not jpeg.startswith(b"\xff\xd8\xff") or len(jpeg) > 1_100_000:
        raise ValueError("请选择不超过 1.1 MB 的 JPEG 题图。")
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT jpeg FROM pictures WHERE uid=? AND id=?", (user_id, picture_id)).fetchone()
        if row and row[0] != jpeg:
            raise ValueError("题图编号已被使用，请重新选图。")
        if not row:
            if db.execute("SELECT 1 FROM trashed_pictures WHERE uid=? AND pid=? AND jpeg<>?",
                          (user_id, picture_id, jpeg)).fetchone():
                raise ValueError("题图编号已被使用，请重新选图。")
            db.execute("INSERT INTO pictures(uid,id,jpeg) VALUES(?,?,?)", (user_id, picture_id, jpeg))


def remove_picture(user_id, picture_id):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM record_pictures WHERE uid=? AND pid=? UNION ALL "
                      "SELECT 1 FROM study_batch_pictures WHERE uid=? AND pid=? LIMIT 1",
                      (user_id, picture_id, user_id, picture_id)).fetchone():
            raise ValueError("题图已存入错题本，不能作为临时图片删除。")
        db.execute("DELETE FROM pictures WHERE uid=? AND id=?", (user_id, picture_id))


def main():
    parser = argparse.ArgumentParser(description="管理会会内部账号")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("list", help="查看账号和启用状态")
    for command, help_text in (("add", "新增指定账号"), ("passwd", "修改密码并撤销现有登录"),
                               ("disable", "停用账号并撤销现有登录"), ("enable", "重新启用原账号")):
        actions.add_parser(command, help=help_text).add_argument("username", nargs="?", help="账号名，可交互输入")
    args = parser.parse_args()
    if args.action == "list":
        with database() as db:
            rows = db.execute("SELECT username,enabled FROM accounts ORDER BY lookup").fetchall()
        if not rows:
            print("还没有账号。运行 python3 accounts.py add 创建。")
        for name, enabled in rows:
            print(f"{name}\t{'已启用' if enabled else '已停用'}")
        return
    username = args.username or input("账号名：")
    password = None
    if args.action in ("add", "passwd"):
        if not sys.stdin.isatty():
            raise ValueError("请在终端交互输入密码。")
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            try:
                password = getpass.getpass("新密码：")
                if password != getpass.getpass("再输入一次："):
                    raise ValueError("两次输入的密码不一致。")
            except getpass.GetPassWarning:
                raise ValueError("终端无法隐藏密码，请换一个可隐藏输入的终端。") from None
    _owner_change(args.action, username, password)
    print("账号已更新。")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, sqlite3.Error, EOFError) as exc:
        sys.exit(str(exc) or "未能读取输入。")
