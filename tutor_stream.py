"""Read OpenAI Responses events and expose only assistant answer text as a preview."""
import json
import re
import time


class StreamInterrupted(ValueError):
    """The transport ended before confirming the model outcome."""


class PhotoAnswerPreview:
    """Decode complete characters of the leading answer field in a structured image reply."""
    start = re.compile(r'^\s*\{\s*"answer"\s*:\s*"')
    string_body = re.compile(r'(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*')

    def __init__(self):
        self.buffer = ""
        self.started = False
        self.finished = False

    def feed(self, delta):
        if self.finished:
            return ""
        self.buffer += delta
        if not self.started:
            opening = self.start.match(self.buffer)
            if not opening:
                # If a provider reorders the fields, the completed reply still works.
                self.finished = len(self.buffer) > 64
                return ""
            self.started = True
            self.buffer = self.buffer[opening.end():]
        end = self.string_body.match(self.buffer).end()
        raw = self.buffer[:end]
        text = json.loads('"' + raw + '"')
        if text and 0xD800 <= ord(text[-1]) <= 0xDBFF:
            # The other half of an escaped surrogate pair can be in a later event.
            end -= 6
            text = text[:-1]
        text.encode("utf-8")
        self.buffer = self.buffer[end:]
        # At most an escaped high surrogate and an incomplete second escape can remain.
        self.finished = self.buffer.startswith('"') or len(self.buffer) > 11
        if self.finished:
            self.buffer = ""
        return text


def response_events(response, limit, deadline):
    """SSE data lines form one UTF-8 JSON event; comments and other SSE fields carry no content."""
    fields = []
    size = 0
    total = 0
    while True:
        if time.monotonic() >= deadline:
            raise TimeoutError()
        line = response.readline(limit + 1)
        if not line:
            return
        total += len(line)
        if len(line) > limit or total > limit * 8:
            raise ValueError("oversized response stream")
        line = line.rstrip(b"\r\n")
        if line.startswith(b"data:"):
            data = line[5:].removeprefix(b" ")
            size += len(data) + 1
            if size > limit:
                raise ValueError("oversized response event")
            fields.append(data)
        elif not line and fields:
            payload = b"\n".join(fields)
            if payload == b"[DONE]":
                return
            yield json.loads(payload)
            fields.clear()
            size = 0


def streamed_response(response, publish, *, structured_photo, limit, deadline, stream_batch=False):
    """The terminal Response object, never deltas, is the authority for saving an answer."""
    final_messages = set()
    photo = PhotoAnswerPreview() if structured_photo else None
    for event in response_events(response, limit, deadline):
        if not isinstance(event, dict):
            raise ValueError("invalid response event")
        kind = event["type"]
        if kind == "response.completed":
            return event["response"]
        if kind in ("error", "response.failed", "response.incomplete"):
            raise ValueError("model stream did not complete")
        if kind == "response.output_item.added":
            item = event["item"]
            if not isinstance(item, dict):
                raise ValueError("invalid message item")
            # Only the batch counter can consume unphased structured assistant text.
            # Direct student previews still require an explicitly final answer.
            phase = item.get("phase")
            if item.get("type") == "message" and item.get("role") == "assistant" and (
                    phase == "final_answer" or (stream_batch and phase is None)):
                final_messages.add(item["id"])
        elif kind == "response.output_text.delta" and event.get("item_id") in final_messages:
            text = event["delta"]
            if not isinstance(text, str):
                raise ValueError("invalid answer delta")
            if photo:
                text = photo.feed(text)
            if text:
                text.encode("utf-8")
                publish(text)
    raise StreamInterrupted("model stream closed before confirmation")
