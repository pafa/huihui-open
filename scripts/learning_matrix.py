"""Offline inventory, blind review and stratified reporting. Only collect invokes local Codex."""
import argparse
import csv
import hashlib
import json
import math
import os
from pathlib import Path
import re
import statistics
import tempfile
import time
from unittest.mock import patch

if __package__:
    from . import learning_quality as quality
else:
    import learning_quality as quality


FIXTURES = quality.FIXTURE.parent
IMAGE_TYPES = ("multi-image", "cross-page", "handwriting")
SPLITS = ("dev", "holdout")
VERDICTS = ("pass", "fail", "false-wrong", "false-correct", "missing-item", "unsupported")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def inventory(samples=()):
    """Split whole question families, including alternative answers, before any collection."""
    cases, groups = {}, {}

    def add(family, stage, subject, split, kind, prompt=None, pages=(), key=None):
        name = f"{family}.{kind}"
        if (name in cases or not re.fullmatch("[a-z0-9-]{1,64}",family) or split not in SPLITS or
                stage not in ("小学", "初中", "高中") or not subject.strip()):
            raise ValueError("样本编号、学段或分组无效")
        for label in [family, *pages]:
            if groups.setdefault(label, split) != split:
                raise ValueError("同一原题或同一张图片不可跨开发集和留出集")
        case = dict(case=name, family=family, stage=stage, subject=subject, split=split, type=kind,
                    pages=len(pages), pageHashes=list(pages), prompt=prompt, key=key)
        cases[name] = {**case, "inputHash": digest(case)}

    with (FIXTURES / "learning-matrix.tsv").open(encoding="utf-8") as source:
        for row in csv.DictReader(source, delimiter="\t"):
            base = [row[k] for k in ("family","stage","subject","split")]
            question = row["question"]
            add(*base, "solve", dict(mode="solve", question=question), key=row["key"])
            for field, verdict in (("accepted","correct"),("rejected","wrong")):
                # Independent grading has no reference key, verdict or family ID in the model input.
                add(*base, field, dict(mode="grade", question=question, message=row[field]), key=verdict)
            add(*base, "insufficient", dict(mode="solve", question=row["incomplete"]), key="证据不足")
            add(*base, "practice", dict(mode="practice", question=question))
    geometry = quality.CASES["two-images"]
    add("geometry","初中","数学","dev","multi-image",geometry,
        [hashlib.sha256((quality.PHOTOS / p).read_bytes()).hexdigest() for p in geometry["photos"]])
    # External samples are offline-only descriptors. Never open arbitrary image paths.
    for sample in samples:
        kind, hashes = sample["type"], sample["pageHashes"]
        if (kind not in IMAGE_TYPES or not isinstance(hashes,list) or
                not (1 if kind=="handwriting" else 2)<=len(hashes)<=12 or
                not all(isinstance(h,str) and re.fullmatch("[0-9a-f]{64}",h) for h in hashes)):
            raise ValueError("图片样本的类型、页数或页摘要无效")
        add(sample["family"],sample["stage"],sample["subject"],sample["split"],kind,pages=hashes)
    return cases


def collect(case, version):
    """One explicit synthetic case. Do not send external samples or evaluation labels to a provider."""
    prompt = case["prompt"]
    if not prompt:
        raise ValueError("私有样本只能导入离线回执")
    tutor = quality.tutor
    with tempfile.TemporaryDirectory(prefix="huihui-matrix-") as data, \
            patch.dict(os.environ, HUIHUI_OPEN_PROVIDER="codex", HUIHUI_OPEN_DATA_DIR=data), \
            patch.object(tutor,"codex_output",wraps=tutor.codex_output) as calls:
        began = time.monotonic()
        receipt = dict(case=case["case"], inputHash=case["inputHash"], version=version, model=tutor.DEFAULT_MODEL,
                       implementation=quality.fingerprint(), provider="codex", effort="xhigh")
        try:
            if prompt["mode"] == "grade":
                receipt["result"], _ = tutor.grade_practice(prompt["question"],prompt["message"])
            else:
                receipt["result"] = quality.evaluate(prompt)
        except tutor.TutorError as error:
            receipt["errorStatus"] = error.status
        receipt.update(elapsedMs=round((time.monotonic()-began)*1000), modelCalls=calls.call_count)
        return receipt


