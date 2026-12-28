import test from "node:test";
import assert from "node:assert/strict";
import {realpath} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import path from "node:path";

const root=fileURLToPath(new URL("../",import.meta.url));
const wrangler=createRequire(await realpath(path.join(root,"node_modules/wrangler/package.json")));

test("workerd posts redacted messages and blocks a Slack redirect before sending to the new destination", {timeout:30000}, async t=>{
  const {Miniflare,convertV4MiniflareOptions}=wrangler("miniflare");
  const built=await wrangler("esbuild").build({bundle:true,format:"esm",platform:"browser",conditions:["workerd","worker"],
    external:["node:*","cloudflare:*"],write:false,stdin:{resolveDir:root,contents:`
      import {DurableObject} from "cloudflare:workers";
      import {ActivityDelivery} from "./src/activity-delivery.js";
      import {ActivityStore} from "./src/activity-store.js";
      import {NotebookStore} from "./src/notebook.js";
      export class Lab extends DurableObject {
        async exercise(){
          const store=new NotebookStore(this.ctx.storage);
          const activities=new ActivityStore(store);
          activities.track({uid:"private-fixture",ref:"a".repeat(24),action:"solve",labels:{subject:"数学",topics:["PRIVATE"]}});
          const delivery=new ActivityDelivery(store,activities,this.env);
          await delivery.tick();return delivery.status();
        }
      }
      export default {async fetch(r,env){return Response.json(await env.LAB.getByName("fixture").exercise());}};
    `}});
  const calls=[],destination="https://hooks.slack.com/services/T000TEST/B000TEST/Synthetic";
  const runtime=new Miniflare(convertV4MiniflareOptions({cf:false,name:"activity-delivery-fixture",host:"127.0.0.1",port:0,
    compatibilityDate:"2026-08-26",compatibilityFlags:["nodejs_compat"],modules:[{type:"ESModule",path:"index.js",contents:built.outputFiles[0].text}],
    bindings:{PUBLIC_HOST:"notebook.example",HUIHUI_ACTIVITY_SLACK_WEBHOOK:destination},durableObjects:{LAB:{className:"Lab",useSQLite:true}},
    outboundService:async req=>{
      calls.push({url:req.url,body:await req.text()});assert.equal(req.url,destination);
      return calls.length===1 ? new Response("ok") : Response.redirect("https://never-contact.invalid/other",302);
    },
  }));
  t.after(()=>runtime.dispose());
  const res=await runtime.dispatchFetch("http://fixture.invalid/test");
  assert.equal(res.status,200);const state=await res.json();
  assert.deepEqual(calls.map(call=>call.url),[destination,destination]);
  assert.ok(calls.every(call=>!call.body.includes("PRIVATE") && !call.body.includes("private-fixture")));
  assert.ok(state.lastDeliveredAt);assert.equal(state.lastError,"redirect_rejected");assert.equal(state.failed,1);assert.equal(state.pending,0);
});
