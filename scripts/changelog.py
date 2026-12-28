"""Validate per-PR notes and freeze student-visible releases into a static asset."""
import argparse
import io
from datetime import date, datetime
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
from zoneinfo import ZoneInfo

def version_key(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:[.](?:0|[1-9][0-9]*)){2}", value):
        raise ValueError("请使用三段数字版本号。")
    return tuple(map(int, value.split(".")))


def release_day(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("请使用 YYYY-MM-DD 日期。")
    return value


ROOT = Path(__file__).resolve().parents[1]
LEDGER = "changelog/releases.json"
FEED = "web/changelog.json"
NOTES = "changelog/notes"
SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
LEGACY_VERSION = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})\.([1-9][0-9]*)")
PRIVATE = re.compile(r"https?://|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:/Users/|/home/)|\b[a-f0-9]{32,}\b", re.I)


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args])


def legacy_key(version):
    found = LEGACY_VERSION.fullmatch(version) if isinstance(version, str) else None
    if not found:
        raise ValueError("旧版快照不能混用日期号和产品版本号。")
    return date.fromisoformat(found[1]), int(found[2])


def load(root):
    ledger = json.loads((root / LEDGER).read_bytes())
    notes = {}
    for path in sorted((root / NOTES).iterdir()):
        if path.suffix != ".json" or not SLUG.fullmatch(path.stem) or path.is_symlink() or not path.is_file():
            raise ValueError(f"更新片段文件名无效：{path.name}")
        item = json.loads(path.read_bytes())
        if (not isinstance(item, dict) or not {"audience", "text"} <= item.keys()
                or item.keys() - {"audience", "text", "impact", "bump"} or item["audience"] not in ("student", "internal")
                or item.get("bump","patch") not in ("patch","minor")
                or ("impact" in item and item["audience"] != "internal")):
            raise ValueError(f"更新片段需指定 student 或 internal 及正文：{path.name}")
        for field in item.keys() & {"text", "impact"}:
            value = item[field]
            if (not isinstance(value, str) or not value.strip() or value != value.strip() or len(value) > 240
                    or any(not c.isprintable() for c in value) or PRIVATE.search(value)):
                raise ValueError(f"请检查更新片段的文字、长度和隐私：{path.name}")
        notes[path.stem] = item
    return ledger, notes


def compile_feed(ledger, notes, *, key_for=version_key):
    if not isinstance(ledger, dict) or set(ledger) != {"candidate", "releases"} or not isinstance(ledger["releases"], list):
        raise ValueError("发布索引格式无效。")
    releases, assigned = [], set()
    previous = None
    for entry in ledger["releases"]:
        if (not isinstance(entry, dict) or not {"version", "notes"} <= entry.keys()
                or entry.keys() - {"version", "notes", "date"}):
            raise ValueError("每个版本须包含版本号和对应的更新片段。")
        key = key_for(entry["version"])
        if previous is not None and key >= previous:
            raise ValueError("发布索引须按版本从新到旧排列。")
        previous = key
        ids = entry["notes"]
        if not isinstance(ids, list) or not ids or any(not isinstance(n, str) or n not in notes for n in ids):
            raise ValueError("版本缺少有效的更新片段。")
        if assigned.intersection(ids) or len(ids) != len(set(ids)):
            raise ValueError("同一片段只能归入一个版本一次。")
        assigned.update(ids)
        published = None
        if ledger["candidate"] != entry["version"]:
            if not isinstance(entry.get("date"), str):
                raise ValueError("历史版本需要实际发布日。")
            published = release_day(entry["date"])
        elif entry.get("date") is not None:
            raise ValueError("待发布的候选不能预填正式发布日期。")
        changes = []
        for name in ids:
            note = notes[name]
            public_text = note["text"] if note["audience"] == "student" else note.get("impact")
            if public_text:
                changes.append(public_text)
        releases.append({"version": entry["version"], "date": published, "changes": changes})
    candidate = ledger["candidate"]
    if candidate is not None and (not releases or candidate != releases[0]["version"]):
        raise ValueError("候选必须是索引中的最新版本。")
    return {"candidate": candidate, "releases": releases}, sorted(notes.keys() - assigned)


def formatted(value):
    return json.dumps(value, ensure_ascii=False, indent=2) + "\n"


def check_pr(root, base):
    ancestor = git(root, "merge-base", base, "HEAD").decode().strip()

    def names(*args):
        return {name for name in git(root, *args).decode().split("\0") if name}

    untracked = names("ls-files", "--others", "--exclude-standard", "-z")
    changed = names("diff", "--name-only", "-z", ancestor, "--") | untracked
    if not changed - {LEDGER, FEED}:
        return
    new = names("diff", "--diff-filter=A", "--name-only", "-z", ancestor, "--") | untracked
    if not any(re.fullmatch(r"changelog/notes/[a-z0-9-]+\.json", name) for name in new):
        raise ValueError("每个 PR 须新增一份 changelog/notes/ 下的变更说明。纯维护改动可用 internal。")


