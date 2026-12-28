"""Run the real private operations client against the already restored synthetic workerd."""
import json
from pathlib import Path
import secrets
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts"))
import cloud_admin
from cloud_migrate import MigrationError


def verify(root, endpoint):
    parser = cloud_admin.parser()
    args = ["--endpoint", endpoint, "--scope", "fixture", "--key-file", str(root / "admin.key")]
    def run(command, *params, password=None):
        entered = iter([password, password] if password is not None else [])
        return cloud_admin.run(parser.parse_args([command, *args, *params]), prompt=lambda _: next(entered))

    assert len(run("list")["accounts"]) == 2
    password = secrets.token_urlsafe(28)
    account_id = str(uuid.uuid4())
    create = ["--username", "合成账号", "--operation", account_id]
    first = run("add", *create, password=password)
    assert first["uid"] == account_id and first == run("add", *create, password=password)
    student = ["--username", "合成账号", "--user-id", account_id]
    assert run("passwd", *student, password=secrets.token_urlsafe(28))["revision"] != first["revision"]
    assert not run("disable", *student)["enabled"]
    assert run("enable", *student)["enabled"]
    assert run("revoke", *student)["revoked"] == 0
    assert len(run("list")["accounts"]) == 3
    state = json.loads((root / "private-fixture.json").read_bytes())
    owner = ["--username", state["owner"][1], "--user-id", state["owner"][0]]
    rid = state["longIds"][0]
    report = run("operation-report", "--period", "current")
    assert report["available"] and isinstance(report["groups"], list)
    original = run("stages", *owner, "--record-id", rid)["stages"][rid]
    marker = ["--operation", str(uuid.uuid4()), "--expect-current", original or "未分类", "--stage", "小学"]
    fixed = run("set-stage", *owner, "--record-id", rid, *marker)
    assert fixed["updated"] == 1 and run("stages", *owner, "--record-id", rid)["stages"][rid] == "小学"
    assert run("set-stage", *owner, "--record-id", rid, *marker) == fixed
    try:
        run("disable", "--username", "另一位同学", "--user-id", account_id)
    except MigrationError:
        pass
    else:
        raise AssertionError("mismatched account name accepted")


if __name__ == "__main__":
    verify(Path(sys.argv[1]), sys.argv[2])
