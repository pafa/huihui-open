import base64
import os
import unittest
from unittest.mock import patch

import voice
from tutor import TutorError


class VoiceTests(unittest.TestCase):
    def setUp(self):
        def enter(patcher):
            self.addCleanup(patcher.stop)
            return patcher.start()

        enter(patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="openai", OPENAI_API_KEY="synthetic"))
        enter(patch.dict(voice._windows, clear=True))
        self.sender = enter(patch.object(voice, "openai_request"))
        enter(patch.object(voice.accounts, "notebook_kind", return_value="question"))
        self.get = enter(patch.object(voice.accounts, "get_record", return_value={
            "question":"一道题", "events":[{"mode":"solve", "reply":{"answer":"步骤"}}]}))
        self.offer = dict(id="one", sdp="v=0\r\nm=audio 9\r\n", screen="段1 步骤")

    def test_audio_only_and_owned_record(self):
        self.sender.return_value = {"transport":{"sdp":"v=0\r\n"}, "session":{"id":"private"}}
        self.assertEqual(voice.run("u", "call", self.offer), {"sdp":"v=0\r\n"})
        self.get.assert_called_once_with("u", "one")
        self.assertEqual(self.sender.call_args.args[1]["session"]["delegation"], {"type":"client"})
        with self.assertRaises(TutorError):
            voice.run("u","call",dict(self.offer, sdp=self.offer["sdp"]+"m=video 9\r\n"))
        self.get.return_value = None
        with self.assertRaises(TutorError):
            voice.run("other","call",self.offer)
        self.sender.assert_called_once()

    def test_transcription_returns_text_only_and_limits_requests(self):
        self.sender.return_value = {"text":" 答案 ", "other":"private"}
        body = dict(format="mp4", audio=base64.b64encode(bytes(100)).decode())
        for _ in range(voice.POLICY["limits"]["dictate"]):
            self.assertEqual(voice.run("u","dictate",body), {"text":"答案"})
        with self.assertRaises(TutorError) as denied:
            voice.run("u","dictate",body)
        self.assertEqual(denied.exception.status,429)
        with self.assertRaises(TutorError):
            voice.run("v","dictate",dict(body, format="png"))
        self.assertIn(b"gpt-transcribe", self.sender.call_args.args[1])
        self.get.assert_not_called()

    def test_model_selection_and_privacy(self):
        with patch.object(voice, "api_output", return_value="讨论了两个根。") as respond:
            for action in ("check","notes"):
                voice.run("u",action,dict(id="one",dialogue="问根"))
                data = respond.call_args.args[0]
                self.assertFalse(data["store"])
                self.assertIn("问根", data["input"][0]["content"][0]["text"])
                self.assertEqual(data["model"],voice.POLICY["notesModel" if action=="notes" else "reviewModel"])

    def test_no_implicit_voice_service_or_key_lookup(self):
        for provider, key in (("", "synthetic"), ("offline", "synthetic"), ("codex", "synthetic"),
                              ("compatible", "synthetic"), ("openai", "")):
            with self.subTest(provider=provider), patch.dict(os.environ, HUIHUI_OPEN_PROVIDER=provider, OPENAI_API_KEY=key):
                with self.assertRaises(TutorError) as error:
                    voice.run("u", "call", self.offer)
                self.assertEqual(error.exception.status, 503)
        self.sender.assert_not_called()
        self.get.assert_not_called()
