import {test} from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";

const execute=promisify(execFile);
const root=fileURLToPath(new URL("../",import.meta.url));
const requireWrangler=createRequire(await realpath(path.join(root,"node_modules/wrangler/package.json")));
const {Miniflare,convertV4MiniflareOptions}=requireWrangler("miniflare");
const esbuild=requireWrangler("esbuild");

test("private RPC imports the Mac databases and reverses post-cutover writes after a workerd process restart", {timeout:90000}, async ()=>{
  const dir=await mkdtemp(path.join(tmpdir(),"huihui-cloud-migration-"));
  const key=randomBytes(32).toString("base64url");
  const adminKey=randomBytes(32).toString("base64url");
  await writeFile(path.join(dir,"key"),key,{mode:0o600});
  await writeFile(path.join(dir,"admin.key"),adminKey,{mode:0o600});
  let runtime;
  try {
    const built=await esbuild.build({entryPoints:[path.join(root,"tests/fixtures/migration-worker.js")],
      bundle:true,format:"esm",platform:"neutral",external:["cloudflare:workers","node:*"],write:false,logLevel:"silent"});
    const start=(state="worker-state")=>new Miniflare(convertV4MiniflareOptions({cf:false,
      outboundService:()=>{throw new Error("Migration tests must run offline");},
      name:"migration-fixture",modules:true,script:built.outputFiles[0].text,unsafeInspectDurableObjects:true,host:"127.0.0.1",port:0,
      compatibilityDate:"2026-08-20",compatibilityFlags:["nodejs_compat"],resourcePersistencePath:path.join(dir,state),
      bindings:{MIGRATION_KEY:key,MIGRATION_SCOPE:"fixture",MIGRATION_UNTIL:new Date(Date.now()+3600000).toISOString(),
        ADMIN_KEY:adminKey,ADMIN_UNTIL:new Date(Date.now()+3600000).toISOString()},
      durableObjects:{NOTEBOOK:{className:"TestNotebook",useSQLite:true}},
    }));
    const verify=async phase=>{
      const endpoint=(await runtime.ready).origin;
      const result = await execute(process.env.PYTHON || "python3",["-B",path.join(root,"tests/fixtures/cloud_transfer.py"),phase,dir,endpoint],
        {timeout:60000,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1"}});
      if (phase === "backup") console.log("Synthetic encrypted backup rehearsal", result.stdout.trim());
    };
    runtime=start();
    await verify("forward");
    await runtime.dispose();
    runtime=start();
    await verify("reverse");
    await verify("backup");
    await execute(process.env.PYTHON || "python3",["-B",path.join(root,"tests/fixtures/admin_client.py"),dir,(await runtime.ready).origin]);
    await runtime.dispose();
    runtime=start("separate-recovery");
    assert.equal((await (await runtime.dispatchFetch("http://fixture.test/fixture/edit")).json()).status,503);
    const db = await runtime.unsafeGetDurableObjectStorage("migration-fixture","TestNotebook",{name:"synthetic"});
    await db.exec("UPDATE huihui_store_meta SET value='1' WHERE name='operation-metrics-started'");
    const recoveredAt = Date.now();
    await verify("recover");
    const [coverage] = await db.exec("SELECT value FROM huihui_store_meta WHERE name='operation-metrics-started'");
    assert.ok(Number(coverage.value) >= recoveredAt);
    assert.equal((await db.exec("SELECT COUNT(*) AS n FROM operation_metrics"))[0].n,0);
  } finally {
    if (runtime) await runtime.dispose();
    await rm(dir,{recursive:true,force:true});
  }
});
