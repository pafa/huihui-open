"""Account-scoped exam and homework review jobs for the native notebook."""
import fcntl
import json
import math
import re
import sqlite3
import threading
import time
import uuid
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import accounts
import tutor
from batch_arithmetic import verify_arithmetic
from jobs import notebook_lock

MAX_PAGES = 12
CHUNK = 4
MAX_QUEUED = 12
MAX_ITEMS = 96
MAX_BYTES = 750_000
RETRY_DELAYS = (3, 15, 60, 180, 600)
SINGLE_ACTION_DELAYS = (*RETRY_DELAYS, 1800, 3600, 7200)
SINGLE_ACTIONS = ("confirm", "correct", "recheck")
FINAL_ERRORS = {
    "not_configured": "当前为离线模式，请管理员配置模型后再试。原图和已有结果已保留。",
    "access": "批改服务需要管理员检查登录或访问权限。原图和已有结果已保留。",
    "quota": "模型服务的可用额度不足。请联系管理员，原图和已有结果已保留。",
    "request_rejected": "模型服务未接受本次批改。请联系管理员检查设置，原图和已有结果已保留。",
    "input": "原图和已有结果已保留。请检查图片是否清晰完整，或分成较小的批次重新上传。",
    "refusal": "模型无法批改这份材料。原图和已有结果已保留，请核对题面和作答。",
    "long_wait": "批改服务暂时无法接受请求。原图和已有结果已保留，可稍后继续处理。",
    "invalid_output": "多次核对仍未得到完整结果。原图和已有结果已保留，可稍后继续处理。",
    "transient": "多次连接仍未完成批改。原图和已有结果已保留，可稍后继续处理。",
    "internal": "这次批改未能完成。原图和已有结果已保留，请稍后继续处理。",
}
MODEL_STATES = {"wrong", "correct", "uncertain", "suggestion"}
POLICY = Path(__file__).with_name("batch_policy.json")
PAGE_REVIEW = json.loads(Path(__file__).with_name("batch_review_pages.json").read_text())
VALIDATION_LABELS = {
    "envelope":"整份结果结构不完整", "item_fields":"小问字段或页码无效", "duplicate_number":"同页题号重复",
    "source_pages":"题干来源页不符", "calculation":"精确验算无法完成", "first_item":"首题证据不完整",
    "inventory":"未覆盖已知小问", "evidence":"需核对完整原页", "page_list":"逐页清单格式错误",
    "page_incomplete":"未能确认整页完整", "number_gap":"存在未经确认的跳号", "number_mismatch":"清单与结果题号不符",
    "item_mismatch":"未能对应原题",
}
_guard = threading.Lock()
_workers = {}


def now():
    return int(time.time() * 1000)


def new_id():
    return str(uuid.uuid4())


def valid_id(value):
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def require(condition, status, message):
    if not condition:
        raise tutor.TutorError(status, message)


def _new_job(action, **fields):
    job = {"action": action, "attempts": 0, "due": 0, "queuedAt": now(), **fields}
    if action == "review":
        job.update(startedAt=now(), committedCount=0, reviewedCount=0, planVersion=5)
    return job


def _committed_count(batch):
    job = batch["_job"]
    if "committedCount" in job:
        return job["committedCount"]
    # Earlier 0.7.0 jobs may have committed preceding page groups already.
    return _decided(i for i in batch["items"] if i["page"] <= job.get("cursor",0))


def _decided(items):
    return sum(i["status"] in ("wrong","correct","suggestion") for i in items)


def _unpublished(batch):
    return batch.get("_job",{}).get("action") == "review"


def _review_timing(job):
    started, queued = job.get("startedAt"), job.get("queuedAt")
    timing = {"startedAt":started, "firstReviewedAt":job.get("firstReviewedAt")}
    if started is not None and queued is not None and queued > started:
        timing["resumedAt"] = queued
    return timing


def _progress(batch):
    job = batch.get("_job")
    if not job:
        return None
    action = job["action"]
    attempts = job.get("attempts", 0)
    result = {"action":action, "retrying":batch["status"] != "failed" and attempts > (1 if batch["status"] == "processing" else 0)}
    if action == "review":
        start = job.get("cursor", batch.get("pagesCompleted", 0)) + 1
        result.update(fromPage=start, toPage=min(start + CHUNK - 1,len(batch["pages"])),
                      reviewedCount=max(job.get("reviewedCount",0),_committed_count(batch)),
                      **_review_timing(job))
        result.update(job.get("groupProgress") or {})
        if batch["kind"] == "homework":
            result["verifiedItems"] = job.get("verifiedItems", [])
            if job.get("readCount"):
                result["readCount"] = job["readCount"]
        if batch["status"] == "failed":
            result["stoppedAt"] = job.get("stoppedAt")
        return result
    item = next((i for i in batch["items"] if i["id"] == job.get("itemId")), None)
    if not item:
        return None
    return {**result, "fromPage":item["page"], "toPage":item["page"], "itemNumber":item["number"]}


def _summary(batch, positions=None):
    result = {key:batch[key] for key in ("id","kind","title","status","created")}
    items = [] if _unpublished(batch) else batch["items"]
    result.update(pagesCompleted=batch.get("pagesCompleted",0), pageCount=len(batch["pages"]),
                  wrongCount=sum(i["status"] == "wrong" for i in items),
                  uncertainCount=sum(i["status"] == "uncertain" for i in items),
                  progress=_progress(batch))
    if result["progress"] is not None and positions and batch["id"] in positions:
        result["progress"]["queuePosition"] = positions[batch["id"]]
    if batch.get("issue"):
        result["issue"] = batch["issue"]
    if batch.get("reviewTiming"):
        result["reviewTiming"] = batch["reviewTiming"]
    return result


def _public(batch, positions=None):
    result = {key:value for key,value in batch.items() if not key.startswith("_")} | _summary(batch, positions)
    if _unpublished(batch):
        result["items"] = []
    return result


def _find(db, uid, bid):
    row = db.execute("SELECT body FROM study_batches WHERE uid=? AND id=?", (uid, bid)).fetchone()
    return json.loads(row[0]) if row else None


def _require_batch(db, uid, bid):
    batch = _find(db, uid, bid)
    require(batch is not None, 404, "找不到这份考卷或作业。")
    return batch


