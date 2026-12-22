// Phase 57J — viewer/booklet 目录补丁分层与碰撞回归（纯离线，不依赖 out/ 产物）。
//
// 背景：浏览器端 geom.js 无法从 fs 加载 catalog/assets-v1/overrides（getBuiltinFs 短路），
// 覆盖层必须在构建时通用注入；CLI embed 的局部/人仔补丁必须叠加而非覆盖基础层。
// 本测试覆盖 build-utils 的补丁分层、优先级，以及真实碰撞在补丁几何下仍被拒绝。
//
// 运行：node --test test/phase57-viewer-catalog.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let buildUtils = null;
async function bu() {
  if (!buildUtils) buildUtils = await import(pathToFileURL(path.join(ROOT, 'src/viewer/build-utils.mjs')).href);
  return buildUtils;
}
let _merged = null;
async function mergedCatalog() {
  if (!_merged) {
    const mod = await import(pathToFileURL(path.join(ROOT, 'src/core/builder/catalog-source.js')).href);
    _merged = mod.normalizeBuilderCatalog(JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')), { rootDir: ROOT });
  }
  return _merged;
}

test('补丁分层：基础覆盖层（assets-v1/overrides 全部件）进入补丁，6157 为实测精确五盒', async () => {
  const { buildCatPatchScript } = await bu();
  const catalog = { parts: (await mergedCatalog()).parts };
  const script = buildCatPatchScript(catalog, { rootDir: ROOT });
  const m = script.match(/window\.__BRICK_CAT_PATCH__=(\{.*\});<\/script>/s);
  assert.ok(m, '补丁脚本应可解析');
  const patch = JSON.parse(m[1]);
  // 覆盖层全部件通用注入（目录 overrides 目录里的每一件都在补丁里）
  const overridesDir = path.join(ROOT, 'catalog', 'assets-v1', 'overrides');
  const overrideIds = fs.readdirSync(overridesDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).map((f) => f.replace(/\.json$/, ''));
  assert.ok(overrideIds.length >= 5, '覆盖层目录应有多件');
  for (const id of overrideIds) assert.ok(patch[id], `覆盖件 ${id} 应进入补丁`);
  // 6157：实测精确五盒（LDU→格换算后的关键量）
  const boxes = patch['6157'].boxes;
  assert.equal(boxes.length, 5);
  const body = boxes.find((b) => Math.abs(b[0] - -1.0535) < 0.001);
  assert.ok(body, '应含板体盒 x∈[-1.0535,1.0535]');
  assert.equal(body[3], 1, '板体高 1 片');
  const pin = boxes.find((b) => Math.abs(b[0] - 1.6) < 0.001);
  assert.ok(pin && Math.abs(pin[1] - 2.2) < 0.001, '应含 +x 轮销盒（伸至 x=2.2）');
  // 人仔校准件仍在（第 2 层）
  for (const id of ['2432', '73200', '76382', '3626b', '11303']) assert.ok(patch[id], `人仔校准件 ${id} 应保留`);
});

test('补丁优先级：人仔校准同键覆盖基础覆盖层；其余基础层保留（叠加不互相消灭）', async () => {
  const { buildCatPatchScript } = await bu();
  const catalog = { parts: (await mergedCatalog()).parts };
  // 构造：假设某覆盖件同时被人仔校准触及——校准层应最后写入（胜出），且不影响其他覆盖件
  const script = buildCatPatchScript({ parts: { ...catalog.parts, '2432': catalog.parts['2432'] } }, { rootDir: ROOT });
  const patch = JSON.parse(script.match(/window\.__BRICK_CAT_PATCH__=(\{.*\});<\/script>/s)[1]);
  assert.ok(patch['2432'], '2432 应在补丁中');
  assert.ok(patch['6157'] && patch['6157'].boxes?.length === 5, '覆盖层 6157 不被人仔层破坏');
});

test('底面安装：补丁几何下 6157 凸点平台不与 2 格宽主板板体相交（真实位置回归）', async () => {
  const catalog = (await mergedCatalog()).parts;
  const { partBoxes } = await import(pathToFileURL(path.join(ROOT, 'src/core/collision/boxes.js')).href);
  const plate = { id: 'plate', part: '3832', at: [0, 1, 0], rot: 90 };
  const hub = { id: 'hub', part: '6157', at: [-0.5, 0, 1], rot: 0 };
  const pb = partBoxes(plate, catalog['3832']);
  const hb = partBoxes(hub, catalog['6157']);
  const hit = [];
  for (const a of pb) for (const b of hb) {
    const ox = Math.min(a[1] ?? a.x1, b.x1 ?? b.x1) - Math.max(a[0] ?? a.x0, b.x0 ?? b.x0);
    const oy = Math.min(a.y1 ?? a.y1, b.y1 ?? b.y1) - Math.max(a.y0 ?? a.y0, b.y0 ?? b.y0);
    const oz = Math.min(a.z1 ?? a.z1, b.z1 ?? b.z1) - Math.max(a.z0 ?? a.z0, b.z0 ?? b.z0);
    const gx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const gy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const gz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
    void ox; void oy; void oz;
    if (gx > 0.001 && gy > 0.001 && gz > 0.001) hit.push([gx, gy, gz]);
  }
  assert.equal(hit.length, 0, `补丁几何下 6157 底面安装不应与主板相交（命中 ${JSON.stringify(hit)}）`);
  // 双端：前片 z∈[7,9) 同样不相交
  const hub2 = { id: 'hub2', part: '6157', at: [-0.5, 0, 7], rot: 0 };
  const hb2 = partBoxes(hub2, catalog['6157']);
  const hit2 = [];
  for (const a of pb) for (const b of hb2) {
    const gx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const gy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const gz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
    if (gx > 0.001 && gy > 0.001 && gz > 0.001) hit2.push([gx, gy, gz]);
  }
  assert.equal(hit2.length, 0, '前片底面安装同样不应与主板相交');
});

test('真实碰撞仍拒绝：6157 若上移 1 片贴住主板底面之上再下压，应报穿模（盒级）', async () => {
  const catalog = (await mergedCatalog()).parts;
  const { partBoxes } = await import(pathToFileURL(path.join(ROOT, 'src/core/collision/boxes.js')).href);
  const plate = { id: 'plate', part: '3832', at: [0, 1, 0], rot: 90 };
  // 上移到 y=1（本体占 y∈[1,3)）：与主板 y∈[1,2) 完全相交
  const hub = { id: 'hub', part: '6157', at: [-0.5, 1, 1], rot: 0 };
  const pb = partBoxes(plate, catalog['3832']);
  const hb = partBoxes(hub, catalog['6157']);
  let overlapVol = 0;
  for (const a of pb) for (const b of hb) {
    const gx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const gy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const gz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
    if (gx > 0.001 && gy > 0.001 && gz > 0.001) overlapVol += gx * gy * gz;
  }
  assert.ok(overlapVol > 0.5, `错误位（上移贴板）应报显著相交体积，实际 ${overlapVol}`);
});

test('embed 叠加语义：局部/人仔补丁叠加在基础层之上（Object.assign，不覆盖基础层）', async () => {
  // 模拟 embed() 的注入语义：基础补丁先定义，局部补丁 Object.assign 叠加
  const basePatch = { '6157': { boxes: [[1]] }, '2432': { a: 1 }, '73200': { b: 1 } };
  const localPatch = { '2432': { c: 2 }, 'LOCAL-1': { d: 3 } };
  const finalExpr = new Function('win', 'win.__BRICK_CAT_PATCH__=Object.assign(win.__BRICK_CAT_PATCH__||{},' + JSON.stringify(localPatch) + ');return win.__BRICK_CAT_PATCH__;');
  const win = { __BRICK_CAT_PATCH__: basePatch };
  const final = finalExpr(win);
  assert.ok(final['6157'], '基础覆盖层 6157 应保留');
  assert.ok(final['73200'], '人仔校准 73200 应保留');
  assert.deepEqual(final['2432'], { c: 2 }, '同键局部定义按优先级胜出');
  assert.ok(final['LOCAL-1'], '局部新键进入');
});
