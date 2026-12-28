"""Synthetic source and verification for the real local workerd/remote-RPC migration test."""
from argparse import Namespace
from contextlib import closing
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
from unittest import mock
from urllib.parse import urlsplit
import uuid

PROJECT=Path(__file__).resolve().parents[3]
sys.path[:0]=[str(PROJECT/"scripts"),str(PROJECT)]
import accounts
import batch_work
import cloud_migrate as m
import encrypted_backup as backup
import profiles
import public_origin


def check(flag):
    if not flag:
        raise AssertionError("synthetic migration expectation failed")


def blocked(fn):
    try:
        fn()
    except m.MigrationError:
        return
    raise AssertionError("expected private migration operation to fail")


def fixture_post(endpoint,path):
    cfg=urlsplit(endpoint)
    with closing(HTTPConnection(cfg.hostname,cfg.port,timeout=10)) as conn:
        conn.request("POST",path)
        return json.loads(conn.getresponse().read())


def edit(endpoint):
    return fixture_post(endpoint,"/fixture/edit")["status"]


def client(root,endpoint,transfer):
    return m.Client(Namespace(key_file=root/"key",endpoint=endpoint,scope="fixture",transfer=transfer))


def long_answer(archived):
    return ('凭"据\\🙂\n' * 455_000) if archived else ("long text 0123456789 " * 110_000)