def report(cases, receipts, reviews=()):
    """One sample per candidate and model. Missing judgments never enter the pass denominator."""
    grouped, seen, candidates, labels = {}, set(), set(), {}
    for review in reviews:
        token = review["receiptHash"]
        if (token in labels or review["decision"] not in VERDICTS or
                not all(isinstance(review.get(k),str) and review[k].strip() for k in ("reviewer","evidence"))):
            raise ValueError("独立复核需要唯一回执、复核人、依据和结论")
        labels[token] = review["decision"]
    for rec in receipts:
        c = cases.get(rec["case"])
        if not c or rec.get("inputHash") != c["inputHash"]:
            raise ValueError("题目、材料或分组已改变，请重新评测")
        candidate = (rec["model"],rec["version"])
        ident = (*candidate,rec["case"])
        if (ident in seen or not all(isinstance(v,str) and v.strip() for v in candidate) or
                not all(type(rec[k]) is int and rec[k]>=0 for k in ("elapsedMs","modelCalls")) or
                ("result" in rec)==("errorStatus" in rec) or ("result" in rec and not rec["result"])):
            raise ValueError("回执重复、耗时无效或没有明确执行结果")
        seen.add(ident)
        candidates.add(candidate)
        axis = (*candidate,c["split"],c["type"],c["stage"],c["subject"],c["pages"])
        bucket = grouped.setdefault(axis,dict(completed=0,errors=0,reviewed=0,passed=0,modelCalls=0,
                                             issues={},timings=[],verdictChecks=0,verdictMatches=0))
        bucket["modelCalls"] += rec["modelCalls"]
        if "errorStatus" in rec:
            bucket["errors"] += 1
            continue
        bucket["completed"] += 1
        bucket["timings"].append(rec["elapsedMs"])
        if c["type"] in ("accepted","rejected"):
            bucket["verdictChecks"] += 1
            bucket["verdictMatches"] += int(rec["result"].get("verdict")==c["key"])
        decision = labels.pop(digest(rec),None)
        if decision:
            bucket["reviewed"] += 1
            if decision=="pass":
                bucket["passed"] += 1
            else:
                issues = bucket["issues"]
                issues[decision] = issues.get(decision,0)+1
    if labels:
        raise ValueError("独立复核未绑定有效成功回执")
    rows = []
    for axis, bucket in sorted(grouped.items()):
        times = sorted(bucket.pop("timings"))
        rows.append({**dict(zip(("model","version","split","type","stage","subject","pages"),axis)),
                     **bucket, "pending":bucket["completed"]-bucket["reviewed"],
                     "p50Ms":statistics.median(times) if times else None,
                     "p95Ms":times[math.ceil(len(times)*.95)-1] if times else None})
    sets = {}
    for split in SPLITS:
        selected = [c for c in cases.values() if c["split"]==split]
        sets[split] = dict(families=len({c["family"] for c in selected}),checks=len(selected),
                           missingImageTypes=[k for k in IMAGE_TYPES if not any(c["type"]==k for c in selected)])
    return dict(inventory=sets,coverage=[dict(model=m,version=v,missing=len(cases)-sum(
        (m,v,key) in seen for key in cases)) for m,v in sorted(candidates)],results=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=("plan","collect","blind","report"))
    parser.add_argument("directory",type=Path,help="私有验收目录")
    parser.add_argument("--samples",type=Path,help="只含匿名编号、学段及页摘要的材料清单")
    parser.add_argument("--reviews",type=Path,help="独立复核的 JSON 数组")
    parser.add_argument("--case",action="append",dest="names")
    parser.add_argument("--version")
    args = parser.parse_args()
    cases = inventory(json.loads(args.samples.read_text()) if args.samples else ())
    root = args.directory
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    if args.action=="plan":
        quality.write(root/"plan.json",[{k:v for k,v in c.items() if k not in ("prompt","key","pageHashes")}
                                         for c in cases.values()])
        print(json.dumps(report(cases,[])["inventory"],ensure_ascii=False))
        return
    if args.action=="collect":
        if not args.version or not args.names or any(key not in cases or not cases[key]["prompt"] for key in args.names):
            parser.error("本机测试需要 --version 和明确指定的内置 --case")
        for name in dict.fromkeys(args.names):
            path = root/(name+".receipt.json")
            if path.exists():
                parser.error("已有回执，换用新目录可保护此前的验收结果")
            quality.write(path,collect(cases[name],args.version))
        return
    receipts = [json.loads(p.read_text()) for p in sorted(root.glob("*.receipt.json"))]
    stats = report(cases,receipts,json.loads(args.reviews.read_text()) if args.reviews else ())
    if args.action=="blind":
        tasks = []
        for rec in receipts:
            if "result" not in rec:
                continue
            c = cases[rec["case"]]
            # Keep versions, model identities, candidate IDs, answer keys and practice rubrics hidden.
            result = rec["result"]
            if c["type"]=="practice":
                result = {"question":result["question"]}
            tasks.append(dict(receiptHash=digest(rec),prompt=c["prompt"],pageHashes=c["pageHashes"],
                              result=result,reviewer="",evidence="",decision=""))
        quality.write(root/"blind.json",sorted(tasks,key=lambda task:task["receiptHash"]))
    else:
        quality.write(root/"report.json",stats)
        print(json.dumps(stats,ensure_ascii=False))


if __name__=="__main__":
    main()