def check(root, base=None, *, key_for=version_key):
    ledger, notes = load(root)
    feed, _ = compile_feed(ledger, notes, key_for=key_for)
    if (root / FEED).read_bytes() != formatted(feed).encode():
        raise ValueError("网页日志与发布索引不一致，请运行 python3 -B scripts/changelog.py build。")
    if base:
        check_pr(root, base)


def check_snapshot(root, revision, release=None):
    # Validate the exact committed notes used for this package, even in a dirty checkout.
    bundle = git(root, "archive", "--format=tar", revision, "--", "changelog", FEED)
    with tempfile.TemporaryDirectory() as tmp, tarfile.open(fileobj=io.BytesIO(bundle)) as archive:
        tree = Path(tmp)
        for member in archive:
            if member.isdir():
                continue
            name = member.name
            if name not in (LEDGER, FEED) and not name.startswith(NOTES + "/"):
                continue
            if not member.isfile() or ".." in Path(name).parts or Path(name).is_absolute():
                raise ValueError("发布日志中包含无效的文件。")
            target = tree / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.extractfile(member).read())
        frozen = json.loads((tree / LEDGER).read_bytes())
        entries = frozen.get("releases") if isinstance(frozen,dict) else None
        first = entries[0].get("version") if isinstance(entries,list) and entries and isinstance(entries[0],dict) else None
        legacy = isinstance(first,str) and LEGACY_VERSION.fullmatch(first)
        check(tree, key_for=legacy_key if legacy and release is None else version_key)
        if release:
            verify_release(tree, release, repo=root, revision=revision)


def production_tags(root):
    names = git(root, "for-each-ref", "--format=%(refname)", "refs/tags/production/v*").decode().splitlines()
    tags = {name.rsplit("/v",1)[1]:name for name in names}
    for version in tags:
        version_key(version)
    return tags


def increment(published, change):
    if not published:
        return "0.14.0"
    major, minor, patch = max(map(version_key, published))
    return f"{major}.{minor + 1}.0" if change == "minor" else f"{major}.{minor}.{patch + 1}"


def require_bump(version, ledger, tags, notes, ids):
    published = {entry["version"] for entry in ledger["releases"] if entry["version"] != version} | set(tags)
    if version in tags:
        # A rebuild of the exact former tag uses the history that preceded it.
        published = {v for v in published if version_key(v) < version_key(version)}
    if not published and version != "0.14.0":
        raise ValueError("首个产品版本应为 0.14.0。")
    change = "minor" if any(notes[n].get("bump") == "minor" for n in ids) else "patch"
    floor = increment(published, change)
    if version_key(version) < version_key(floor):
        raise ValueError(f"本次包含 {change} 更新，目标版本至少为 {floor}。")


def next_version(root, change=None):
    if change not in (None, "patch", "minor"):
        raise ValueError("下一版本请选择 patch 或 minor。")
    ledger, notes = load(root)
    _, pending = compile_feed(ledger, notes)
    published = set(production_tags(root))
    if ledger["candidate"] and ledger["candidate"] not in published:
        pending.extend(ledger["releases"][0]["notes"])
    published.update(e["version"] for e in ledger["releases"] if e["version"] != ledger["candidate"])
    declared = "minor" if any(notes[n].get("bump") == "minor" for n in pending) else "patch"
    if published and change == "patch" and declared == "minor":
        raise ValueError(f"本次含 minor 更新，下一版本至少为 {increment(published, declared)}。")
    return increment(published, change or declared)


def publication_date(root, tag, commit, previous_date, receipt):
    if receipt:
        record = json.loads(Path(receipt).read_bytes())
        if not isinstance(record,dict) or record.get("commit") != commit:
            raise ValueError("首次启用记录的提交与生产标签不符。")
        if "version" in record and record["version"] != tag.rsplit("/v",1)[1]:
            raise ValueError("首次启用记录的版本与生产标签不符。")
        day = release_day(record.get("date"))
    else:
        stamp = git(root, "for-each-ref", "--format=%(taggerdate:iso-strict)", tag).decode().strip()
        if not stamp:
            raise ValueError("需要带日期的生产标签或正式源站的首次启用记录。")
        day = datetime.fromisoformat(stamp).astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
    day = release_day(day)
    if previous_date is not None and release_day(previous_date) != day:
        raise ValueError("指定日期与正式启用记录或生产标签日期不符。")
    return day


