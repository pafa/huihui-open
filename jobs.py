"""Attach in-flight answers to saved questions across browser and server sessions."""
from concurrent.futures import Future, TimeoutError as FutureTimeout
from contextlib import closing, contextmanager
import base64
import json
import os
import sqlite3
import time
import fcntl
import hashlib
from pathlib import Path
import re
import secrets
import threading

import accounts
from tutor import MODEL_EVENT, TutorError, checked_input, grade_practice, prepare_practice, public_reply, reply

_active = {}
_pumps = {}
_lock = threading.Lock()

WAIT_SECONDS = 12
PREVIEW_LIMIT = 256 * 1024
CURSOR = re.compile(r"([0-9a-f]{16})[.]([0-9]{1,9})")


class QueueFull(TutorError):
    """The turn exists, but a pending-job slot is not yet available."""
    def __init__(self):
        super().__init__(429, "题目已保存，解题队列暂满，正在等待空位。")


class AnswerJob:
    def __init__(self):
        self.result = Future()
        self.changed = threading.Condition()
        self.generation = secrets.token_hex(8)
        self.parts = []
        self.preview_size = 0

    def publish(self, delta):
        with self.changed:
            # Very long answers still save in full. Limit only the live tab preview.
            part = delta[:PREVIEW_LIMIT - self.preview_size]
            if part:
                self.parts.append(part)
                self.preview_size += len(part)
                self.changed.notify_all()

    def wait(self, cursor):
        match = CURSOR.fullmatch(cursor)
        with self.changed:
            index = int(match[2]) if match and match[1] == self.generation else 0
            reset = cursor != "0" and (not match or match[1] != self.generation or index > len(self.parts))
            if reset:
                index = 0
            generation = self.generation
            self.changed.wait_for(lambda: self.result.done() or self.generation != generation or len(self.parts) > index, timeout=WAIT_SECONDS)
            if generation != self.generation:
                reset, index = True, 0
            if self.result.done():
                return None
            return {"state": "pending", "cursor": f"{self.generation}.{len(self.parts)}",
                    "delta": "".join(self.parts[index:]), "reset": reset}


@contextmanager
def notebook_lock(slot, operation):
    """Coordinate both Mac and LAN listeners that share this notebook database."""
    with accounts.database() as db:
        directory = Path(db.execute("PRAGMA database_list").fetchone()[2]).parent / "jobs"
    directory.mkdir(mode=0o700, exist_ok=True)
    with (directory / slot).open("a") as lock:
        try:
            fcntl.flock(lock, operation)
        except BlockingIOError:
            yield False
            return
        yield True


def _saved_event(uid, record_id, event_id):
    item = accounts.get_record(uid, record_id)
    event = next((e for e in (item or {}).get("events", ()) if e["id"] == event_id), None)
    if not event:
        raise TutorError(404, "找不到这段对话。")
    return item, event


def _requested_event(key, mode):
    item, event = _saved_event(*key)
    if event["mode"] != mode:
        raise TutorError(409, "这段对话还未保存，请重试。")
    # Previously completed turns remain readable after a historical conversation is reclassified.
    if not event.get("reply"):
        if mode == "practice" and (event.get("practiceId") or event.get("relatedPractice")):
            raise TutorError(409, "请返回原题添加同类练习。")
        if mode in ("practice", "grade") and accounts.notebook_kind(key[0], key[1]) != "question":
            raise TutorError(409, "同类练习仅适用于已经收录的具体题目。")
        if mode == "solve" and item.get("sourceReplyPending"):
            raise TutorError(409, "这道题使用原对话中的解答，请回到原对话查看。")
    return item, event


def _answer_text(reply):
    return "\n".join(part for part in (reply["answer"], *reply["steps"], reply["tip"]) if part)


def _previous_answers(item, event):
    for turn in item["events"]:
        if turn["id"] == event["id"]:
            break
        if turn.get("reply") and not turn.get("error"):
            yield turn


