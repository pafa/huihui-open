"""Private SQLite ↔ Cloudflare notebook handoff over an authenticated Wrangler loopback preview."""
import argparse
import base64
from contextlib import ExitStack, closing, contextmanager
import hashlib
import hmac
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import sys
import time
from urllib.parse import urlsplit
import uuid

from backup import private_output
from cloud_schema import schema
import release_health

SCHEMA=schema()
def jsonbytes(value):
    return json.dumps(value,ensure_ascii=False,separators=(",",":"),allow_nan=False).encode()
SCHEMA_ID=hashlib.sha256(json.dumps(SCHEMA,sort_keys=True,ensure_ascii=False,separators=(",",":")).encode()).hexdigest()
LIMITS={"name":"login_attempts","columns":["id","account","source","stamp"],"types":["blob","blob","blob","integer"],"pk":["id"]}
TABLES=[*SCHEMA["tables"],LIMITS]
LIMIT_DDL=("CREATE TABLE attempts(id BLOB PRIMARY KEY, account BLOB NOT NULL, source BLOB NOT NULL, stamp INTEGER NOT NULL)",
           "CREATE INDEX login_account ON attempts(account,stamp)","CREATE INDEX login_source ON attempts(source,stamp)",
           "CREATE INDEX login_time ON attempts(stamp)")
HHLL=int.from_bytes(b"HHLL","big")
FILES=("shiti.sqlite3","login-limits.sqlite3")
PAGE_BYTES=1536*1024
PART_BYTES=512*1024


class MigrationError(ValueError):
    pass


def require(ok,message):
    if not ok:
        raise MigrationError(message)


def private(path,directory=False):
    info=path.lstat()
    expected=stat.S_ISDIR if directory else stat.S_ISREG
    require(expected(info.st_mode) and info.st_uid==os.getuid() and info.st_mode&0o077==0,"输入必须是当前账号私有的普通目录或文件。")
    return path


def readonly(path):
    return sqlite3.connect(private(path).resolve().as_uri()+"?mode=ro",uri=True,timeout=5)


def validate(db, limits):
    require(db.execute("PRAGMA integrity_check").fetchall()==[("ok",)] and db.execute("PRAGMA foreign_key_check").fetchone() is None,
            "SQLite 完整性或外键检查失败。")
    actual={r[0] for r in db.execute("SELECT sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'")}
    if limits:
        require(db.execute("PRAGMA application_id").fetchone()[0]==HHLL and actual==set(LIMIT_DDL),
                "登录限流库的标记、表或索引不符。")
    else:
        require(db.execute("PRAGMA user_version").fetchone()[0]==SCHEMA["version"],"题本版本不符。")
        expected=set(SCHEMA["indexes"]+SCHEMA["triggers"]+[t["sql"] for t in SCHEMA["tables"]])
        require(actual==expected,"本机数据库与候选定义的表、索引、触发器不同，已停止迁移。")


@contextmanager
def databases(directory):
    private(directory,True)
    with closing(readonly(directory/FILES[0])) as main, closing(readonly(directory/FILES[1])) as limits:
        for db,side in ((main,False),(limits,True)):
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            validate(db,side)
        yield main,limits


def owner(pair,table):
    return (pair[1],"attempts") if table["name"]=="login_attempts" else (pair[0],table["name"])


def encode(value,kind):
    if value is None:
        return None
    if kind=="blob" and isinstance(value,bytes):
        return base64.b64encode(value).decode("ascii")
    if kind=="integer" and type(value) is int:
        return str(value)
    if kind=="text" and isinstance(value,str):
        return value
    raise ValueError("数据库字段存储类型与源定义不符。")


def decode(value,kind):
    if value is None:
        return None
    require(isinstance(value,str),"云端字段类型有误。")
    if kind=="blob":
        return base64.b64decode(value,validate=True)
    if kind=="integer":
        require(re.fullmatch(r"(?:0|-?[1-9]\d{0,18})",value) and -(2**63)<=int(value)<2**63,"整数格式无效。")
        return int(value)
    return value


def rows(pair,table):
    db,name=owner(pair,table)
    query="SELECT "+",".join(table["columns"])+" FROM "+name+" ORDER BY "+",".join(table["pk"])
    for entry in db.execute(query):
        yield [encode(v,k) for v,k in zip(entry,table["types"])]


