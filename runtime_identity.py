"""Listener defaults and content fingerprints for self-hosted notebooks."""
import hashlib
from pathlib import Path

from accounts import data_directory
from public_assets import public_assets

LOCAL_PORT = 8746
LAN_PORT = 8747
PUBLIC_PORT = 8886


def service_identity(*, assets=None):
    root = Path(__file__).resolve().parent
    modules = ("accounts", "batch_arithmetic", "batch_work", "classification", "compatible", "intent", "jobs",
               "model_settings", "profiles", "public_assets", "public_origin", "question_body", "runtime_identity",
               "server", "tutor", "tutor_stream", "voice")
    paths = [root / (module + ".py") for module in modules]
    paths.extend((root / "voice_policy.json", root / "batch_policy.json", root / "batch_review_pages.json"))
    paths.extend(public_assets(root / "web") if assets is None else assets)
    release = hashlib.sha256()
    for path in sorted(paths):
        release.update(path.relative_to(root).as_posix().encode() + b"\0")
        release.update(hashlib.sha256(path.read_bytes()).digest())
    directory = data_directory().stat()
    identity = f"huihui:data:{directory.st_dev}:{directory.st_ino}".encode()
    return {"product": "huihui", "release": release.hexdigest(),
            "instance": hashlib.sha256(identity).hexdigest()}