def _history(turns):
    history = []
    for turn in turns:
        if isinstance(turn.get("message"), str) and turn["message"].strip():
            history.append({"role": "user", "text": turn["message"].strip()})
        prefix = "同类练习：" if turn["mode"] == "practice" else ""
        history.append({"role": "assistant", "text": (prefix + _answer_text(turn["reply"])).strip()})
    return history


def _original_history(item, event):
    history = _history(turn for turn in _previous_answers(item, event)
                    if turn["mode"] in ("solve", "followup") and not (turn.get("practiceId") or turn.get("relatedPractice")))

    source = item.get("batchSource") or {}
    if source.get("currentStatus"):
        verdict = {"correct":"原作答正确", "wrong":"原作答有误", "suggestion":"建议改进", "uncertain":"待确认"}
        history.append({"role": "assistant", "text": (
            f"此前的判定已经复核，以下为最新记录。{verdict.get(source['currentStatus'], '请核对原图')}。"
            f"原作答：{source.get('currentAnswer') or '未识别'}。反馈：{source.get('currentFeedback') or ''}")})
    return history


def _practice_context(item, event):
    practice_id = event.get("practiceId") if event["mode"] == "grade" else event.get("relatedPractice")
    previous = _previous_answers(item, event)
    practice = next((turn for turn in previous if turn["mode"] == "practice" and turn["id"] == practice_id), None)
    if not practice:
        raise TutorError(409, "找不到对应的练习，请重新打开这道练习。")
    question = practice["reply"]["answer"].strip()
    message = event.get("message", "")
    photo_answer = event["mode"] == "grade" and event.get("imageIds")
    if not question or not isinstance(message, str) or not (message.strip() or photo_answer):
        raise TutorError(409, "这次练习的题目或作答尚未保存，请重试。")
    data = {"mode": event["mode"], "question": question, "message": message.strip()}
    if event["mode"] == "followup":
        data["history"] = _history(turn for turn in previous if
                                   (turn["mode"] == "grade" and turn.get("practiceId") == practice_id) or
                                   (turn["mode"] == "followup" and turn.get("relatedPractice") == practice_id))
    return data


def _is_step_explanation(uid, item, event, data):
    marker = event.get("stepSource")
    if event["mode"] != "followup" or data.get("mode") != "followup" or not isinstance(marker, dict):
        return False
    source_id, quote = marker.get("eventId"), marker.get("quote")
    if not isinstance(source_id, str) or not isinstance(quote, str) or not quote.strip():
        return False

    # Resolve only earlier answers in this account's saved conversation. The
    # posted tutor request must describe the same question, context and excerpt.
    previous = {}
    for turn in item["events"]:
        if turn["id"] == event["id"]:
            break
        if turn.get("reply"):
            previous[turn["id"]] = turn
    source = previous.get(source_id)
    if (not source or source["mode"] not in ("solve", "followup", "grade") or source.get("error")
            or not source["reply"]["answer"].strip() or quote not in _answer_text(source["reply"])):
        return False
    practice_id = source.get("practiceId") or source.get("relatedPractice")
    if practice_id != event.get("relatedPractice") or event.get("practiceId"):
        return False
    if practice_id:
        practice = previous.get(practice_id) if isinstance(practice_id, str) else None
        if not practice or practice["mode"] != "practice" or practice.get("error") or not practice["reply"]["answer"].strip():
            return False
        context = "同类练习：" + practice["reply"]["answer"]
    else:
        context = "原题：" + (item.get("recognizedQuestion") or item["question"] or "图片题")
    message = f"请用更直白的话解释下面这一步。需要时可以举个例子。\n这一步：{quote}\n{context}"
    if practice_id and data == _practice_context(item, event):
        return event.get("message") == message and accounts.notebook_kind(uid, item["id"]) == "question"
    original = "\n".join(x for x in (item.get("recognizedQuestion"), item["question"]) if x)
    if (event.get("message") != message or data.get("message") != message.strip()
            or data.get("question") != original.strip()
            or len(data.get("images", ())) != len(accounts.record_picture_ids(item))):
        return False
    if any(turn.get("message") and not isinstance(turn["message"], str) for turn in previous.values()):
        return False
    return data.get("history") == _history(previous.values()) and accounts.notebook_kind(uid, item["id"]) == "question"


