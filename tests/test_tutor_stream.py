from contextlib import ExitStack
from io import BytesIO
import json
import os
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import tutor
from tutor_stream import PhotoAnswerPreview, streamed_response


def added(identifier, phase):
    return {"type": "response.output_item.added",
            "item": {"id": identifier, "role": "assistant", "type": "message", "phase": phase}}


def delta(identifier, text):
    return {"type": "response.output_text.delta", "item_id": identifier, "delta": text}


def complete(text):
    msg = {"type": "message", "role": "assistant", "phase": "final_answer", "status": "completed",
           "content": [{"type": "output_text", "text": text}]}
    return {"id": "fixture", "status": "completed", "output": [msg]}


def wire(events):
    return BytesIO(b": keepalive\r\n\r\n" + b"".join(
        ("event: " + e["type"] + "\r\ndata: " + json.dumps(e, ensure_ascii=False) + "\r\n\r\n").encode()
        for e in events))


class StreamTest(unittest.TestCase):
    def test_split_json_and_reordered_photo_fields(self):
        answer = '数值是 "5"。\n路径 \\ 和 😀，$a^2$。'
        raw = json.dumps({"answer": answer, "recognizedQuestion": "only for the final transcription"})
        for stride in range(1, len(raw)):
            reader = PhotoAnswerPreview()
            chunks = [reader.feed(raw[i:i+stride]) for i in range(0, len(raw), stride)]
            self.assertEqual("".join(chunks), answer)
        reordered = json.dumps({"recognizedQuestion": 'a symbol "answer": "', "answer": answer})
        reader = PhotoAnswerPreview()
        self.assertEqual("".join(reader.feed(ch) for ch in reordered), "")

    def test_transport_displays_only_final_message_deltas_and_validates_completion(self):
        for structured in (False, True):
            answer = "第一段\n第二段"
            text = json.dumps({"answer": answer, "recognizedQuestion": "原题"}, ensure_ascii=False) if structured else answer
            events = [added("private", "commentary"), delta("private", "not displayed"),
                      added("unknown", None), delta("unknown", "unknown phase"),
                      {"type": "response.reasoning_summary_text.delta", "delta": "internal"},
                      added("final", "final_answer"), *[delta("final", ch) for ch in text],
                      {"type": "response.completed", "response": complete(text)}]
            with self.subTest(structured=structured), ExitStack() as stack:
                stack.enter_context(patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="openai", OPENAI_API_KEY="test-placeholder"))
                stack.enter_context(patch("tutor.api_proxy", return_value=None))
                transport = stack.enter_context(patch("tutor.HTTPSConnection"))
                stack.enter_context(patch("tutor.verified_photo"))
                response = transport.return_value.getresponse.return_value
                response.status = 200
                response.getheader.return_value = "text/event-stream; charset=utf-8"
                response.readline.side_effect = wire(events).readline
                content = {"mode": "solve", "question": "合成题"}
                if structured:
                    content["images"] = [b"\xff\xd8\xfftest\xff\xd9"]
                parts = []
                reply = tutor.reply(content, on_delta=parts.append)
                self.assertEqual("".join(parts), answer)
                self.assertEqual(reply["answer"], answer)
                if structured:
                    self.assertEqual(reply["recognizedQuestion"], "原题")
                transport.return_value.request.assert_called_once()
                payload = json.loads(transport.return_value.request.call_args.kwargs["body"])
                self.assertEqual((payload["model"], payload["reasoning"], payload["store"], payload["stream"]),
                                 ("gpt-6.2-astra", {"effort": "xhigh"}, False, True))

    def test_batch_structured_counter_accepts_absent_phase_but_never_commentary_or_reasoning(self):
        note = added("n",None)
        del note["item"]["phase"]
        value = '{"title":"作业","items":[]}'
        events = [added("c","commentary"),delta("c","private"),note,delta("n",value),
                  {"type":"response.reasoning_summary_text.delta","item_id":"n","delta":"private"},
                  {"type":"response.completed","response":complete(value)}]
        chunks=[]
        result=streamed_response(wire(events),chunks.append,structured_photo=False,stream_batch=True,
                                 limit=4096,deadline=time.monotonic()+5)
        self.assertEqual(chunks,[value])
        self.assertEqual(result["status"],"completed")

    def test_early_eof_or_failure_cannot_become_a_completed_response(self):
        events = [added("final", "final_answer"), delta("final", "尚未确认")]
        for last in ([], [{"type":"response.incomplete"}], [{"type":"error"}]):
            with self.subTest(last=last), self.assertRaises(ValueError):
                streamed_response(wire(events + last), lambda _: None, structured_photo=False,
                                  limit=4096, deadline=time.monotonic()+10)
        with self.assertRaises(TimeoutError):
            streamed_response(wire(events), lambda _: None, structured_photo=False,
                              limit=4096, deadline=time.monotonic()-1)

    def test_reuse_validated_identical_jpeg_only_for_the_same_size_policy(self):
        def decode(args, **kwargs):
            info = b"format: jpeg\npixelWidth: 120\npixelHeight: 120\n"
            return SimpleNamespace(returncode=0, stdout=info, stderr=b"")
        with tempfile.TemporaryDirectory() as work, patch("tutor.subprocess.run", side_effect=decode) as tool:
            with patch("tutor.shutil.which", return_value="djpeg"):
                first = b"\xff\xd8\xffsynthetic-cache-test\xff\xd9"
                self.assertEqual(tutor.verified_photo(work, first, 1).read_bytes(), first)
                tutor.verified_photo(work, first, 2)
                self.assertEqual(tool.call_count, 2)
                tutor.verified_photo(work, first, 3, max_edge=256)
                self.assertEqual(tool.call_count, 4)
                tutor.verified_photo(work, first + b"other", 4)
                self.assertEqual(tool.call_count, 6)
