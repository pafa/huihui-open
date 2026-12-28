import base64
import json
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock, patch

import tutor


class TutorTest(unittest.TestCase):
    def test_local_cli_limit_and_access_diagnostics_remain_private(self):
        login = subprocess.CompletedProcess([],0,stdout=b"Logged in using ChatGPT\n",stderr=b"")
        with patch("tutor.shutil.which",return_value="/fake/codex"), patch("tutor.cli_environment",return_value={}), \
                patch("tutor.subprocess.run",return_value=login), patch("tutor.subprocess.Popen") as start:
            proc = start.return_value
            proc.returncode = 1
            for code,category in ((b"rate limit","rate_limit"),(b"usage limit reached","quota"),
                                  (b"insufficient_quota","quota"),(b"401 Unauthorized","access"),
                                  (b"model_not_found","request_rejected"),(b"disconnected","transient")):
                with self.subTest(code=code), self.assertRaises(tutor.TutorError) as caught:
                    proc.communicate.return_value = (None,b"private notebook text "+code)
                    tutor.codex_output("synthetic",[])
                self.assertEqual(caught.exception.model_category,category)
                self.assertNotIn("private",str(caught.exception))

    def test_cli_receives_only_selected_settings_and_anonymized_proxy_addresses(self):
        supplied = {"PATH": "/bin", "LANG": "en_US.UTF-8", "HUIHUI_OPEN_DATA_DIR": "/notebook",
                    "UNRELATED_SECRET": "irrelevant-to-tutoring"}
        proxies = {"http": "http://localhost:1080", "https": "https://name:password@localhost:444"}
        with patch.object(tutor.os, "environ", supplied), patch.object(tutor, "getproxies", return_value=proxies):
            selected = tutor.cli_environment()
        self.assertEqual(selected, {"PATH": "/bin", "LANG": "en_US.UTF-8", "HTTP_PROXY": proxies["http"]})

    def test_model_runs_ephemerally_in_a_private_directory_with_limited_tools(self):
        login = subprocess.CompletedProcess([], 0, stdout=b"Logged in using ChatGPT\n", stderr=b"")
        proc = Mock(returncode=0)
        proc.communicate.return_value = (None, b"")
        def capture(argv, **kwargs):
            self.assertTrue(kwargs["start_new_session"])
            work = Path(kwargs["cwd"])
            self.assertEqual(Path(argv[argv.index("-C") + 1]), work)
            for option, expected in (("-a", "never"), ("-s", "read-only"), ("-m", "gpt-6.2-astra")):
                self.assertEqual(argv[argv.index(option) + 1], expected)
            self.assertTrue({"--ephemeral", "--ignore-user-config", "--ignore-rules",
                             'forced_login_method="chatgpt"', 'model_reasoning_effort="xhigh"',
                             'web_search="disabled"', "mcp_servers={}"} <= set(argv))
            disabled = {argv[i + 1] for i, value in enumerate(argv) if value == "--disable"}
            self.assertTrue({"shell_tool", "unified_exec", "apps", "hooks", "browser_use", "multi_agent"} <= disabled)
            output = Path(argv[argv.index("-o") + 1])
            self.assertEqual(output.parent, work)
            output.write_text("4", encoding="utf-8")
            return proc

        with patch.object(tutor.shutil, "which", return_value="/fake/codex"), \
                patch.object(tutor, "cli_environment", return_value={}), \
                patch.object(tutor.subprocess, "run", return_value=login), \
                patch.object(tutor.subprocess, "Popen", side_effect=capture):
            answer = tutor.codex_output("2 + 2?", [])
        self.assertEqual(answer, "4")
        proc.communicate.assert_called_once_with(b"2 + 2?", timeout=900)


