import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {releaseCopy,releaseGroups} from '../web/changelog.js';

test('all six public subjects include an explanation and an independent practice without signing in', async()=>{
  const html=await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const publicDemo=html.slice(html.indexOf('<section id="landing"'),html.indexOf('<section id="login"'));
  assert.match(publicDemo,/href="#login">登录后提问/);
  for (const name of ['math','chinese','english','olympiad','physics','chemistry']) {
    assert.ok(publicDemo.includes('id="sample-'+name+'"'));
    assert.ok(publicDemo.includes('id="'+name+'-page"'));
    for (const mode of ['follow','practice']) {
      const snippet=publicDemo.split('id="'+name+'-'+mode+'"')[1]?.split('</div>')[0] || '';
      assert.match(snippet,/<details[^>]*>\s*<summary>.+<\/summary>/);
    }
  }
  for (const mode of ['solve','exam','homework']) {
    assert.ok(publicDemo.includes('aria-controls="'+mode+'-example"'));
    assert.ok(publicDemo.includes('id="'+mode+'-example"'));
  }
  assert.doesNotMatch(publicDemo,/<form|<script|\/api\//);
});

test('the update headline is a complete sentence and the rest is preserved once',()=>{
  assert.deepEqual(releaseCopy(['转写保留 0.25。支持分数。','可继续订正。']),
    {title:'转写保留 0.25。',details:['支持分数。','可继续订正。']});
  assert.deepEqual(releaseCopy(['支持提交练习']),{title:'支持提交练习',details:[]});
  assert.deepEqual(releaseCopy([]),{title:'日常维护更新。',details:[]});
});

test('newest release stays outside the monthly archive including year changes and undated builds',()=>{
  const releases=[null,'2026-12-11','2026-12-01','2025-12-01',null].map((date,version)=>({date,version}));
  const {latest,months}=releaseGroups(releases);
  assert.equal(latest,releases[0]);
  assert.deepEqual([...months.keys()],['2026-12','2025-12','未标日期']);
  assert.deepEqual([...months.values()].flat(),releases.slice(1));
  assert.deepEqual(releaseGroups([]),{latest:undefined,months:new Map()});
});

test('guest shortcuts point to reachable sections and modes without taking a study route', async()=>{
  const html = await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const landing = html.slice(html.indexOf('<header class="site-header"'),html.indexOf('<section id="login"'));
  const shortcuts = [...landing.matchAll(/<button [^>]*data-jump="([^"]+)"([^>]*)>/g)];
  const targets = new Set(shortcuts.map(([,target])=>target));
  assert.deepEqual(targets,new Set(['guest-features','guest-examples','guest-review','guest-faq','brand']));
  for (const target of targets) {
    assert.equal(landing.split('id="'+target+'"').length,2);
  }
  for (const mode of ['solve','homework','exam']) {
    assert.ok(shortcuts.some(([,target,options])=>target==='guest-examples' && options.includes('data-mode="'+mode+'"')));
    assert.ok(landing.includes('id="demo-'+mode+'"'));
  }
  assert.equal(landing.match(/class="guest-primary landing-start" href="#login"/g)?.length,2);
  assert.doesNotMatch(landing,/href="#guest-/);
});
