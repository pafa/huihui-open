import unittest

from scripts import check


class SourceBoundaryTests(unittest.TestCase):
    def test_private_artifacts_never_belong_in_git(self):
        for name in ("models.json", "worker.private.json", "a/.env.local", ".local/photos/sheet.jpg", "tmp/db.sqlite3-wal",
                     "archive.huihui", "output.HAR", "review.zip", "worker.env", "cloudflare/.dev.vars",
                     "cloudflare/wrangler.private.jsonc", "cloudflare/wrangler.migrate.private.jsonc",
                     "cloudflare/build/index.js", ".npmrc", "credentials.json", "sample.jsonl"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                check.check_name(name)
        check.check_name("cloudflare/wrangler.example.jsonc")

    def test_renamed_model_profiles_are_caught_even_for_unrecognized_key_formats(self):
        for field in (b"HUIHUI_API_KEY", b"OPENAI_API_KEY", b"HUIHUI_CHAT_CONFIG"):
            for data in (b'{"' + field + b'":"arbitrary-value-from-provider"}', field + b'=arbitrary-value-from-provider'):
                with self.assertRaises(ValueError):
                    check.check_bytes("copied.txt", data)
        check.check_bytes(".env.example", b"HUIHUI_API_KEY=\nOPENAI_API_KEY=\n")

    def test_binary_database_and_token_lookalikes_are_rejected(self):
        for sample in (b"SQLite format 3\x00", b"sk-proj-" + b"a"*55,
                       b"hooks.slack.com/services/T" + b"A"*10 + b"/B" + b"B"*10 + b"/" + b"C"*25,
                       b"cfat_" + b"A"*32):
            with self.assertRaises(ValueError):
                check.check_bytes("anything.txt", sample)
