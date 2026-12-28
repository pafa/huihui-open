import {Voice, voiceEnabled} from "./voice.js";
import {configured} from "./compatible.js";
import {DurableObject} from "cloudflare:workers";
import {createHash} from "node:crypto";
import {changelog, release, version} from "../build/release.js";
import {activityReviewer} from "./activity-access.js";
import {activityPage} from "./activity-page.js";
import {ActivityDelivery} from "./activity-delivery.js";
import {Auth, readProfile, saveProfile, getAvatar, verifyJpeg} from "./auth.js";
import {failure, HttpError, QueueFull, json, publicHeaders, readObject, toBase64} from "./http.js";
import {Batches} from "./batches.js";
import {Learning} from "./learning.js";
import {assertWritable, handleMigration, migrationFrozen} from "./migrate.js";
import {NotebookStore} from "./notebook.js";

const SESSION = "__Host-huihui_open_session";
const id = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const recordRoute = new RegExp(`^/api/(records|pictures)/(${id})$`);
const batchRoute = new RegExp(`^/api/batches/(${id})(/actions)?$`);
const restoreRoute = new RegExp(`^/api/trash/(${id})/restore$`);
const readRoute = new RegExp(`^/api/records/(${id})/read/(${id})$`);
const confirmRoute = new RegExp(`^/api/records/(${id})/confirm$`);
const jobRoute = new RegExp(`^/api/tutor/(${id})/(${id})$`);
const versioned = /^\/assets\/([a-f0-9]{64})\/((?:vendor\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:js|css|png|ico))$/;
const safe = new Set(["GET", "HEAD"]);

function signedIn(session, env) {
  return {...session, operationFeedback:true, offline:!configured(env), voiceEnabled:voiceEnabled(env),
    ...(env.TEMPORARY_PREVIEW === "1" ? {temporaryPreview:true} : {})};
}

function sessionCookie(token) {
  return `${SESSION}=${token}; Path=/; Max-Age=${token ? 604800 : 0}; HttpOnly; SameSite=Strict; Secure`;
}

function readCookie(request) {
  const prefix = SESSION + "=";
  const values = (request.headers.get("cookie") || "").split(";").map(v => v.trim()).filter(v => v.startsWith(prefix));
  return values.length === 1 ? values[0].slice(prefix.length) : "";
}

async function asset(request, env, url) {
  if (!safe.has(request.method)) throw new HttpError(405, "不支持此操作。");
  const match = versioned.exec(url.pathname);
  if (url.pathname.startsWith("/assets/") && !match) throw new HttpError(404, "页面不存在。");
  if (match && match[1] !== release) {
    const headers = publicHeaders({"Cache-Control":"no-store", Location:`/assets/${release}/${match[2]}`});
    return new Response(null, {status:307, headers});
  }
  const file = new URL(url);
  if (match) file.pathname = "/" + match[2];
  if (file.pathname === "/") file.pathname = "/index.html";
  const response = await env.ASSETS.fetch(new Request(file, request));
  const headers = publicHeaders(response.headers);
  if (file.pathname === "/vendor/pdfjs-5.6.205/pdf.worker.js") {
    headers.set("Content-Security-Policy", "script-src 'self' 'wasm-unsafe-eval'; " + headers.get("Content-Security-Policy"));
  }
  headers.set("Cache-Control", response.ok && match ? "public, max-age=31536000, immutable" : "no-cache");
  if (file.pathname.endsWith(".ico") && response.ok) headers.set("Content-Type", "image/vnd.microsoft.icon");
  return new Response(request.method === "HEAD" ? null : response.body, {status:response.status, headers});
}