def saved_status(uid, record_id, event_id, cursor=None, *, progress=False, offline=False):
    key = uid, record_id, event_id
    with _lock:
        job = _active.get(key)
    _, event = _saved_event(*key)
    if event.get("reply"):
        return {"state": "done", "reply": event["reply"]}
    if offline:
        if event.get("error"):
            return {"state": "failed", "error": event["error"]}
        return {"state": "interrupted"}
    directory = _directory()
    queued_status = None
    with _queue(directory, initialize=True) as db:
        row = db.execute("SELECT running,due FROM pending WHERE uid=? AND rid=? AND eid=?", key).fetchone()
        if row and row[1] > time.time():
            queued_status = {"state": "pending", "retrying": True}
        elif row and not row[0]:
            waiting = _order(db)
            if key in waiting:
                position = waiting.index(key) + 1
                occupied = db.execute("SELECT count(*) FROM pending WHERE running=1").fetchone()[0]
                if position + occupied > 2:
                    queued_status = {"state": "pending", "queuePosition": position}
    def pending(status):
        result = status or {"state": "pending"}
        if progress or cursor is not None:
            result["phase"] = "queued" if row and not row[0] else "running"
        return result
    if row and job is None:
        start_answers(directory)
        return pending(queued_status)
    if queued_status:
        return pending(queued_status)
    update = job.wait(cursor) if job is not None and cursor is not None else None
    # Read once after the wait. A student can delete the record while a tab waits.
    _, event = _saved_event(*key)
    if event.get("reply"):
        return {"state": "done", "reply": event["reply"]}
    if update is not None:
        return pending(update)
    if job is not None and cursor is None:
        return pending(None)
    if event.get("error"):
        return {"state": "failed", "error": event["error"]}
    return {"state": "interrupted"}


def _produce_answer(uid, item, event, data, options):
    mode = event["mode"]
    if data.get("fromSavedTurn") and (mode == "solve" or (mode == "followup" and not event.get("relatedPractice"))):
        pictures = [accounts.get_picture(uid, pid) for pid in accounts.record_picture_ids(item)]
        if not all(pictures):
            raise TutorError(409, "原题图片不完整，请检查原图后重试。")
        data = checked_input({
            "mode": mode, "question": "\n".join(filter(None, (item.get("recognizedQuestion"), item["question"]))),
            "message": event.get("message"), "history": _history(_previous_answers(item, event))
        }, stored_images=pictures)
        if mode == "solve" and pictures:
            data["allowDiscussion"] = accounts.notebook_kind(uid, item["id"]) != "question"
    if mode == "practice":
        question = "\n".join(filter(None, (item.get("recognizedQuestion"), item["question"]))).strip()
        exercises = [turn for turn in item["events"] if turn["mode"] == "practice"]
        prior_questions = [turn["reply"]["answer"] for turn in exercises
                           if turn["id"] != event["id"] and not turn.get("error") and (turn.get("reply") or {}).get("answer", "").strip()]
        material = {"mode": mode, "question": question, "history": _original_history(item, event),
                    "previousPracticeQuestions": prior_questions, "practiceNumber": exercises.index(event) + 1}
        images = [accounts.get_picture(uid, pid) for pid in accounts.record_picture_ids(item)]
        if images:
            if not all(images):
                raise TutorError(409, "原题图片不完整，请检查原图后重试。")
            material["images"] = images
        packet = prepare_practice(material)
        return public_reply(packet["question"]), {"practice_reference": packet}
    if mode == "grade":
        scoped = _practice_context(item, event)
        pid, question = event["practiceId"], scoped["question"]
        reveal = accounts.requests_practice_reference(event)
        if reveal:
            cached = accounts.reveal_practice(uid, item["id"], event["id"], pid, question)
            if cached:
                return cached, {}
        reference = None if reveal else accounts.practice_reference(uid, item["id"], pid, question)
        images = [accounts.get_picture(uid, photo) for photo in accounts.record_picture_ids(event)]
        if not all(images):
            raise TutorError(409, "作答图片暂时无法读取。")
        grade, revision = grade_practice(question, scoped["message"], reference=reference, reveal=reveal,
                                         images=images, **options)
        return grade, {"reviewed_reference": revision} if revision else {}
    if mode == "followup":
        if event.get("relatedPractice"):
            data = _practice_context(item, event)
            options["practice_followup"] = True
        # Keep only the most recent set of student photos within this conversation lane.
        photo_turn = event if event.get("imageIds") else next((
            turn for turn in reversed(list(_previous_answers(item, event)))
            if turn.get("imageIds") and (
                turn["mode"] == "followup" and turn.get("relatedPractice") == event.get("relatedPractice")
                or turn["mode"] == "grade" and event.get("relatedPractice") == turn.get("practiceId"))), None)
        if photo_turn:
            originals = data.get("images", [])
            attached = [accounts.get_picture(uid, pid) for pid in accounts.record_picture_ids(photo_turn)]
            if not all(attached):
                raise TutorError(409, "追问附图暂时无法读取。")
            source = "本次追问" if photo_turn["id"] == event["id"] else "此前作答或追问"
            data = {**data, "images": [*originals, *attached],
                    "图片顺序": f"前 {len(originals)} 张为原题，后 {len(attached)} 张来自{source}，可能是学生的草稿或补充材料。"}
        if not photo_turn and _is_step_explanation(uid, item, event, data):
            options["reasoning"] = "high"
        if not event.get("relatedPractice") and ((item.get("batchSource") or {}).get("currentStatus")
                                                  or any(turn["mode"] == "practice" for turn in item["events"])):
            data = {**data, "history": _original_history(item, event)}
    return reply(data, **options), {}


