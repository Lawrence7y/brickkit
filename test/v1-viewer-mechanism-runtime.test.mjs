// Actual controls and displayed matrices from the shipped HTML, separate from assembly acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const chrome = [process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));
const close = (a, b, msg) => {
  assert.equal(a.length, b.length);
  a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-8, `${msg}: ${i}: ${v} != ${b[i]}`));
};

test('P0-4 浏览器：实际开关、屋顶取放和爆炸往返保持装配基准', { skip: !chrome && '没有可用的 Chrome/Edge' }, async () => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const target = path.resolve(process.env.BK_MECHANISM_VIEWER || 'dist/viewer.html');
    await page.goto(pathToFileURL(target).href + '?sample=cottage&mode=display');
    await page.waitForFunction(() => window.brickkit?.state.objs.length > 0);
    const snapshot = () => page.evaluate(() => {
      const s = window.brickkit.state;
      return { model: JSON.stringify(s.model), objects: Object.fromEntries(s.objs.map((o) => [o.p.id, {
        base: o.base.elements.slice(), matrix: o.group.matrix.elements.slice(), off: o.off.toArray(), visible: o.group.visible,
      }])), mechs: s.mechs.map((mm) => ({ id: mm.m.id, parts: mm.m.parts, cur: mm.cur, target: mm.target })) };
    });
    const settle = async () => page.waitForFunction(() => {
      const s = window.brickkit.state;
      return s.mechs.every((mm) => Math.abs(mm.cur - mm.target) < 1e-9)
        && s.objs.filter((o) => o.group.visible).every((o) => o.drop === 1 && o.off.distanceTo(o.offTarget) < 1e-9);
    });
    const input = async (selector, value) => {
      await page.locator(selector).fill(String(value));
      await page.locator(selector).dispatchEvent('input');
      await settle();
    };
    await settle();
    const evidenceDir = process.env.BK_MECHANISM_EVIDENCE_DIR;
    const capture = async (name) => {
      if (!evidenceDir) return;
      fs.mkdirSync(evidenceDir, { recursive: true });
      await page.screenshot({ path: path.join(evidenceDir, `${name}.png`) });
    };
    if (process.env.BK_MECHANISM_REQUIRE_LDRAW) {
      const geom = await page.evaluate(() => window.__geomStat);
      assert.equal(geom.geom, 'ldraw');
      assert.equal(geom.fallback, 0);
      assert.equal(geom.ldraw, Object.keys((await snapshot()).objects).length);
    }
    await capture('closed');
    const initial = await snapshot();
    const warnings = await page.evaluate(() => window.brickkit.state.report.warnings.map((w) => ({ code: w.code, parts: w.parts })));
    assert.deepEqual(warnings, [{ code: 'collision-incomplete', parts: ['p017', 'p062'] }]);
    assert.equal(await page.locator('#check-chip').textContent(), '1 个警告');
    assert.match(await page.locator('#checks').textContent(), /碰撞校验尚不完整/);
    assert.equal(await page.locator('#explode-note').isVisible(), false);
    const doorIndex = initial.mechs.findIndex((mm) => mm.id === 'door');
    const roofIndex = initial.mechs.findIndex((mm) => mm.id === 'roof');
    assert.ok(doorIndex >= 0 && roofIndex >= 0);
    const moving = new Set(initial.mechs[doorIndex].parts);
    await page.locator(`[data-mech="${doorIndex}"]`).click();
    await settle();
    const opened = await snapshot();
    assert.equal(opened.mechs[doorIndex].cur, 95);
    await capture('opened');
    for (const [id, o] of Object.entries(opened.objects)) {
      close(o.base, initial.objects[id].base, `base ${id}`);
      if (!moving.has(id)) close(o.matrix, initial.objects[id].matrix, `固定件 ${id}`);
      else assert.notDeepEqual(o.matrix, initial.objects[id].matrix, '实际门矩阵必须改变');
    }
    // Real slider event: half-open, then return to closed.
    await input(`[data-mr="${doorIndex}"]`, 45);
    assert.equal((await snapshot()).mechs[doorIndex].cur, 45);
    await input(`[data-mr="${doorIndex}"]`, 0);
    for (const id of moving) close((await snapshot()).objects[id].matrix, initial.objects[id].matrix, '开门往返');

    await page.locator(`[data-mech="${roofIndex}"]`).click();
    await settle();
    const lifted = await snapshot(), roof = new Set(lifted.mechs[roofIndex].parts);
    await capture('roof');
    for (const [id, o] of Object.entries(lifted.objects)) {
      const expected = initial.objects[id].matrix.slice();
      if (roof.has(id)) expected[13] += 16 * 0.4;
      close(o.matrix, expected, `取下屋顶 ${id}`);
    }
    await page.locator(`[data-mech="${roofIndex}"]`).click(); await settle();
    await page.locator('[data-emode="module"]').click();
    await input('#explode', 100);
    const exploded = await snapshot();
    assert.equal(await page.locator('#explode-note').isVisible(), true, '爆炸与机关并用时需说明连接已拆开');
    await capture('exploded');
    assert.ok(Object.values(exploded.objects).some((o) => o.off.some((v) => v !== 0)));
    for (const [id, o] of Object.entries(exploded.objects)) close(o.base, initial.objects[id].base, `爆炸基准 ${id}`);
    await input('#explode', 0);
    const restored = await snapshot();
    assert.equal(await page.locator('#explode-note').isVisible(), false);
    await capture('restored');
    assert.equal(restored.model, initial.model, 'UI 操作不得修改原模型');
    for (const [id, o] of Object.entries(restored.objects)) close(o.matrix, initial.objects[id].matrix, `展示往返 ${id}`);
    // A real blocking brick on the door's swept path must turn the UI red.
    const clearance = await page.evaluate(() => {
      const bad = structuredClone(window.brickkit.state.model);
      bad.parts.push({ id: 'qa-door-blocker', part: '3005', color: 70, at: [2, 1, 3], step: 1 });
      const loaded = window.brickkit.loadModel(bad);
      return { loaded: loaded.ok, errors: window.brickkit.state.report.errors };
    });
    assert.equal(clearance.loaded, true, '带物理错误的草图仍可加载，以便用户修复');
    assert.ok(clearance.errors.some((e) => e.code === 'mech-clearance' && e.msg.includes('qa-door-blocker')));
    assert.match(await page.locator('#check-chip').getAttribute('class'), /risk/);
    await page.locator('#checks .check').filter({ hasText: 'qa-door-blocker' }).first().scrollIntoViewIfNeeded();
    await capture('blocked-door');
    await page.evaluate((model) => window.brickkit.loadModel(JSON.parse(model)), initial.model);
    await settle();
    assert.deepEqual(errors, []);
    if (evidenceDir) fs.writeFileSync(path.join(evidenceDir, 'result.json'), JSON.stringify({
      browser: await browser.version(), headless: true,
      viewer: process.env.BK_MECHANISM_VIEWER || 'dist/viewer.html',
      parts: Object.keys(initial.objects).length,
      warnings,
      blockingFixture: { expected: 'mech-clearance', errors: clearance.errors },
      geometry: await page.evaluate(() => window.__geomStat),
      checks: ['open 95', 'slider 45', 'close 0', 'fixed matrices', 'roof +16 plates',
        'module explosion', 'restored matrices', 'unchanged model and base', 'blocking brick -> mech-clearance and red UI'], errors,
      limitation: 'Animation acceptance only; not door collision or physical assembly acceptance.',
    }, null, 2));
  } finally { await browser.close(); }
});