export default {
  async scheduled(controller, env, ctx) {
    // The deployer's Cron Trigger controls scheduling. Every instance prunes its own activity.
    ctx.waitUntil(env.NOTEBOOK.getByName("huihui").activityTick());
  },
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== "https:" || url.host !== env.PUBLIC_HOST || url.username || url.password) {
        throw new HttpError(403, "请从会会页面访问。");
      }
      const origin = request.headers.get("origin");
      if (origin !== url.origin && (origin !== null || !safe.has(request.method))) {
        throw new HttpError(403, "请从会会页面访问。");
      }
      if (url.pathname === "/ops/activity" || url.pathname.startsWith("/ops/activity/")) {
        if (request.method !== "GET") throw new HttpError(405, "运维页面只可读取。");
        return await env.NOTEBOOK.getByName("huihui").fetch(request);
      }
      if (!url.pathname.startsWith("/api/")) return await asset(request, env, url);
      const headers = new Headers(request.headers);
      headers.delete("X-Huihui-Source");
      // Cloudflare supplies CF-Connecting-IP at the public edge. The notebook has no public route of its own.
      headers.set("X-Huihui-Source", request.headers.get("CF-Connecting-IP") || "unknown");
      const notebook = env.NOTEBOOK.getByName("huihui");
      return await notebook.fetch(new Request(request, {headers}));
    } catch (error) {
      return failure(error);
    }
  }
};

