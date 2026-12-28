import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {copyFile, mkdir, mkdtemp, readFile, rm} from "node:fs/promises";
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
