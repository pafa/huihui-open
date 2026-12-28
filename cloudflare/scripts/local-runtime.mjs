// The browser preview and the HTTP regression run the same Worker, assets and Wasm decoder.
import {pbkdf2Sync, randomBytes, randomUUID} from "node:crypto";
import {readFile, realpath} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const project = createRequire(path.join(root, "package.json"));
const wrangler = createRequire(await realpath(path.join(root, "node_modules/wrangler/package.json")));
const {Miniflare, convertV4MiniflareOptions} = wrangler("miniflare");
const config = JSON.parse(await readFile(path.join(root, "wrangler.example.jsonc"), "utf8"));

export async function compileWorker() {
  const bundle = await wrangler("esbuild").build({
    entryPoints:[path.join(root, config.main)], bundle:true, format:"esm",
    platform:"browser", conditions:["workerd","worker"], external:["node:*","cloudflare:*"], write:false,
    plugins:[{name:"compile-jpeg", setup(build) {
      build.onResolve({filter:/^#jpeg-wasm$/}, () => ({path:"./decoder.wasm", external:true}));
    }}]
  });
  const decoder = await readFile(project.resolve("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"));
  return [
    {type:"ESModule", path:"index.js", contents:bundle.outputFiles[0].text},
    {type:"CompiledWasm", path:"decoder.wasm", contents:decoder},
  ];
}

export function localWorker({modules, bindings, directory, port=0, https=false, outboundService}) {
  return new Miniflare(convertV4MiniflareOptions({
    name:bindings.MIGRATION_SCOPE, host:"127.0.0.1", port, https, cf:false, unsafeInspectDurableObjects:true,
    compatibilityDate:config.compatibility_date, compatibilityFlags:config.compatibility_flags,
    modules, bindings, resourcePersistencePath:directory,
    durableObjects:{NOTEBOOK:{className:"HuihuiNotebook",useSQLite:true}},
    assets:{binding:"ASSETS",directory:path.join(root, config.assets.directory),run_worker_first:true,
      routerConfig:{has_user_worker:true},assetConfig:{html_handling:"none",not_found_handling:"none"}},
    outboundService:outboundService ?? (() => { throw new Error("Offline preview blocked a network request"); }),
  }));
}

// Only the local simulator can inspect the disposable database. No setup endpoint is shipped.
export async function seedPreview(runtime, scope, origin) {
  const initial = await runtime.dispatchFetch(origin + "/api/health");
  if (initial.status !== 503 || (await initial.json()).state !== "maintenance") {
    throw new Error("The preview needs a fresh database in maintenance mode.");
  }
  const db = await runtime.unsafeGetDurableObjectStorage(scope, "HuihuiNotebook", {name:"huihui"});
  const username = "demo";
  const password = randomBytes(12).toString("base64url");
  const salt = randomBytes(16);
  const digest = pbkdf2Sync(password, salt, 600000, 32, "sha256");
  await db.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,?,?)",
    randomUUID(), username, username, salt, digest);
  await db.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate',?)", new Date().toISOString().slice(0,10));
  return {username, password};
}