def forward(root,endpoint):
    source=root/"mac"
    check(m.initialize(source)["accounts"]==0)
    blocked(lambda:m.initialize(source))
    os.environ["HUIHUI_OPEN_DATA_DIR"]=str(source)
    pwd=secrets.token_urlsafe(24)
    secret_b=secrets.token_urlsafe(24)
    accounts._owner_change("add","fixture-a",pwd)
    accounts._owner_change("add","fixture-b",secret_b)
    owner,token=accounts.login_session("fixture-a",pwd)
    peer,peer_token=accounts.login_session("fixture-b",secret_b)
    large=b"\xff\xd8\xff"+bytes(range(256))*3518+b"\xff\xd9"
    small=b"\xff\xd8\xffS\xff\xd9"
    pic,second,rid,arch,tomb=[str(uuid.uuid4()) for _ in range(5)]
    accounts.put_picture(owner[0],pic,large)
    accounts.put_picture(owner[0],second,small)
    accounts.put_picture(peer[0],pic,small)
    packet_id = str(uuid.uuid4())
    batch_work.create(owner[0],packet_id,{"kind":"exam","title":"跨页合成周测",
                      "pages":[{"pictureId":pic},{"pictureId":second}]})
    def record(key,question,pics):
        return {"id":key,"question":question,"created":1000,"known":False,"imageIds":pics,
                "events":[{"id":str(uuid.uuid4()),"mode":"solve","reply":{"answer":"合成答案","steps":[],"tip":""}}]}
    accounts.put_record(owner[0],rid,record(rid,"迁移前的合成题",[pic,second]))
    accounts.put_record(peer[0],rid,record(rid,"同编号的另一账号",[pic]))
    accounts.put_record(owner[0],arch,record(arch,"回收站中的合成题",[pic]))
    with accounts.database() as db:
        db.execute("UPDATE classification_jobs SET due=4321,failures=4 WHERE uid=? AND rid=?",(owner[0],arch))
        db.execute("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=?",(owner[0],arch))
    practice_id = str(uuid.uuid4())
    packet = {"question":"迁移练习", "referenceAnswer":"私有参考解", "gradingCriteria":"私有评分依据"}
    original = accounts.get_record(owner[0], arch)
    original["events"].append({"id":practice_id, "mode":"practice"})
    accounts.put_record(owner[0], arch, original)
    check(accounts.save_turn_reply(owner[0], arch, practice_id, {"answer":packet["question"],"steps":[],"tip":""},
                                   practice_reference=packet))
    accounts.delete_record(owner[0],arch)
    accounts.delete_record(peer[0],tomb)
    profiles.save(owner[0],{"version":0,"displayName":"合成设置","bio":"","stage":"高中","avatar":True},small)
    public_origin.LoginLimits(source).reserve("fixture-a","synthetic-source")
    initial=m.preflight(source)
    check(initial["accounts"]==2 and initial["storedSessions"]==2 and initial["trash"]==1 and
          initial["savedTurnsAwaitingAnswer"]==0 and initial["scheduledIntent"]==2 and initial["loginAttempts"]==1 and
          len(large)<initial["largestRowUpperBoundBytes"]<1_000_000)
    oversize=str(uuid.uuid4())
    with accounts.database() as db:
        db.execute("INSERT INTO pictures(uid,id,jpeg) VALUES(?,?,zeroblob(4100000))",(owner[0],oversize))
    blocked(lambda:m.preflight(source))
    with accounts.database() as db:
        db.execute("DELETE FROM pictures WHERE uid=? AND id=?",(owner[0],oversize))
    long_ids=[str(uuid.uuid4()),str(uuid.uuid4())]
    for archived,key in enumerate(long_ids):
        value=record(key,"长对话历史" if archived else "长对话练习",[pic])
        value["events"][0]["reply"]["answer"]=long_answer(archived)
        accounts.put_record(owner[0],key,value)
        if archived:
            accounts.delete_record(owner[0],key)
    check(6_000_000<m.preflight(source)["largestRowUpperBoundBytes"]<8_388_608)
    # An active local job must prevent publication of a partial snapshot.
    snap=root/"snapshot"
    with m.job_locks(source/"jobs"):
        try:
            m.snapshot(source,snap)
            raise AssertionError("live job lock was not enforced")
        except BlockingIOError:
            check(not snap.exists())
    check(m.snapshot(source,snap)["sessionsIncluded"])
    c=client(root,endpoint,str(uuid.uuid4()))
    check(c.call("status")["frozen"] and edit(endpoint)==503)
    blocked(lambda:c.call("activate",release="0.4.0"))
    wrong=client(root,endpoint,c.id)
    wrong.key=secrets.token_bytes(32)
    blocked(lambda:wrong.call("status"))
    # Atomic failed batch, retry acknowledgement, conflicting retry, and abort with no published data.
    with m.databases(snap) as pair:
        counts,proofs=m.measure(pair,c.key,c.id)
        first=next(m.rows(pair,m.TABLES[0]))
    c.call("begin",counts=counts,proofs=proofs)
    blocked(lambda:c.call("batch",table="accounts",start=0,rows=[first,[]]))
    check(c.call("begin",counts=counts,proofs=proofs)["offsets"]["accounts"]==0)
    check(c.call("batch",table="accounts",start=0,rows=[first])["next"]==1)
    check(c.call("batch",table="accounts",start=0,rows=[first])["next"]==1)
    blocked(lambda:c.call("batch",table="accounts",start=0,rows=[first[::-1]]))
    synthetic_part={"table":"records","start":0,"part":0,"bytes":"c3ludGhldGlj"}
    check(c.call("fragment",**synthetic_part)==c.call("fragment",**synthetic_part))
    blocked(lambda:c.call("fragment",**{**synthetic_part,"bytes":"YQ=="}))
    check(c.call("abort")["aborted"] and c.call("abort")["aborted"])
    c=client(root,endpoint,str(uuid.uuid4()))
    moved=m.upload(c,snap)
    check(moved["verified"] and moved["counts"]["login_attempts"]==1 and moved["counts"]["sessions"]==2)
    check(moved["counts"]["study_batches"]==1 and moved["counts"]["study_batch_pictures"]==2)
    check(m.upload(c,snap)["verified"] and edit(endpoint)==503)
    blocked(lambda:c.call("resume",release="0.4.9"))
    first_activation=c.call("resume",release="0.4.0")
    check(first_activation==c.call("resume",release="0.4.0") and edit(endpoint)==200)
    check(c.call("activate",release="0.4.0")==first_activation)
    fixture_post(endpoint,"/fixture/deploy/0.4.0/2")
    blocked(lambda:c.call("activate",release="0.4.0"))
    fixture_post(endpoint,"/fixture/deploy/0.4.1/2")
    check(c.call("activate",release="0.4.1")["release"]=="0.4.1")
    fixture_post(endpoint,"/fixture/deploy/0.4.0/1")
    check(c.call("activate",release="0.4.0")==first_activation)
    c=client(root,endpoint,str(uuid.uuid4()))
    check(c.call("freeze")["phase"]=="frozen" and edit(endpoint)==503)
    (root/"private-fixture.json").write_text(json.dumps({
        "owner":owner,"peer":peer,"password":pwd,"token":token,"peerToken":peer_token,
        "picture":pic,"second":second,"rid":rid,"arch":arch,"tomb":tomb,"exportId":c.id,"bytes":len(large),
        "longIds":long_ids, "practiceId":practice_id, "packetId":packet_id,
    }))


