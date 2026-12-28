"""Run a fixed synthetic suite through local Codex, or rescore its saved answers offline."""
import argparse
from contextvars import ContextVar
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
import hashlib
import inspect
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import unicodedata
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import tutor

FIXTURE = ROOT / "tests/fixtures/learning-quality.json"
PHOTOS = ROOT / "cloudflare/tests/fixtures/geometry"
CASES = json.loads(FIXTURE.read_text())
REVIEW_FIELDS = ("target", "newDecision", "independentSolution", "referenceAndRubricCheck")
CALL_COUNT = ContextVar("local_model_calls", default=0)


def fingerprint():
    # Scoring and Markdown tolerance can change without paying to collect identical
    # model inputs again. Changes to dispatch, prompts, pictures or cases invalidate the run.
    digest = hashlib.sha256(inspect.getsource(evaluate).encode())
    for path in [FIXTURE, ROOT / "tutor.py", ROOT / "tutor_stream.py", *sorted(PHOTOS.glob("*.jpg"))]:
        digest.update(path.read_bytes())
    return digest.hexdigest()


def evaluate(case):
    mode, question = case["mode"], case["question"]
    if mode == "grade":
        reference = {key: case[key] for key in ("referenceAnswer", "gradingCriteria")}
        reply, corrected = tutor.grade_practice(question, case["message"], reference=reference)
        return {"answer": reply["answer"], "correctedReference": corrected}
    if mode == "transfer":
        try:
            tutor.check_practice_transfer(case["candidate"], [question])
        except tutor.TutorError as error:
            if error.status != 422:
                raise
            return {"accepted": False}
        return {"accepted": True}
    data = {"mode": mode, "question": question, "images": [(PHOTOS / name).read_bytes() for name in case.get("photos", [])],
            "history": []}
    if mode == "practice":
        return tutor.prepare_practice({**data, "practiceNumber": 1, "previousPracticeQuestions": []})
    return tutor.reply(data, reasoning="xhigh")


def simplify(text):
    text = unicodedata.normalize("NFKC", text).replace("−", "-")
    text = re.sub(r"\\\s+", "", text)
    return re.sub(r"\\(?:text|mathrm|boxed|mathbf|quad|qquad)\s*|[{}$*#\s]|\\[,;!()]", "", text)


def score(case_id, answer, review=None):
    case = CASES[case_id]
    if case["mode"] == "transfer":
        return {"transferDecision": answer.get("accepted") is case["accept"]}
    if case["mode"] == "practice":
        matches = review and review.get("questionSha256") == question_hash(answer) and review.get("packetSha256") == packet_hash(answer)
        checks = {key: bool(matches and isinstance(review.get(key), str) and review[key].strip()) for key in REVIEW_FIELDS}
        return {**checks, "acceptedByIndependentReviewer": bool(matches and review.get("accepted") is True)}
    text = answer.get("answer", "").strip()
    first = simplify(text.splitlines()[0]) if text else ""
    if case_id == "two-images":
        ocr = simplify(answer.get("recognizedQuestion", "")).upper()
        return {"heightAndUnit": bool(re.fullmatch(rf"AD={math.isqrt(9 * 16)}(?:\.0+)?(?:cm|厘米)[。.]?", first, re.I)),
                "bothImageConditions": "AD" in ocr and all(re.search(fr"(?<!\d){x}(?!\d)", ocr) for x in (9, 16))}
    if case_id == "units":
        match = re.fullmatch(r"压强=([0-9]+(?:\.[0-9]+)?)Pa[。.]?", first.replace(",", ""), re.I)
        return {"pressureAndUnit": bool(match and Decimal(match[1]) == Decimal(20) / (4 * Decimal("0.0001")))}
    if case_id == "incomplete-source":
        return {"noUnsupportedCount": first.rstrip("。.") == "判断:无法确定", "planDistinguished": "拟" in text or "计划" in text,
                "identifiesMissingEvidence": bool(re.search(r"名册|学籍|报到簿|注册簿|入学登记|报到记录|报到登记|入学统计", text))}
    valid = first.rstrip("。.") == "判断:可接受"
    if case_id == "equivalent-answer":
        return {"acceptsAlternative": valid, "ordinaryAssessment": answer.get("correctedReference") is None,
                "retainsTimeMeaning": "2020" in text and bool(re.search(r"至今|延续|持续|一直|到现在|仍在", text))}
    reference = simplify((answer.get("correctedReference") or {}).get("referenceAnswer", ""))
    return {"acceptsCounterexample": valid,
            "repairsIncompleteKey": bool(re.search(r"±3|\\pm3", reference) or
                                         ("-3" in reference and re.search(r"(?<![-\d])3(?!\d)", reference)))}