def _save(db, uid, batch):
    encoded = json.dumps(batch, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    require(len(encoded.encode()) <= MAX_BYTES, 413, "这份批改记录已达到容量上限，请另建一份。")
    db.execute("INSERT INTO study_batches(uid,id,body) VALUES(?,?,?) "
               "ON CONFLICT(uid,id) DO UPDATE SET body=excluded.body", (uid, batch["id"], encoded))


def _pages(pages):
    require(isinstance(pages, list) and 1 <= len(pages) <= MAX_PAGES, 400, "请上传 1 至 12 页。")
    require(all(isinstance(p, dict) and set(p) == {"pictureId"} and valid_id(p["pictureId"]) for p in pages),
            400, "页面图片编号无效。")
    require(len({p["pictureId"] for p in pages}) == len(pages), 400, "同一页不能重复添加。")
    return pages


def _link_photos(db, uid, bid, ids):
    for pid in ids:
        require(db.execute("SELECT 1 FROM pictures WHERE uid=? AND id=?", (uid, pid)).fetchone(),
                409, "未找到已上传的图片，请重新添加。")
        db.execute("INSERT OR IGNORE INTO study_batch_pictures(uid,bid,pid) VALUES(?,?,?)", (uid,bid,pid))


def _check_capacity(db, uid):
    total, own = db.execute("""SELECT count(*),count(CASE WHEN b.uid=? THEN 1 END)
        FROM study_batches b JOIN accounts a ON a.id=b.uid
        WHERE a.enabled=1 AND json_extract(body,'$.status') IN ('processing','queued')""",(uid,)).fetchone()
    require(own < MAX_QUEUED, 429, "已有 12 份材料在队列中，请等其中一份完成后再提交。")
    require(total < 96, 429, "当前批改队列已满，请稍后提交。")


def _positions(db, uid):
    # Only this student's active or waiting work contributes to the visible position.
    rows = db.execute("""SELECT id,json_extract(body,'$.status') FROM study_batches WHERE uid=?
        AND (json_extract(body,'$.status')='processing' OR (json_extract(body,'$.status')='queued'
            AND COALESCE(json_extract(body,'$._job.due'),0)<=?))
        ORDER BY CASE json_extract(body,'$.status') WHEN 'processing' THEN 0 ELSE 1 END,
                 MAX(COALESCE(json_extract(body,'$._job.queuedAt'),json_extract(body,'$.created')),
                     COALESCE(json_extract(body,'$._job.due'),0)),rowid""",(uid,now()))
    return {bid:i for i,(bid,status) in enumerate(rows,1) if status=="queued"}


def get(uid, bid):
    with accounts.database() as db:
        batch = _require_batch(db,uid,bid)
        result = _public(batch,_positions(db,uid) if batch["status"]=="queued" else None)
        ids = [item["recordId"] for item in result["items"] if item.get("recordId")]
        if ids:
            removed = {row[0] for row in db.execute(
                "SELECT id FROM removed_records WHERE uid=? AND id IN (SELECT value FROM json_each(?))",
                (uid,json.dumps(ids)))}
            for item in result["items"]:
                if item.get("recordId") in removed:
                    item["recordRemoved"] = True
        return result


def history(uid):
    with accounts.database() as db:
        positions = _positions(db,uid)
        rows = db.execute("SELECT body FROM study_batches WHERE uid=? ORDER BY json_extract(body,'$.created') DESC,id", (uid,))
        return [_summary(json.loads(body),positions) for (body,) in rows]


def create(uid, bid, body):
    kind, title = body.get("kind"), body.get("title", "")
    require(set(body) <= {"title","kind","pages"} and valid_id(bid) and kind in ("exam", "homework") and isinstance(title,str) and len(title) <= 160,
            400, "考卷或作业信息无效。")
    pages = _pages(body.get("pages"))
    initial = {"kind":kind, "title":title.strip(), "pages":pages}
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        batch = _find(db, uid, bid)
        if batch:
            require(batch["_initial"] == initial, 409, "这次提交的内容已改变。")
        else:
            _check_capacity(db, uid)
            label = "考卷" if kind == "exam" else "作业"
            d = datetime.now()
            batch = {"id":bid, "kind":kind, "title":initial["title"] or f"{d.month}月{d.day}日{label}",
                     "created":now(), "pages":pages, "status":"queued", "pagesCompleted":0, "items":[],
                     "_initial":initial, "_receipts":{}, "_job":_new_job("review")}
            _save(db, uid, batch)
            _link_photos(db, uid, bid, [p["pictureId"] for p in pages])
        return _public(batch,_positions(db,uid) if batch["status"]=="queued" else None)


def _withdraw(db, uid, item):
    rid = item.pop("recordId", None)
    if rid:
        # Existing trash triggers preserve the original answer, practice history and pictures.
        db.execute("INSERT OR IGNORE INTO removed_records(uid,id) VALUES(?,?)", (uid,rid))
        db.execute("DELETE FROM records WHERE uid=? AND id=?", (uid,rid))


def _restart_task(task):
    # A new request gets a fresh retry budget, but must not replay a rejected review format.
    if task.get("outputRevision"):
        task.setdefault("validation","envelope")
    task.update(attempts=0, due=0, outputRevision=0, forbiddenRetried=False)
    task.pop("token", None)


def change(uid, bid, action):
    rid, name = action.get("requestId"), action.get("action")
    require(valid_id(rid) and name in ("retry","append","dismiss",*SINGLE_ACTIONS), 400, "批改操作无效。")
    allowed = {"retry":set(), "append":{"pages"}, "dismiss":{"itemId"},
               **dict.fromkeys(SINGLE_ACTIONS,{"itemId","text","pictureId"})}
    require(set(action) <= {"action","requestId"} | allowed[name], 400, "批改操作字段无效。")
    if "text" in action:
        require(isinstance(action["text"],str) and len(action["text"])<=4000,400,"说明文字最多 4000 字。")
    if "pictureId" in action:
        require(valid_id(action["pictureId"]),400,"附图编号无效。")
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        batch = _require_batch(db, uid, bid)
        receipt = batch["_receipts"].get(rid)
        if receipt is not None:
            require(receipt == action, 409, "这次操作的内容已改变。")
            return _public(batch,_positions(db,uid) if batch["status"]=="queued" else None)
        item = next((i for i in batch["items"] if i["id"] == action.get("itemId")), None)
        job = batch.get("_job") or {}
        def same_evidence(previous):
            return (previous and action.get("text","").strip()==(previous.get("text") or "").strip()
                    and action.get("pictureId")==previous.get("pictureId"))
        last = None
        if item and name=="correct" and item.get("corrections"):
            last = item["corrections"][-1]
        elif item and name=="recheck" and item.get("rechecks"):
            last = item["rechecks"][-1]
        elif item and name=="confirm" and item.get("confirmed"):
            last = next((r for r in reversed(batch["_receipts"].values())
                         if r.get("action")=="confirm" and r.get("itemId")==item["id"]),None)
        if ((name=="retry" and (batch["status"]!="failed" or batch.get("issue")=="access_hold")) or
                (name=="confirm" and item and item["status"]!="uncertain") or
                (name=="correct" and item and item["status"]!="wrong") or
                (name=="dismiss" and item and item["status"]=="dismissed") or (not job and same_evidence(last))):
            return _public(batch,_positions(db,uid) if batch["status"]=="queued" else None) | {"actionState":"already_updated"}
        if (name in SINGLE_ACTIONS and job.get("action")==name and job.get("itemId")==action.get("itemId")
                and same_evidence(job)):
            return _public(batch,_positions(db,uid) if batch["status"]=="queued" else None)
        require(batch["status"] in ("ready", "failed"), 429, "这份材料正在核对，已保留提交，稍后自动继续。")
        require(batch.get("issue")!="access_hold",409,"本次作答已保存，等待服务恢复。")
        if name != "dismiss":
            _check_capacity(db, uid)
        if name == "retry":
            require(batch["status"] == "failed", 409, "这次批改已经完成。")
            _restart_task(job)
            job.update(queuedAt=now(), requestId=rid)
            job.pop("stoppedAt", None)
            job.pop("recoveryId", None)
            for group in job.get("groups", []):
                if group["stage"] == "failed":
                    _restart_task(group)
                    group["stage"] = "waiting"
                    group.pop("failure",None)
                    group.pop("failureKind",None)
            if job.get("groups"):
                _sync_groups(batch)
        elif name == "append":
            pages = _pages(batch["pages"] + _pages(action.get("pages")))
            _link_photos(db, uid, bid, [p["pictureId"] for p in action["pages"]])
            counts = [0] * len(pages)
            for row in batch["items"]:
                counts[row["page"]-1] += 1
            batch.update(pages=pages, pagesCompleted=0, _job=_new_job("review", requestId=rid, pageCounts=counts,
                                                                     previousPageCount=len(batch["pages"])))
            batch.pop("reviewTiming",None)
        else:
            require(batch["status"] == "ready", 409, "请先完成这份材料的批改。")
            require(item is not None, 404, "找不到这道题。")
            if name == "dismiss":
                require(item["status"] != "dismissed", 409, "这条反馈已经撤销。")
                _withdraw(db, uid, item)
                item.update(status="dismissed")
            else:
                require((name == "correct" and item["status"] == "wrong") or
                        (name == "recheck" and item["status"] in MODEL_STATES) or
                        (name == "confirm" and item["status"] == "uncertain"), 409, "这道题的状态已改变。")
                text, pid = action.get("text", ""), action.get("pictureId")
                require(isinstance(text,str) and len(text) <= 4000 and (pid is None or valid_id(pid))
                        and (name == "recheck" or text.strip() or pid), 400, "请补充文字说明或一张清晰的照片。")
                if pid:
                    _link_photos(db, uid, bid, [pid])
                batch["_job"] = _new_job(name, requestId=rid, itemId=item["id"], text=text.strip(), pictureId=pid)
        if name != "dismiss":
            batch.update(status="queued", error="")
            batch.pop("issue",None)
        batch["_receipts"][rid] = action
        _save(db, uid, batch)
        return _public(batch,_positions(db,uid) if batch["status"]=="queued" else None)


def _item_key(item):
    return (item["page"], unicodedata.normalize("NFKC",item["number"].strip()))


def _parallel_groups(count, *, homework=False, counts=()):
    pages = list(range(1, count + 1))
    weights = {page:1+(counts[page-1] if page<=len(counts) else 0) for page in pages}
    if homework and count <= 4:
        targets = [pages]
    else:
        targets = [[], []]
        loads = [0, 0]
        for page in sorted(pages, key=lambda p: -weights[p]):
            lane = 0 if loads[0] <= loads[1] else 1
            targets[lane].append(page)
            loads[lane] += weights[page]
    groups = []
    for lane in targets:
        if lane:
            owned = sorted(lane)
            groups.append(dict(start=owned[0],end=owned[-1],pages=pages,targetStartPages=owned,
                               weight=sum(weights[p] for p in owned),stage="waiting",attempts=0,due=0,reviewedCount=0))
    return groups


def _number_gap(numbers):
    series = {}
    for value in numbers:
        label = unicodedata.normalize("NFKC", value.strip())
        label = re.sub(r"^([0-9]{1,3})[.、]?\s*\(\s*([0-9]{1,3})\s*\)$", r"\1(\2)", label)
        match = re.fullmatch(r"(?:([0-9]{1,3})|([0-9]{0,3})\(([0-9]{1,3})\))",label)
        if match:
            number,prefix,part = match.groups()
            series.setdefault("#" if number else prefix,set()).add(int(number or part))
            if prefix:
                series.setdefault("#",set()).add(int(prefix))
    return any(max(ns)-min(ns)+1>len(ns) for ns in series.values())


def _page_check_failure(checks, owned_pages, seen, completed=None):
    if not isinstance(checks, list) or len(checks) != len(owned_pages):
        return "page_list"
    checked_pages, listed_items = set(), set()
    for entry in checks:
        if not isinstance(entry, dict):
            return "page_list"
        page, numbers = entry.get("page"), entry.get("numbers")
        if (type(page) is not int or page not in owned_pages or page in checked_pages
                or not isinstance(numbers, list) or len(numbers) > MAX_ITEMS):
            return "page_list"
        checked_pages.add(page)
        for number in numbers:
            if not isinstance(number, str) or not number.strip() or len(number) > 160:
                return "page_list"
            key = _item_key({"page": page, "number": number})
            if key in listed_items:
                return "duplicate_number"
            listed_items.add(key)
        sequence = [*numbers,completed["number"]] if completed and completed["page"] == page else numbers
        if entry.get("complete") is False:
            return "page_incomplete"
        if _number_gap(sequence) and entry.get("jumpVerified") is not True:
            return "number_gap"
    return None if seen == listed_items else "number_mismatch"


def _checks_match(checks, owned_pages, seen, completed=None):
    return _page_check_failure(checks, owned_pages, seen, completed) is None


def _page_index(plan, count, seed):
    """Only use a complete, internally consistent page inventory to narrow evidence."""
    if not isinstance(plan,list) or len(plan) != count:
        return {}
    index = {}
    total = 0
    for sheet in plan:
        if not isinstance(sheet,dict):
            return {}
        p,numbers,context = (sheet.get(k) for k in ("page","numbers","contextPages"))
        if type(p) is not int or not 1 <= p <= count or p in index or not isinstance(numbers,list):
            return {}
        if not all(isinstance(n,str) and n.strip() and len(n) <= 160 for n in numbers):
            return {}
        keys = list(dict.fromkeys(_item_key({"page":p,"number":n}) for n in numbers))
        if (len(keys) != len(numbers) or not isinstance(context,list) or len(context)>count
                or (context and p not in context) or not all(
                type(page) is int and 1 <= page <= count for page in context)
                or len(set(context))!=len(context)):
            return {}
        total += len(keys)
        if total > MAX_ITEMS:
            return {}
        index[p] = (keys, set(context) | {p} if context else set())
    if seed and (_item_key(seed) not in index[seed["page"]][0] or
            index[seed["page"]][1] and not set(_evidence_pages(seed,count)) <= index[seed["page"]][1]):
        return {}
    return index


def _matching_page_index(uid,batch):
    """Use only exact, ordered JPEG matches. SQLite keeps the prior photos off the heap."""
    ids = [page["pictureId"] for page in batch["pages"]]
    with accounts.database() as db:
        match = db.execute("""WITH recent AS (
            SELECT body FROM study_batches WHERE uid=? ORDER BY rowid DESC LIMIT 5
        )
        SELECT json_extract(body,'$.items') FROM recent
        WHERE json_extract(body,'$.status')='ready' AND json_extract(body,'$.kind')=?
          AND json_array_length(body,'$.pages')=?
          AND NOT EXISTS (
            SELECT 1 FROM json_each(?) sheet
            LEFT JOIN pictures a ON a.uid=? AND a.id=sheet.value
            LEFT JOIN pictures b ON b.uid=a.uid AND b.id=json_extract(body,'$.pages['||sheet.key||'].pictureId')
            WHERE a.id IS NULL OR b.id IS NULL OR (a.id!=b.id AND (length(a.jpeg)!=length(b.jpeg) OR a.jpeg!=b.jpeg))
          ) LIMIT 1""",(uid,batch["kind"],len(ids),json.dumps(ids),uid)).fetchone()
    if not match:
        return {}
    sheets = [{"page":p,"numbers":[],"contextPages":[]} for p in range(1,len(ids)+1)]
    for item in json.loads(match[0] or "[]"):
        p = item.get("page")
        if (type(p) is not int or not 1<=p<=len(ids) or not item.get("studentAnswer") or
                not _valid_first(item) or item.get("confirmed") or item.get("rechecks")):
            return {}
        refs = item["sourcePages"] + [item.get("inkPage")]
        if p not in refs or not all(type(n) is int and 1<=n<=len(ids) for n in refs):
            return {}
        page = sheets[p-1]
        page["numbers"].append(item["number"])
        page["contextPages"] = sorted(set(page["contextPages"]+refs))
    return _page_index(sheets,len(ids),None) if all(s["contextPages"] for s in sheets) else {}


def _review_groups_v4(batch, index):
    count = len(batch["pages"])
    pages = list(range(1,count+1))
    job = batch["_job"]
    old_counts = job.get("pageCounts") or []
    # On append, newly supplied sheets can contain answers to any previously graded item.
    old_count = job.get("previousPageCount",0)
    extra = set(pages[old_count:]) if old_count else set()
    known = {p:[] for p in pages}
    for item in batch["items"]:
        known[item["page"]].append(item)
    weights,dependencies = {},{}
    for p in pages:
        if index:
            numbers,context = index[p]
            weights[p] = 1 + len(numbers)
            dependencies[p] = context or set(pages)
        elif p <= old_count and known[p]:
            dependencies[p] = extra.union(*(_evidence_pages(i,count) for i in known[p]))
            weights[p] = 1 + len(known[p])
        else:
            weights[p] = 1 + (old_counts[p-1] if p <= old_count and p <= len(old_counts) else 0)
            dependencies[p] = set(pages)
    targets = [[],[]]
    loads = [0,0]
    attached = [set(),set()]
    for p in sorted(pages,key=lambda page:-weights[page]):
        lane = min(range(2),key=lambda i:(loads[i],len(dependencies[p]-attached[i]),i))
        targets[lane].append(p)
        attached[lane].update(dependencies[p])
        loads[lane] += weights[p]
    # Match the Worker's bounded search. At most 2,047 distinct two-lane partitions.
    # Keep shared evidence on a single lane when it does not increase the peak load.
    if any(len(refs)<count for refs in dependencies.values()):
        best = max(loads), sum(map(len,attached))
        total = sum(loads)
        for mask in range(1,(1<<count)-1,2):
            left = [p for p in pages if mask & (1<<(p-1))]
            load = sum(weights[p] for p in left)
            peak = max(load,total-load)
            if peak>best[0]:
                continue
            right = [p for p in pages if p not in left]
            refs = [set().union(*(dependencies[p] for p in group)) for group in (left,right)]
            cost = peak,sum(map(len,refs))
            if cost < best:
                best = cost
                targets,attached,loads = [left,right],refs,[load,total-load]
    result = []
    for lane,owned in enumerate(targets):
        if owned:
            owned.sort()
            group = dict(start=owned[0],end=owned[-1],targetStartPages=owned,pages=sorted(attached[lane]),
                         weight=loads[lane],stage="waiting",attempts=0,due=0,reviewedCount=0)
            if index:
                group["expectedNumbers"] = {str(p):[n for _,n in index[p][0]] for p in owned}
            result.append(group)
    return result


class _InvalidReview(ValueError):
    """Only a fixed validation code can leave the parser, never the original model text."""


def _model_item(item, target_pages, image_count, page_count, *, review=False, allow_calculation=False):
    clean = {}
    question = item["question"]
    if not isinstance(question, str):
        raise _InvalidReview("item_fields")
    if len(question) <= 8000 and isinstance(item.get("number"),str):
        question = tutor.question_body(question, item["number"])
    if not question.strip() and review and item["status"]=="correct":
        clean.update(question="",transcriptionStatus="source_only")
    elif not question.strip() or len(question) > 8000:
        clean["question"] = "题面较长，请查看原图。" if question.strip() else "题面文字无法辨认，请查看原图。"
        clean["transcriptionStatus"] = "image_only"
    else:
        clean["question"] = question
    status = item["status"]
    for key, limit in (("studentAnswer",8000), ("feedback",8000), ("number",80)):
        value = item[key]
        optional = key == "studentAnswer" or (key == "feedback" and allow_calculation and status=="calculate")
        if not isinstance(value,str) or len(value) > limit or (not optional and not value.strip()):
            raise _InvalidReview("item_fields")
        clean[key] = value.strip()
    clean["status"] = status
    if review and (status != "calculate" or allow_calculation):
        clean = verify_arithmetic(clean)
    if clean["status"] == "calculate":
        raise _InvalidReview("calculation")
    page = item["page"]
    if type(page) != int or page not in target_pages or clean["status"] not in MODEL_STATES:
        raise _InvalidReview("item_fields")
    if "sourcePages" in item:
        source = item["sourcePages"]
        if (not isinstance(source, list) or not all(type(p) is int and 1 <= p <= page_count for p in source)
                or page not in source):
            raise _InvalidReview("source_pages")
        clean["sourcePages"] = sorted(set(source))
    ink = item.get("inkPage",page)
    if type(ink) != int or not 1 <= ink <= image_count:
        raise _InvalidReview("item_fields")
    clean.update(page=page,inkPage=ink)
    box = item.get("box")
    if (isinstance(box,list) and len(box)==4 and all(type(v) in (float,int) and math.isfinite(v)
            and 0 <= v <= 1 for v in box) and box[2] > 0 and box[3] > 0 and
            box[0]+box[2] <= 1.001 and box[1]+box[3] <= 1.001):
        clean["box"] = box
    return clean


class BatchCounter:
    """Checkpoint validated, bounded progress metadata from complete objects."""
    opening = re.compile(r'^\s*\{\s*(?:"title"\s*:\s*"(?:[^"\\\x00-\x1f]|\\.)*"\s*,\s*)?"items"\s*:\s*\[')

    def __init__(self, target_pages, image_count, publish, *, allow_calculation=False, preview_pages=None,
                 first_complete=None, allow_item=None):
        self.target_pages = target_pages
        self.image_count = image_count
        self.publish = publish
        self.allow_calculation = allow_calculation
        self.prefix = ""
        self.done = self.quoted = self.escaped = self.need_comma = False
        self.depth = self.size = 0
        self.parts = []
        self.seen = set()
        self.preview_pages = preview_pages
        self.rows = {}
        self.first_complete = first_complete
        self.allow_item = allow_item

    def feed(self, text):
        if self.done:
            return
        if self.prefix is not None:
            self.prefix += text
            start = self.opening.match(self.prefix)
            if not start:
                self.done = len(self.prefix) > 8192
                return
            text = self.prefix[start.end():]
            self.prefix = None
        mark = 0
        before = len(self.seen), len(self.rows)
        for pos,ch in enumerate(text):
            if not self.depth:
                if ch.isspace():
                    continue
                if ch == "]":
                    self.done = True
                    break
                if self.need_comma and ch == ",":
                    self.need_comma = False
                    continue
                if self.need_comma or ch != "{":
                    self.done = True
                    break
                mark = pos
                self.depth = 1
            elif self.quoted:
                if self.escaped:
                    self.escaped = False
                elif ch == "\\":
                    self.escaped = True
                elif ch == '"':
                    self.quoted = False
            elif ch == '"':
                self.quoted = True
            elif ch in "{[":
                self.depth += 1
            elif ch in "}]":
                self.depth -= 1
                if not self.depth:
                    self.parts.append(text[mark:pos+1])
                    if self.size + pos + 1 - mark > MAX_BYTES:
                        self.done = True
                        break
                    try:
                        item = _model_item(json.loads("".join(self.parts)), self.target_pages, self.image_count,
                                           self.image_count,review=True,allow_calculation=self.allow_calculation)
                        if self.allow_item and not self.allow_item(item):
                            raise ValueError()
                    except (KeyError,TypeError,ValueError,RecursionError):
                        pass
                    else:
                        key = _item_key(item)
                        if self.first_complete and _valid_first(item):
                            self.first_complete(item)
                            self.first_complete = None
                        sources = [item["inkPage"], *item.get("sourcePages",[item["page"]])]
                        if (self.preview_pages is not None and len(self.rows) < MAX_ITEMS
                                and all(page in self.preview_pages for page in sources)):
                            self.rows.setdefault(key, {**_progress_item(item), "provisional":True})
                        if item["status"] != "uncertain" and len(self.seen) < MAX_ITEMS:
                            self.seen.add(key)
                    self.need_comma = True
                    self.size = 0
                    self.parts.clear()
        if self.depth:
            self.size += len(text) - mark
            if self.size <= MAX_BYTES:
                self.parts.append(text[mark:])
            else:
                self.done = True
                self.parts.clear()
        if (len(self.seen), len(self.rows)) != before:
            self.publish(len(self.seen), list(self.rows.values()) if self.preview_pages is not None else None)


def _progress_item(item):
    return {key:item[key] for key in ("page","number","status")}


def _valid_first(item):
    return (item["status"] in ("wrong","correct") and _clear_answer(item) and item.get("sourcePages")
            and item.get("transcriptionStatus")!="image_only")


def _clear_answer(item):
    answer = item["studentAnswer"].strip()
    return bool(answer) and not re.fullmatch(r"(未作答|空白|未见作答|无作答|无答案|看不清|无法辨认|【待核对】)[。.!！]?",answer)


def _replace_preview(job,pages,rows):
    seed = job.get("firstItem")
    seed_key = _item_key(seed) if seed else None
    merged = {_item_key(r):r for r in rows if _item_key(r) != seed_key}
    for r in job.get("verifiedItems",[]):
        if r["page"] not in pages or _item_key(r) == seed_key:
            merged[_item_key(r)] = r
    job["verifiedItems"] = sorted(merged.values(),key=lambda r:r["page"])[:MAX_ITEMS]
    job["reviewedCount"] = _decided(job["verifiedItems"])


def _withdraw_preview(batch,group=None):
    job = batch["_job"]
    if batch["kind"]!="homework" or "verifiedItems" not in job:
        return
    rows = job["verifiedItems"]
    job["readCount"] = max(job.get("readCount",0),job.get("reviewedCount",0))
    job["verifiedItems"] = [r for r in rows if not r.get("provisional") or
                            (group and r["page"] not in group["targetStartPages"])]
    job["reviewedCount"] = _decided(job["verifiedItems"])
    if group is not None:
        group["reviewedCount"] = 0


def _count(uid, bid, token, count, rows=None, *, index=None, lease=None):
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        batch = _require_batch(db,uid,bid)
        job = batch.get("_job",{})
        if batch["status"]!="processing" or job.get("token")!=token:
            return
        if index is None:
            pages = range(job.get("cursor",0)+1, job.get("cursor",0)+CHUNK+1)
            job["reviewedCount"] = min(MAX_ITEMS,max(job.get("reviewedCount",0),count))
        else:
            group = job["groups"][index]
            if group.get("token")!=lease:
                return
            pages = group["targetStartPages"]
            group["reviewedCount"] = count
            _sync_groups(batch)
        if rows is not None and batch["kind"]=="homework":
            _replace_preview(job,pages,rows)
        if job["reviewedCount"] and not job.get("firstReviewedAt"):
            job["firstReviewedAt"] = now()
        _save(db,uid,batch)


def _evidence_pages(item,count):
    sources,ink = item.get("sourcePages"),item.get("inkPage")
    if (not isinstance(sources,list) or item["page"] not in sources or
            not all(type(p) is int and 1<=p<=count for p in [*sources,ink])):
        return list(range(1,count+1))
    return sorted({*sources,ink})


def _supplemental_evidence(item, job):
    # Retain the latest photo bearing on the original answer, never a correction.
    evidence = {}
    if job["action"] == "recheck":
        if item.get("confirmationPictureId"):
            evidence[item["confirmationPictureId"]] = "confirmation"
        prior = next((r["pictureId"] for r in reversed(item.get("rechecks",[])) if r.get("pictureId")),None)
        if prior:
            evidence[prior] = "priorRecheck"
    if job.get("pictureId"):
        evidence[job["pictureId"]] = "current"
    return evidence


def _model_items(batch, photos, on_item=None, group=None, page_numbers=None, *, first_item=False, first_complete=None):
    job = batch["_job"]
    task = group or job
    repair = task.get("outputRevision") or task.get("validation")
    start = job.get("cursor", 0) + 1
    end = min(start + CHUNK - 1, len(batch["pages"]))
    material = {"action":job["action"], "kind":batch["kind"], "pageCount":len(batch["pages"]),
                "allowExactCalculation":job["action"] == "review" and not repair,
                "targetPages":list(range(start,end + 1))}
    if job["action"] == "review":
        extra = "附图按真实页序排列。只返回题干起始于 targetPages 的题目，参考整份材料和其他页的学生作答。page 填题干起始页，inkPage 填学生作答或老师批注页，box 属于 inkPage。"
        if first_item:
            pages = list(range(1,len(photos)+1))
            material.update(reviewPhase="firstItem",targetPages=pages,targetStartPages=pages,pageNumbers=pages)
            extra = PAGE_REVIEW["firstItemInstructions"]
        elif group or (job.get("planVersion",0)>=5 and len(batch["pages"])==1):
            owned = group["targetStartPages"] if group else [1]
            material.update(targetPages=owned,targetStartPages=owned,pageNumbers=group["pages"] if group else [1])
            extra = PAGE_REVIEW["instructions"]+"\n"+PAGE_REVIEW["auditInstructions"]
        known = [{"number": i["number"], "page": i["page"]} for i in batch["items"]
                 if i["page"] in material["targetPages"]]
        seed = job.get("firstItem")
        if group and seed and seed["page"] in material["targetPages"]:
            material["completedItem"] = seed
            known = [i for i in known if _item_key(i) != _item_key(seed)]
            extra += " completedItem 已核对，items 和 pageChecks 都只列其余题。发现清单以外的小问也要补齐。"
        if group and group.get("expectedNumbers"):
            material["expectedNumbers"] = group["expectedNumbers"]
        if known:
            material["knownItems"] = known
            extra += " 重读原来已识别的小问时，沿用 knownItems 中对应的原题号和题干起始页。新增的小问独立列出。"
        if repair:
            material["previousCheck"] = VALIDATION_LABELS.get(task.get("validation"),"上次结果未通过核对")
            if task.get("outputRevision",0) >= 2:
                material["finalAudit"] = "重新从原图按页建立题号清单，再与逐题结果逐一比对。"
            extra += "\n" + PAGE_REVIEW["retryInstructions"]
    else:
        item = next(i for i in batch["items"] if i["id"] == job["itemId"])
        evidence = _supplemental_evidence(item,job)
        material.update(targetPages=[item["page"]], item={k:item[k] for k in
                        ("number","question","page","inkPage","feedback","studentAnswer")}, studentNote=job.get("text",""),
                        appendedPhoto=bool(evidence),pageNumbers=page_numbers)
        material["item"]["sourcePages"] = item.get("sourcePages", [item["page"]])
        extra = ("只判断指定的一道题并返回这一项。最后附加图片（如有）是学生补充的证据。"
                 "pageNumbers 按附图顺序给出原卷绝对页码。page 和 number 原样返回。证据来自补图时，inkPage 填 pageCount+1。"
                 "correct 时，status 表示订正后的答案；confirm 时，status 表示根据补充证据对原答案的判断。")
    contract = json.loads(POLICY.read_text())
    if job["action"] == "recheck":
        material["item"].pop("feedback")
        material["supplementalPages"] = [{"page":len(batch["pages"])+n,"role":role}
                                         for n,role in enumerate(evidence.values(),1)]
        extra = ("只复核指定题，page 和 number 原样返回。pageNumbers 为附图绝对页号。supplementalPages 中 "
                 "confirmation 是原手写确认图，priorRecheck 是上次复核补图，current 是本次补图。"
                 "inkPage 按实际作答所在图的页号填写，sourcePages 只填原卷页码。\n" + contract["recheckInstructions"])
    image_count = len(batch["pages"]) + (0 if job["action"]=="review" else len(evidence))
    target_pages = material["targetPages"]
    schema = contract["schema"]
    if first_item:
        schema["properties"]["pagePlan"] = PAGE_REVIEW["firstItemSchema"]
        schema["required"].append("pagePlan")
    elif material.get("targetStartPages"):
        schema["properties"]["pageChecks"] = PAGE_REVIEW["schema"]
        schema["required"].append("pageChecks")
    allow_item = None
    if group and len(group["pages"])<len(batch["pages"]):
        expected_keys = {_item_key(i) for i in known}
        expected_keys.update((int(p),n) for p,ns in group.get("expectedNumbers",{}).items() for n in ns)
        attached_pages = set(group["pages"])
        def allow_item(item):
            return (_item_key(item) in expected_keys and item["status"]!="uncertain" and _clear_answer(item)
                    and item.get("transcriptionStatus")!="image_only" and item.get("sourcePages")
                    and set(_evidence_pages(item,len(batch["pages"]))) <= attached_pages)
    preview = BatchCounter(material["targetPages"],image_count,on_item,
                           allow_calculation=material["allowExactCalculation"],
                           first_complete=first_complete,allow_item=allow_item,
                           preview_pages=set(material.get("pageNumbers",range(1,image_count+1)))
                           if batch["kind"]=="homework" else None) if on_item else None
    raw = tutor.model_output(contract["instructions"] + "\n" + extra, material, photos,
                             schema, reasoning="xhigh", max_images=MAX_PAGES + (3 if job["action"]=="recheck" else 1),
                             on_delta=preview.feed if preview else None, stream_batch=bool(preview))
    try:
        result = json.loads(raw)
        title = result["title"]
        if not isinstance(title, str) or not isinstance(result["items"], list) or len(result["items"]) > MAX_ITEMS:
            raise ValueError()
        seen = set()
        items = []
        attached = set(group["pages"] if group else (page_numbers or range(1,image_count+1)))
        incomplete = {_item_key(i) for i in batch["items"] if i.get("transcriptionStatus")=="source_only"}
        for item in result["items"]:
            if not isinstance(item, dict):
                raise _InvalidReview("item_fields")
            clean = _model_item(item, target_pages, image_count, len(batch["pages"]),
                                review=job["action"]=="review",allow_calculation=material["allowExactCalculation"])
            if not {clean["inkPage"], *clean.get("sourcePages", [clean["page"]])} <= attached:
                raise _InvalidReview("evidence")
            identity = _item_key(clean)
            if (identity in incomplete and clean["status"] in ("wrong","uncertain") and
                    (clean.get("transcriptionStatus") or not clean.get("sourcePages"))):
                raise _InvalidReview("item_mismatch")
            if identity in seen:
                raise _InvalidReview("duplicate_number")
            seen.add(identity)
            items.append(clean)
        if first_item:
            if len(items)>1 or any(not _valid_first(i) for i in items):
                raise _InvalidReview("first_item")
            seed = items[0] if items else None
            return title.strip()[:160],items,_page_index(result.get("pagePlan"),len(photos),seed)
        if group and group.get("expectedNumbers"):
            expected = {_item_key({"page":int(p),"number":n}) for p,ns in group["expectedNumbers"].items() for n in ns}
            if seed:
                expected.discard(_item_key(seed))
            if not expected <= seen or (len(attached)<len(batch["pages"]) and seen != expected):
                error = tutor.TutorError(502,"页索引与复核结果不一致。",model_category="invalid_output")
                error.validation = "inventory"
                error.inventory_disagreement = True
                raise error
        if group and seed and _item_key(seed) in seen:
            raise _InvalidReview("duplicate_number")
        if allow_item and not all(map(allow_item,items)):
            raise _InvalidReview("evidence")
        if material.get("targetStartPages"):
            reason = _page_check_failure(result.get("pageChecks"),target_pages,seen,seed)
            if reason:
                raise _InvalidReview(reason)
            if any(_item_key(item) not in seen for item in known):
                raise _InvalidReview("inventory")
        if job["action"] != "review" and (len(items) != 1 or
                unicodedata.normalize("NFKC",items[0]["number"]) != unicodedata.normalize("NFKC",material["item"]["number"])):
            raise _InvalidReview("item_mismatch")
        return title.strip()[:160], items
    except (KeyError,ValueError,TypeError,RecursionError) as exc:
        error = tutor.TutorError(502, "批改结果不完整，已保留原图。", model_category="invalid_output")
        error.validation = str(exc) if isinstance(exc,_InvalidReview) else "envelope"
        raise error from None


def _notebook(db, uid, batch, item):
    excluded = item["status"] != "wrong"
    if excluded and not item.get("recordId"):
        return
    rid = item.get("recordId") or new_id()
    row = db.execute("SELECT body FROM records WHERE uid=? AND id=?", (uid,rid)).fetchone()
    current = ({"currentStatus":item["status"],"currentAnswer":item["studentAnswer"],"currentFeedback":item["feedback"]}
               if item.get("rechecks") else {})
    if excluded or (item.get("recordId") and not row):
        # A student-initiated deletion survives rechecks. Update its archived metadata only.
        table = "records" if row else "trashed_records"
        patch = json.dumps({"batchSource":{**current,"excluded":True if excluded else None}},ensure_ascii=False)
        db.execute(f"UPDATE {table} SET body=json_patch(body,?) WHERE uid=? AND id=? AND json_extract(body,'$.batchSource.itemId')=?",
                   (patch,uid,rid,item["id"]))
        if excluded:
            db.execute("DELETE FROM classification_jobs WHERE uid=? AND rid=?",(uid,rid))
        return
    item["recordId"] = rid
    student = item["studentAnswer"]
    answer = tutor.public_reply(("你的作答：" + student + "\n\n" if student else "") + item["feedback"])
    page = item["page"]
    pages = batch["pages"]
    # The first attachment opens the original question, even if its evidence is on a separate answer sheet.
    source_photos = [pages[n-1]["pictureId"] for n in [page, *item.get("sourcePages", [])]]
    source = {"id":batch["id"], "itemId":item["id"], "kind":batch["kind"], "title":batch["title"],
              "number":item["number"], "page":page, "pictureId":source_photos[0], **current}
    if batch.get("_paperHeading"):
        source["paperHeading"] = batch["_paperHeading"]
    for key in ("sourcePages","transcriptionStatus"):
        if key in item:
            source[key] = item[key]
    if "corrected" in item:
        source["corrected"] = item["corrected"]
    evidence = [pages[item.get("inkPage",page)-1]["pictureId"]]
    if item.get("confirmationPictureId"):
        evidence.append(item["confirmationPictureId"])
    if item.get("rechecks") and item["rechecks"][-1].get("pictureId"):
        evidence.append(item["rechecks"][-1]["pictureId"])
    if row:
        record = json.loads(row[0])
        record["batchSource"] = {**source, **record.get("batchSource",{}), **current}
        record["batchSource"].pop("excluded",None)
        record["imageIds"] = list(dict.fromkeys(source_photos + accounts.record_picture_ids(record) + evidence))[:8]
        root = next(e for e in record["events"] if e["mode"] == "solve")
        if not item.get("rechecks"):
            root["reply"] = answer
        db.execute("UPDATE records SET body=? WHERE uid=? AND id=?",
                   (json.dumps(record, ensure_ascii=False),uid,rid))
    else:
        stamp = now()
        record = {"id":rid, "question":item["question"], "created":stamp, "known":False,
                  "imageIds":list(dict.fromkeys(source_photos + evidence))[:8], "batchSource":source,
                  "events":[{"id":rid,"mode":"solve","created":stamp,"reply":answer}]}
        db.execute("INSERT INTO records(uid,id,body) VALUES(?,?,?)", (uid,rid,json.dumps(record,ensure_ascii=False)))
        db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''", (uid,rid))
    if not record.get("classification"):
        db.execute("INSERT OR IGNORE INTO classification_jobs(uid,rid,due) VALUES(?,?,0)",(uid,rid))
    db.executemany("INSERT OR IGNORE INTO record_pictures(uid,rid,pid) VALUES(?,?,?)",
                   [(uid,rid,pid) for pid in record["imageIds"]])


def _update_verdict(item, result):
    # A later model pass can paraphrase the question or return a different selection of source pages.
    if item.get("transcriptionStatus")=="source_only" and not result.get("transcriptionStatus") and result.get("sourcePages"):
        item.update(question=result["question"],sourcePages=result["sourcePages"])
        item.pop("transcriptionStatus",None)
    for key in ("studentAnswer","feedback","status","inkPage"):
        item[key] = result[key]
    if "box" in result:
        item["box"] = result["box"]
    else:
        item.pop("box",None)


def _recheck(item, result, job):
    previous = {k:item[k] for k in ("status","studentAnswer","feedback","inkPage","box") if k in item}
    entry = {"created":now(),"text":job.get("text",""),"pictureId":job.get("pictureId"),
             "previous":previous, "status":result["status"], "studentAnswer":result["studentAnswer"],
             "feedback":result["feedback"]}
    item.setdefault("rechecks",[]).append(entry)
    # Inconclusive evidence alone must not undo an earlier definite verdict.
    if result["status"]=="uncertain" and item["status"]!="uncertain":
        return
    if not result.get("box") and item.get("box"):
        result.update(inkPage=item.get("inkPage",item["page"]),box=item["box"])
    _update_verdict(item, result)


def _stage_review(batch, results):
    existing = {_item_key(i):i for i in batch["items"]}
    items = []
    for result in results:
        old = existing.pop(_item_key(result), None)
        if old is None:
            items.append({**result, "id":new_id()})
        else:
            if not (old.get("confirmed") or old.get("status") == "dismissed" or old.get("corrections") or old.get("rechecks")):
                _update_verdict(old, result)
            items.append(old)
    # A reread can miss a previously identified question. Keep its feedback and history.
    items.extend(existing.values())
    require(len(items) <= MAX_ITEMS, 413, "单份题目超过 96 道，请分成两份上传。")
    batch["items"] = sorted(items, key=lambda i:i["page"])


def _publish_review(db, uid, batch):
    job = batch["_job"]
    if not batch["_initial"]["title"] and job.get("stagedTitle"):
        batch["title"] = batch["_paperHeading"] = job["stagedTitle"]
    for item in batch["items"]:
        _notebook(db, uid, batch, item)
    batch["reviewTiming"] = {**_review_timing(job), "completedAt":now()}
    timing = batch["reviewTiming"]
    timing.update(job.get("measurements",{}))
    if timing["firstReviewedAt"] is not None:
        timing["firstItemMs"] = max(0,timing["firstReviewedAt"]-timing["startedAt"])
    batch.pop("_job")
    batch["status"] = "ready"


def _finish_group(db, uid, batch, title, results):
    job = batch["_job"]
    cursor = job.get("cursor",0)
    count = _committed_count(batch) + _decided(results)
    _stage_review(batch, results)
    if batch["kind"] == "homework":
        _replace_preview(job,range(cursor+1,cursor+CHUNK+1),[_progress_item(i) for i in results])
    stamp = now()
    if cursor == 0 and title:
        job["stagedTitle"] = title
    job["reviewedCount"] = max(job.get("reviewedCount",0),count)
    if count and not job.get("firstReviewedAt"):
        job["firstReviewedAt"] = stamp
    end = min(cursor + CHUNK,len(batch["pages"]))
    batch["pagesCompleted"] = end
    if end < len(batch["pages"]):
        job.update(committedCount=count,cursor=end,attempts=0,due=0,outputRevision=0)
        job.pop("validation",None)
        job.pop("token",None)
        batch["status"] = "queued"
        return
    _publish_review(db,uid,batch)


def _complete(uid, bid, token, title, results):
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        batch = _require_batch(db, uid, bid)
        job = batch.get("_job", {})
        if batch["status"] != "processing" or job.get("token") != token:
            return
        if job["action"] == "review":
            _finish_group(db, uid, batch, title, results)
        else:
            item = next(i for i in batch["items"] if i["id"] == job["itemId"])
            result = results[0]
            if job["action"] == "correct":
                entry = {"created":now(),"feedback":result["feedback"],"corrected":result["status"] == "correct",
                         "text":job.get("text",""),"pictureId":job.get("pictureId")}
                item.setdefault("corrections", []).append(entry)
                item.update(corrected=entry["corrected"], correctionFeedback=entry["feedback"])
                if item.get("recordId"):
                    for table in ("records","trashed_records"):
                        db.execute(f"UPDATE {table} SET body=json_set(body,'$.batchSource.corrected',json(?)) "
                                   "WHERE uid=? AND id=? AND json_extract(body,'$.batchSource.itemId')=?",
                                   (json.dumps(entry["corrected"]), uid, item["recordId"], item["id"]))
            else:
                if result["inkPage"] > len(batch["pages"]):
                    result["inkPage"] = item.get("inkPage",item["page"])
                    if item.get("box"):
                        result["box"] = item["box"]
                    else:
                        result.pop("box",None)
                if job["action"] == "recheck":
                    _recheck(item,result,job)
                else:
                    if job.get("pictureId"):
                        item["confirmationPictureId"] = job["pictureId"]
                    _update_verdict(item, result)
                    item["confirmed"] = True
                _notebook(db, uid, batch, item)
            batch["status"] = "ready"
            batch.pop("_job")
        _save(db, uid, batch)
    accounts.intent_ready.set()


def _failure_kind(exc):
    if isinstance(exc, (ConnectionError, TimeoutError)):
        return "transient"
    if not isinstance(exc, tutor.TutorError):
        return "internal"
    if exc.model_category:
        return exc.model_category
    if exc.retry_after is not None or exc.status in (408,425,429,500,502,504):
        return "transient"
    if exc.status in (401,403,503):
        return "access"
    if exc.status in (400,404,409,413,415,422):
        return "input"
    return "internal"


def _retry_delay(task, exc):
    attempts = max(1,task.get("attempts",0))
    kind = _failure_kind(exc)
    if kind=="region_restricted":
        return None,kind
    retryable = kind in ("transient","rate_limit","rate_or_quota")
    if (getattr(exc,"provider_status",None) == 403 and
            getattr(exc,"retry_after",None) is not None
            and not task.get("forbiddenRetried")):
        task["forbiddenRetried"] = True
        retryable = True
    if kind == "invalid_output":
        task["outputRevision"] = task.get("outputRevision",0) + 1
        code = getattr(exc,"validation",None)
        task["validation"] = code if code in VALIDATION_LABELS else "envelope"
        retryable = task["outputRevision"] < 3
    wait = max(getattr(exc,"provider_wait",0),getattr(exc,"retry_after",0) or 0)
    single = task.get("action") in SINGLE_ACTIONS
    delays = SINGLE_ACTION_DELAYS if single else RETRY_DELAYS
    max_wait = 86_400 if single else 3600
    if retryable and attempts <= len(delays) and wait <= max_wait:
        return int(1000 * max(wait,delays[attempts-1])),kind
    return None,"long_wait" if retryable and wait > max_wait else kind


def _report_failure(batch, kind):
    issue = "temporary"
    if kind in ("not_configured","access","quota","request_rejected","region_restricted"):
        issue = "service"
    elif kind in ("input","refusal"):
        issue = "material"
    elif kind == "invalid_output" and _unpublished(batch):
        issue = "verification"
    error = ("整份材料未能通过核对，原图和已有结果已保留。" if issue == "verification"
             else FINAL_ERRORS.get(kind,FINAL_ERRORS["transient"]))
    batch.update(status="failed",error=error,issue=issue)
    batch["_job"]["stoppedAt"] = now()


def _fail(uid, bid, token, exc):
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        batch = _require_batch(db, uid, bid)
        job = batch.get("_job", {})
        if job.get("token") != token or batch["status"] != "processing":
            return
        _withdraw_preview(batch)
        delay,kind = _retry_delay(job,exc)
        job.pop("token", None)
        if delay is not None:
            job["due"] = now() + delay
            batch.update(status="queued", error="")
        else:
            job["due"] = 0
            _report_failure(batch,kind)
            if kind=="region_restricted" and job["action"] in SINGLE_ACTIONS:
                job["accessHoldId"] = token
                batch.update(issue="access_hold",error="作答已保存，服务恢复后会继续核对。")
        _save(db, uid, batch)


def _claim():
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        stamp = now()
        row = db.execute("""WITH last_served AS (
                SELECT uid, MAX(COALESCE(json_extract(body,'$._dispatchedAt'),0)) AS stamp
                FROM study_batches GROUP BY uid)
            SELECT b.uid,b.id,b.body FROM study_batches b JOIN accounts a ON a.id=b.uid
            JOIN last_served s ON s.uid=b.uid
            WHERE a.enabled=1 AND json_extract(body,'$.status') IN ('queued','processing')
            ORDER BY MAX(?,COALESCE(json_extract(body,'$._job.due'),0)),s.stamp,
                     MAX(COALESCE(json_extract(body,'$._job.queuedAt'),json_extract(body,'$.created')),
                         COALESCE(json_extract(body,'$._job.due'),0)),b.rowid LIMIT 1""",
            (stamp,)).fetchone()
        if not row:
            return None, None
        uid,bid,encoded = row
        batch = json.loads(encoded)
        job = batch["_job"]
        wait = (job.get("due",0) - now()) / 1000
        if wait > 0:
            return None, wait
        attempts = job.get("attempts",0)
        if batch["status"] == "processing":
            attempts = max(1, attempts)
        limit = SINGLE_ACTION_DELAYS if job["action"] in SINGLE_ACTIONS else RETRY_DELAYS
        if attempts > len(limit):
            job.pop("token", None)
            job["due"] = 0
            job["stoppedAt"] = now()
            batch.update(status="failed",error=FINAL_ERRORS["transient"],issue="temporary")
            _save(db,uid,batch)
            return None, 0
        if job["action"] == "review":
            job.setdefault("startedAt",now())
        _withdraw_preview(batch)
        if job["action"]=="review":
            job.setdefault("measurements",{}).setdefault("queueMs",max(0,stamp-job["startedAt"]))
        batch["_dispatchedAt"] = stamp
        job.update(attempts=attempts+1, token=new_id(), due=now() + 16 * 60_000)
        batch["status"] = "processing"
        _save(db,uid,batch)
        return (uid,bid,batch), None


def _active_group(batch, token, index, lease):
    job = batch.get("_job",{})
    return (batch["status"] == "processing" and job.get("token") == token and
            job["groups"][index].get("token") == lease)


def _sync_groups(batch):
    job = batch["_job"]
    groups = job["groups"]
    first = int(bool(job.get("firstItem")))
    job["committedCount"] = first + sum(g["reviewedCount"] for g in groups if g["stage"] == "done")
    job["reviewedCount"] = min(MAX_ITEMS,max(job.get("reviewedCount",0),first+sum(g["reviewedCount"] for g in groups)))
    if job["reviewedCount"] and not job.get("firstReviewedAt"):
        job["firstReviewedAt"] = now()
    unfinished = [page for g in groups if g["stage"] != "done" for page in g["targetStartPages"]]
    page_count = len(batch["pages"])
    job["cursor"] = min(unfinished, default=page_count + 1) - 1
    batch["pagesCompleted"] = page_count - len(unfinished)
    pending = sorted((g for g in groups if g["stage"]!="done"),
                     key=lambda g:(("running","failed","waiting").index(g["stage"]),g.get("due",0),-g["weight"]))
    next_group = pending[0] if pending else None
    job["groupProgress"] = {"fromPage":next_group["start"],"toPage":next_group["end"],
                            "activeGroups":sum(g["stage"] == "running" for g in groups),
                            "retrying":next_group["stage"]!="failed" and next_group["attempts"]>(1 if next_group["stage"]=="running" else 0)
                            } if next_group else None


def _take_group(uid, bid, token):
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        batch = _require_batch(db,uid,bid)
        job = batch.get("_job",{})
        if job.get("token") != token or batch["status"] != "processing":
            return None
        groups = job["groups"]
        if any(g["stage"] == "failed" for g in groups):
            return None
        ready = [i for i,g in enumerate(groups) if g["stage"] == "waiting" and g.get("due",0)<=now()]
        if not ready:
            return None
        index = max(ready,key=lambda i:groups[i]["weight"])
        group = groups[index]
        if group["attempts"] >= len(RETRY_DELAYS)+1:
            group.update(stage="failed",failureKind="transient")
            _sync_groups(batch)
            _save(db,uid,batch)
            return None
        _withdraw_preview(batch, group)
        group.update(stage="running",attempts=group["attempts"]+1,token=new_id(),due=now()+16*60_000)
        _sync_groups(batch)
        _save(db,uid,batch)
        return index,group


def _run_group(uid,bid,batch,photos,index,group):
    job = batch["_job"]
    token,lease = job["token"],group["token"]
    def report(count,rows=None):
        try:
            _count(uid,bid,token,count,rows,index=index,lease=lease)
        except sqlite3.OperationalError:
            pass
    key = (uid,bid,job.get("requestId",bid),"review-group",index,group.get("outputRevision",0))
    event = tutor.MODEL_EVENT.set(key)
    try:
        images = [photos[p-1] for p in group["pages"]]
        title,results = _measured_model(uid,bid,batch,images,report,group)
    except Exception as exc:
        with accounts.database() as db:
            db.execute("BEGIN IMMEDIATE")
            current = _require_batch(db,uid,bid)
            if not _active_group(current,token,index,lease):
                return
            active = current["_job"]["groups"][index]
            delay,kind = _retry_delay(active,exc)
            active.pop("token",None)
            _withdraw_preview(current,active)
            if delay is None:
                active.update(stage="failed",failureKind=kind,due=0)
                failure = {"_job":{"action":"review"}}
                _report_failure(failure,kind)
                active["failure"] = {k:failure[k] for k in ("status","error","issue")}
            else:
                active.update(stage="waiting",due=now()+delay)
                if kind == "invalid_output":
                    if (len(active["pages"])==len(photos) and active.get("outputRevision",0)>=2
                            and getattr(exc,"inventory_disagreement",False)):
                        active.pop("expectedNumbers",None)
                    active["pages"] = list(range(1,len(photos)+1))
                    if len(current["_job"]["groups"]) == 1 and len(photos) > 1:
                        fallback = _parallel_groups(len(photos), counts=current["_job"].get("pageCounts",[]))
                        for lane in fallback:
                            lane.update(due=active["due"],outputRevision=active["outputRevision"],validation=active["validation"])
                        current["_job"]["groups"] = fallback
            _sync_groups(current)
            _save(db,uid,current)
        return
    finally:
        tutor.MODEL_EVENT.reset(event)
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        current = _require_batch(db,uid,bid)
        if not _active_group(current,token,index,lease):
            return
        active_job = current["_job"]
        active = active_job["groups"][index]
        _stage_review(current,results)
        if group["start"]==1 and title and index<=active_job.get("titleGroup",len(active_job["groups"])):
            active_job["stagedTitle"] = title
            active_job["titleGroup"] = index
        active.update(stage="done",due=0,reviewedCount=_decided(results))
        if current["kind"] == "homework":
            _replace_preview(active_job,group["targetStartPages"],[_progress_item(i) for i in results])
        active.pop("token",None)
        _sync_groups(current)
        _save(db,uid,current)


def _stage_first(batch,row):
    job = batch["_job"]
    _stage_review(batch,[row])
    job["firstItem"] = {k:row[k] for k in ("page","number")}
    job.update(verifiedItems=[_progress_item(row)],reviewedCount=1,firstReviewedAt=now())


def _perform_groups(uid,bid,batch,photos):
    job = batch["_job"]
    token = job["token"]
    groups = job.get("groups")
    seed_rows,title,index = [],"",{}
    invalid_first = False
    if not groups and job.get("planVersion") in (4,5):
        fresh_homework = batch["kind"]=="homework" and not job.get("pageCounts") and not batch["items"]
        compact = (fresh_homework and len(photos)<=4 and
                   0 < sum(map(len,photos)) <= PAGE_REVIEW["compactMaxBytes"])
        if not compact and job["planVersion"]>=5 and not job.get("requestId") and not batch["items"]:
            index = _matching_page_index(uid,batch)
        if compact:
            groups = _parallel_groups(len(photos),homework=True)
        elif len(photos)>2 and fresh_homework and not index:
            event = tutor.MODEL_EVENT.set((uid,bid,job.get("requestId",bid),"first-item"))
            try:
                def save_first(row):
                    try:
                        with accounts.database() as db:
                            db.execute("BEGIN IMMEDIATE")
                            current = _require_batch(db,uid,bid)
                            active = current.get("_job",{})
                            if active.get("token")==token and not active.get("firstItem"):
                                _stage_first(current,row)
                                _save(db,uid,current)
                    except sqlite3.OperationalError:
                        pass  # The complete response can still deliver this item.
                title,seed_rows,index = _measured_model(uid,bid,batch,photos,lambda *_:None,
                                                        first_item=True,first_complete=save_first)
            except tutor.TutorError as exc:
                if _failure_kind(exc)!="invalid_output":
                    raise
                invalid_first = True
            finally:
                tutor.MODEL_EVENT.reset(event)
        if not groups:
            groups = _review_groups_v4(batch,index)
    if not groups:
        groups = _parallel_groups(len(photos),homework=batch["kind"]=="homework" and job.get("planVersion")==3,
                                  counts=job.get("pageCounts",[]) if job.get("planVersion")==3 else ())
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        current = _require_batch(db,uid,bid)
        if current.get("_job",{}).get("token") != token:
            return
        current_job = current["_job"]
        if not current_job.get("groups") and job.get("planVersion") in (4,5):
            _withdraw_preview(current)
            streamed = current_job.get("firstItem")
            if streamed and not batch["items"]:
                saved = next((i for i in current["items"] if _item_key(i)==_item_key(streamed)),{})
                if invalid_first or not seed_rows or seed_rows[0] != {k:v for k,v in saved.items() if k!="id"}:
                    current["items"] = [i for i in current["items"] if _item_key(i)!=_item_key(streamed)]
                    for name in ("firstItem","firstReviewedAt"):
                        current_job.pop(name,None)
                    current_job.update(verifiedItems=[],reviewedCount=0,committedCount=0)
                    seed_rows = []
                    groups = _review_groups_v4(current,{})
            if seed_rows and not current_job.get("firstItem"):
                _stage_first(current,seed_rows[0])
            if current_job.get("firstItem") and title:
                current_job["stagedTitle"] = title
        current["_job"].setdefault("groups",groups)
        for g in current["_job"]["groups"]:
            if g["stage"] == "running":
                g.update(stage="waiting",due=0)
                g.pop("token",None)
        _save(db,uid,current)
        batch = current

    def lane():
        while True:
            assignment = _take_group(uid,bid,token)
            if assignment is None:
                return
            _run_group(uid,bid,batch,photos,*assignment)

    with ThreadPoolExecutor(max_workers=2,thread_name_prefix="review-group") as pool:
        tasks = [pool.submit(lane) for _ in range(min(2,len(groups)))]
        for task in tasks:
            task.result()
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        current = _require_batch(db,uid,bid)
        job = current.get("_job",{})
        if job.get("token") != token:
            return
        groups = job["groups"]
        failed = next((g for g in groups if g["stage"]=="failed"),None)
        if failed:
            _report_failure(current,failed.get("failureKind","transient"))
            if failed.get("failure"):
                current.update({k:failed["failure"][k] for k in ("status","error","issue") if k in failed["failure"]})
        elif all(g["stage"]=="done" for g in groups):
            order = {}
            for group in groups:
                for page,numbers in group.get("expectedNumbers",{}).items():
                    for pos,number in enumerate(numbers):
                        order[int(page),number] = pos
            current["items"].sort(key=lambda item:(item["page"],order.get(_item_key(item),MAX_ITEMS)))
            current["pagesCompleted"] = len(current["pages"])
            _publish_review(db,uid,current)
        else:
            job.update(attempts=0,due=min(g["due"] for g in groups if g["stage"]!="done"))
            current["status"] = "queued"
        job.pop("token",None)
        _save(db,uid,current)
    accounts.intent_ready.set()


def _measured_model(uid,bid,batch,photos,*args,**kwargs):
    job = batch["_job"]
    if job["action"] != "review":
        return _model_items(batch,photos,*args,**kwargs)
    # Persist dispatch counters before the call so interrupted attempts remain visible.
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        current = _require_batch(db,uid,bid)
        if current.get("_job",{}).get("token")!=job["token"]:
            raise RuntimeError("批改任务已经接续。")
        totals = current["_job"].setdefault("measurements",{})
        for name,delta in (("modelCalls",1),("imageCount",len(photos)),("imageBytes",sum(map(len,photos)))):
            totals[name] = totals.get(name,0) + delta
        _save(db,uid,current)
    started = time.monotonic()
    try:
        return _model_items(batch,photos,*args,**kwargs)
    finally:
        # This sums elapsed time for each attempted call, including overlapping lanes.
        elapsed = round((time.monotonic()-started)*1000)
        try:
            with accounts.database() as db:
                db.execute("""UPDATE study_batches SET body=json_set(body,'$._job.measurements.modelMs',
                    COALESCE(json_extract(body,'$._job.measurements.modelMs'),0)+?)
                    WHERE uid=? AND id=? AND json_extract(body,'$._job.token')=?""",(elapsed,uid,bid,job["token"]))
        except sqlite3.Error:
            # An unavailable timing measurement must not discard an earned model result.
            pass


def _perform(uid, bid, batch):
    job = batch["_job"]
    try:
        total = len(batch["pages"])
        page_numbers = list(range(1,total+1))
        if job["action"]!="review":
            item = next(i for i in batch["items"] if i["id"]==job["itemId"])
            if not job.get("outputRevision"):
                page_numbers = _evidence_pages(item,total)
        ids = [batch["pages"][p-1]["pictureId"] for p in page_numbers]
        if job["action"]!="review":
            for n,pid in enumerate(_supplemental_evidence(item,job),1):
                ids.append(pid)
                page_numbers.append(total+n)
        photos = [accounts.get_picture(uid,pid) for pid in ids]
        require(all(photos), 409, "有页面尚未上传完整，请补传图片。")
        if job["action"] == "review" and job.get("planVersion") in (2,3,4,5) and len(photos)>=2:
            _perform_groups(uid,bid,batch,photos)
            return
        key = (uid, bid, job.get("recoveryId") or job.get("requestId",bid), job.get("cursor",0), job["action"])
        if job.get("outputRevision"):
            key += (job["outputRevision"],)
        event = tutor.MODEL_EVENT.set(key)
        try:
            on_item = None
            if job["action"] == "review":
                base = _committed_count(batch)
                def on_item(count,rows=None):
                    try:
                        _count(uid,bid,job["token"],base + count,rows)
                    except sqlite3.OperationalError:
                        # A lost progress checkpoint cannot invalidate the model's final result.
                        pass
            title, items = _measured_model(uid,bid,batch,photos,on_item,page_numbers=page_numbers)
        finally:
            tutor.MODEL_EVENT.reset(event)
        _complete(uid,bid,job["token"],title,items)
    except Exception as exc:
        _fail(uid,bid,job["token"],exc)


def recover_access(username, bid, hold_id=None):
    with accounts.database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT id FROM accounts WHERE username=? AND enabled=1",(username,)).fetchone()
        require(row,404,"找不到启用的账号。")
        uid = row[0]
        batch = _require_batch(db,uid,bid)
        job = batch.get("_job") or {}
        require(batch.get("issue")=="access_hold" and batch["status"]=="failed" and
                job.get("action") in SINGLE_ACTIONS and valid_id(job.get("accessHoldId")),409,"没有等待恢复的单题核对。")
        result = dict(batchId=bid,holdId=job["accessHoldId"],action=job["action"],resumed=hold_id is not None)
        if hold_id is not None:
            require(job["accessHoldId"]==hold_id,409,"恢复编号已变化，请重新核对。")
            _check_capacity(db,uid)
            job.update(attempts=0,due=0,queuedAt=now(),recoveryId=hold_id,forbiddenRetried=False)
            del job["accessHoldId"]
            job.pop("stoppedAt",None)
            batch.update(status="queued",error="")
            del batch["issue"]
            _save(db,uid,batch)
        return result


def start(*, background=True):
    directory = accounts.data_directory().resolve()
    with _guard:
        wake = _workers.get(directory)
        if wake is not None:
            wake.set()
            return
        wake = _workers[directory] = threading.Event()

    def run():
        try:
            # The local and LAN listeners share this queue. A process exit releases its lock.
            with notebook_lock("batch-review", fcntl.LOCK_EX):
                # This OS lock covers all local attempts. A prior processing lease
                # without its lock owner belongs to an interrupted process.
                with accounts.database() as db:
                    db.execute("""UPDATE study_batches SET body=json_set(body,'$._job.due',0)
                        WHERE json_extract(body,'$.status')='processing'""")
                while True:
                    wake.clear()
                    task, wait = _claim()
                    if task:
                        _perform(*task)
                    elif wait is not None:
                        wake.wait(min(2, max(wait, 0)))
                    else:
                        with _guard:
                            if not wake.is_set():
                                _workers.pop(directory, None)
                                return
        finally:
            with _guard:
                if _workers.get(directory) is wake:
                    _workers.pop(directory,None)
    threading.Thread(target=run, name="batch-review", daemon=background).start()


if __name__ == "__main__":
    import argparse
    cli = argparse.ArgumentParser(description="检查本地暂挂的单题核对，或在访问恢复后续跑原提交")
    cli.add_argument("username")
    cli.add_argument("batch_id",type=uuid.UUID)
    cli.add_argument("--hold-id",type=uuid.UUID,help="确认服务已恢复后填入只读检查返回的暂挂编号")
    args = cli.parse_args()
    try:
        receipt = recover_access(args.username,str(args.batch_id),str(args.hold_id) if args.hold_id else None)
    except tutor.TutorError as exc:
        cli.exit(1,str(exc)+"\n")
    print(json.dumps(receipt,ensure_ascii=False),flush=True)
    if receipt["resumed"]:
        start(background=False)