def reverse(root,endpoint):
    state=json.loads((root/"private-fixture.json").read_bytes())
    c=client(root,endpoint,state["exportId"])
    check(c.call("status")["frozen"] and edit(endpoint)==503)
    dest=root/"mac-recovery"
    check(m.download(c,dest)["verified"])
    blocked(lambda:m.download(c,dest))
    os.environ["HUIHUI_OPEN_DATA_DIR"]=str(dest)
    a,b=tuple(state["owner"]),tuple(state["peer"])
    packet=batch_work.get(a[0],state["packetId"])
    check(packet["status"]=="queued" and [p["pictureId"] for p in packet["pages"]]==[state["picture"],state["second"]])
    check(batch_work.history(b[0])==[])
    check(accounts.get_session(state["token"])==a and accounts.get_session(state["peerToken"])==b and
          accounts.authenticate("fixture-a",state["password"])==a)
    check(len(accounts.get_picture(a[0],state["picture"]))==state["bytes"] and
          accounts.get_picture(b[0],state["second"]) is None and profiles.read(a[0])["displayName"]=="合成设置")
    check(accounts.get_record(a[0],state["rid"])["known"] and not accounts.get_record(b[0],state["rid"])["known"])
    check(accounts.get_record(a[0],"d4023ed4-0ad3-4ffd-ab98-8c701b0ddb01") is not None)
    for archived,key in enumerate(state["longIds"]):
        saved=accounts.get_record(a[0],key)
        check(saved["known"] and saved["events"][0]["reply"]["answer"]==long_answer(archived))
        check(accounts.get_record(b[0],key) is None)
    check(accounts.restore_record(a[0],state["arch"]) and not accounts.restore_record(b[0],state["tomb"]))
    check(accounts.practice_reference(a[0],state["arch"],state["practiceId"],"迁移练习") ==
          {"referenceAnswer":"私有参考解", "gradingCriteria":"私有评分依据"})
    check(accounts.practice_reference(b[0],state["arch"],state["practiceId"],"迁移练习") is None)
    with accounts.database() as db:
        check(db.execute("SELECT due,failures FROM classification_jobs WHERE uid=? AND rid=?",(a[0],state["arch"])).fetchone()==(4321,4))
    with sqlite3.connect(dest/"login-limits.sqlite3") as db:
        check(db.execute("SELECT count(*) FROM attempts").fetchone()[0]==1)
    check(c.call("resume",release="0.4.0")["active"])