def capacity(pair):
    # Compare the two native databases' occupied pages and an upper bound on SQLite's encoded row size.
    # Record bodies are chunked by the Worker. Only fields stored inline share the engine's row limit.
    used=0
    largest=0
    largest_inline=0
    for db in pair:
        def pragma(name):
            return db.execute("PRAGMA "+name).fetchone()[0]
        used+=(pragma("page_count")-pragma("freelist_count"))*pragma("page_size")
    for table in TABLES:
        db,name=owner(pair,table)
        sizes=["COALESCE(length(CAST("+column+" AS BLOB)), 0)" for column in table["columns"]]
        header=9*(len(sizes)+2)
        def upper(expressions):
            return db.execute("SELECT COALESCE(max("+"+".join(expressions)+"+?),0) FROM "+name,(header,)).fetchone()[0]
        bound=upper(sizes)
        largest=max(largest,bound)
        inline=[size for col,size in zip(table["columns"],sizes) if col!="body"]
        largest_inline=max(largest_inline,upper(inline) if len(inline)!=len(sizes) else bound)
    require(used < 1_000_000_000, "原库占用空间已达工具预设的单实例容量上限，请先核实迁移容量。")
    require(largest_inline <= 4_000_000, "存在超过引擎行容量的非题文附件或元数据，请核对原库。")
    return {"sourceUsedBytes":used,"largestRowUpperBoundBytes":largest}


def preflight(source):
    """Inspect both databases in read-only transactions; output only useful aggregate counts."""
    with databases(source) as pair:
        db,limits=pair
        def count(sql):
            return db.execute(sql).fetchone()[0]
        return {
            **capacity(pair),
            "schema": SCHEMA_ID,
            "integrity": True,
            "accounts": count("SELECT count(*) FROM accounts"),
            "storedSessions": count("SELECT count(*) FROM sessions"),
            "records": count("SELECT count(*) FROM records"),
            "pictures": count("SELECT count(*) FROM pictures"),
            "trash": count("SELECT count(*) FROM trashed_records"),
            "savedTurnsAwaitingAnswer": count("""SELECT count(*) FROM records r, json_each(r.body,'$.events') e
                WHERE json_extract(e.value,'$.mode') IN ('solve','followup','practice','grade')
                AND json_type(e.value,'$.reply') IS NOT 'object' AND COALESCE(json_extract(e.value,'$.error'),'')=''
                AND COALESCE(json_extract(r.body,'$.sourceReplyPending'),0)=0"""),
            "scheduledIntent": count("SELECT count(*) FROM record_intents WHERE due IS NOT NULL"),
            "scheduledClassification": count("SELECT count(*) FROM classification_jobs"),
            "loginAttempts": limits.execute("SELECT count(*) FROM attempts").fetchone()[0],
        }


@contextmanager
def job_locks(directory):
    """Refuse a snapshot if local jobs are still writing. Stop the app first."""
    import fcntl
    directory.mkdir(mode=0o700,exist_ok=True)
    private(directory,True)
    with ExitStack() as handles:
        def lock(name):
            fd=os.open(directory/name,os.O_RDONLY|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
            handle=handles.enter_context(os.fdopen(fd,"rb"))
            info=os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_uid==os.getuid(),"学习任务锁文件归属异常。")
            fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
        for name in ("foreground","intent","classification","batch-review"):
            lock(name)
        for path in sorted(directory.iterdir()):
            if re.fullmatch(r"[0-9a-f]{3}",path.name):
                lock(path.name)
        yield


def measure(pair,key,run_id):
    counts={}
    proofs={}
    for table in TABLES:
        name=table["name"]
        salt=f"huihui-migration/1\n{SCHEMA_ID}\n{run_id}\n{name}\n".encode()
        value=hmac.digest(key,salt,"sha256")
        count=0
        for row in rows(pair,table):
            value=hmac.digest(key,value+jsonbytes(row)+b"\n","sha256")
            count+=1
        counts[name]=count
        proofs[name]=value.hex()
    return counts,proofs


def batches(records,start):
    batch=[]
    size=0
    for index,row in enumerate(records):
        if index<start:
            continue
        cost=len(jsonbytes(row))+1
        if batch and (size+cost>PAGE_BYTES or len(batch)>=64):
            yield batch
            batch=[]
            size=0
        batch.append(row)
        size+=cost
    if batch:
        yield batch