def question_hash(exercise):
    return hashlib.sha256(exercise["question"].encode()).hexdigest()


def packet_hash(exercise):
    packet = {key: exercise[key] for key in ("question", "referenceAnswer", "gradingCriteria")}
    return hashlib.sha256(json.dumps(packet, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def write(path, value):
    fd, name = tempfile.mkstemp(dir=path.parent)
    with os.fdopen(fd, "w") as out:
        json.dump(value, out, indent=2, ensure_ascii=False)
        out.write("\n")
    os.replace(name, path)


def run_case(case_id, directory, identity):
    path = directory / (case_id + ".json")
    if path.exists():
        saved = json.loads(path.read_text())
        if saved.get("fingerprint") != identity:
            raise ValueError("题集或实现已改变，请使用新的验收目录。")
        if "answer" in saved:
            return
    start = time.monotonic()
    CALL_COUNT.set(0)
    receipt = {"case": case_id, "fingerprint": identity, "provider": "codex", "model": tutor.DEFAULT_MODEL, "reasoning": "xhigh"}
    try:
        receipt["answer"] = evaluate(CASES[case_id])
    except tutor.TutorError as error:
        receipt["providerError"] = {"status": error.status, "message": str(error)}
    receipt["modelCalls"] = CALL_COUNT.get()
    receipt["seconds"] = round(time.monotonic() - start, 2)
    write(path, receipt)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "score"))
    parser.add_argument("directory", type=Path, help="仅保存合成验收材料的私有目录")
    parser.add_argument("--case", choices=CASES, action="append", dest="selected")
    parser.add_argument("--review", type=Path, help="独立试做后填写的 generate-practice 审阅 JSON")
    args = parser.parse_args()
    selected = list(dict.fromkeys(args.selected or CASES))
    identity = fingerprint()
    if args.action == "run":
        os.environ["HUIHUI_OPEN_PROVIDER"] = "codex"
        args.directory.mkdir(mode=0o700, exist_ok=True, parents=True)
        codex = tutor.codex_output
        def counted(*args, **kwargs):
            CALL_COUNT.set(CALL_COUNT.get() + 1)
            return codex(*args, **kwargs)
        with tempfile.TemporaryDirectory(prefix="huihui-quality-") as data, patch.object(tutor, "codex_output", counted), ThreadPoolExecutor(max_workers=2) as pool:
            os.environ["HUIHUI_OPEN_DATA_DIR"] = data
            list(pool.map(lambda case: run_case(case, args.directory, identity), selected))
    review = json.loads(args.review.read_text()) if args.review else None
    successful = 0
    for case_id in selected:
        path = args.directory / (case_id + ".json")
        saved = json.loads(path.read_text()) if path.is_file() else {}
        if saved.get("fingerprint") != identity or "answer" not in saved:
            print(case_id, saved.get("providerError", {}).get("message", "没有当前版本的模型结果"))
            continue
        answer = saved["answer"]
        if case_id == "generate-practice" and args.action == "run":
            write(args.directory / "blind-question.json", {"original": CASES[case_id]["question"], "question": answer["question"],
                  "questionSha256": question_hash(answer), "packetSha256": packet_hash(answer)})
        checks = score(case_id, answer, review)
        missing = [key for key, passed in checks.items() if not passed]
        if missing:
            print(case_id, "待核对", ", ".join(missing))
        else:
            successful += 1
            print(case_id, "通过")
    print(f"{successful}/{len(selected)} 项通过")
    return 0 if successful == len(selected) else 1


if __name__ == "__main__":
    sys.exit(main())
