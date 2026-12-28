"""Keep the Worker and local Codex examiner on the same grading instructions."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    policy = json.loads((ROOT / "batch_policy.json").read_text())
    text = "// Generated from batch_policy.json by scripts/batch_policy.py.\n"
    text += "export const batchPolicy = " + json.dumps(policy, ensure_ascii=False, indent=2) + ";\n"
    target = ROOT / "cloudflare/src/batch-policy.js"
    if args.check:
        if target.read_text() != text:
            raise SystemExit("两端批改规则不一致，请运行 scripts/batch_policy.py。")
    else:
        target.write_text(text)


if __name__ == "__main__":
    main()