class ResponsesProviderTest(unittest.TestCase):
    """Wire contract tests use an in-memory transport and no real credentials."""

    def setUp(self):
        self.env = {"HUIHUI_OPEN_PROVIDER": "openai", "OPENAI_API_KEY": "isolated-test-credential",
                    "OPENAI_BASE_URL": "https://example.invalid/v1"}
        env = patch.dict(os.environ, self.env, clear=True)
        env.start()
        self.addCleanup(env.stop)
        proxy = patch.object(tutor, "getproxies", return_value={})
        self.system_proxy = proxy.start()
        self.addCleanup(proxy.stop)
        transport = patch.object(tutor, "HTTPSConnection", autospec=True)
        self.transport = transport.start()
        self.addCleanup(transport.stop)
        self.connection = self.transport.return_value
        cli = patch.object(tutor, "codex_output", side_effect=AssertionError("API requests cannot use Codex"))
        self.cli = cli.start()
        self.addCleanup(cli.stop)

    def completed(self, text):
        response = self.connection.getresponse.return_value
        response.status = 200
        message = {"type": "message", "role": "assistant", "status": "completed", "phase": "final_answer",
                   "content": [{"type": "output_text", "text": text}]}
        commentary = {**message, "phase": "commentary", "content": [{"type": "output_text", "text": "working"}]}
        response.read.return_value = json.dumps({
            "status": "completed", "output": [{"type": "reasoning"}, commentary, message]}).encode()
        return response

    def sent(self):
        self.transport.assert_called_once_with("api.openai.com", timeout=900)
        args, kwargs = self.connection.request.call_args
        self.assertEqual(args, ("POST", "/v1/responses"))
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer " + self.env["OPENAI_API_KEY"])
        self.assertNotIn(self.env["OPENAI_API_KEY"].encode(), kwargs["body"])
        self.connection.close.assert_called_once_with()
        return json.loads(kwargs["body"])

    def practice_result(self, question):
        self.completed(json.dumps({"question": question, "referenceAnswer": "合成参考解", "gradingCriteria": "合成评分依据"}))

    def test_discussion_about_an_image_can_be_answered_without_inventing_an_exercise(self):
        data = {"mode":"solve", "question":"看看我的复习计划", "images":[b"private-fixture"], "allowDiscussion":True}
        completed = json.dumps({"recognizedQuestion":"", "answer":"可以把周三留作复习。"})
        with patch.object(tutor, "model_output", return_value=completed):
            self.assertEqual(tutor.reply(data), {"answer":"可以把周三留作复习。","steps":[],"tip":""})
            data["allowDiscussion"] = False
            with self.assertRaises(tutor.TutorError):
                tutor.reply(data)

    def test_practice_uses_student_history_and_delivers_one_unseen_task(self):
        original = "两个正整数之和为 18，它们的积最大是多少？"
        previous = "面积为 36 的长方形，边长是正整数，最短周长能取到多少？"
        variant = ("24 人分成两组，人数至少相差 4，人只能与另一组握手，每对最多一次。"
                   "组织者预计能握手 141 次。这个目标可行吗？用分组方案或理由说明。")
        history = [{"role": "assistant", "text": "同类练习：" + previous},
                   {"role": "user", "text": "我不知道最理想的分配是否满足限制。"}]
        context = tutor.checked_input({"mode": "practice", "question": original, "history": history})
        self.practice_result(variant)
        preview = []
        self.assertEqual(tutor.reply(context, on_delta=preview.append), {"answer": variant, "steps": [], "tip": ""})
        self.assertEqual(preview, [])
        sent = self.sent()
        self.assertEqual(json.loads(sent["input"][0]["content"][0]["text"]), context)
        self.assertEqual(sent["text"]["format"]["schema"], tutor.PRACTICE_SCHEMA)
        self.assertNotIn("stream", sent)
        self.assertEqual(sent["reasoning"], {"effort": "xhigh"})

    def test_practice_rejects_a_copy_of_the_original_or_an_earlier_exercise(self):
        original = "读两句对白，圈出能表示犹豫的词，并给出你的理由。"
        previous = "Choose a passage that supports the claim. Explain your choice."
        context = tutor.checked_input({"mode": "practice", "question": original,
                                       "history": [{"role": "assistant", "text": "同类练习：" + previous}]})
        for answer in (original, "## 同类练习\n\n" + previous + "\n"):
            with self.subTest(answer=answer):
                self.connection.reset_mock()
                self.practice_result(answer)
                with self.assertRaises(tutor.TutorError) as caught:
                    tutor.reply(context)
                self.assertEqual(caught.exception.status, 422)
                self.assertEqual(self.connection.request.call_count, 1)

    def test_same_expression_can_ask_a_different_question(self):
        original = "设实数 x，求 x(8-x) 的最大值。"
        variant = "设实数 x，当 x(8-x)=16 时能否同时满足 x<4？说明理由。"
        context = tutor.checked_input({"mode": "practice", "question": original})
        self.practice_result(variant)
        self.assertEqual(tutor.reply(context)["answer"], variant)

    def test_missing_private_fields_cannot_publish_a_half_prepared_exercise(self):
        valid = {"question": "求面积。", "referenceAnswer": "12", "gradingCriteria": "单位为平方厘米。"}
        for changes in ({"referenceAnswer": None}, {"gradingCriteria": " "}, {"question": ""}, {"unexpected": True}):
            with self.subTest(fields=list(changes)):
                self.completed(json.dumps({**valid, **changes}))
                parts = []
                with self.assertRaises(tutor.TutorError) as stopped:
                    tutor.reply({"mode": "practice", "question": "原题"}, on_delta=parts.append)
                self.assertEqual((stopped.exception.status, parts), (502, []))

    def test_incomplete_judgment_is_retryable_and_never_shown(self):
        for assessment in ({"feedback": "片段"}, {"needsReview": "false", "feedback": "格式错误"}, {"needsReview": False, "feedback": "", "verdict": "correct"},
                           {"needsReview": False, "feedback": "错误枚举", "verdict": "ok"}):
            with self.subTest(assessment=assessment):
                self.completed(json.dumps(assessment))
                with self.assertRaises(tutor.TutorError) as stopped:
                    tutor.grade_practice("题", "作答", reference={"referenceAnswer": "参考解", "gradingCriteria": "标准"})
                self.assertEqual(stopped.exception.status, 502)
        reference = {"referenceAnswer": "原参考解", "gradingCriteria": "待检验的标准"}
        partial_review = json.dumps({"verdict": "uncertain", "feedback": "不完整的结果", "referenceAnswer": "更正过的答案", "gradingCriteria": ""})
        with patch.object(tutor, "model_output", side_effect=['{"needsReview":true,"feedback":"","verdict":"uncertain"}', partial_review]) as model:
            preview = []
            with self.assertRaises(tutor.TutorError):
                tutor.grade_practice("题", "作答", reference=reference, on_delta=preview.append)
            self.assertEqual(preview, [])
            self.assertTrue(all("on_delta" not in call.kwargs for call in model.call_args_list))

    def test_text_history_and_full_markdown(self):
        markdown = "两个解法。\n\n$$x^2=4$$\n\n- 检验。"
        self.completed(markdown)
        context = tutor.checked_input({"mode": "followup", "question": "原题", "message": "第二种解法呢？",
                                       "history": [{"role": "assistant", "text": "依据" * 5100}]})
        self.assertEqual(tutor.reply(context), {"answer": markdown, "steps": [], "tip": ""})
        req = self.sent()
        self.assertEqual((req["model"], req["reasoning"]), ("gpt-6.2-astra", {"effort": "xhigh"}))
        self.assertIs(req["store"], False)
        self.assertNotIn("text", req)
        self.assertNotIn("tools", req)
        self.assertEqual(json.loads(req["input"][0]["content"][0]["text"]), context)
        self.assertNotIn(context["message"], req["instructions"])

    def test_ordered_photos_and_schema(self):
        photos = [b"\xff\xd8\xff" + bytes([i]) + b"\xff\xd9" for i in range(8)]
        context = tutor.checked_input({"mode": "solve"}, stored_images=photos)
        self.completed(json.dumps({"answer": "12", "recognizedQuestion": "13. 图组的题面"}))
        with patch.object(tutor, "verified_photo") as inspect:
            self.assertEqual(tutor.reply(context)["recognizedQuestion"], "图组的题面")
            self.assertEqual([(call.args[1], call.args[2]) for call in inspect.call_args_list],
                             [(photo, index) for index, photo in enumerate(photos, 1)])
        req = self.sent()
        self.assertEqual(req["text"]["format"]["schema"], tutor.PHOTO_SOLVE_SCHEMA)
        self.assertIs(req["text"]["format"]["strict"], True)
        images = req["input"][0]["content"][1:]
        self.assertEqual([base64.b64decode(part["image_url"][len(tutor.JPEG_PREFIX):]) for part in images], photos)
        self.assertTrue(all(part["type"] == "input_image" and part["detail"] == "high" for part in images))

    def test_high_uses_the_same_model_and_request_body(self):
        step = tutor.checked_input({"mode":"followup", "question":"解方程 2x=8。",
                                    "message":"请解释两边除以 2 的这一步。", "reasoning":"max"})
        self.assertNotIn("reasoning", step)
        self.completed("因为 2 不等于零，等式两边可以同时除以它。")
        tutor.reply(step, reasoning="high")
        payload = self.sent()
        self.assertEqual((payload["model"], payload["reasoning"]), ("gpt-6.2-astra", {"effort":"high"}))
        self.assertEqual(json.loads(payload["input"][0]["content"][0]["text"]), step)

    def test_retry_limits_and_event_stage_request_keys(self):
        token = tutor.MODEL_EVENT.set(("uid", "record", "event", 1))
        self.addCleanup(tutor.MODEL_EVENT.reset, token)
        self.completed("完整答复")
        for instruction in ("初评", "初评", "复核"):
            tutor.model_output(instruction, {}, [])
        keys = [entry.kwargs["headers"]["Idempotency-Key"] for entry in self.connection.request.call_args_list]
        self.assertEqual(keys[0], keys[1])
        self.assertNotEqual(keys[1], keys[2])
        for status, limit in ((408, 1), (504, 1), (500, 2), (503, 2), (401, None), (429, None)):
            self.connection.getresponse.return_value.status = status
            with self.subTest(status=status), self.assertRaises(tutor.TutorError) as caught:
                tutor.model_output("同阶段", {}, [])
            error = caught.exception
            self.assertEqual(error.retry_limit if error.retry_after is not None else None, limit)

    def test_batch_can_distinguish_provider_limits_without_changing_foreground_policy(self):
        self.connection.sock = None
        response = self.connection.getresponse.return_value
        response.getheader.side_effect = lambda name,*args: {"Content-Type":"application/json","Retry-After":"240"}.get(name)
        for status,code,category in ((429,"rate_limit_exceeded","rate_limit"),(429,"insufficient_quota","quota"),
                                     (429,"credit_balance_exhausted","quota"),(429,"","rate_or_quota"),
                                     (409,"","transient"),(425,"","transient"),(503,"","transient"),
                                     (400,"","request_rejected"),(401,"","access")):
            response.status = status
            response.read.return_value = json.dumps({"error":{"code":code,"message":"private input"}}).encode()
            with self.subTest(status=status,code=code), self.assertRaises(tutor.TutorError) as caught:
                tutor.model_output("synthetic",{},[])
            error = caught.exception
            self.assertEqual(error.model_category,category)
            if category in ("transient","rate_limit","rate_or_quota"):
                self.assertEqual(error.provider_wait,240)
            self.assertIsNone(error.retry_after)
            self.assertNotIn("private input",str(error))

    def test_only_qualified_403_json_is_retried(self):
        self.connection.sock = None
        response = self.connection.getresponse.return_value
        response.getheader.side_effect = lambda name,*args: {"Content-Type":"application/json","Retry-After":"12"}.get(name)
        response.status = 403
        for body,retry in (({"error":{}},True),({"error":{"code":"server_is_overloaded"}},True),
                           ({"error":{"code":"unsupported_country_region_territory"}},False),
                           ({"error":{"code":"unknown_explicit_denial"}},False),({"error":{},"error_code":"1020"},False),
                           ({},False)):
            response.read.return_value=json.dumps(body).encode()
            with self.assertRaises(tutor.TutorError) as caught:
                tutor.model_output("synthetic",{},[])
            error=caught.exception
            self.assertEqual(error.provider_status,403)
            self.assertEqual(error.retry_after,12 if retry else None)
            self.assertEqual(error.retry_limit,1)
            self.assertEqual(response.read.call_args.args,(8193,))

    def test_http_errors_are_private_and_never_follow_redirects(self):
        for code, expected in ((302, 502), (307, 502), (400, 502), (401, 503), (403, 503),
                               (404, 502), (429, 429), (500, 502), (504, 504)):
            with self.subTest(status=code):
                self.connection.reset_mock()
                res = self.connection.getresponse.return_value
                res.status = code
                res.read.return_value = b'{"error":{"message":"private upstream diagnostic"}}'
                with self.assertRaises(tutor.TutorError) as caught:
                    tutor.model_output("instruction", {"q": "subject"}, [])
                self.assertEqual(caught.exception.status, expected)
                self.assertNotIn("private upstream", str(caught.exception))
                self.assertNotIn(self.env["OPENAI_API_KEY"], str(caught.exception))
                self.assertEqual(self.connection.request.call_count, 1)
                res.read.assert_not_called()
        self.cli.assert_not_called()

    def test_incomplete_refused_and_malformed_results_do_not_become_answers(self):
        cases = [
            (b"unparseable", 502),
            (json.dumps({"status": "incomplete", "output": []}).encode(), 502),
            (json.dumps({"status": "completed", "output": [{"type": "reasoning"}]}).encode(), 502),
            (json.dumps({"status": "completed", "output": [{"type": "message", "role": "assistant",
             "status": "completed", "content": [{"type": "refusal", "refusal": "private"}]}]}).encode(), 422),
        ]
        for body, expected in cases:
            self.completed("")
            self.connection.getresponse.return_value.read.return_value = body
            with self.assertRaises(tutor.TutorError) as caught:
                tutor.model_output("test", {}, [])
            self.assertEqual(caught.exception.status, expected)
        self.connection.getresponse.side_effect = TimeoutError()
        with self.assertRaises(tutor.TutorError) as caught:
            tutor.model_output("test", {}, [])
        self.assertEqual(caught.exception.status, 504)

    def test_invalid_online_configuration_fails_before_network_or_cli(self):
        for part in ({"HUIHUI_OPEN_PROVIDER": ""}, {"HUIHUI_OPEN_PROVIDER": "unknown"}, {"OPENAI_API_KEY": ""},
                     {"OPENAI_API_KEY": "secret\r\n"}, {"HUIHUI_OPENAI_MODEL": "wrong host/model"},
                     {"HUIHUI_OPENAI_REASONING": "unknown"}):
            with self.subTest(field=list(part)), patch.dict(os.environ, part):
                with self.assertRaises(tutor.TutorError) as caught:
                    tutor.model_output("test", {}, [])
                self.assertEqual(caught.exception.status, 503)
        self.transport.assert_not_called()
        self.cli.assert_not_called()

    def test_local_mode_does_not_switch_when_key_present(self):
        with patch.dict(os.environ, {"HUIHUI_OPEN_PROVIDER": "codex"}), patch.object(tutor, "codex_output", return_value="local") as cli:
            self.assertEqual(tutor.model_output("local test", {}, []), "local")
            self.assertEqual(cli.call_args.kwargs["reasoning"], "xhigh")
            tutor.model_output("local test", {}, [], reasoning="high")
            self.assertEqual(cli.call_args.kwargs["reasoning"], "high")
            self.assertNotIn("OPENAI_API_KEY", tutor.cli_environment())
        self.transport.assert_not_called()

    def test_connect_contains_only_the_fixed_tls_destination(self):
        for source in ("explicit", "system"):
            with self.subTest(source=source):
                self.transport.reset_mock()
                self.completed("4")
                url = "http://127.0.0.1:1080"
                env = {"HTTPS_PROXY": url} if source == "explicit" else {}
                self.system_proxy.return_value = {"https": url} if not env else {}
                with patch.dict(os.environ, env):
                    self.assertEqual(tutor.model_output("test", {}, []), "4")
                self.transport.assert_called_once_with("127.0.0.1", 1080, timeout=900)
                self.connection.set_tunnel.assert_called_once_with("api.openai.com", 443)
                self.assertEqual(self.connection.method_calls[0][0], "set_tunnel")
                self.assertEqual(self.connection.request.call_args.args[:2], ("POST", "/v1/responses"))

    def test_unsafe_proxy_is_rejected_before_network_access(self):
        for url in ("http://example.invalid:80", "https://localhost:443", "http://localhost",
                    "http://name:secret@127.0.0.1:80", "http://localhost:80/private", "http://[::1]:0"):
            with self.subTest(url=url), patch.dict(os.environ, {"HTTPS_PROXY": url}):
                with self.assertRaises(tutor.TutorError) as caught:
                    tutor.model_output("test", {}, [])
                self.assertEqual(caught.exception.status, 503)
                self.assertNotIn("secret", str(caught.exception))
        self.transport.assert_not_called()
