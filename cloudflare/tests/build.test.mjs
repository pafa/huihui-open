import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";

test("the deployment check rejects stale Worker code, shell rules and public assets without rebuilding", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "notebook build-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const cwd = path.join(root, "cloudflare");
  const put = (name, data) => writeFile(path.join(root, name), data);
  await mkdir(path.join(cwd, "src"), {recursive:true});
  await mkdir(path.join(root, "web"));
  for (const file of ["build.py", "wrangler.example.jsonc", "package.json", "package-lock.json"]) {
    await copyFile(new URL("../" + file, import.meta.url), path.join(cwd, file));
  }
  const config = JSON.parse(await readFile(path.join(cwd, "wrangler.example.jsonc"), "utf8"));
  assert.equal(config.build.command, "python3 -B build.py --check");
  await put("public_assets.py", 'def public_assets(web): return list(web.iterdir())\n');
  const rule = flag => put("server.py", `import re\nSHELL_ASSETS = re.compile(rb'(src=")/', ${flag})\n`);
  await rule("0");
  await put("batch_review_pages.json", "{}");
  await put("voice_policy.json", "{}");
  await put("web/index.html", '<script src="/entry.js"></script>');
  await put("web/changelog.json", '{"releases":[{"version":"1.2.3"}]}');
  await put("cloudflare/src/worker.js", "export default {};");
  const run = (...args) => execFileSync(process.env.PYTHON || "python3", ["-B","build.py",...args],
    {cwd, stdio:"pipe", encoding:"utf8"}).trim();
  const check = () => run("--check");
  assert.throws(check);
  const original = run();
  assert.equal(check(), original);
  assert.equal(run(), original);

  await rule("re.I");
  assert.throws(check);
  const changed = run();
  assert.notEqual(changed, original);
  await put("cloudflare/src/worker.js", "export default {fetch(){}};");
  assert.throws(check);
  await put("cloudflare/src/worker.js", "export default {};");
  assert.equal(check(), changed);

  const extra = "cloudflare/build/assets/unlisted.txt";
  await put(extra, "synthetic");
  assert.throws(check);
  await unlink(path.join(root, extra));
  await put("cloudflare/build/assets/index.html", "changed");
  assert.throws(check);
  assert.equal(await readFile(path.join(cwd, "build/assets/index.html"), "utf8"), "changed");
  await unlink(path.join(cwd, "build/assets/index.html"));
  assert.throws(check);
});
