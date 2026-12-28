import assert from "node:assert/strict";
import {createHash, generateKeyPairSync, sign} from "node:crypto";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {compileWorker, localWorker, seedPreview} from "../scripts/local-runtime.mjs";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {release} from "../build/release.js";
import {policy} from "../src/learning-policy.js";
import {responseBody} from "./learning-fixtures.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const origin = "https://notebook.example";
const picture = "b8e4ca73-f454-4cfd-b61a-59d24b03008f";
const record = "aade0663-8ccb-4f61-bbe9-b99b41eb076e";
const hash = value => createHash("sha256").update(value).digest();
const cookie = token => "__Host-huihui_open_session=" + token;

test("the actual public Worker serves its build, enforces its host and account, and identifies the deployed instance", {timeout:60000}, async t => {
  const modules = await compileWorker();
  const folder = await mkdtemp(path.join(tmpdir(), "huihui-public-http-"));
  t.after(() => rm(folder,{recursive:true,force:true}));
  const accessIssuer = "https://fixture.cloudflareaccess.com";
  const accessAud = "1".repeat(64);
  const accessEmail = "operator@example.test";
  const {privateKey, publicKey} = generateKeyPairSync("rsa", {modulusLength:2048});
  const cert = {...publicKey.export({format:"jwk"}), kid:"test", alg:"RS256"};
  const reviewerHeaders = (overrides = {}) => {
    const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = {iss:accessIssuer,aud:[accessAud],email:accessEmail,exp:Date.now()/1000+300,...overrides};
    const prefix = b64({alg:"RS256",kid:"test"}) + "." + b64(claims);
    return {"Cf-Access-Jwt-Assertion":prefix+"."+sign("RSA-SHA256",Buffer.from(prefix),privateKey).toString("base64url")};
  };
  const start = (scope, provider, webhook) => {
    const runtime = localWorker({
      modules, directory:path.join(folder,scope),
      bindings:{HUIHUI_ACCESS_ISSUER:accessIssuer,HUIHUI_ACCESS_AUD:accessAud,HUIHUI_ACTIVITY_REVIEWER:accessEmail,PUBLIC_HOST:"notebook.example",MIGRATION_SCOPE:scope,
        ...(provider && {HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic"}),...(webhook && {HUIHUI_ACTIVITY_SLACK_WEBHOOK:webhook})},
      outboundService:req => {
        if (req.url === accessIssuer+"/cdn-cgi/access/certs") return Response.json({keys:[cert]});
        if (provider) return provider(req);
        throw new Error("The HTTP regression must not use the network");
      }
    });
    t.after(() => runtime.dispose());
    return runtime;
  };
  const runtime = start("notebook-stage"), other = start("notebook-live");
  const request = (route, opts={}) => runtime.dispatchFetch(origin + route, opts);

  await t.test("the isolated preview creates one disposable login without an external service", async () => {
    const scope = "isolated-preview";
    let calls = 0;
    const app = localWorker({modules, directory:path.join(folder,scope),
      bindings:{PUBLIC_HOST:"notebook.example", MIGRATION_SCOPE:scope, HUIHUI_OPEN_PROVIDER:"offline", TEMPORARY_PREVIEW:"1", OPENAI_API_KEY:"unused"},
      outboundService:() => { calls++; throw new Error("Unexpected preview traffic"); }});
    t.after(() => app.dispose());
    const account = await seedPreview(app, scope, origin);
    const login = await app.dispatchFetch(origin + "/api/login", {method:"POST",
      headers:{Origin:origin,"Content-Type":"application/json","CF-Connecting-IP":"127.0.0.1"},
      body:JSON.stringify(account)});
    assert.equal(login.status,200);
    const user = await login.json();
    assert.equal(user.username,account.username);
    assert.equal(user.offline,true);
    assert.equal(user.temporaryPreview,true);
    assert.equal(user.voiceEnabled,false);
    assert.match(login.headers.get("set-cookie"),/^__Host-huihui_open_session=.+; Secure$/);
    const headers = {Cookie:login.headers.get("set-cookie").split(";")[0], Origin:origin,
      "Content-Type":"application/json","X-Notebook-User":user.userId};
    const question = {id:crypto.randomUUID(), question:"2 + 3 = ?", imageIds:[]};
    const saved = await app.dispatchFetch(origin + "/api/questions",{method:"POST",headers,body:JSON.stringify(question)});
    assert.equal(saved.status,200);
    assert.equal((await saved.json()).record.id,question.id);
    let item;
    for (let i=0; i<100; i++) {
      const result = await app.dispatchFetch(origin + "/api/records",{headers});
      item = (await result.json()).records[0];
      if (item.events[0].error) break;
      await new Promise(resolve => setTimeout(resolve,50));
    }
    assert.equal(item.question,question.question);
    assert.ok(item.events[0].error);
    assert.equal(calls,0);
    await assert.rejects(seedPreview(app, scope, origin), /fresh database/);
  });

  await t.test("landing and versioned assets use the uploaded bytes and expected caching", async () => {
    const home = await request("/");
    assert.equal(home.status,200,home.ok ? undefined : await home.text());
    assert.equal(home.headers.get("cache-control"),"no-cache");
    assert.ok((await home.text()).includes("/assets/"+release+"/entry.js"));
    for (const file of ["style.css","entry.js","favicon.ico"]) {
      const res = await request("/assets/"+release+"/"+file);
      assert.equal(res.status,200);
      assert.match(res.headers.get("cache-control"),/immutable/);
      assert.equal(res.headers.get("x-content-type-options"),"nosniff");
      assert.deepEqual(Buffer.from(await res.arrayBuffer()),await readFile(path.join(root,"build/assets",file)));
    }
    const stale = await request("/assets/"+"0".repeat(64)+"/entry.js",{redirect:"manual"});
    assert.equal(stale.status,307);
    assert.equal(stale.headers.get("location"),"/assets/"+release+"/entry.js");
    assert.equal((await request("/assets/wrong/entry.js")).status,404);
  });

  await t.test("host and origin checks run before the API and no public request reaches maintenance or owner RPCs", async () => {
    for (const url of ["http://notebook.example/api/session","https://other.example/api/session"]) {
      assert.equal((await runtime.dispatchFetch(url)).status,403);
    }
    for (const supplied of [undefined,"https://other.example"]) {
      const headers={"Content-Type":"application/json"};
      if (supplied) headers.Origin=supplied;
      assert.equal((await request("/api/login",{method:"POST",body:"{}",headers})).status,403);
    }
    for (const route of ["/v1/transfer","/v1/owner"]) {
      const res = await request(route, {method:"POST",headers:{Origin:origin,"Content-Type":"application/json","X-Huihui-Signature":"a".repeat(64)},body:"{}"});
      assert.ok(res.status===404 || res.status===405);
    }
  });

  await t.test("same package in distinct instances matches only its own expected identity, before and after activation", async () => {
    const firstHealth = await request("/api/health");
    assert.equal(firstHealth.status,503);
    const initial = await firstHealth.json();
    assert.equal(initial.state,"maintenance");
    assert.equal(initial.release,release);
    const expected = [];
    for (const [app, scope] of [[runtime,"notebook-stage"],[other,"notebook-live"]]) {
      const ns = await app.getDurableObjectNamespace("NOTEBOOK");
      expected.push(hash("huihui/cloudflare-instance/v1\n"+scope+"\n"+ns.idFromName("huihui").toString()).toString("hex"));
      const db = await app.unsafeGetDurableObjectStorage(scope,"HuihuiNotebook",{name:"huihui"});
      // An activated, empty notebook is a supported import. Other tests drive the signed transfer protocol.
      await db.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-11-27')");
    }
    assert.notEqual(expected[0],expected[1]);
    for (const [app,yes,no] of [[runtime,expected[0],expected[1]],[other,expected[1],expected[0]]]) {
      const one = await app.dispatchFetch(origin+"/api/health",{headers:{"X-Notebook-Instance":yes}});
      assert.equal(one.status,200);
      assert.equal(one.headers.get("X-Huihui-Hosting"),"cloudflare-workers");
      assert.equal((await one.json()).release,release);
      assert.equal((await app.dispatchFetch(origin+"/api/health",{headers:{"X-Notebook-Instance":no}})).status,412);
    }
  });

  await t.test("a reviewer signs in through the dedicated application after activation", async () => {
    const r = await request("/ops/activity",{headers:reviewerHeaders()});
    assert.equal(r.status,200, await r.text());
  });

  await t.test("empty accounts, imported cookies, account switching and private data are handled by the normal HTTP routes", async () => {
    assert.deepEqual(await (await request("/api/session")).json(),{userId:null,username:null,configured:false});
    assert.equal((await request("/api/records")).status,401);
    const db = await runtime.unsafeGetDurableObjectStorage("notebook-stage","HuihuiNotebook",{name:"huihui"});
    const tokenA="a".repeat(43),tokenB="b".repeat(43);
    for (const [uid,token] of [["student-a",tokenA],["student-b",tokenB]]) {
      await db.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,uid,uid);
      await db.exec("INSERT INTO sessions(digest,uid,expires) VALUES(?,?,?)",hash(token),uid,Math.floor(Date.now()/1000)+3600);
    }
    await db.exec("INSERT INTO pictures(uid,id,jpeg) VALUES(?,?,?)","student-a",picture,new Uint8Array([255,216,255,217]));
    await db.exec("INSERT INTO records(uid,id,body) VALUES(?,?,?)","student-a",record,JSON.stringify({id:record,question:"合成题",known:false,created:1,events:[]}));
    const a={Cookie:cookie(tokenA),"X-Notebook-User":"student-a"}, b={Cookie:cookie(tokenB),"X-Notebook-User":"student-b"};
    const session = await (await request("/api/session",{headers:a})).json();
    assert.equal(session.userId,"student-a");
    assert.equal(session.operationFeedback,true);
    assert.equal(session.offline,true);
    assert.equal(session.voiceEnabled,false);
    for (const headers of [a,{...a,"Cf-Access-Authenticated-User-Email":accessEmail},reviewerHeaders({email:"other@example.test"}),
        reviewerHeaders({aud:["wrong"]}),reviewerHeaders({exp:1}),reviewerHeaders({nbf:Date.now()/1000+60}),
        {"Cf-Access-Jwt-Assertion":reviewerHeaders()["Cf-Access-Jwt-Assertion"].slice(0,-10)+"AAAAAAAAAA"}]) {
      assert.equal((await request("/ops/activity",{headers})).status,403);
      assert.equal((await request("/ops/activity/image?id="+picture,{headers})).status,403);
    }
    const admin = reviewerHeaders();
    const overview = await request("/ops/activity",{headers:admin});
    assert.equal(overview.status,200);
    assert.match(overview.headers.get("Cache-Control"),/no-store/);
    assert.match(await overview.text(),/使用动态/);
    const reports = await db.exec("SELECT ref FROM activity_events WHERE action='active'");
    const activeRef = reports[0].ref;
    const details = await request("/ops/activity?ref="+activeRef,{headers:admin});
    assert.equal(details.status,200);
    assert.equal((await db.exec("SELECT count(*) AS n FROM activity_audit WHERE ref=?",activeRef))[0].n,1);
    assert.equal((await request("/ops/activity/image?ref="+activeRef+"&id="+picture,{headers:admin})).status,404);

    const feedback = {method:"POST",body:JSON.stringify({recordId:record,eventId:picture,signal:"error_visible"})};
    assert.equal((await request("/api/operations/feedback",{...feedback,headers:{Origin:origin}})).status,401);
    assert.equal((await request("/api/operations/feedback",{...feedback,headers:{...a,Origin:origin,"X-Notebook-User":"student-b"}})).status,403);
    assert.equal((await (await request("/api/records",{headers:a})).json()).records.length,1);
    assert.deepEqual((await (await request("/api/records",{headers:b})).json()).records,[]);
    assert.equal((await request("/api/records",{headers:{Cookie:cookie(tokenA),"X-Notebook-User":"student-b"}})).status,403);
    assert.equal((await request("/api/pictures/"+picture,{headers:b})).status,404);
    assert.equal((await request("/api/pictures/"+picture,{headers:a})).status,200);
    assert.equal((await request("/api/records",{headers:{...a,Cookie:cookie(tokenA)+"; "+cookie(tokenB)}})).status,401);
    assert.equal((await request("/api/administration",{headers:a})).status,404);
  });

  await t.test("voice routes bind the current account, restrict media, and keep credentials and provider metadata private", async ()=>{
    const scope="voice-test",uid="voice-student",token="v".repeat(43);
    const calls=[];
    const app=start(scope,async req=>{
      calls.push(req.url);
      assert.equal(req.headers.get("Authorization"),"Bearer synthetic");
      if(req.url.endsWith("/transcriptions")){
        const form=await req.formData();
        assert.equal(form.get("model"),"gpt-transcribe");
        assert.equal(form.get("file").size,100);
        return Response.json({text:" 追问 ",metadata:"private"});
      }
      const data=await req.json();
      if(req.url.endsWith("/sessions")){
        assert.equal(data.session.model,"gpt-live-1.2");
        assert.match(data.session.input[0].content[0].text,/合成题/);
        return Response.json({session:{id:"private"},transport:{sdp:"v=0\r\n"}},{status:201});
      }
      assert.equal(data.store,false);
      return Response.json({status:"completed",output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"提示"}]}]});
    });
    await app.dispatchFetch(origin+"/api/health");
    const db=await app.unsafeGetDurableObjectStorage(scope,"HuihuiNotebook",{name:"huihui"});
    await db.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-12-03')");
    await db.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,uid,uid);
    await db.exec("INSERT INTO sessions(digest,uid,expires) VALUES(?,?,?)",hash(token),uid,Math.floor(Date.now()/1000)+3600);
    await db.exec("INSERT INTO records(uid,id,body) VALUES(?,?,?)",uid,record,JSON.stringify({id:record,question:"合成题",known:false,created:1,events:[{mode:"solve",reply:{answer:"步骤"}}]}));
    await db.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''",uid,record);
    const post=(path,data,as=uid)=>app.dispatchFetch(origin+"/api/voice/"+path,{method:"POST",headers:{
      Origin:origin,Cookie:cookie(token),"X-Notebook-User":as,"Content-Type":"application/json"},body:JSON.stringify(data)});
    const online=await app.dispatchFetch(origin+"/api/session",{headers:{Cookie:cookie(token)}});
    const session=await online.json();
    assert.equal(session.offline,false);
    assert.equal(session.voiceEnabled,true);
    const offer={id:record,screen:"第1段",sdp:"v=0\r\nm=audio 9\r\n"};
    assert.equal((await post("call",offer,"other")).status,403);
    assert.equal((await post("call",{...offer,id:crypto.randomUUID()})).status,409);
    assert.equal((await post("call",{...offer,sdp:offer.sdp+"m=video 9\r\n"})).status,400);
    assert.equal(calls.length,0);
    assert.deepEqual(await (await post("call",offer)).json(),{sdp:"v=0\r\n"});
    assert.deepEqual(await (await post("dictate",{format:"webm",audio:Buffer.alloc(100).toString("base64")})).json(),{text:"追问"});
    for (const action of ["check","notes"]) {
      assert.deepEqual(await (await post(action,{id:record,dialogue:"核对"})).json(),{text:"提示"});
    }
    assert.equal(calls.length,4);
  });

  await t.test("student uploads and grades a private packet through the Worker and SQLite alarm", async () => {
    const scope="batch-test", token="h".repeat(43), uid="batch-student", bid=crypto.randomUUID();
    const result={title:"数学周测",items:[{number:"1",question:"求高 AD。",studentAnswer:"10",feedback:"相似三角形给出 12。",
      status:"wrong",page:1,inkPage:2,box:[0.1,0.1,0.3,0.3]}],pageChecks:[{page:1,numbers:["1"]}]};
    let reviews=0,oddAttempts=0,homeworkCalls=0;
    const queuedHomework=[];
    const webhook="https://hooks.slack.com/services/T000TEST/B000TEST/Synthetic",alerts=[];
    const finishReview=Promise.withResolvers();
    const app=start(scope,async req=>{
      if (req.url===webhook) {
        alerts.push({text:(await req.json()).text,oddAttempts});
        return new Response("ok");
      }
      const payload=await req.json(),material=JSON.parse(payload.input[0].content[0].text);
      if(material.action==="review") {
        if (material.kind==="homework") {
          homeworkCalls++;
          return Response.json(responseBody(JSON.stringify({title:"",items:[],pageChecks:[{page:1,numbers:[],complete:true,jumpVerified:false}]})));
        }
        reviews++;
        assert.equal(payload.model,"gpt-6.3-astra");assert.equal(payload.reasoning.effort,"xhigh");
        assert.equal(payload.input[0].content.length,3);
        if (material.targetStartPages[0]===2) {
          return Response.json(responseBody(JSON.stringify({title:"",items:[],pageChecks:[{page:2,numbers:[]}]})));
        }
        if(++oddAttempts===1) return new Response("synthetic temporary outage",{status:503});
        assert.equal(payload.stream,true);
        return new Response(new ReadableStream({start(controller) {
          const emit=event=>controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify(event)+"\n\n"));
          emit({type:"response.output_item.added",item:{id:"review",type:"message",role:"assistant"}});
          emit({type:"response.output_text.delta",item_id:"review",delta:JSON.stringify(result)});
          finishReview.promise.then(()=>{
            emit({type:"response.completed",response:responseBody(JSON.stringify(result))});
            controller.close();
          });
        }}),{headers:{"Content-Type":"text/event-stream"}});
      }
      return Response.json({error:{code:"synthetic_offline"}},{status:403});
    },webhook);
    const route="/api/batches/"+bid;
    const headers={Cookie:cookie(token),Origin:origin,"Content-Type":"application/json","X-Notebook-User":uid};
    const api=(path,method="GET",body,override={})=>app.dispatchFetch(origin+path,{method,headers:{...headers,...override},...(body&&{body:JSON.stringify(body)})});
    await app.dispatchFetch(origin+"/api/health");
    const db=await app.unsafeGetDurableObjectStorage(scope,"HuihuiNotebook",{name:"huihui"});
    await db.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-12-03')");
    await db.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,uid,uid);
    await db.exec("INSERT INTO sessions(digest,uid,expires) VALUES(?,?,?)",hash(token),uid,Math.floor(Date.now()/1000)+3600);
    const pages=[];
    for(const name of ["question","diagram"]) {
      const pictureId=crypto.randomUUID(),jpeg=await readFile(path.join(root,"tests/fixtures/geometry/"+name+".jpg"));
      assert.equal((await api("/api/pictures/"+pictureId,"PUT",{url:"data:image/jpeg;base64,"+jpeg.toString("base64")})).status,200);
      pages.push({pictureId});
    }
    const body={kind:"exam",pages,title:""};
    assert.equal((await api(route,"PUT",body,{"X-Notebook-User":"other"})).status,403);
    assert.equal((await api(route,"PUT",body,{Origin:"https://elsewhere.example"})).status,403);
    const submitted=await api(route,"PUT",body);
    assert.equal(submitted.status,200);
    const queued=(await submitted.json()).batch.progress;
    assert.equal(queued.action,"review");
    assert.deepEqual([queued.fromPage,queued.toPage,queued.reviewedCount,queued.retrying],[1,2,0,false]);
    assert.ok(queued.startedAt>0);
    let batch,sawRetry=false,sawCount=false;
    try {
      for(let i=0;i<250;i++) {
        batch=(await (await api(route)).json()).batch;
        if(batch.progress?.retrying) sawRetry=true;
        if(!sawCount && batch.progress?.reviewedCount===1) {
          const history=(await (await api("/api/batches")).json()).batches;
          assert.deepEqual(history[0].progress,batch.progress);
          assert.equal(batch.progress.startedAt,queued.startedAt);
          assert.deepEqual(batch.items,[]);
          assert.equal(batch.progress.verifiedItems,undefined);
          assert.equal(batch.wrongCount,0);
          assert.deepEqual((await (await api("/api/records")).json()).records,[]);
          // Hold the exam response open while admitting four other submissions through the real HTTP route.
          for(let j=0;j<4;j++) {
            const route="/api/batches/"+crypto.randomUUID(),body={kind:"homework",title:"",pages:pages.slice(0,1)};
            const receipt=(await (await api(route,"PUT",body)).json()).batch;
            assert.equal(receipt.status,"queued");assert.equal(receipt.progress.queuePosition,j+2);
            assert.deepEqual(receipt.progress.verifiedItems,[]);
            assert.equal((await (await api(route,"PUT",body)).json()).batch.id,receipt.id);
            queuedHomework.push(route);
          }
          assert.equal(homeworkCalls,0);
          sawCount=true;
          finishReview.resolve();
        }
        if(batch.status==="ready"||batch.status==="failed") break;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
    } finally {
      finishReview.resolve();
    }
    assert.ok(sawCount,"A second HTTP request must see the count before the model response ends");
    assert.equal(batch.status,"ready",batch.error);assert.equal(batch.items[0].inkPage,2);
    assert.equal(reviews,3);assert.ok(sawRetry);assert.equal(batch.progress,null);
    assert.equal(alerts.length,1);
    assert.equal(alerts[0].oddAttempts,1);
    assert.match(alerts[0].text,/^会会告警 · 后台仍在处理[\s\S]*整理考卷/);
    assert.doesNotMatch(alerts[0].text,/synthetic|batch-student|数学周测|求高/);
    // No client polls or restarts the four receipts. The alarm drains them on its own.
    for(let j=0;j<100;j++) {
      const [row]=await db.exec("SELECT COUNT(*) AS n FROM study_batches WHERE uid=? AND json_extract(body,'$.status')='ready'",uid);
      if (row.n===5) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(homeworkCalls,4);
    for(const route of queuedHomework) assert.equal((await (await api(route)).json()).batch.status,"ready");
    const records=(await (await api("/api/records")).json()).records;
    assert.deepEqual(records[0].imageIds,pages.map(p=>p.pictureId));
    assert.equal(records[0].id,batch.items[0].recordId);
    const dismiss={requestId:crypto.randomUUID(),action:"dismiss",itemId:batch.items[0].id};
    for(let i=0;i<2;i++) assert.equal((await api(route+"/actions","POST",dismiss)).status,200);
    assert.equal((await (await api("/api/trash")).json()).records[0].id,records[0].id);
    assert.equal((await (await api("/api/batches")).json()).batches[0].wrongCount,0);
    assert.equal((await api("/api/pictures/"+pages[0].pictureId,"DELETE")).status,400);
  });

  await t.test("an authenticated student prepares, answers and reveals a practice through the deployed HTTP interface", async () => {
    const question = "一盒彩笔平均分给 3 人，每人 4 支。一共有几支？";
    const nextQuestion = "有 12 支彩笔，把它们分成一样多的两组，列出每组的数量。";
    const reference = {referenceAnswer:"3 × 4 = 12 支。",gradingCriteria:"乘法的含义与单位"};
    const calls = [], practiceInputs = [], followupInstructions = [];
    const answerURL = "data:image/jpeg;base64," + (await readFile(path.join(root, "tests/fixtures/geometry/question.jpg"))).toString("base64");
    const practiceRuntime = start("practice-test", async request => {
      assert.equal(request.url, "https://api.openai.com/v1/responses");
      const body = await request.json(), input = JSON.parse(body.input[0].content[0].text);
      calls.push(input.mode);
      if (input.mode === "practice") {
        practiceInputs.push(input);
        const output = input.practiceNumber === 2
          ? { question:nextQuestion,referenceAnswer:"6 支。",gradingCriteria:"能平分成两组。" } : {question,...reference};
        return Response.json(responseBody(JSON.stringify(output)));
      }
      if (input.mode === "followup") {
        followupInstructions.push(body.instructions);
        return Response.json(responseBody(input.message === "再出一道同类题。" ? "回到原题即可准备下一道练习。" : "用分彩笔解释这一步。"));
      }
      assert.equal(input.message, "");
      assert.deepEqual(body.input[0].content.slice(1).map(part => part.image_url), [answerURL]);
      return Response.json(responseBody(JSON.stringify({needsReview:false,verdict:"correct",feedback:"正确，共 12 支。"})));
    });
    const headers = {Cookie:cookie("p".repeat(43)), Origin:origin, "Content-Type":"application/json", "X-Notebook-User":"practice-student"};
    const api = async (route, method="GET", body) => {
      const res = await practiceRuntime.dispatchFetch(origin+route, {method, headers, ...(body && {body:JSON.stringify(body)})});
      assert.ok(res.ok, "Unexpected HTTP "+res.status+" on "+route);
      return {status:res.status, data:await res.json()};
    };
    await practiceRuntime.dispatchFetch(origin+"/api/health");
    const db = await practiceRuntime.unsafeGetDurableObjectStorage("practice-test","HuihuiNotebook",{name:"huihui"});
    await db.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-11-27')");
    await db.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES('practice-student','student','student',zeroblob(16),zeroblob(32))");
    await db.exec("INSERT INTO sessions(digest,uid,expires) VALUES(?,'practice-student',?)",hash("p".repeat(43)),Math.floor(Date.now()/1000)+3600);
    const motherAnswer = "原讲解：把两组相同数量相加。", motherFollowup = "怎样看出两组相同？";
    const pack = answer => ({answer, steps:[], tip:""});
    const item = {id:crypto.randomUUID(),question:"求 3＋3。",known:false,created:1,events:[
      {id:crypto.randomUUID(),created:1,mode:"solve",reply:pack(motherAnswer)},
      {id:crypto.randomUUID(),created:2,mode:"followup",message:motherFollowup,reply:pack("两组各有三支。")},
    ]};
    await db.exec("INSERT INTO records(uid,id,body) VALUES('practice-student',?,?)",item.id,JSON.stringify(item));
    await db.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid='practice-student' AND rid=? AND eid=''",item.id);
    const append = async (fields, override = {}, enqueueOnSave = false) => {
      const record = (await api("/api/records")).data.records[0];
      const event = {id:crypto.randomUUID(),created:Date.now(),recentRequestedAt:Date.now(),...fields};
      record.events.push(event);
      if (enqueueOnSave) {
        const write=()=>practiceRuntime.dispatchFetch(origin+"/api/records/"+item.id,{method:"PUT",
          headers:{...headers,"X-Huihui-Enqueue":event.id},body:JSON.stringify(record)});
        await (await write()).arrayBuffer(); // The tab loses the response. Neither a status poll nor /api/tutor starts this job.
        for (let i=0;i<100;i++) {
          const [row]=await db.exec("SELECT json_extract(e.value,'$.reply.answer') AS answer FROM records r,json_each(r.body,'$.events') e "+
            "WHERE r.uid='practice-student' AND r.id=? AND json_extract(e.value,'$.id')=?",item.id,event.id);
          if (row?.answer) break;
          if (i===99) assert.fail("Saving a marked turn did not start it in the background");
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        const repeated=await write();
        return {event,sent:{status:repeated.status,data:await repeated.json()}};
      }
      await api("/api/records/"+item.id,"PUT",record);
      const body = {recordId:item.id,eventId:event.id,mode:event.mode,...override};
      return {event, sent:await api("/api/tutor","POST",body)};
    };
    const done = async id => {
      for (let poll=0; poll<100; poll++) {
        const {data} = await api("/api/tutor/"+item.id+"/"+id);
        if (data.state !== "pending") { assert.equal(data.state,"done"); return data.reply; }
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.fail("The persisted practice job never finished");
    };
    const practice = await append({mode:"practice"},{},true);
    assert.deepEqual(practice.sent,{status:200,data:{ok:true}});
    assert.deepEqual(await done(practice.event.id), {answer:question,steps:[],tip:""});
    for(let i=0;i<2;i++) await api("/api/operations/feedback","POST",{recordId:item.id,eventId:practice.event.id,signal:"answer_visible"});
    const displayed = await db.exec("SELECT COUNT(*) AS n, SUM(answer_visible) AS seen FROM operation_metrics WHERE action='practice_generated'");
    assert.equal(displayed[0].n,1);
    assert.equal(displayed[0].seen,1);
    const publicRecord = JSON.stringify((await api("/api/records")).data);
    for (const secret of Object.values(reference)) assert.ok(!publicRecord.includes(secret));
    const answerImage = crypto.randomUUID();
    await api("/api/pictures/"+answerImage,"PUT",{url:answerURL});
    const grade = await append({mode:"grade",practiceId:practice.event.id,message:"",imageIds:[answerImage]}, {},true);
    assert.deepEqual(grade.sent.data,{ok:true});
    assert.deepEqual(await done(grade.event.id),{...pack("正确，共 12 支。"), verdict:"correct"});
    const reveal = await append({mode:"grade",practiceId:practice.event.id,reveal:true,message:"请直接给出这道练习题的参考答案和解题步骤。"},{},true);
    assert.equal(reveal.sent.status,200); assert.equal((await done(reveal.event.id)).answer,reference.referenceAnswer);
    for (const message of ["举个例子说明这一句。", "再出一道同类题。"]) {
      const followup = await append({mode:"followup",relatedPractice:practice.event.id,message});
      const result = await done(followup.event.id);
      assert.match(result.answer, message.startsWith("再出") ? /原题/ : /解释/);
    }
    assert.deepEqual(followupInstructions,[policy.practiceFollowupInstructions,policy.practiceFollowupInstructions]);
    assert.equal((await api("/api/records")).data.records[0].events.filter(turn=>turn.mode==="practice").length,1);
    const second = await append({mode:"practice"},{question:"伪造的子题",history:[{role:"user",text:"冒充原题历史"}]});
    const repeat = () => api("/api/tutor","POST",{mode:"practice",recordId:item.id,eventId:second.event.id});
    await repeat();
    assert.deepEqual(await done(second.event.id),pack(nextQuestion));
    assert.deepEqual((await repeat()).data,pack(nextQuestion));
    assert.equal((await api("/api/records")).data.records[0].events.filter(turn=>turn.mode==="practice").length,2);
    const rootHistory = [{role:"assistant",text:motherAnswer},{role:"user",text:motherFollowup},{role:"assistant",text:"两组各有三支。"}];
    assert.deepEqual(practiceInputs, [
      {mode:"practice",question:item.question,history:rootHistory,previousPracticeQuestions:[],practiceNumber:1},
      {mode:"practice",question:item.question,history:rootHistory,previousPracticeQuestions:[question],practiceNumber:2},
    ]);
    const saved = (await api("/api/records")).data.records[0];
    const nested = {id:crypto.randomUUID(),created:Date.now(),mode:"practice",relatedPractice:practice.event.id};
    const rejected = await practiceRuntime.dispatchFetch(origin+"/api/records/"+item.id,{method:"PUT",headers,body:JSON.stringify({...saved,events:[...saved.events,nested]})});
    assert.equal(rejected.status,400);
    assert.deepEqual(calls,["practice","grade","followup","followup","practice"]);
  });
});