def local_backup(root,endpoint):
    fixture_post(endpoint,"/fixture/historic-dates")
    c=client(root,endpoint,str(uuid.uuid4()))
    version="0.4.0"
    password=secrets.token_bytes(32)
    secret=root/"archive-password"
    secret.write_bytes(password.hex().encode())
    vault=root/"snapshot.huihui"
    bad=root/"tampered.huihui"
    target=root/"offline-restore"
    base=[sys.executable,"-B",str(PROJECT/"scripts/encrypted_backup.py")]
    create=base+["create","--archive",str(vault),"--passphrase-file",str(secret),"--endpoint",endpoint,
                 "--scope","fixture","--transfer",c.id,"--version",version,"--key-file",str(root/"key")]
    args=["--passphrase-file",str(secret),"--target",str(target)]
    def run(command,success=True):
        result=subprocess.run(command,capture_output=True,timeout=30)
        if (result.returncode == 0) != success:
            raise AssertionError("backup command result: " + result.stderr.decode()[:1000])
        return json.loads(result.stdout) if success else None

    # A lost freeze acknowledgement must reopen this exact operation even on error.
    real_call=c.call
    def lost(action,**fields):
        result=real_call(action,**fields)
        if action=="freeze":
            raise m.MigrationError("synthetic lost receipt")
        return result
    with mock.patch.object(c,"call",side_effect=lost):
        blocked(lambda:backup.capture(c,version,root/"abandoned",10))
    check(not c.call("status")["frozen"] and not (root/"abandoned").exists())
    # The local seal can begin only after the original instance is writable again.
    with mock.patch.object(backup,"seal",side_effect=RuntimeError("synthetic disk full")):
        try:
            backup.create(c,version,vault,secret.read_bytes(),30)
        except RuntimeError:
            pass
        else:
            raise AssertionError("synthetic failure not injected")
    check(not c.call("status")["frozen"] and not vault.exists())

    receipt=run(create)
    check(receipt["verified"] and receipt["version"]==version and 0 < receipt["freezeSeconds"] < 30)
    digest=backup.digest(vault)
    audit=base+["check","--scope","fixture","--archive",str(vault),"--passphrase-file",str(secret)]
    health=run(audit)
    check(health["status"]=="fresh" and health["verified"] and health["captureTime"]==receipt["captureTime"])
    check(not target.exists() and not list(root.glob(".huihui-check-*")) and backup.digest(vault)==digest)
    check(run(create)==receipt and backup.digest(vault)==digest)
    other_transfer=create.copy()
    other_transfer[other_transfer.index("--transfer")+1]=str(uuid.uuid4())
    run(other_transfer,False)
    check(backup.digest(vault)==digest)
    wrong=root/"bad-passphrase"
    wrong.write_bytes(secrets.token_hex(32).encode())
    run(base+["restore","--archive",str(vault),"--passphrase-file",str(wrong),"--target",str(target)],False)
    check(not target.exists())
    blob=bytearray(vault.read_bytes())
    blob[len(blob)//2]^=1
    bad.write_bytes(blob)
    broken=subprocess.run([str(bad) if arg==str(vault) else arg for arg in audit],capture_output=True,timeout=30)
    check(broken.returncode==1 and json.loads(broken.stdout)=={"verified":False,"status":"unverified"})
    run(base+["restore","--archive",str(bad)]+args,False)
    check(not target.exists())
    check(run(base+["restore","--archive",str(vault)]+args)==receipt)
    run(base+["restore","--archive",str(vault)]+args,False)
    state=json.loads((root/"private-fixture.json").read_bytes())
    os.environ["HUIHUI_OPEN_DATA_DIR"]=str(target)
    a,b=tuple(state["owner"]),tuple(state["peer"])
    check(accounts.get_session(state["token"])==a and accounts.get_session(state["peerToken"])==b)
    check(batch_work.get(a[0],state["packetId"])["title"]=="跨页合成周测")
    check(len(accounts.get_picture(a[0],state["picture"]))==state["bytes"] and accounts.get_picture(b[0],state["second"]) is None)
    check(accounts.record_picture_ids(accounts.get_record(a[0],state["rid"]))==[state["picture"],state["second"]])
    check(accounts.get_record(a[0],state["rid"])["known"] and not accounts.get_record(b[0],state["rid"])["known"])
    check(not list(root.glob(".huihui-*")))
    ledger=json.loads((target/backup.LEDGER).read_bytes())
    check(ledger["active"]==version and ledger["releases"]==[
        {"version":"0.4.0","date":"2026-01-15","build":"1"*64},
        {"version":"0.4.1","date":"2026-02-23","build":"2"*64}])
    print(json.dumps({"releases":2,"accounts":2,"sessions":2,"confirmed":True,"freezeSeconds":receipt["freezeSeconds"]}))


def recover_worker(root,endpoint):
    target=root/"offline-restore"
    c=client(root,endpoint,str(uuid.uuid4()))
    check(m.upload(c,target)["verified"])
    # The existing build lock and old publication dates survive an independent fresh instance.
    fixture_post(endpoint,"/fixture/deploy/0.4.0/3")
    blocked(lambda:c.call("resume",release="0.4.0"))
    fixture_post(endpoint,"/fixture/deploy/0.4.0/1")
    check(c.call("resume",release="0.4.0")["activatedDate"]=="2026-01-15")
    c=client(root,endpoint,str(uuid.uuid4()))
    c.call("freeze")
    ledger=json.loads((target/backup.LEDGER).read_bytes())
    check(c.call("manifest")["publications"]==ledger)
    check(c.call("resume",release="0.4.0")["active"])


if __name__=="__main__":
    os.umask(0o077)
    phases={"forward":forward,"reverse":reverse,"backup":local_backup,"recover":recover_worker}
    phases[sys.argv[1]](Path(sys.argv[2]),sys.argv[3])
