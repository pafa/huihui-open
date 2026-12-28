import { DurableObject } from "cloudflare:workers";
import { NotebookStore } from "../../src/notebook.js";
import { Learning } from "../../src/learning.js";
import { Batches } from "../../src/batches.js";

const uid = "synthetic-workerd", rid = "10000000-0000-0000-0000-000000000000", eid = "20000000-0000-0000-0000-000000000000";
const largeRid = "30000000-0000-0000-0000-000000000000", largeEid = "40000000-0000-0000-0000-000000000000";
export class TestLearning extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new NotebookStore(ctx.storage);
    this.learning = new Learning(ctx, env, this.store);
    this.modelEnv = env;
  }
  async fetch(request) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/seed":
        this.store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-11-27')");
        this.store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))", uid, uid, uid);
        this.store.put(uid, rid, { id: rid, question: "求 6+7。", known: false, created: 1,
          events: [{ id: eid, mode: "solve", created: 1, recentRequestedAt: 1 }] });
        return Response.json({ ok: true });
      case "/start":
        return Response.json(await this.learning.start(uid, { recordId: rid, eventId: eid, mode: "solve", question: "求 6+7。", history: [] }, true));
      case "/status":
        return Response.json(await this.learning.status(uid, rid, eid, url.searchParams.get("cursor")));
      case "/seed-large":
        this.store.put(uid, largeRid, { id: largeRid, question: "大上下文", known: false, created: 2,
          events: [{ id: largeEid, mode: "solve", created: 2, recentRequestedAt: 2 }] });
        this.store.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=?", uid, largeRid);
        this.store.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?", uid, largeRid);
        return Response.json({ ok: true });
      case "/start-large":
        return Response.json(await this.learning.start(uid, { recordId: largeRid, eventId: largeEid,
          mode: "solve", question: "大上下文", history: [{role:"user", text:"学".repeat(1_650_000)}] }, true));
      case "/large-parts":
        return Response.json(this.store.one("SELECT count(*) AS n,max(length(bytes)) AS max FROM learning_input_parts WHERE uid=? AND rid=? AND eid=?", uid, largeRid, largeEid));
      case "/large-status":
        return Response.json(await this.learning.status(uid, largeRid, largeEid, url.searchParams.get("cursor")));
      case "/review-pages": {
        const batches = new Batches(this.store);
        const id = crypto.randomUUID(), pages = [];
        for (let page=1;page<=12;page++) {
          const pictureId = crypto.randomUUID();
          const data = new Uint8Array(995675 + page).fill(page);
          data.set([255,216,255]);
          this.store.putPicture(uid,pictureId,data);
          pages.push({pictureId});
        }
        batches.create(uid,id,{title:"合成校验",kind:"exam",pages});
        await batches.process(uid,id,this.modelEnv,Date.now()+180000);
        return Response.json({status:batches.detail(uid,id).status});
      }
      default:
        return Response.json({ kind: this.store.kind(uid, rid), stage: this.store.get(uid, rid)?.classification?.stage, active: this.learning.inFlight() });
    }
  }
  alarm() { return this.learning.alarm(); }
}
export default {
  fetch(request, env) { return env.LAB.get(env.LAB.idFromName("test")).fetch(request); },
};
