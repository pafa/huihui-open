import base64
from contextlib import redirect_stderr
import getpass
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
import warnings

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cloud_admin
import accounts
import batch_work


class AdminCommandTest(unittest.TestCase):
    def test_weekly_report_uses_anonymous_scoped_query(self):
        args = cloud_admin.parser().parse_args(["operation-report", "--endpoint", "http://127.0.0.1:18888",
            "--scope", "fixture", "--key-file", "/unused", "--period", "previous"])
        class FakeRelay:
            def __init__(self, args):
                self.scope = args.scope
            def call(self, action, **fields):
                return self.scope, action, fields
        self.assertEqual(cloud_admin.run(args, FakeRelay),
                         ("fixture.admin", "admin", {"command":"operation-report", "period":"previous"}))

    def test_password_verifier_is_compatible_private_and_repeatable_for_one_operation(self):
        strong = "独立的 synthetic qa phrase " + uuid.uuid4().hex
        sent = []

        class FakeRelay:
            def __init__(self, args):
                self.scope = args.scope

            def call(self, action, **fields):
                sent.append((self.scope, action, fields))
                return {"uid": fields["uid"]}

        def add(operation, password):
            args = cloud_admin.parser().parse_args(["add", "--endpoint", "http://127.0.0.1:18888",
                "--scope", "fixture", "--key-file", "/unused", "--username", " Ｓtraße ", "--operation", str(operation)])
            prompt = iter((password, password))
            with redirect_stderr(io.StringIO()) as output:
                result = cloud_admin.run(args, FakeRelay, lambda _: next(prompt))
            self.assertNotIn(password, output.getvalue())
            self.assertNotIn("verifier", output.getvalue())
            return result

        operation = uuid.uuid4()
        self.assertEqual(add(operation, strong), {"uid": str(operation)})
        add(operation, strong)
        add(uuid.uuid4(), strong)
        scope, action, fields = sent[0]
        self.assertEqual((scope, action, fields["username"], fields["lookup"]), ("fixture.admin", "admin", "Straße", "strasse"))
        self.assertNotIn(strong, repr(sent))
        salt = base64.b64decode(fields["salt"], validate=True)
        self.assertEqual(len(salt), 16)
        self.assertEqual(base64.b64decode(fields["verifier"]), hashlib.pbkdf2_hmac("sha256", strong.encode(), salt, 600_000))
        self.assertEqual(sent[0], sent[1])
        self.assertNotEqual(fields["salt"], sent[2][2]["salt"])
        self.assertNotEqual(fields["verifier"], sent[2][2]["verifier"])
        short = "8" * 4
        add(uuid.uuid4(), short)
        fields = sent[-1][2]
        self.assertEqual(base64.b64decode(fields["verifier"]),
                         hashlib.pbkdf2_hmac("sha256", short.encode(), base64.b64decode(fields["salt"]), 600_000))
        with self.assertRaises(ValueError):
            add(uuid.uuid4(), "")
        self.assertEqual(len(sent), 4)

    def test_reviewed_photo_cleanup_sends_only_hashes_and_pins_revision_for_writes(self):
        before = hashlib.sha256(b"13. What is 1/3?").hexdigest()
        after = hashlib.sha256(b"What is 1/3?").hexdigest()
        revision = "0" * 64
        args = ["clean-photo-question", "--endpoint", "http://127.0.0.1:1234", "--scope", "test",
                "--key-file", "/unused", "--username", "tester", "--user-id", "uid", "--record-id", "qid",
                "--before-sha256", before, "--after-sha256", after]
        calls = []

        class Fake:
            def __init__(self, args):
                self.scope = args.scope

            def call(self, action, command, **fields):
                calls.append((self.scope, command, fields))
                target = {"uid":"uid", "username":"tester"}
                if command == "inspect":
                    return {**target, "revision": revision}
                return {**target, "checked":1, "updated":int(not fields["dryRun"]), "dryRun":fields["dryRun"]}

        with redirect_stderr(io.StringIO()):
            result = cloud_admin.run(cloud_admin.parser().parse_args(args), Fake)
            self.assertTrue(result["dryRun"])
            self.assertEqual(result["revision"], revision)
            with self.assertRaisesRegex(ValueError, "只读核对"):
                cloud_admin.run(cloud_admin.parser().parse_args(args + ["--apply"]), Fake)
            result = cloud_admin.run(cloud_admin.parser().parse_args(args + ["--apply","--expect-revision",revision]), Fake)
        self.assertEqual(result["updated"], 1)
        self.assertEqual(calls[-1], ("test.admin", "clean-photo-question", {"uid":"uid","username":"tester",
            "recordId":"qid","revision":revision,"beforeSha256":before,"afterSha256":after,"dryRun":False}))

    def test_region_recovery_inspects_by_default_and_binds_the_hold(self):
        bid,hold = str(uuid.uuid4()),str(uuid.uuid4())
        args = ["resume-batch-action","--endpoint","http://127.0.0.1:1234","--scope","fixture",
                "--key-file","/unused","--username","tester","--user-id","uid","--batch-id",bid]
        class Relay:
            def __init__(self,args):
                self.scope=args.scope
            def call(self,action,command,**fields):
                if command=="inspect":
                    return {"revision":"a"*64}
                return (self.scope,action,command,fields)
        with redirect_stderr(io.StringIO()):
            for extra,expected in (([],None),(["--hold-id",hold],hold)):
                result=cloud_admin.run(cloud_admin.parser().parse_args(args+extra),Relay)
                self.assertEqual(result,("fixture.admin","admin","resume-batch-action",{
                    "uid":"uid","username":"tester","revision":"a"*64,"batchId":bid,"holdId":expected}))

    def test_single_page_review_recovery_pins_inspection_and_masks_sensitive_fields(self):
        batch_id, operation = str(uuid.uuid4()), str(uuid.uuid4())
        args = ["resume-batch-review","--endpoint","http://127.0.0.1:1234","--scope","fixture",
                "--key-file","/unused","--username","tester","--user-id","uid","--batch-id",batch_id]
        revision, token = "a"*64, "1780000000000."+"b"*64
        calls = []

        class Relay:
            def __init__(self, args):
                self.scope = args.scope
                self.operation = args.transfer

            def call(self, action, command, **fields):
                calls.append((self.scope, self.operation, action, command, fields))
                if command == "inspect":
                    return {**fields, "revision":revision, "enabled":True}
                base = {"stoppedAt":1779999999000, "sensitive":"hidden"}
                if fields["reviewToken"] is None:
                    return {**base, "resumed":False, "reviewToken":token}
                return {**base, "resumed":True, "queuedAt":1780000001000}

        def run(extra):
            return cloud_admin.run(cloud_admin.parser().parse_args(args + extra), Relay)

        with redirect_stderr(io.StringIO()) as output:
            self.assertEqual(run([]), {"resumed":False, "revision":revision, "reviewToken":token,
                                        "stoppedAt":1779999999000})
            self.assertIsNone(calls[-1][-1]["reviewToken"])
            self.assertEqual(output.getvalue(), "")
            for extra in (["--apply"], ["--expect-review", token],
                          ["--apply", "--expect-revision", revision, "--expect-review", "bad"]):
                with self.assertRaises(ValueError):
                    run(extra)
            self.assertEqual(len(calls), 2)
            self.assertEqual(run(["--apply", "--expect-review", token, "--expect-revision", revision,
                                  "--operation", operation]),
                             {"resumed":True, "stoppedAt":1779999999000, "queuedAt":1780000001000})
            self.assertEqual(calls[2:], [("fixture.admin",operation,"admin","resume-batch-review",
                {"uid":"uid","username":"tester","revision":revision,"batchId":batch_id,"reviewToken":token})])
            self.assertNotIn(token, output.getvalue())

    def test_missing_safe_tty_and_password_confirmation_abort(self):
        def no_tty(_):
            warnings.warn("unsafe input", getpass.GetPassWarning)
            self.fail("unsafe fallback reached")

        with self.assertRaisesRegex(ValueError, "隐藏输入"):
            cloud_admin.password_fields(uuid.uuid4(), "synthetic.admin", "owner", no_tty)
        mismatch = iter(("synthetic long private phrase", "another synthetic long phrase"))
        with self.assertRaisesRegex(ValueError, "不一致"):
            cloud_admin.password_fields(uuid.uuid4(), "synthetic.admin", "owner", lambda _: next(mismatch))


class BatchQuestionRepairTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.directory = Path(workspace.name)
        self.plan = self.directory / "plan.json"
        self.draft = self.directory / "draft.json"
        self.data = self.directory / "snapshot"
        for ctx in (patch.dict(os.environ,HUIHUI_OPEN_DATA_DIR=str(self.data)),patch.object(accounts,"ITERATIONS",100)):
            ctx.start()
            self.addCleanup(ctx.stop)
        self.username = "synthetic-user"
        accounts._owner_change("add",self.username,"Private fixture credentials")
        self.uid = accounts.authenticate(self.username,"Private fixture credentials")[0]
        self.bid, self.pid = str(uuid.uuid4()), str(uuid.uuid4())
        self.photo = b"\xff\xd8\xff\xd9"
        accounts.put_picture(self.uid,self.pid,self.photo)
        batch_work.create(self.uid,self.bid,{"kind":"homework","title":"合成作业","pages":[{"pictureId":self.pid}]})
        self.original = " ① 原文 2/4；\nB. 4/8 "
        self.correction = " ① 原文 2/14；\nB. 4/8 "
        row={"number":"①","page":1,"inkPage":1,"question":self.original,"status":"wrong","box":[],
             "feedback":"合成反馈","studentAnswer":"A"}
        with patch("tutor.model_output",return_value=json.dumps({"title":"","items":[row],"pageChecks":[{"page":1,"numbers":["①"]}]})):
            batch_work._perform(*batch_work._claim()[0])
        self.item=batch_work.get(self.uid,self.bid)["items"][0]
        self.draft.write_text(json.dumps({"username":self.username,"batchId":self.bid,"items":[{
            "itemId":self.item["id"],"question":self.correction,"sourcePages":[1]}]}))
        self.draft.chmod(0o600)
        self.prepare_args = ["prepare-batch-questions","--scope","fixture","--data-dir",str(self.data),
                             "--draft",str(self.draft),"--output",str(self.plan)]
        self.apply_args = ["repair-batch-questions","--plan",str(self.plan),"--scope","fixture",
                           "--endpoint","http://127.0.0.1:18888","--key-file","/unused"]

    def prepare(self):
        return cloud_admin.run(cloud_admin.parser().parse_args(self.prepare_args))

    def test_dry_run_and_explicit_apply_pin_the_plan_and_expose_only_counts(self):
        initial = self.prepare()
        self.assertEqual(self.plan.stat().st_mode & 0o777,0o600)
        self.assertEqual(initial["prepared"],1)
        plan = json.loads(self.plan.read_text())
        row = plan["items"][0]
        expected = hashlib.sha256(self.original.encode()).hexdigest()
        self.assertEqual((row["expectedItemSha256"],row["expectedRecordSha256"]),(expected,expected))
        self.assertEqual(row["question"],self.correction)
        self.assertEqual(row["sourcePages"],[{"page":1,"pictureId":self.pid,"sha256":hashlib.sha256(self.photo).hexdigest()}])
        sent = []
        class Relay:
            def __init__(self,args):
                self.scope=args.scope
            def call(self,action,**fields):
                sent.append(fields)
                if fields["command"]=="inspect":
                    return {**fields,"revision":"a"*64}
                return {**fields,"checked":1,"updated":0 if fields["dryRun"] else 1}
        def run(extra):
            with redirect_stderr(io.StringIO()) as err:
                result=cloud_admin.run(cloud_admin.parser().parse_args(self.apply_args + extra),Relay)
            self.assertFalse(any(private in repr(result)+err.getvalue()
                             for private in (self.original,self.correction,self.username,self.bid)))
            return result
        dry=run([])
        self.assertEqual((dry["checked"],dry["updated"],sent[-1]["dryRun"]),(1,0,True))
        self.assertEqual(dry["planSha256"],initial["planSha256"])
        with self.assertRaises(ValueError):
            run(["--apply"])
        written=run(["--apply","--expect-revision",dry["revision"],"--expect-plan-sha256",dry["planSha256"]])
        self.assertEqual((written["updated"],sent[-1]["dryRun"],sent[-1]["revision"]),(1,False,"a"*64))
        self.assertEqual((sent[-1]["uid"],sent[-1]["batchId"],sent[-1]["items"]),(self.uid,self.bid,plan["items"]))
        count=len(sent)
        with self.assertRaisesRegex(ValueError,"摘要"):
            run(["--apply","--expect-plan-sha256","0"*64])
        self.assertEqual(len(sent),count)

    def test_plan_permissions_target_guards_and_no_overwrite(self):
        self.draft.chmod(0o644)
        with self.assertRaisesRegex(ValueError,"私有"):
            self.prepare()
        self.draft.chmod(0o600)
        self.prepare()
        with self.assertRaises(FileExistsError):
            self.prepare()
        self.plan.chmod(0o644)
        with self.assertRaisesRegex(ValueError,"私有"):
            cloud_admin.batch_question_plan.read_private_json(self.plan)
        original = json.loads(self.draft.read_text())
        original["items"][0]["sourcePages"]=[2]
        self.draft.write_text(json.dumps(original))
        with self.assertRaisesRegex(ValueError,"页码"):
            self.prepare()


if __name__ == "__main__":
    unittest.main()
