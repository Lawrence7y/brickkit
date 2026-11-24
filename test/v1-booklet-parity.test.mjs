import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { chromium } from 'playwright';
import { Booklet, bookletNoticePages } from '../src/viewer/booklet.js';
import { ldrawLocalGeometry } from '../src/viewer/ldraw-geom.js';

test('图纸的几何提供器同时用于主体与缩略图；固定色分组和完整 bbox 不丢失', () => {
  const b = new Booklet();
  // makeGroup/pose need materials, not a WebGL renderer; browser test below covers init/load.
  Object.assign(b, { mats: new Map(), lineMats: [], lineGeo: new WeakMap(), geometryCache: new Map() });
  let calls = 0;
  const geometry = ldrawLocalGeometry('booklet-test', { groups: {
    4: [0,0,0, 1,0,0, 0,1,0],
    14: [4,0,0, 5,0,0, 4,1,0],
  }, lines: {} }, 4);
  b.geometryFor = (part, color) => { calls++; assert.equal(part, '3001'); assert.equal(color, 4); return geometry; };
  const a = b.makeGroup('3001', 4), thumb = b.makeGroup('3001', 4);
  assert.equal(calls, 1);
  assert.equal(a.geometrySource, 'ldraw');
  assert.equal(thumb.mesh.geometry, a.mesh.geometry);
  assert.equal(a.extras.length, 1);
  assert.equal(a.localBox.max.x, 5, '相机范围必须包括固定色几何，不只主色');
  assert.equal(a.mesh.geometry.boundingBox.max.x, 1);
  assert.equal(a.extras[0].mesh.geometry, geometry.extras[0].geo);
  b.objs = [{ ...a, p: { color: 4 }, base: new THREE.Matrix4(), mechs: [] }];
  b.pose({ show: () => true, fade: () => true });
  assert.equal(a.extras[0].mesh.material, b.mat('14', true).solid);
});

test('图纸校验事项分页不丢错误、警告或超长 Unicode 内容；干净模型无额外页', () => {
  assert.deepEqual(bookletNoticePages({ errors: [], warnings: [] }), []);
  const msg = '需核查🧱'.repeat(500);
  const pages = bookletNoticePages({ errors: [{ msg: '<script>错误</script>' }], warnings: [{ msg }] });
  assert.equal(pages[0][0].kind, 'error');
  const warnings = pages.flat().filter((r) => r.kind === 'warning');
  assert.equal(warnings.map((r) => r.msg).join(''), msg);
  assert.ok(warnings.slice(1).every((r) => r.continued));
  assert.ok(pages.every((p) => p.length <= 6 && p.reduce((n, r) => n + r.msg.length, 0) <= 900));
});

const chrome = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((f) => fs.existsSync(f));

test('浏览器图纸：采用网页同一真实网格，警告进入可打印页，所有图片就绪', { skip: !chrome && '缺少 Chrome/Edge' }, async () => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    const target = path.resolve(process.env.BK_BOOKLET_VIEWER || 'dist/viewer.html');
    await page.goto(pathToFileURL(target).href + '?sample=cottage');
    await page.waitForFunction(() => window.brickkit?.state.model);
    await page.locator('[data-mode="book"]').click();
    await page.waitForFunction(() => window.__bookReady === true, null, { timeout: 120000 });
    await page.waitForFunction(() => [...document.querySelectorAll('#pages img')].every((img) => img.complete && img.naturalWidth > 0));
    const result = await page.evaluate(() => {
      const s = window.brickkit.state, b = s.book;
      const equal = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
      return {
        geom: window.__geomStat, objects: b.objs.length,
        sources: b.objs.map((o) => o.geometrySource),
        mismatches: b.objs.filter((o) => {
          const web = s.byId.get(o.p.id);
          return o.mesh.geometry !== web.mesh.geometry
            || o.extras.length !== web.extras.length
            || !equal(o.localBox.min.toArray(), web.localBox.min.toArray())
            || !equal(o.localBox.max.toArray(), web.localBox.max.toArray());
        }).map((o) => o.p.id),
        pages: document.querySelectorAll('#pages .page').length,
        cover: document.querySelector('.cover').textContent,
        notes: [...document.querySelectorAll('.validation-page')].map((p) => p.textContent),
        thumbnails: b.thumbs.size, cachedSources: [...b.geometryCache.values()].map((g) => !!g.fromLdraw),
        overflow: [...document.querySelectorAll('#pages .page')].filter((p) => p.scrollHeight > p.clientHeight + 2).length,
      };
    });
    assert.equal(result.objects, 77);
    assert.equal(result.pages, 19);
    assert.match(result.cover, /1 条待核查事项/);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /门轴销/);
    assert.equal(result.overflow, 0);
    assert.ok(result.thumbnails > 0);
    if (process.env.BK_BOOKLET_REQUIRE_LDRAW || result.geom.geom === 'ldraw') {
      assert.equal(result.geom.ldraw, 77); assert.equal(result.geom.fallback, 0);
      assert.ok(result.sources.every((s) => s === 'ldraw'));
      assert.ok(result.cachedSources.every(Boolean));
      assert.deepEqual(result.mismatches, []);
    } else assert.ok(result.sources.every((s) => s === 'param'));
    assert.deepEqual(errors, []);
    if (process.env.BK_BOOKLET_EVIDENCE_DIR) {
      const dir = process.env.BK_BOOKLET_EVIDENCE_DIR; fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'browser.json'), JSON.stringify({ ...result, errors, browser: await browser.version(), headless: true }, null, 2));
      for (const [name, selector] of [['cover', '.cover'], ['notices', '.validation-page'], ['mechanisms', '.page.mech']]) {
        await page.locator(selector).screenshot({ path: path.join(dir, `${name}.png`) });
      }
    }
  } finally { await browser.close(); }
});
