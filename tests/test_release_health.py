from argparse import Namespace
import io
import json
from contextlib import redirect_stderr, redirect_stdout
from email.message import Message
from pathlib import Path
import ssl
import sys
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cloud_migrate
import release_health as health


HOST = "notebook.example.invalid"
INSTANCE = "b" * 64
VERSION = "0.6.1"
RUNTIME = "a" * 64
RAY = "abcdef1234567890-HKG"


def response(status=200, **overrides):
    record = {"product": "huihui", "version": VERSION, "release": RUNTIME, **overrides}
    return status, {"X-Huihui-Hosting": "cloudflare-workers", "CF-Ray": RAY}, json.dumps(record).encode()


class ReleaseHealthTests(unittest.TestCase):
    def test_denial_and_redirect_stop_without_logging_response_content(self):
        for status in (401, 403, 302):
            with self.subTest(status=status):
                headers = Message()
                headers["CF-Ray"] = RAY
                headers["Set-Cookie"] = "private-cookie"
                error = HTTPError(health.health_url(HOST), status, "private-message", headers, io.BytesIO(b"private-page"))
                opener = Mock()
                opener.open.side_effect = error
                with patch.object(health, "build_opener", return_value=opener) as build, redirect_stderr(io.StringIO()) as log:
                    with self.assertRaises(health.HealthError):
                        health.verify(VERSION, RUNTIME, host=HOST, instance=INSTANCE, sleep=self.fail)
                opener.open.assert_called_once()
                request = opener.open.call_args.args[0]
                self.assertEqual(request.full_url, "https://notebook.example.invalid/api/health")
                self.assertEqual(request.get_header("User-agent"), health.USER_AGENT)
                self.assertIsNone(request.get_header("Authorization"))
                self.assertEqual(request.get_header("X-notebook-instance"), INSTANCE)
                self.assertIsNone(build.call_args.args[0].redirect_request(None,None,302,"",None,""))
                row = json.loads(log.getvalue())
                self.assertEqual((row["status"], row["ray"], row["attempt"]), (status,RAY,1))
                self.assertNotIn("private", log.getvalue())

    def test_transient_network_and_gateway_recover_with_bounded_backoff(self):
        fetch = Mock(side_effect=[TimeoutError(), (502, {"Retry-After": "5"}, b""), response()])
        sleep = Mock()
        with redirect_stderr(io.StringIO()) as log:
            result = health.verify(VERSION, RUNTIME, host=HOST, fetch=fetch, sleep=sleep)
        self.assertEqual(result["attempts"], 3)
        self.assertEqual([c.args for c in sleep.call_args_list], [(1,), (5,)])
        self.assertEqual([json.loads(line)["reason"] for line in log.getvalue().splitlines()],
                         ["network", "http_status", "verified"])
        for reply, attempts in [((503, {}, b""), 4), ((429, {"Retry-After": "120"}, b""), 1)]:
            fetch = Mock(return_value=reply)
            with redirect_stderr(io.StringIO()), self.assertRaises(health.HealthError):
                health.verify(VERSION, RUNTIME, host=HOST, fetch=fetch, sleep=Mock())
            self.assertEqual(fetch.call_count, attempts)

    def test_maintenance_is_verified_against_exact_candidate_and_hosting(self):
        with redirect_stderr(io.StringIO()):
            result = health.verify(VERSION, RUNTIME, "maintenance", host=HOST,
                                   fetch=lambda *_: response(503, state="maintenance"), sleep=self.fail)
        self.assertEqual(result["state"], "maintenance")
        for reply in (response(503, state="maintenance", release="b"*64), response(200, product="other"),
                      response(), (200, {}, response()[2]), (200, {}, b"{")):
            with self.subTest(reply=reply), redirect_stderr(io.StringIO()), self.assertRaises(health.HealthError):
                health.verify(VERSION, RUNTIME, "maintenance", host=HOST, fetch=lambda *_: reply, sleep=self.fail)
        with redirect_stderr(io.StringIO()), self.assertRaises(health.HealthError):
            health.verify(VERSION, RUNTIME, host=HOST, fetch=Mock(side_effect=URLError(ssl.SSLCertVerificationError())),
                          sleep=self.fail)

    def test_missing_or_ambiguous_host_never_contacts_a_site(self):
        fetch = Mock()
        for value in (None, "", "localhost", "127.0.0.1", "user@" + HOST, HOST + ":443",
                      "https://" + HOST, HOST + "/", HOST + "/?user", HOST + "\n"):
            with self.subTest(value=value), self.assertRaises(health.HealthError):
                health.verify(VERSION, RUNTIME, host=value, fetch=fetch)
        fetch.assert_not_called()

    def test_activation_validates_same_build_and_instance_before_write_for_any_scope(self):
        args = ["cloud_migrate.py", "activate", "--release", VERSION, "--runtime", RUNTIME,
                "--host", HOST, "--endpoint", "http://127.0.0.1:8790", "--key-file", "/unused",
                "--transfer", "unused", "--scope", "fixture"]
        with patch.object(sys, "argv", args), patch.object(cloud_migrate.os, "umask"), redirect_stdout(io.StringIO()), \
                patch.object(cloud_migrate, "Client") as client, patch.object(health, "verify") as probe:
            relay = client.return_value
            relay.call.return_value = {"runtimeVersion": VERSION, "runtimeBuild": RUNTIME, "instance": INSTANCE}
            probe.side_effect = health.HealthError("refused")
            with self.assertRaises(health.HealthError):
                cloud_migrate.main()
            relay.call.assert_called_once_with("status")
            relay.call.reset_mock()
            probe.side_effect = None
            relay.call.return_value = {"runtimeVersion": VERSION, "runtimeBuild": "c"*64, "instance": INSTANCE}
            with self.assertRaises(cloud_migrate.MigrationError):
                cloud_migrate.main()
            relay.call.assert_called_once_with("status")
            relay.call.reset_mock()
            relay.call.return_value = {"runtimeVersion": VERSION, "runtimeBuild": RUNTIME, "instance": INSTANCE}
            cloud_migrate.main()
            self.assertEqual([c.args for c in relay.call.call_args_list], [("status",), ("activate",)])
            probe.assert_called_with(VERSION, RUNTIME, "ready", host=HOST, instance=INSTANCE)

    def test_resume_checks_first_import_but_allows_same_active_export_to_thaw_offline(self):
        args = Namespace(action="resume", release=VERSION, host=HOST, runtime=RUNTIME)
        relay = Mock()
        relay.call.return_value = {"runtimeVersion": VERSION, "runtimeBuild": RUNTIME,
                                   "active": False, "instance": INSTANCE}
        with patch.object(health, "verify") as probe:
            cloud_migrate.enable(relay, args)
            probe.assert_called_once_with(VERSION, RUNTIME, "maintenance", host=HOST, instance=INSTANCE)
            relay.call.assert_called_with("resume", release=VERSION)
            relay.call.return_value.update(active=True, release=VERSION, id=relay.id, activeBuild=RUNTIME)
            probe.reset_mock()
            cloud_migrate.enable(relay, args)
            probe.assert_not_called()
            relay.call.return_value["id"] = "another-operation"
            relay.call.reset_mock()
            with self.assertRaises(cloud_migrate.MigrationError):
                cloud_migrate.enable(relay, args)
            relay.call.assert_called_once_with("status")

    def test_migration_rejects_non_loopback_before_reading_key(self):
        for endpoint in ("http://host.invalid:8790", "http://localhost:8790", "https://127.0.0.1:8790",
                         "http://user@127.0.0.1:8790", "http://127.0.0.1:8790/other"):
            with self.subTest(endpoint=endpoint), self.assertRaises(cloud_migrate.MigrationError):
                cloud_migrate.Client(Namespace(endpoint=endpoint))


if __name__ == "__main__":
    unittest.main()