export class HuihuiNotebook extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.instance = createHash("sha256")
      .update("huihui/cloudflare-instance/v1\n" + env.MIGRATION_SCOPE + "\n" + ctx.id.toString())
      .digest("hex");
    this.store = new NotebookStore(ctx.storage);
    this.voice = new Voice();
    this.auth = new Auth(ctx.storage);
    this.batches = new Batches(this.store);
    this.learning = new Learning(ctx, env, this.store, version, this.batches);
    this.activity = this.learning.activity;
    this.store.onMastery = (uid, rid, known) => this.activity.capture({uid,rid,action:"mastery",value:known ? "familiar" : "unfamiliar"});
    this.writers = 0;
    this.delivery = null;
    this.delivering = false;
    // Enqueue even while a send is in flight. The current sender or cron can
    // then deliver the alert without making the student's request wait on Slack.
    this.batches.onError = this.learning.onError = (ref,reason) => ctx.waitUntil(Promise.resolve().then(async () => {
      if (!this.env.HUIHUI_ACTIVITY_SLACK_WEBHOOK || migrationFrozen(this.store)) return;
      const delivery=this.notifier();
      delivery.registerError(ref,reason);
      if (this.delivering) return;
      this.delivering = true;
      try {
        await delivery.drain(true);
      } finally { this.delivering = false; }
    }).catch(() => console.warn({message:"huihui.error_notification_deferred"})));
  }

  notifier() {
    return this.delivery ??= new ActivityDelivery(this.store, this.activity, this.env);
  }

  async activityTick() {
    if (this.delivering || migrationFrozen(this.store)) return;
    this.delivering = true;
    try {
      this.activity.prune();
      if (this.env.HUIHUI_ACTIVITY_SLACK_WEBHOOK) await this.notifier().tick();
    } finally { this.delivering = false; }
  }

  async activityView(request) {
    const actor = await activityReviewer(request, this.env);
    if (migrationFrozen(this.store)) throw new HttpError(503, "学习记录正在维护，请稍后查看。");
    const url = new URL(request.url);
    const query = url.searchParams;
    const ref = query.get("ref");
    if (url.pathname === "/ops/activity/image") {
      const bytes = this.activity.image(ref, query.get("id"), actor);
      if (!bytes) throw new HttpError(404, "这张题图已不可用。");
      return new Response(bytes,{headers:publicHeaders({"Content-Type":"image/jpeg","Cache-Control":"private, no-store","X-Robots-Tag":"noindex, nofollow"})});
    }
    if (url.pathname !== "/ops/activity") throw new HttpError(404, "找不到此页面。");
    if (query.has("ref")) return activityPage({detail:this.activity.detail(ref, actor)}, url);
    const listing = this.activity.list(Object.fromEntries(query));
    const day = query.get("day");
    const daily = day && !["status","action","accountRef"].some(key => query.get(key)) ? this.activity.daily(day) : null;
    return activityPage({listing, daily, accounts:this.activity.accounts(), delivery:this.notifier().status(),
      audit:this.activity.audit({cursor:query.get("auditCursor")})},url);
  }

  async migration(request) {
    const result = await handleMigration(this.store, this.env, request,
      () => this.writers > 0 || this.delivering || this.learning.hasActive(), version, release, this.instance);
    if (!migrationFrozen(this.store)) await this.learning.schedule();
    return result;
  }

  async alarm() {
    if (!migrationFrozen(this.store)) await this.learning.alarm();
  }

  async fetch(request) {
    const writing = !safe.has(request.method);
    if (writing) this.writers++;
    try {
      return await this.api(request);
    } catch (error) {
      return failure(error);
    } finally {
      if (writing) this.writers--;
    }
  }

  async api(request) {
    const {pathname:path} = new URL(request.url);
    const verb = request.method;
    if (path === "/ops/activity" || path.startsWith("/ops/activity/")) {
      if (verb !== "GET") throw new HttpError(405, "运维页面只可读取。");
      return this.activityView(request);
    }
    if (path === "/api/health" && verb === "GET") {
      const expected = request.headers.get("X-Notebook-Instance");
      if (expected !== null && expected !== this.instance) throw new HttpError(412, "服务不匹配。");
      const hosting = {"X-Huihui-Hosting":"cloudflare-workers"};
      if (migrationFrozen(this.store)) return json({product:"huihui", release, version, state:"maintenance"}, 503, {...hosting,"Retry-After":"30"});
      return json({product:"huihui", release, version}, 200, hosting);
    }
    if (migrationFrozen(this.store)) throw new HttpError(503, "正在迁移学习记录，请稍后刷新。");
    const token = readCookie(request);
    if (path === "/api/login" && verb === "POST") {
      const data = await readObject(request, 32768);
      assertWritable(this.store);
      let logged;
      try {
        logged = await this.auth.login(data.username, data.password, request.headers.get("X-Huihui-Source"), token, request.headers.get("User-Agent"));
      } catch (error) {
        if (error.status === 401 || error.status === 429) {
          const limited = error.status === 429;
          // Aggregate rejected attempts per minute. Never index unverified account names or network addresses.
          const ref = createHash("sha256").update("huihui.login/v1/" + error.status + "/" + Math.floor(Date.now()/60000)).digest("hex").slice(0,24);
          this.activity.capture({ref,action:limited ? "rate_limit" : "login",status:"failed",reason:limited ? "rate_limit" : "authentication"});
        }
        throw error;
      }
      this.activity.capture({uid:logged.session.userId,action:"login"});
      return json(signedIn(logged.session, this.env), 200, {"Set-Cookie":sessionCookie(logged.token)});
    }
    const session = await this.auth.session(token);
    if (path === "/api/session" && verb === "GET") {
      if (session.userId) this.activity.capture({uid:session.userId,action:"active"});
      return json(session.userId ? signedIn(session, this.env) : session);
    }
    const uid = session.userId;
    if (!uid) throw new HttpError(401, "请先登录。");
    if (path === "/api/changelog" && verb === "GET") {
      const dates = new Map([...this.store.sql.exec(
        "SELECT substr(name,11) AS version,value FROM huihui_store_meta WHERE name GLOB 'published:*'"
      )].map(row => [row.version,row.value]));
      const feed = structuredClone(changelog);
      for (const item of feed.releases) if (dates.has(item.version)) item.date = dates.get(item.version);
      if (dates.has(feed.candidate)) feed.candidate = null;
      return json(feed);
    }
    if (verb === "GET" && path === `/api/profile/${uid}/avatar`) {
      const avatar = getAvatar(this.ctx.storage, uid);
      if (!avatar) throw new HttpError(404, "该账号使用默认头像。");
      return new Response(avatar, {headers:publicHeaders({"Content-Type":"image/jpeg","Cache-Control":"private, no-store"})});
    }
    if (request.headers.get("X-Notebook-User") !== uid) throw new HttpError(403,"当前登录账号已变化，请刷新页面。");
    const authorizeWrite = () => {
      assertWritable(this.store);
      if (this.auth.currentUser(token)?.id !== uid) throw new HttpError(401,"请先登录。");
    };
    const speech = /^\/api\/voice\/(dictate|call|check|notes)$/.exec(path);
    if (speech && verb==="POST") {
      const body = await readObject(request,speech[1]==="dictate"?2800100:100000);
      authorizeWrite();
      const result = await this.voice.run(speech[1],body,this.store,uid,this.env);
      authorizeWrite();
      return json(result);
    }
    const batch = batchRoute.exec(path);
    if (verb==="GET" && (path==="/api/batches" || (batch && !batch[2]))) {
      const data=batch ? {batch:this.batches.detail(uid,batch[1])} : {batches:this.batches.list(uid)};
      const active=(data.batches || [data.batch]).some(row=>row.status==="queued" || row.status==="processing");
      if (active && !this.learning.pump) {
        // A prior isolate can disappear between saving the batch and setting its alarm.
        await this.learning.schedule();
        if (this.auth.currentUser(token)?.id!==uid) throw new HttpError(401,"请先登录。");
      }
      return json(data);
    }
    if (batch) {
      if (verb !== (batch[2] ? "POST" : "PUT")) throw new HttpError(405,"不支持此操作。");
      const body = await readObject(request,32768);
      authorizeWrite();
      const result = batch[2] ? this.batches.action(uid,batch[1],body) : this.batches.create(uid,batch[1],body);
      await this.learning.schedule();
      return json({batch:result});
    }
    if (verb === "POST" && path === "/api/operations/feedback") {
      const data = await readObject(request, 1024);
      authorizeWrite();
      if (data.signal === "review_viewed") {
        if (Object.keys(data).length !== 3 || typeof data.recordId !== "string" || !new RegExp("^"+id+"$").test(data.recordId) ||
            data.eventId !== data.recordId) throw new HttpError(400, "复习反馈格式无效。");
        if (this.store.kind(uid,data.recordId) === "question") {
          const day = Math.floor((Date.now()+8*3600000)/86400000);
          const ref = createHash("sha256").update(JSON.stringify(["huihui.review.v1",uid,data.recordId,day])).digest("hex").slice(0,24);
          this.activity.capture({uid,rid:data.recordId,action:"review",ref});
        }
      } else if (["batch_uploaded","batch_result_visible"].includes(data.signal)) {
        this.activity.reviewFeedback(uid,data);
      } else this.learning.metrics.feedback(uid, data);
      return json({ok:true});
    }
    if (verb === "GET" && path === "/api/devices") return json({devices:this.auth.devices(uid, token)});
    const device = /^\/api\/devices\/([a-f0-9]{32})$/.exec(path);
    if (device && verb === "DELETE") {
      authorizeWrite();
      this.auth.devices(uid, token, device[1]);
      return json({ok:true});
    }
    if (verb === "POST" && path === "/api/logout") {
      assertWritable(this.store);
      await this.auth.logout(token);
      return json({ok:true}, 200, {"Set-Cookie":sessionCookie("")});
    }
    if (path === "/api/profile" && verb === "GET") return json(readProfile(this.ctx.storage, uid));
    if (path === "/api/profile" && verb === "PUT") {
      const data = await readObject(request);
      authorizeWrite();
      return json(await saveProfile(this.ctx.storage, uid, data, authorizeWrite));
    }
    if (path === "/api/questions" && verb === "POST") {
      const body = await readObject(request, 65536);
      authorizeWrite();
      if (typeof body.id !== "string" || !new RegExp("^"+id+"$").test(body.id)) throw new HttpError(400,"题目编号无效。");
      let record;
      try { record = await this.learning.submitQuestion(uid,body); }
      catch (error) {
        if (!(error instanceof QueueFull)) throw error;
        // The transaction rolled back: allow the client to resubmit the original ID.
        return json({code:"queue_full",saved:false,error:"当前提问较多，请稍后再提交。"},429,{"Retry-After":"2"});
      }
      return json({record});
    }
    if (path === "/api/records" && verb === "GET") {
      const detail = request.headers.get("X-Notebook-Item");
      if (detail) return json({records:this.store.list(uid,detail)});
      const compact = request.headers.get("X-Notebook-List") === "summary";
      const tag = `"${uid}-${this.store.revision(uid)}${compact ? "-s" : ""}"`;
      if (request.headers.get("If-None-Match") === tag) {
        return new Response(null,{status:304, headers:publicHeaders({ETag:tag,"Cache-Control":"private, no-store"})});
      }
      const result = compact ? this.store.index(uid,tag,request.headers.get("If-None-Match"),request.headers.get("X-Notebook-Focus"))
        : {records:this.store.list(uid)};
      return json(result, 200, {ETag:tag});
    }
    if (path === "/api/trash" && verb === "GET") return json({records:this.store.trash(uid)});
    const restored = restoreRoute.exec(path);
    if (restored && verb === "POST") {
      assertWritable(this.store);
      if (!this.store.restore(uid, restored[1])) throw new HttpError(404, "找不到可以恢复的记录。");
      await this.learning.schedule();
      return json({ok:true,id:restored[1]});
    }
    const read = readRoute.exec(path);
    if (read && verb === "POST") {
      await readObject(request, 1024);
      authorizeWrite();
      const applied = this.store.read(uid,read[1],read[2]);
      if (applied == null) throw new HttpError(404, "找不到这段对话。");
      if (!applied) throw new HttpError(409,"这段回复尚不可标记为已读。");
      return json({ok:true});
    }
    const confirmation = confirmRoute.exec(path);
    if (confirmation && verb === "POST") {
      const change = await readObject(request, 1024);
      authorizeWrite();
      this.store.confirm(uid, confirmation[1], change);
      await this.learning.schedule();
      return json({ok:true});
    }
    if (path === "/api/tutor" && verb === "POST") {
      const body = await readObject(request);
      authorizeWrite();
      const reply = await this.learning.start(uid,body,request.headers.get("X-Notebook-Progress") === "1",authorizeWrite);
      return json(reply.data, reply.status);
    }
    const job = jobRoute.exec(path);
    if (job && verb === "GET") {
      const cursor = request.headers.get("X-Notebook-Cursor");
      if (cursor !== null && cursor !== "0" && !/^[a-f0-9]{16}\.[0-9]{1,9}$/.test(cursor)) throw new HttpError(400,"请重新连接这段回答。");
      const reply = await this.learning.status(uid,job[1],job[2],cursor,cursor !== null || request.headers.get("X-Notebook-Progress") === "1");
      if (cursor !== null && (await this.auth.session(token)).userId !== uid) throw new HttpError(401,"请先登录。");
      return json(reply);
    }
    const file = recordRoute.exec(path);
    if (!file) throw new HttpError(404,"请求地址不存在。");
    const [,kind,key] = file;
    if (kind === "pictures" && verb === "GET") {
      const image = this.store.picture(uid,key);
      if (!image) throw new HttpError(404,"找不到这张题图。");
      return json({url:"data:image/jpeg;base64,"+toBase64(image)});
    }
    if (verb === "PUT") {
      const body = await readObject(request);
      if (kind === "records") {
        authorizeWrite();
        const saveId = request.headers.get("X-Huihui-Save-Id");
        const confirmWrite = changed => {
          if (saveId && new RegExp("^"+id+"$").test(saveId)) {
            this.learning.metrics.confirmedWrite("record_save", [uid,key,saveId],
              request.headers.get("X-Huihui-Save-Retried") === "1", changed);
          }
        };
        const enqueue = request.headers.get("X-Huihui-Enqueue");
        if (enqueue!==null) {
          try { this.learning.saveRequestedTurns(uid,key,body,enqueue,confirmWrite); }
          catch (error) {
            if (!(error instanceof QueueFull)) throw error;
            return json({code:"queue_full",saved:false,error:"解题队列暂满，本次提交尚未受理。"},429,{"Retry-After":"2"});
          }
        } else this.ctx.storage.transactionSync(() => confirmWrite(this.store.put(uid,key,body)));
      } else {
        const image = await verifyJpeg(body.url);
        authorizeWrite();
        this.ctx.storage.transactionSync(() => {
          const changed = this.store.putPicture(uid,key,image);
          this.learning.metrics.confirmedWrite("picture_upload", [uid,key], request.headers.get("X-Huihui-Upload-Retried") === "1", changed);
        });
      }
    } else if (verb === "DELETE") {
      assertWritable(this.store);
      if (kind === "records") this.store.remove(uid,key);
      else this.store.removePicture(uid,key);
    } else throw new HttpError(405,"不支持此操作。");
    if (kind === "records") await this.learning.schedule();
    return json({ok:true});
  }
}