class _RetryLater(Exception):
    pass


def _run_answer(key, data, job, progress, tries):
    uid, record_id, event_id = key
    lock_key = key
    if data["mode"] in ("solve", "grade"):
        item, turn = _saved_event(*key)
        if data["mode"] == "solve" and item.get("sourceConversationId"):
            lock_key = uid, item["sourceConversationId"], item["sourceEventId"]
        elif data["mode"] == "grade" and isinstance(turn.get("practiceId"), str):
            lock_key = uid, record_id, turn["practiceId"]
    slot = hashlib.sha256("/".join(lock_key).encode()).hexdigest()[:3]
    with notebook_lock(slot, fcntl.LOCK_EX):
        item, event = _requested_event(key, data["mode"])
        answer = event.get("reply")
        if not answer:
            reference_update = {}
            practice_turn = event["mode"] in ("practice", "grade") or (event["mode"] == "followup" and event.get("relatedPractice"))
            if event["mode"] == "followup":
                answer = accounts.derived_answer(uid, record_id, event_id)
            if not answer:
                try:
                    with notebook_lock("foreground", fcntl.LOCK_SH):
                        options = {"on_delta": job.publish} if progress else {}
                        context = MODEL_EVENT.set((*key, event.get("recentRequestedAt", event.get("created", 0))))
                        try:
                            answer, reference_update = _produce_answer(uid, item, event, data, options)
                        finally:
                            MODEL_EVENT.reset(context)
                except TutorError as error:
                    if error.retry_after is not None and tries < error.retry_limit:
                        raise _RetryLater(max(error.retry_after, 2 * 4**tries)) from None
                    if practice_turn:
                        accounts.save_turn_reply(uid, record_id, event_id, None, error=str(error))
                    else:
                        event["error"] = str(error)
                        accounts.put_record(uid, record_id, item)
                    raise
            event.update(reply=answer, error="")
            if answer.get("recognizedQuestion") and event["mode"] == "solve":
                item["recognizedQuestion"] = answer["recognizedQuestion"]
            try:
                if practice_turn:
                    if not accounts.save_turn_reply(uid, record_id, event_id, answer, **reference_update):
                        raise ValueError("找不到这段练习。")
                else:
                    accounts.put_record(uid, record_id, item)
            except ValueError:
                if event["mode"] != "followup" or not accounts.keep_deleted_source_answer(uid, record_id, event):
                    raise
    return answer