def check_tag_target(root, tags, version, revision):
    if version in tags:
        tagged = git(root, "rev-parse", "--verify", tags[version] + "^{commit}")
        current = git(root, "rev-parse", "--verify", "--end-of-options", revision + "^{commit}")
        if current != tagged:
            raise ValueError("这一产品版本的生产标签已经绑定另一提交。")
    elif tags and version_key(version) <= max(map(version_key,tags)):
        raise ValueError("新版本号须高于已发布的生产标签。")


def prepare(root, version, previous_date=None, *, previous_receipt=None, replace_unpublished=False):
    ledger, notes = load(root)
    feed, pending = compile_feed(ledger, notes)
    key = version_key(version)
    tags = production_tags(root)
    check_tag_target(root, tags, version, "HEAD")
    candidate = ledger["candidate"]
    if (previous_date is not None or previous_receipt is not None) and candidate not in tags:
        raise ValueError("只能核对已经打生产标签的候选日期。")
    if candidate:
        tag = tags.get(candidate)
        if tag:
            released = json.loads(git(root, "show", tag + ":" + FEED))
            if released != feed:
                raise ValueError("上次候选与已发布生产标签中的静态日志不同。")
            tagged_commit = git(root, "rev-parse", tag + "^{commit}").decode().strip()
            ledger["releases"][0]["date"] = publication_date(root,tag,tagged_commit,previous_date,previous_receipt)
        if candidate == version and not pending:
            require_bump(version,ledger,tags,notes,ledger["releases"][0]["notes"])
            return
        if not tag:
            if candidate != version and not replace_unpublished:
                raise ValueError("本机缺少上次候选的生产标签。请同步标签；确认候选从未发布后可显式替换。")
            # Retargeting an unpublished candidate carries all reserved notes forward.
            pending = ledger["releases"].pop(0)["notes"] + pending
    if version in tags:
        raise ValueError("不能为已经发布的版本重新归集片段。")
    if ledger["releases"] and key <= version_key(ledger["releases"][0]["version"]):
        raise ValueError("新版本号须晚于已有正式版本。")
    if not pending:
        raise ValueError("没有待归入版本的变更说明。")
    require_bump(version,ledger,tags,notes,pending)
    ledger["releases"].insert(0, {"version": version, "notes": pending})
    ledger["candidate"] = version
    feed, _ = compile_feed(ledger, notes)
    (root / LEDGER).write_text(formatted(ledger), encoding="utf-8")
    (root / FEED).write_text(formatted(feed), encoding="utf-8")


def verify_release(root, version, *, repo=None, revision="HEAD"):
    version_key(version)
    ledger, notes = load(root)
    feed, pending = compile_feed(ledger, notes)
    if ledger["candidate"] != version or pending or (root / FEED).read_bytes() != formatted(feed).encode():
        raise ValueError("指定版本尚未收齐本次更新，或与网页日志不一致。")
    repo = repo or root
    tags = production_tags(repo)
    check_tag_target(repo, tags, version, revision)
    require_bump(version,ledger,tags,notes,ledger["releases"][0]["notes"])


def main():
    parser = argparse.ArgumentParser(description="维护会会的更新日志")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("check").add_argument("--base", help="逐 PR 核实新增变更说明的 Git 基线")
    commands.add_parser("build", help="按索引重建已归入版本的静态网页数据")
    commands.add_parser("pending", help="查看所有待归入版本的片段")
    commands.add_parser("next", help="根据已发布历史和待发片段推算下一版").add_argument(
        "change", nargs="?", choices=("patch","minor"), help="可显式选择 patch 或 minor")
    prepare_cmd = commands.add_parser("prepare")
    prepare_cmd.add_argument("version")
    prepare_cmd.add_argument("--previous-date", help="交叉核对上次首次启用日期")
    prepare_cmd.add_argument("--previous-receipt", type=Path, help="上次正式源站的 published/版本.json 启用记录")
    prepare_cmd.add_argument("--replace-unpublished", action="store_true", help="替换已经核实从未发布的候选版本号")
    commands.add_parser("verify-release").add_argument("version")
    args = parser.parse_args()
    if args.action == "check":
        check(ROOT, args.base)
    elif args.action == "prepare":
        prepare(ROOT, args.version, args.previous_date, previous_receipt=args.previous_receipt,
                replace_unpublished=args.replace_unpublished)
    elif args.action == "verify-release":
        verify_release(ROOT, args.version)
    elif args.action == "next":
        print(next_version(ROOT, args.change))
    else:
        ledger, notes = load(ROOT)
        feed, pending = compile_feed(ledger, notes)
        if args.action == "pending":
            for name in pending:
                print(name, notes[name]["audience"], notes[name]["text"])
        else:
            (ROOT / FEED).write_text(formatted(feed), encoding="utf-8")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
