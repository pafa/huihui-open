"""Prepare the versioned browser entry and public static assets for a Workers upload."""
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))
from public_assets import public_assets
from server import SHELL_ASSETS


def build():
    web = ROOT / "web"
    files = public_assets(web)
    source = [*files, *HERE.joinpath("src").rglob("*.js"), ROOT / "batch_review_pages.json", ROOT / "voice_policy.json", HERE / "build.py",
              HERE / "wrangler.example.jsonc", HERE / "package.json", HERE / "package-lock.json"]
    digest = hashlib.sha256()
    for p in sorted(source):
        digest.update(p.relative_to(ROOT).as_posix().encode() + b"\0" + hashlib.sha256(p.read_bytes()).digest())
    release = digest.hexdigest()
    feed = json.loads((web / "changelog.json").read_bytes())
    version = feed["releases"][0]["version"]
    output = HERE / "build"
    output.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as tmp:
        assets = Path(tmp) / "assets"
        for src in files:
            dst = assets / src.relative_to(web)
            dst.parent.mkdir(parents=True, exist_ok=True)
            if src == web / "index.html":
                dst.write_bytes(SHELL_ASSETS.sub(rb'\g<1>/assets/' + release.encode() + b'/', src.read_bytes()))
            else:
                shutil.copyfile(src, dst)
        old = output / "assets"
        if old.exists():
            shutil.rmtree(old)
        assets.rename(old)
    output.joinpath("release.js").write_text(
        f'export const release = "{release}";\nexport const version = "{version}";\n'
        + "export const changelog = " + json.dumps(feed, ensure_ascii=False) + ";\n",
        encoding="utf-8")
    print(version, release)


if __name__ == "__main__":
    build()