@contextmanager
def _queue(directory, *, initialize=False):
    # Restoring a notebook snapshot must not replay its outstanding model calls.
    path = directory / "answers.sqlite3"
    if initialize:
        directory.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        os.close(fd)
    with closing(sqlite3.connect(path.as_uri()+"?mode=rw", uri=True, timeout=10)) as db, db:
        if initialize:
            db.execute("""CREATE TABLE IF NOT EXISTS pending(uid TEXT,rid TEXT,eid TEXT,material TEXT,progress INTEGER,
                       running INTEGER DEFAULT 0, tries INTEGER DEFAULT 0, due REAL DEFAULT 0, PRIMARY KEY(uid,rid,eid))""")
            db.execute("CREATE TABLE IF NOT EXISTS rotation(uid TEXT PRIMARY KEY)")
        yield db


def _directory():
    return accounts.data_directory().resolve() / "jobs"


def _order(db):
    return db.execute("""SELECT p.uid,rid,eid FROM pending p LEFT JOIN rotation r ON r.uid=p.uid WHERE running=0 AND due<=?
        ORDER BY ROW_NUMBER() OVER(PARTITION BY p.uid ORDER BY p.rowid),r.rowid,p.rowid""",(time.time(),)).fetchall()


def _drain(directory, wake):
    # One scheduler owns both execution slots across the local and LAN servers.
    # The file lock is released by the OS on process death.
    with (directory / "dispatch.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with _queue(directory,initialize=True) as db:
            # Unacknowledged dispatch may already have consumed model time. Spend
            # at most one recovery attempt, including across another process death.
            for uid, rid, eid, tries in db.execute("SELECT uid,rid,eid,tries FROM pending WHERE running=1").fetchall():
                key = uid, rid, eid
                if tries == 0:
                    db.execute("UPDATE pending SET running=0,tries=1,due=? WHERE uid=? AND rid=? AND eid=?", (time.time()+2, *key))
                else:
                    accounts.save_turn_reply(*key, None, error="模型连接反复中断，题目已保存，请重试。")
                    db.execute("DELETE FROM pending WHERE uid=? AND rid=? AND eid=?", key)
        threads = []
        while True:
            wake.clear()
            threads = [thread for thread in threads if thread.is_alive()]
            with _queue(directory) as db:
                db.execute("BEGIN IMMEDIATE")
                keys = []
                for _ in range(2 - len(threads)):
                    ready = _order(db)
                    if not ready:
                        break
                    key = ready[0]
                    material, progress, tries = db.execute("SELECT material,progress,tries FROM pending WHERE uid=? AND rid=? AND eid=?", key).fetchone()
                    db.execute("UPDATE pending SET running=1 WHERE uid=? AND rid=? AND eid=?", key)
                    db.execute("INSERT OR REPLACE INTO rotation(uid) VALUES(?)", key[:1])
                    keys.append((key, material, progress, tries))
                if keys:
                    db.execute("DELETE FROM rotation WHERE uid NOT IN (SELECT uid FROM pending WHERE running=0)")
                remaining = db.execute("SELECT 1 FROM pending LIMIT 1").fetchone()
            for key, material, progress, tries in keys:
                thread = threading.Thread(target=_perform, args=(directory,key,material,progress,tries,wake), daemon=True)
                threads.append(thread)
                thread.start()
            if not threads and not remaining:
                with _lock:
                    if not wake.is_set():
                        _pumps.pop(directory, None)
                        return
            wake.wait(.25)


def _perform(directory, key, material, progress, tries, wake):
    retry = failure = answer = None
    with _lock:
        job = _active.setdefault(key, AnswerJob())
    try:
        data = json.loads(material)
        if "images" in data:
            data["images"] = [base64.b64decode(value) for value in data["images"]]
        with accounts.database() as db:
            enabled = db.execute("SELECT enabled FROM accounts WHERE id=?",key[:1]).fetchone()
        if not enabled or not enabled[0]:
            raise TutorError(403,"账号已停用。")
        answer = _run_answer(key, data, job, progress, tries)
    except _RetryLater as delayed:
        retry = time.time() + delayed.args[0]
        with job.changed:
            job.generation = secrets.token_hex(8)
            job.parts.clear()
            job.preview_size = 0
            job.changed.notify_all()
    except Exception as error:
        failure = error
    finally:
        with _queue(directory) as db:
            if retry is not None:
                db.execute("UPDATE pending SET running=0,tries=tries+1,due=? WHERE uid=? AND rid=? AND eid=?", (retry,*key))
                db.execute("INSERT OR IGNORE INTO rotation(uid) VALUES(?)",key[:1])
            else:
                db.execute("DELETE FROM pending WHERE uid=? AND rid=? AND eid=?",key)
        if retry is None:
            if failure is None:
                job.result.set_result(answer)
            else:
                job.result.set_exception(failure)
            with job.changed:
                job.changed.notify_all()
        with _lock:
            if retry is None and _active.get(key) is job:
                _active.pop(key)
        wake.set()


def start_answers(directory=None):
    directory = directory or _directory()
    directory.mkdir(mode=0o700, exist_ok=True)
    with _lock:
        wake = _pumps.get(directory)
        if wake:
            wake.set()
            return
        wake = _pumps[directory] = threading.Event()
        def run():
            try:
                _drain(directory, wake)
            except (FileNotFoundError,sqlite3.OperationalError):
                if (directory / "answers.sqlite3").exists():
                    raise
            finally:
                with _lock:
                    if _pumps.get(directory) is wake:
                        _pumps.pop(directory)
        threading.Thread(target=run,name="notebook-queue",daemon=True).start()


def solve_saved(uid, record_id, event_id, data, *, background=False, progress=False, offline=False):
    if not all(isinstance(key, str) and len(key) == 36 for key in (record_id, event_id)):
        raise TutorError(400, "请先保存这道题。")
    key = uid, record_id, event_id
    item, event = _requested_event(key, data["mode"])
    if event.get("reply"):
        return event["reply"]
    if accounts.requests_practice_reference(event):
        scoped = _practice_context(item, event)
        answer = accounts.reveal_practice(uid, record_id, event_id, event["practiceId"], scoped["question"])
        if answer:
            return answer
    if background and event.get("error"):
        return None
    directory = _directory()
    if offline:
        # Never start the shared pump just to record an offline question. A
        # duplicate submission may already be waiting for an online listener.
        message = "当前为离线模式，请管理员配置模型服务后再试。"
        queued = False
        if (directory / "answers.sqlite3").exists():
            with _queue(directory) as db:
                queued = db.execute("SELECT 1 FROM pending WHERE uid=? AND rid=? AND eid=?", key).fetchone()
        if not queued and not event.get("error"):
            accounts.save_turn_reply(*key, None, error=message)
        if not background:
            raise TutorError(503, message)
        return None
    with _queue(directory,initialize=True) as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM pending WHERE uid=? AND rid=? AND eid=?",key).fetchone():
            total, personal = db.execute("SELECT count(*),count(CASE WHEN uid=? THEN 1 END) FROM pending",(uid,)).fetchone()
            if total >= 48 or personal >= 6:
                raise QueueFull()
            material = data.copy()
            if "images" in material:
                material["images"] = [base64.b64encode(raw).decode("ascii") for raw in material["images"]]
            db.execute("INSERT INTO pending(uid,rid,eid,material,progress) VALUES(?,?,?,?,?)",
                       (*key,json.dumps(material,ensure_ascii=False),int(progress)))
            db.execute("INSERT OR IGNORE INTO rotation(uid) VALUES(?)",(uid,))
        if not background:
            with _lock:
                job = _active.setdefault(key, AnswerJob())
    start_answers(directory)
    if background:
        return None
    try:
        while True:
            try:
                return job.result.result(timeout=.5)
            except FutureTimeout:
                if job.result.done():
                    raise
                _, event = _saved_event(*key)
                if event.get("reply"):
                    return event["reply"]
                with _queue(directory) as db:
                    if not db.execute("SELECT 1 FROM pending WHERE uid=? AND rid=? AND eid=?",key).fetchone():
                        raise TutorError(502, event.get("error") or "上次回答中断，请重试。")
    finally:
        with _lock:
            if _active.get(key) is job:
                _active.pop(key)
