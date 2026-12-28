// Isolated test entry; it has no Wrangler deployment configuration.
import {DurableObject} from "cloudflare:workers";
import {OperationMetrics} from "../../src/operation-metrics.js";
import {NotebookStore} from "../../src/notebook.js";
import {assertWritable, handleMigration} from "../../src/migrate.js";

export class TestNotebook extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.store=new NotebookStore(ctx.storage);
    new OperationMetrics(this.store);
    this.store.sql.exec("CREATE TABLE IF NOT EXISTS login_attempts(id BLOB PRIMARY KEY,account BLOB NOT NULL,source BLOB NOT NULL,stamp INTEGER NOT NULL)");
  }
  migration(request) {
    const deployed=this.store.one("SELECT value FROM huihui_store_meta WHERE name='fixtureDeploy'")?.value;
    const [version,runtime]=(deployed || "0.4.0/1").split("/");
    return handleMigration(this.store,this.env,request,()=>false,version,runtime.repeat(64));
  }
  replaceBuild(version,byte) {
    this.store.sql.exec("INSERT OR REPLACE INTO huihui_store_meta(name,value) VALUES('fixtureDeploy',?)",version+"/"+byte);
    return true;
  }
  historicDates() {
    for (const [key,value] of [["published:0.4.0","2026-01-15"], ["published:0.4.1","2026-02-23"], ["activatedDate","2026-01-15"]]) {
      this.store.sql.exec("UPDATE huihui_store_meta SET value=? WHERE name=?",value,key);
    }
    return true;
  }
  edit() {
    try { assertWritable(this.store); } catch(error) { return {status:error.status}; }
    const owner=this.store.one("SELECT id FROM accounts WHERE lookup='fixture-a'").id;
    const item=this.store.list(owner).find(i=>i.question==="迁移前的合成题");
    const archived=this.store.trash(owner).find(i=>i.question==="回收站中的合成题");
    if(!archived || !this.store.restore(owner,archived.id)) throw Error("fixture archive missing");
    this.store.put(owner,item.id,{...item,known:true,knownUpdated:2000});
    const newId="d4023ed4-0ad3-4ffd-ab98-8c701b0ddb01";
    this.store.put(owner,newId,{id:newId,question:"云端后来写入的合成题",created:1500,known:false,events:[]});
    const big=this.store.list(owner).find(i=>i.question==="长对话练习");
    this.store.remove(owner,big.id);
    this.store.restore(owner,big.id);
    const old=this.store.trash(owner).find(i=>i.question==="长对话历史");
    this.store.restore(owner,old.id);
    for(const [id,min] of [[big.id,2_000_000],[old.id,4_000_000]]) {
      this.store.setLabels(owner,id,{stage:"高中",subject:"数学",grade:""});
      const item=this.store.get(owner,id);
      if(new TextEncoder().encode(item.events[0].reply.answer).length<=min) throw Error("lost full answer");
      this.store.put(owner,id,{...item,known:true,knownUpdated:2000});
    }
    return {status:200};
  }
}

export default {
  async fetch(request,env) {
    const stub=env.NOTEBOOK.get(env.NOTEBOOK.idFromName("synthetic"));
    const path=new URL(request.url).pathname;
    if(path==="/v1/transfer") return stub.migration(request);
    if(path==="/fixture/historic-dates") return Response.json(await stub.historicDates());
    if(path==="/fixture/edit") return Response.json(await stub.edit());
    const deploy=/^\/fixture\/deploy\/(0\.4\.[01])\/([1-3])$/.exec(path);
    if(deploy) return Response.json(await stub.replaceBuild(deploy[1],deploy[2]));
    return new Response(null,{status:404});
  }
};
