// Never load Wrangler credentials, a login profile, .dev.vars or inherited API keys.
import {open} from "node:fs/promises";
import {constants} from "node:fs";
import {parseArgs, parseEnv} from "node:util";
import {configured} from "../src/compatible.js";
import {compileWorker, localWorker, seedPreview} from "./local-runtime.mjs";

const {values} = parseArgs({options:{port:{type:"string",default:"8787"}, "model-file":{type:"string"}}});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("端口应在 1024 至 65535 之间。");
const host = "127.0.0.1:" + port;
const scope = "notebook-local-preview";
const bindings = {PUBLIC_HOST:host, MIGRATION_SCOPE:scope, TEMPORARY_PREVIEW:"1", HUIHUI_OPEN_PROVIDER:"offline"};
let outboundService;
let mode = "离线模式，保存提问但不生成解答。";
if (values["model-file"]) {
  const file = await open(values["model-file"], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let input;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16384 || info.uid !== process.getuid() || (info.mode & 0o077)) {
      throw new Error("请使用自己拥有的私有模型配置文件，权限 0600。");
    }
    const text = await file.readFile("utf8");
    try {
      input = text.trimStart().startsWith("{") ? JSON.parse(text) : parseEnv(text);
    } catch {
      throw new Error("模型文件格式无效。");
    }
  } finally {
    await file.close();
  }
  const compatible = input.HUIHUI_OPEN_PROVIDER === "compatible";
  if (!compatible && input.HUIHUI_OPEN_PROVIDER !== "openai") throw new Error("请在模型文件中明确指定 HUIHUI_OPEN_PROVIDER。");
  const required = compatible ? ["HUIHUI_API_KEY","HUIHUI_BASE_URL","HUIHUI_MODEL"] : ["OPENAI_API_KEY"];
  if (required.some(key => typeof input[key] !== "string" || !input[key].trim())) throw new Error("缺少模型配置，请参阅 docs/models.md。");
  bindings.HUIHUI_OPEN_PROVIDER = input.HUIHUI_OPEN_PROVIDER;
  if (compatible) {
    bindings.HUIHUI_CHAT_CONFIG = JSON.stringify(Object.fromEntries(["HUIHUI_OPEN_PROVIDER", ...required].map(key => [key, input[key]])));
  } else {
    bindings.OPENAI_API_KEY = input.OPENAI_API_KEY;
  }
  const target = URL.parse(compatible ? input.HUIHUI_BASE_URL : "https://api.openai.com");
  if (!configured(bindings) || !target) {
    throw new Error("模型配置无效，请检查 HTTPS 模型地址、名称和密钥。");
  }
  outboundService = request => {
    if (request.method !== "POST" || new URL(request.url).origin !== target.origin) {
      throw new Error("预览只允许请求所选模型服务。");
    }
    const headers = new Headers();
    for (const name of ["Authorization","Content-Type","Idempotency-Key"]) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    return fetch(request.url, {method:request.method, headers, body:request.body,
      duplex:"half", redirect:"error", signal:request.signal});
  };
  const model = compatible && input.HUIHUI_MODEL !== input.HUIHUI_API_KEY ? input.HUIHUI_MODEL : "";
  const provider = compatible ? `兼容接口 ${model}`.trim() : "OpenAI 原生接口";
  mode = `${provider}，提交的内容可能发往 ${target.origin} 并产生费用。`;
}
const modules = await compileWorker();
// No persistence path. Miniflare owns the temporary directory and removes it on exit.
const runtime = localWorker({modules, bindings, port, https:true, outboundService});
try {
  const {origin} = await runtime.ready;
  const account = await seedPreview(runtime, scope, origin);
  console.log("本机临时演示", origin, "（本地开发证书）");
  console.log(mode);
  console.log("账号", account.username, "  本次密码", account.password);
  console.log("只用虚构题目。按 Ctrl+C 结束演示。重启会重置密码和题本，切换模型前请先复制题目。");
} catch (error) {
  await runtime.dispose();
  throw error;
}