def wire_batch(client,table,start,batch):
    if len(batch)!=1:
        return batch
    raw=jsonbytes(batch[0])
    if len(raw)<=PAGE_BYTES:
        return batch
    for part,at in enumerate(range(0,len(raw),PART_BYTES)):
        data=base64.b64encode(raw[at:at+PART_BYTES]).decode("ascii")
        receipt=client.call("fragment",table=table,start=start,part=part,bytes=data)
        require(receipt["part"]==part,"云端未确认该记录分段。")
    return [{"size":len(raw),"sha256":hashlib.sha256(raw).hexdigest()}]


def wire_row(client,table,start,row):
    if isinstance(row,list):
        return row
    require(isinstance(row,dict) and type(row.get("size")) is int and row["size"]>PAGE_BYTES and
            isinstance(row.get("sha256"),str) and re.fullmatch("[a-f0-9]{64}",row["sha256"]),"云端分段描述有误。")
    raw=bytearray()
    for part,at in enumerate(range(0,row["size"],PART_BYTES)):
        result=client.call("row-fragment",table=table,start=start,part=part)
        chunk=base64.b64decode(result["bytes"],validate=True)
        require(len(chunk)==min(PART_BYTES,row["size"]-at),"云端导出分段大小不同。")
        raw.extend(chunk)
    require(hmac.compare_digest(hashlib.sha256(raw).hexdigest(),row["sha256"]),"导出分段摘要不同。")
    value=json.loads(raw)
    require(isinstance(value,list),"云端分段数据格式有误。")
    return value


class Client:
    def __init__(self,args):
        require(re.fullmatch(r"http://(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}/?",args.endpoint),
                "只允许当前机器的 Wrangler 回环入口。")
        url=urlsplit(args.endpoint)
        self.host,self.port=url.hostname,url.port
        require(re.fullmatch(r"[A-Za-z0-9._-]{1,100}",args.scope),"迁移环境名称无效。")
        self.scope=args.scope
        key_file = private(args.key_file)
        require(key_file.stat().st_size <= 45, "维护密钥文件长度无效。")
        raw=key_file.read_bytes().strip()
        require(re.fullmatch(rb"[A-Za-z0-9_-]{43}",raw),"维护密钥文件格式无效。")
        self.key=base64.urlsafe_b64decode(raw+b"=")
        require(len(self.key)==32 and base64.urlsafe_b64encode(self.key).rstrip(b"=")==raw,"维护密钥文件格式无效。")
        self.id=args.transfer
        require(str(uuid.UUID(self.id,version=4))==self.id,"请指定同一次操作使用的 UUIDv4。")

    def call(self,action,**fields):
        raw=jsonbytes({"action":action,"id":self.id,"schema":SCHEMA_ID,**fields})
        for attempt in range(3):
            stamp=str(int(time.time()))
            nonce=secrets.token_hex(16)
            signed="\n".join(("huihui-transfer/1",self.scope,stamp,nonce,hashlib.sha256(raw).hexdigest())).encode()
            headers={"Content-Type":"application/json","X-Huihui-Time":stamp,"X-Huihui-Nonce":nonce,
                     "X-Huihui-Signature":hmac.digest(self.key,signed,"sha256").hex()}
            try:
                deadline = getattr(self, "deadline", None)
                remaining = 45 if deadline is None else min(45, deadline - time.monotonic())
                require(remaining > 0, "导出的冻结时间已到。")
                with closing(HTTPConnection(self.host,self.port,timeout=remaining)) as conn:
                    conn.request("POST","/v1/transfer",raw,headers)
                    res=conn.getresponse()
                    body=res.read(20*1024*1024+1)
                    require(len(body)<=20*1024*1024,"维护响应过大。")
                    require(res.status==200,f"维护通道返回 HTTP {res.status}（{action}）。")
                    return json.loads(body)
            except OSError:
                if attempt==2:
                    raise
                time.sleep(.25*(attempt+1))


