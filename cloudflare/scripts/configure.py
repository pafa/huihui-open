"""Create a local pair of self-hosting configs without logging in or deploying."""
import argparse
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]


def configure(worker, host, root=ROOT):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,43}[a-z0-9]", worker) or worker == "notebook-example":
        raise ValueError("请指定唯一的 Worker 名称，以小写字母开头，2 至 45 个字母、数字或连字符。")
    if (len(host) > 253 or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", host)
            or host.endswith((".invalid", ".localhost", ".local"))):
        raise ValueError("请填写小写完整域名，不含协议、端口或路径。")

    site = json.loads((root / "wrangler.example.jsonc").read_text(encoding="utf-8"))
    relay = json.loads((root / "wrangler.migrate.example.jsonc").read_text(encoding="utf-8"))
    site["name"] = worker
    site["vars"].update(PUBLIC_HOST=host, MIGRATION_SCOPE=worker)
    site["routes"] = [{"pattern": host, "custom_domain": True}]
    relay["name"] = worker + "-maintenance"
    relay["durable_objects"]["bindings"][0]["script_name"] = worker

    files = {root / "wrangler.private.jsonc": site, root / "wrangler.migrate.private.jsonc": relay}
    if any(path.exists() or path.is_symlink() for path in files):
        raise ValueError("已存在私有配置，请检查原文件。未覆盖任何配置。")
    for path, data in files.items():
        with path.open("x", encoding="utf-8") as output:
            json.dump(data, output, indent=2)
            output.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", required=True)
    parser.add_argument("--host", required=True)
    args = parser.parse_args()
    try:
        configure(args.worker, args.host)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print("已生成 wrangler.private.jsonc 和 wrangler.migrate.private.jsonc。仅修改了本地文件。")
