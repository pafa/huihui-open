"""Build the public assets and verify that a Workers upload still matches them."""
import argparse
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


def fingerprint(files):
    source = [*files, *HERE.joinpath("src").rglob("*.js"), ROOT / "batch_review_pages.json",
              ROOT / "voice_policy.json", HERE / "build.py", HERE / "wrangler.example.jsonc",
              HERE / "package.json", HERE / "package-lock.json"]
    digest = hashlib.sha256()
    # The HTML transformation is shared with the Python server. Changes to its
    # pattern or flags can change the public entry point even with identical HTML.
    digest.update(b"SHELL_ASSETS\0" + str(SHELL_ASSETS.flags).encode() + b"\0" + SHELL_ASSETS.pattern + b"\0")
    for p in sorted(source):
        digest.update(p.relative_to(ROOT).as_posix().encode() + b"\0" + hashlib.sha256(p.read_bytes()).digest())
    return digest.hexdigest()


def verify(output, assets, module):
    # Check both missing and extra files. Wrangler uploads the entire directory.
    site = output / "assets"
    entry = output / "release.js"
    if (not site.is_dir() or site.is_symlink() or entry.is_symlink()
            or not entry.is_file() or entry.read_bytes() != module):
        raise ValueError("运行指纹与源码不一致或缺少构建结果。")
    seen = set()
    for path in site.rglob("*"):
        if path.is_symlink():
            raise ValueError("公开资源中不能包含符号链接。")
        if path.is_dir():
            continue
        name = path.relative_to(site)
        if name not in assets or not path.is_file() or path.read_bytes() != assets[name]:
            raise ValueError("存在额外或已变更的公开资源。")
        seen.add(name)
    if seen != assets.keys():
        raise ValueError("缺少公开资源。")


def build(*, check=False):
    web = ROOT / "web"
    files = public_assets(web)
    release = fingerprint(files)
    assets = {src.relative_to(web): src.read_bytes() for src in files}
    index = Path("index.html")
    assets[index] = SHELL_ASSETS.sub(rb'\g<1>/assets/' + release.encode() + b'/', assets[index])
    feed = json.loads(assets[Path("changelog.json")])
    version = feed["releases"][0]["version"]
    module = (f'export const release = "{release}";\nexport const version = "{version}";\n'
              + "export const changelog = " + json.dumps(feed, ensure_ascii=False) + ";\n").encode("utf-8")
    output = HERE / "build"
    if output.is_symlink():
        raise ValueError("构建目录不能是符号链接。")
    if check:
        verify(output, assets, module)
    else:
        output.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=output) as tmp:
            stage = Path(tmp)
            for name, content in assets.items():
                dst = stage / "assets" / name
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(content)
            (stage / "release.js").write_bytes(module)
            old = output / "assets"
            if old.exists():
                shutil.rmtree(old)
            (stage / "assets").rename(old)
            (stage / "release.js").replace(output / "release.js")
    print(version, release)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="核对运行指纹和全部公开资源，不写入文件")
    try:
        build(check=parser.parse_args().check)
    except (OSError, ValueError) as error:
        sys.exit(f"{error} 请检查输入，在 cloudflare/ 运行 npm run build 后重新核对运行指纹。")