def upload(client,directory):
    # Both source writers must already be frozen. Two read transactions pin both snapshots throughout.
    with databases(directory) as pair:
        capacity(pair)
        totals,proofs=measure(pair,client.key,client.id)
        metadata = directory / "huihui-publications.json"
        ledger = {"publications":json.loads(private(metadata).read_bytes())} if metadata.exists() else {}
        state=client.call("begin",counts=totals,proofs=proofs,**ledger)
        if state["phase"]=="copy":
            for table in TABLES:
                name=table["name"]
                start=state["offsets"].get(name,0)
                for batch in batches(rows(pair,table),start):
                    result=client.call("batch",table=name,start=start,rows=wire_batch(client,name,start,batch))
                    require(result["next"]==start+len(batch),"云端批次确认有误。")
                    start=result["next"]
                require(start==totals[name],"源数据数量改变。")
            state=client.call("seal")
        for table in TABLES:
            while not client.call("verify",table=table["name"])["verified"]:
                pass
        require(client.call("status")["phase"]=="verified","云端未完成逐表逐字节复核。")
        return {"transfer":client.id,"verified":True,"frozen":True,"counts":totals}


@contextmanager
def empty_target(path):
    require(private_output(path), "请在仓库外的私有目录或 .local 目录创建双库。")
    require(not path.is_symlink() and not path.exists(),"请指定尚不存在的恢复目录。")
    path.mkdir(mode=0o700)
    try:
        yield path
    except BaseException:
        # Only remove the two files and SQLite sidecars created by this failed operation.
        for name in FILES:
            for suffix in ("","-journal","-wal","-shm"):
                (path/(name+suffix)).unlink(missing_ok=True)
        if not any(path.iterdir()):
            path.rmdir()
        raise


def initialize(target):
    """Make a fresh two-file import source without opening the app's default storage."""
    import accounts
    import public_origin

    with empty_target(target):
        path = target / FILES[0]
        path.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            accounts._prepare_database(db, True)
        public_origin.LoginLimits(target)
        return preflight(target)


def snapshot(source,target):
    with databases(source) as pair, job_locks(source / "jobs"), empty_target(target):
        for name,src in zip(FILES,pair):
            with closing(sqlite3.connect(target/name)) as dst:
                src.backup(dst,pages=128)
                dst.execute("PRAGMA journal_mode=DELETE")
                validate(dst,name==FILES[1])
        return {"snapshotVerified":True,"sessionsIncluded":True}


def download(client,target):
    manifest=client.call("manifest")
    require(manifest["schema"]==SCHEMA_ID and manifest["id"]==client.id,"维护实例或数据库定义不匹配。")
    totals=manifest["counts"]
    require(set(totals)=={t["name"] for t in TABLES} and all(type(n) is int and n>=0 for n in totals.values()),"云端行数清单有误。")
    with empty_target(target):
        with closing(sqlite3.connect(target/FILES[0])) as main, closing(sqlite3.connect(target/FILES[1])) as limits:
            pair=main,limits
            for db in pair:
                db.execute("PRAGMA foreign_keys=ON")
                db.execute("BEGIN IMMEDIATE")
            for ddl in LIMIT_DDL:
                limits.execute(ddl)
            limits.execute("PRAGMA application_id="+str(HHLL))
            for table in TABLES:
                if table is not LIMITS:
                    main.execute(table["sql"])
                db,table_name=owner(pair,table)
                columns=table["columns"]
                query="INSERT INTO "+table_name+" ("+",".join(columns)+") VALUES ("+",".join("?" for _ in columns)+")"
                start=0
                while start<totals[table["name"]]:
                    part=client.call("rows",table=table["name"],start=start)["rows"]
                    require(isinstance(part,list) and 0<len(part)<=64 and start+len(part)<=totals[table["name"]],"云端导出页无效。")
                    for index,wire in enumerate(part):
                        row=wire_row(client,table["name"],start+index,wire)
                        require(len(row)==len(columns),"导出列数不匹配。")
                        db.execute(query,[decode(v,k) for v,k in zip(row,table["types"])])
                    start+=len(part)
            for ddl in SCHEMA["indexes"]+SCHEMA["triggers"]:
                main.execute(ddl)
            main.execute("PRAGMA user_version="+str(SCHEMA["version"]))
            for db,side in ((main,False),(limits,True)):
                validate(db,side)
                db.commit()
        with databases(target) as pair:
            totals2,proofs=measure(pair,client.key,client.id)
        require(totals==totals2,"重新打开的本机数据库数量不匹配。")
        for table in TABLES:
            name=table["name"]
            while True:
                check=client.call("export-proof",table=name)
                if check["done"]:
                    break
            require(check["next"]==totals[name] and hmac.compare_digest(check["digest"],proofs[name]),"云端源表与本机恢复后的逐行校验不同。")
        return {"transfer":client.id,"verified":True,"counts":totals,"sourceFrozen":True,"sessionsIncluded":True,
                "publications":manifest.get("publications")}


