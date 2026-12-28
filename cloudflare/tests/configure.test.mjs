import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";

test("self-hosting pairs the relay with only the chosen Worker and never overwrites private settings", async t => {
  const root = await mkdtemp(path.join(tmpdir(),"notebook-config-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,"scripts"));
  for (const name of ["scripts/configure.py","wrangler.example.jsonc","wrangler.migrate.example.jsonc"]) {
    await copyFile(new URL("../"+name, import.meta.url), path.join(root,name));
  }
  const run = (worker, host) => execFileSync(process.env.PYTHON || "python3",
    ["-B","scripts/configure.py","--worker",worker,"--host",host],{cwd:root,stdio:"pipe"});
  for (const host of ["https://school.example","a.b@example.org","site.invalid","school.example/path","site.example:9090"]) {
    assert.throws(() => run("local-class",host));
  }
  assert.throws(() => run("notebook-example","school.example"));
  run("local-class","school.example");
  const load = async name => JSON.parse(await readFile(path.join(root,name),"utf8"));
  const site = await load("wrangler.private.jsonc");
  const relay = await load("wrangler.migrate.private.jsonc");
  assert.equal(site.name,"local-class");
  assert.deepEqual(site.vars,{PUBLIC_HOST:"school.example",MIGRATION_SCOPE:site.name,HUIHUI_OPEN_PROVIDER:"offline"});
  assert.deepEqual(site.routes,[{pattern:site.vars.PUBLIC_HOST,custom_domain:true}]);
  assert.equal(relay.durable_objects.bindings[0].script_name,site.name);
  assert.equal(relay.routes,undefined);
  assert.equal(relay.workers_dev,false);
  assert.equal(relay.preview_urls,false);
  assert.throws(() => run("another","second.example"));
  assert.deepEqual(await load("wrangler.private.jsonc"),site);
});

test("preview announces temporary storage and the chosen model without disclosing credentials", async t => {
  const root = await mkdtemp(path.join(tmpdir(),"notebook-preview-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  for (const name of ["scripts/dev.mjs","src/compatible.js","package.json"]) {
    await mkdir(path.dirname(path.join(root,name)),{recursive:true});
    await copyFile(new URL("../"+name, import.meta.url),path.join(root,name));
  }
  // Exercise the CLI without a listener. worker-http.test.mjs covers the actual simulator.
  await writeFile(path.join(root,"scripts/local-runtime.mjs"),`
    export const compileWorker = () => [];
    export const localWorker = ({bindings}) => ({ready:{origin:"https://" + bindings.PUBLIC_HOST}});
    export const seedPreview = () => ({username:"demo",password:"temporary"});
  `);
  const run = (...args) => execFileSync(process.execPath,["scripts/dev.mjs",...args],{
    cwd:root,stdio:"pipe",encoding:"utf8",
    env:{HOME:root,HUIHUI_OPEN_PROVIDER:"openai",OPENAI_API_KEY:"inherited-credential"}
  });
  const offline = run("--port","9888");
  assert.match(offline,/127\.0\.0\.1:9888/);
  assert.match(offline,/离线模式/);
  assert.match(offline,/重启.*密码和题本/);
  assert.doesNotMatch(offline,/inherited-credential|api\.openai\.com/);

  const profile = path.join(root,"worker.private.json");
  await writeFile(profile,JSON.stringify({
    HUIHUI_OPEN_PROVIDER:"compatible", HUIHUI_BASE_URL:"https://models.example.test/project/v1",
    HUIHUI_MODEL:"demo/model", HUIHUI_API_KEY:"synthetic-credential"
  }),{mode:0o600});
  const enabled = run("--model-file",profile);
  assert.ok(enabled.includes("demo/model") && enabled.includes("https://models.example.test"));
  assert.doesNotMatch(enabled,/credential|project|离线模式/);
  await chmod(profile,0o644);
  assert.throws(() => run("--model-file",profile),/0600/);
});
