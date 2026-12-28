import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decisionBody, responseBody } from "./learning-fixtures.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const requireWrangler = createRequire(await realpath(path.join(root, "node_modules/wrangler/package.json")));
const requireProject = createRequire(path.join(root, "package.json"));

test("workerd automatically runs the persisted alarm, streams across HTTP requests, and dispatches one synthetic solve", { timeout: 45_000 }, async () => {
  const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
  const build = await requireWrangler("esbuild").build({
    entryPoints: [path.join(root, "tests/fixtures/learning-worker.js")], bundle: true, format: "esm",
    platform: "browser", conditions: ["workerd", "worker"], external: ["node:*", "cloudflare:*"], write: false,
    plugins: [{ name: "precompiled-jpeg", setup(b) {
      b.onResolve({ filter: /^#jpeg-wasm$/ }, () => ({ path: "./jpeg.wasm", external: true }));
    } }],
  });
  const wasm = await readFile(requireProject.resolve("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"));
  const dir = await mkdtemp(path.join(tmpdir(), "huihui-workerd-learning-"));
  const calls = [], gate = Promise.withResolvers(), largeGate = Promise.withResolvers();
  const batchGate = Promise.withResolvers(), owners = [];
  const runtime = new Miniflare(convertV4MiniflareOptions({cf:false,
    name: "learning-fixture", host: "127.0.0.1", port: 0, compatibilityDate: "2026-08-26", compatibilityFlags: ["nodejs_compat"],
    modules: [{ type: "ESModule", path: "index.js", contents: build.outputFiles[0].text }, { type: "CompiledWasm", path: "jpeg.wasm", contents: wasm }],
    resourcePersistencePath: dir, bindings: { HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic" }, durableObjects: { LAB: { className: "TestLearning", useSQLite: true } },
    outboundService: async req => {
      if (req.url === "https://api.openai.com/v1/decisions") { calls.push("decision"); return Response.json(decisionBody("question")); }
      assert.equal(req.url, "https://api.openai.com/v1/responses");
      const payload = await req.json();
      const material = JSON.parse(payload.input[0].content[0].text);
      if (material.targetStartPages) {
        const images = payload.input[0].content.slice(1);
        assert.equal(images.length,12);
        for (const [i,image] of images.entries()) {
          const page = i + 1;
          const expected = Buffer.alloc(995675 + page,page);
          expected.set([255,216,255]);
          assert.ok(image.image_url === "data:image/jpeg;base64,"+expected.toString("base64"));
          assert.equal(image.detail,"high");
        }
        assert.equal(payload.reasoning.effort,"xhigh");
        assert.equal(payload.store,false);
        owners.push(material.targetStartPages);
        if (owners.length === 2) batchGate.resolve();
        await batchGate.promise;
        return Response.json(responseBody(JSON.stringify({title:"合成校验",items:[],
          pageChecks:material.targetStartPages.map(page=>({page,numbers:[]}))})));
      }
      if (!payload.text && material.question === "大上下文") {
        calls.push("large");
        assert.ok(material.history[0].text === "学".repeat(1_650_000));
        await largeGate.promise;
        return Response.json(responseBody("完整读回。"));
      }
      if (payload.text) {
        calls.push("label");
        return Response.json(responseBody(JSON.stringify({ subject: "数学", stage: "不确定", grade: "", track: "常规", topics: ["加法"],
          stageBasis: "undetermined", stageQuote: "", plausibleStages: ["初中", "高中"], studyNote: "" })));
      }
      calls.push("solve");
      return new Response(new ReadableStream({ start(c) {
        const emit = event => c.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"));
        emit({ type: "response.output_item.added", item: { id: "p", type: "message", role: "assistant", phase: "final_answer" } });
        emit({ type: "response.output_text.delta", item_id: "p", delta: "等于 " });
        gate.promise.then(() => { emit({ type: "response.completed", response: responseBody("等于 13。") }); c.close(); });
      } }), { headers: { "content-type": "text/event-stream" } });
    },
  }));
  const get = async route => {
    const response = await runtime.dispatchFetch("http://fixture.invalid" + route);
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    await get("/seed");
    assert.equal((await get("/start")).status, 202);
    const partial = await get("/status?cursor=0");
    assert.equal(partial.state, "pending"); assert.equal(partial.delta, "等于 ");
    const waiting = get("/status?cursor=" + partial.cursor);
    gate.resolve();
    const final = await waiting;
    assert.equal(final.state, "done"); assert.equal(final.reply.answer, "等于 13。");
    let info;
    for (let i = 0; i < 60; i++) {
      info = await get("/info");
      if (info.stage) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(info, { kind: "question", stage: "不确定", active: 0 });
    assert.equal((await get("/start")).status, 200);
    assert.deepEqual(calls.sort(), ["decision", "label", "solve"]);
    // A legal 4.95 MB history exceeds a single physical workerd row.
    await get("/seed-large");
    assert.equal((await get("/start-large")).status, 202);
    const parts = await get("/large-parts");
    assert.ok(parts.n > 8); assert.equal(parts.max, 512 * 1024);
    const result = get("/large-status?cursor=0");
    largeGate.resolve();
    assert.equal((await result).reply.answer, "完整读回。");
    assert.equal((await get("/large-parts")).n, 0);
    assert.equal(calls.filter(role => role === "large").length, 1);
    assert.equal((await get("/review-pages")).status,"ready");
    assert.deepEqual(owners.flat().sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i+1));
  } finally {
    gate.resolve(); largeGate.resolve(); batchGate.resolve();
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