def enable(client, args):
    """Bind activation to the exact running instance, including the first import."""
    status = client.call("status")
    if args.action == "resume" and status.get("active"):
        # Allow an export to be thawed through the private channel during an outage.
        require(status.get("release") == args.release and
                status.get("runtimeVersion") == args.release and
                status.get("activeBuild") == status.get("runtimeBuild") and
                status.get("id") in (None, client.id),
                "当前实例、维护编号或运行包与原版本不同。")
    else:
        instance = status.get("instance")
        require(args.host and args.runtime, "首次启用需要 --host 和 --runtime。")
        require(isinstance(instance, str) and re.fullmatch(r"[0-9a-f]{64}", instance)
                and status.get("runtimeVersion") == args.release
                and status.get("runtimeBuild") == args.runtime,
                "维护通道与指定的运行包不符。")
        expected = "maintenance" if args.action == "resume" else "ready"
        release_health.verify(args.release, args.runtime, expected, host=args.host, instance=instance)
    return client.call(args.action, release=args.release)


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest="action",required=True)
    health=sub.add_parser("health", help="匿名核验正式域名的获准运行包")
    health.add_argument("--host",required=True,help="要核对的 HTTPS 站点域名")
    health.add_argument("--release",required=True)
    health.add_argument("--runtime",required=True)
    health.add_argument("--expect",choices=("ready","maintenance"),default="ready")
    inspection=sub.add_parser("preflight", help="只读核对双库结构、完整性及待处理数量")
    inspection.add_argument("--source",type=Path,required=True)
    init=sub.add_parser("init", help="在全新目录里创建空题本和登录限流库，用于首次自托管")
    init.add_argument("--target",type=Path,required=True)
    local=sub.add_parser("snapshot",help="从已停止写入的原库制作保留会话和限流的两个私有副本")
    local.add_argument("--source",type=Path,required=True)
    local.add_argument("--target",type=Path,required=True)
    for action in ("status","upload","freeze","download","resume","activate","abort"):
        command=sub.add_parser(action)
        command.add_argument("--endpoint",required=True)
        command.add_argument("--scope",required=True)
        command.add_argument("--key-file",type=Path,required=True)
        command.add_argument("--transfer",required=True)
        if action=="upload":
            command.add_argument("--source",type=Path,required=True)
        if action=="download":
            command.add_argument("--target",type=Path,required=True)
        if action in ("resume","activate"):
            command.add_argument("--release",required=True)
            command.add_argument("--host",required=action=="activate",help="首次启用或更新时必填的 HTTPS 站点域名")
            command.add_argument("--runtime",required=action=="activate",help="首次启用或更新时必填的运行指纹")
    args=parser.parse_args()
    if args.action=="health":
        result=release_health.verify(args.release,args.runtime,args.expect,host=args.host)
    elif args.action=="preflight":
        result=preflight(args.source)
    elif args.action=="init":
        result=initialize(args.target)
    elif args.action=="snapshot":
        result=snapshot(args.source,args.target)
    else:
        client=Client(args)
        if args.action=="upload":
            result=upload(client,args.source)
        elif args.action=="download":
            result=download(client,args.target)
        elif args.action in ("resume", "activate"):
            result=enable(client,args)
        else:
            result=client.call(args.action)
    print(json.dumps(result,ensure_ascii=False))


if __name__=="__main__":
    try:
        main()
    except (OSError,ValueError,sqlite3.Error,KeyError) as exc:
        # SQLite failures can contain user input. Only our deliberate static diagnostics are suitable for the operator.
        if isinstance(exc,release_health.HealthError):
            sys.exit(str(exc))
        sys.exit("数据迁移未完成。"+(str(exc) if isinstance(exc,MigrationError) else type(exc).__name__))
