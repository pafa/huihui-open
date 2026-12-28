"""Voice endpoints for the Mac server. Never write audio or SDP to disk."""
import base64
import json
import os
from pathlib import Path
import re
import secrets
import threading
import time

import accounts
from tutor import TutorError, api_output, openai_request

POLICY = json.loads(Path(__file__).with_name("voice_policy.json").read_text())
_windows = {}
_lock = threading.Lock()


def require(ok):
    if not ok:
        raise TutorError(400, "语音内容无效，请重试。")


def field(body, name, limit):
    value = body.get(name)
    require(isinstance(value, str) and value.strip() and len(value) <= limit)
    return value


def dictate(body, key):
    fmt = field(body, "format", 4)
    require(fmt in ("webm", "mp4", "ogg", "wav"))
    raw = base64.b64decode(field(body, "audio", 2800000), validate=True)
    require(64 <= len(raw) <= 2000000)
    tag = secrets.token_hex(24)
    head = (f'--{tag}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{POLICY["transcribe"]}\r\n'
            f'--{tag}\r\nContent-Disposition: form-data; name="file"; filename="speech.{fmt}"\r\n'
            f'Content-Type: audio/{fmt}\r\n\r\n')
    result = openai_request("/v1/audio/transcriptions", head.encode() + raw + f"\r\n--{tag}--\r\n".encode(),
                            api_key=key, multipart=tag, timeout=30, limit=100000)
    if not isinstance(result, dict) or not isinstance(result.get("text"), str):
        raise TutorError(502, "转写失败，请重试。")
    return {"text": result["text"].strip()}


def enabled():
    return os.environ.get("HUIHUI_OPEN_PROVIDER") == "openai" and bool(os.environ.get("OPENAI_API_KEY"))


def run(uid, action, body):
    if not enabled():
        raise TutorError(503, "本机尚未配置语音服务，仍可打字提问。")
    key = os.environ["OPENAI_API_KEY"]
    with _lock:
        now = time.monotonic()
        recent = [t for t in _windows.get((uid, action), []) if now - t < 60]
        if len(recent) >= POLICY["limits"][action]:
            raise TutorError(429, "语音使用频繁，请稍后再试。")
        _windows[uid, action] = recent + [now]
    if action == "dictate":
        return dictate(body, key)
    rid = field(body, "id", 64)
    item = accounts.get_record(uid, rid)
    if not item or accounts.notebook_kind(uid, rid) != "question" or not any(
            t["mode"] == "solve" and t.get("reply") and not t.get("error") for t in item["events"]):
        raise TutorError(409, "请先打开已解答的原题。")
    source = item.get("batchSource") or {}
    data = {"题面": "\n".join(filter(None, [item["question"], item.get("recognizedQuestion"),
                                     source.get("currentStatus"), source.get("currentFeedback")]))[:1800]}
    if action == "call":
        sdp = field(body, "sdp", 65536)
        require(re.match(r"v=0\r?\n", sdp) and re.search("^m=audio ", sdp, re.M)
                and not re.search("^m=(?!audio |application )", sdp, re.M))
        data["屏幕索引"] = field(body, "screen", 4200)
        session = dict(POLICY["session"], input=[{"role": "user", "type": "message", "content": [
            {"type": "input_text", "text": json.dumps(data, ensure_ascii=False)}]}])
        result = openai_request("/v1/live/sessions", {"session": session, "transport": {"type": "webrtc", "sdp": sdp}},
                                api_key=key, timeout=30, limit=150000)
        transport = result.get("transport") if isinstance(result, dict) else None
        if not isinstance(transport, dict) or not str(transport.get("sdp")).startswith("v=0"):
            raise TutorError(502, "通话未接通，请重试。")
        return {"sdp": transport["sdp"]}
    data["通话"] = field(body, "dialogue", 8000)
    check = action == "check"
    if check and not source.get("currentStatus"):
        original = next(t for t in item["events"] if t["mode"] == "solve" and t.get("reply") and not t.get("error"))
        data["已有解答"] = original["reply"]["answer"][:3200]
    content = [{"type": "input_text", "text": json.dumps(data, ensure_ascii=False)}]
    if check:
        for pid in accounts.record_picture_ids(item):
            raw = accounts.get_picture(uid, pid)
            if not raw:
                raise TutorError(409, "原题图片不完整。")
            content.append({"type": "input_image", "detail": "high",
                            "image_url": "data:image/jpeg;base64," + base64.b64encode(raw).decode()})
    result = api_output({"model": POLICY["reviewModel" if check else "notesModel"], "store": False,
                         "reasoning": {"effort": "high" if check else "low"},
                         "max_output_tokens": 5000 if check else 1200, "instructions": POLICY[action],
                         "input": [{"role": "user", "content": content}]}, api_key=key, timeout=75 if check else 30)
    return {"text": result}
