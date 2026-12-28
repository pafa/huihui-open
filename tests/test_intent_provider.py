import base64
import json
import os
import unittest
from unittest.mock import patch

import intent
import tutor


def decision(choice="question", values=(0.95, 0.03, 0.02), confidence=0.91):
    return {"model": "gpt-6-luna", "answers": [
        {"name": intent.CHOICE_NAME, "type": "choice", "choice": choice, "confidence": confidence,
         "probabilities": [{"value": key, "probability": value} for key, value in zip(intent.OPTIONS, values)]}
    ]}


class IntentProviderTest(unittest.TestCase):
    def test_real_transport_uses_one_decision_with_current_evidence_and_ordered_images(self):
        photos = [b"\xff\xd8\xffsynthetic-first\xff\xd9", b"\xff\xd8\xffsynthetic-second\xff\xd9"]
        jpeg_urls = [tutor.JPEG_PREFIX + base64.b64encode(photo).decode("ascii") for photo in photos]
        for inputs in ([], photos[:1], jpeg_urls):
            with self.subTest(images=len(inputs)), patch.dict(os.environ, {"HUIHUI_OPEN_PROVIDER": "openai", "OPENAI_API_KEY": "fixture"}), \
                    patch("tutor.api_proxy", return_value=("127.0.0.1", 34567)), patch("tutor.verified_photo") as verified, \
                    patch("tutor.HTTPSConnection", autospec=True) as transport:
                conn = transport.return_value
                response = conn.getresponse.return_value
                response.status = 200
                response.getheader.return_value = "application/json"
                response.read.return_value = json.dumps(decision()).encode()
                prior = "略" * 1600 + "上次讨论复习计划"
                self.assertEqual(intent.decide_kind("口述题目", inputs, prior_text=prior), "question")
                transport.assert_called_once_with("127.0.0.1", 34567, timeout=20)
                conn.set_tunnel.assert_called_once_with("api.openai.com", 443)
                conn.request.assert_called_once()
                self.assertEqual(conn.request.call_args.args, ("POST", "/v1/decisions"))
                payload = json.loads(conn.request.call_args.kwargs["body"])
                self.assertEqual(set(payload), {"model", "input", "questions"})
                self.assertEqual(payload["model"], "gpt-6-luna")
                q, = payload["questions"]
                self.assertEqual((q["name"], q["type"]), (intent.CHOICE_NAME, "choice"))
                self.assertEqual({item["value"] for item in q["choices"]}, {"question", "chat", "uncertain"})
                evidence, *images = payload["input"][0]["content"]
                self.assertEqual(json.loads(evidence["text"]), {"current_message": "口述题目", "previous_context": prior[-intent.PRIOR_CHARS:]})
                self.assertEqual(images, [{"type": "input_image", "image_url": url, "detail": "high"} for url in jpeg_urls[:len(inputs)]])
                self.assertEqual(verified.call_count, len(inputs))
                conn.close.assert_called_once()

    def test_ambiguous_or_low_probability_is_uncertain(self):
        self.assertEqual(intent.decision_answer(decision("chat", (0.01, 0.97, 0.02))), "chat")
        self.assertEqual(intent.decision_answer(decision("uncertain", (0.01, 0.02, 0.97))), "uncertain")
        self.assertEqual(intent.decision_answer(decision(values=(0.6, 0.3, 0.1))), "uncertain")
        self.assertEqual(intent.decision_answer(decision(confidence=0.65)), "uncertain")
        self.assertEqual(intent.decision_answer(decision(values=(0.8, 0.15, 0.05), confidence=0.8)), "question")
        self.assertEqual(intent.decision_answer(decision(values=(0.96, 0.02, 0.01))), "question")

    def test_invalid_distribution_unknown_kind_and_refusal_are_errors(self):
        rows = decision()["answers"][0]["probabilities"]
        invalid = [
            {"answers": []}, {"answers": ["wrong"]}, {"answers": [decision()["answers"][0]]*2},
            *[{"answers": [{**decision()["answers"][0], **changes}]} for changes in (
                {"name": "wrong"}, {"type": "score"}, {"choice": True}, {"confidence": True},
                {"confidence": float("nan")}, {"confidence": -0.1}, {"probabilities": rows[:-1]},
                {"probabilities": rows[:2] + rows[:1]}, {"probabilities": [*rows[:2], {"value": "other", "probability": 0.02}]},
                {"probabilities": [*rows[:2], {"value": "uncertain", "probability": 0.5}]},
                {"probabilities": [*rows[:2], {"value": "uncertain", "probability": -0.5}]},
            )], decision("chat"),
        ]
        for data in invalid:
            with self.subTest(data=data), self.assertRaises(tutor.TutorError) as problem:
                intent.decision_answer(data)
            self.assertEqual(problem.exception.status, 502)
        with self.assertRaises(tutor.TutorError) as problem:
            intent.decision_answer({"answers":[{"name":intent.CHOICE_NAME,"type":"refusal"}]})
        self.assertEqual(problem.exception.status, 422)

    def test_failures_do_not_trigger_a_second_request_or_default_to_a_question(self):
        for failure in (TimeoutError(), OSError()):
            with self.subTest(failure=failure), patch.dict(os.environ, {"HUIHUI_OPEN_PROVIDER": "openai", "OPENAI_API_KEY": "fixture"}), \
                    patch("tutor.api_proxy", return_value=None), patch("tutor.HTTPSConnection") as transport:
                conn = transport.return_value
                conn.getresponse.side_effect = failure
                with self.assertRaises(tutor.TutorError) as issue:
                    intent.decide_kind("一道题", [])
                self.assertEqual(issue.exception.status, 504 if isinstance(failure, TimeoutError) else 502)
                conn.request.assert_called_once()
                conn.close.assert_called_once()
        with patch("tutor.validate_provider") as provider:
            self.assertEqual(intent.decide_kind("", [], prior_text="只看上轮不能产生新的题"), "uncertain")
            with self.assertRaises(tutor.TutorError):
                intent.decide_kind("图片", ["https://example.com/photo.png"])
            provider.assert_not_called()

    def test_codex_uses_isolated_short_reasoning_and_rejects_malformed_results(self):
        with patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="codex"), patch("tutor.codex_output") as local, \
                patch("tutor.openai_request") as remote:
            for kind in intent.OPTIONS:
                local.return_value = json.dumps({"kind": kind})
                self.assertEqual(intent.decide_kind("新的提问", []), kind)
            self.assertEqual(local.call_args.kwargs, {"reasoning": "low", "timeout": 45})
            self.assertEqual(local.call_args.args[2], intent.LOCAL_SCHEMA)
            local.return_value = "garbled"
            with self.assertRaises(tutor.TutorError):
                intent.decide_kind("字", [])
            remote.assert_not_called()
