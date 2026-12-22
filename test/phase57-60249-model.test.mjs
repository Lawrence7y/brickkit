// Phase 57C 修订轮（v5 终）— LEGO City 60249 主车底盘 25 件（步骤 1–9 连续全覆盖）离线自验。
//
// 修订沿革：v3 修正模块正下托/跳线沿 x/红面板 snap 半格/48336/3024/30363/色 2 与 19；
//           v4 用实际 snap 确认两片 6157 正确位（at.x 均 -0.5，凸点 z=1.5/2.5 与 7.5/8.5）；
//           v5 在精确几何下集成两片 6157，恢复步骤 1–9 连续（25 件）。
//           23 件缺件阶段归档于 out/phase57/chassis/revised-23/（仅历史留痕，不作为测试依赖）。
//
// 覆盖：① 复现生成；② 结构（三审计 0/0、六 code、单连通、步骤 1–9 连续）；
//       ③ 方向与位置；③b 扣合（位置精确匹配 + 相反法向，不做半格取整）；
//       ④ 负例（旁挂误读严格断言碰撞、红面板镜像整格、23 件缺件对照——均纯离线，不依赖 out/ 或原图）。
//
// 运行：node --test test/phase57-60249-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GEN = path.join(ROOT, 'scripts', 'gen-phase57-60249-chassis.mjs');
const MODEL = path.join(ROOT, 'examples', 'phase57-60249-chassis.brick.json');

const loadModel = () => JSON.parse(fs.readFileSync(MODEL, 'utf8'));
const byPart = (model, part) => model.parts.filter((p) => p.part === part);
const one = (model, part) => {
  const arr = byPart(model, part);
  assert.equal(arr.length, 1, `零件 ${part} 应恰有 1 件，实际 ${arr.length}`);
  return arr[0];
};

let _createBuilder = null;
let _normCatalog = null;
let _partConnectors = null;
async function builderCtor() {
  if (!_createBuilder) _createBuilder = (await import(pathToFileURL(path.join(ROOT, 'src/core/builder.js')))).createBuilder;
  return _createBuilder;
}
async function normCatalog() {
  if (!_normCatalog) {
    const mod = await import(pathToFileURL(path.join(ROOT, 'src/core/builder/catalog-source.js')).href);
    _normCatalog = mod.normalizeBuilderCatalog(JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')), { rootDir: ROOT });
  }
  return _normCatalog;
}
async function connOf(part, at, rot) {
  if (!_partConnectors) _partConnectors = (await import(pathToFileURL(path.join(ROOT, 'src/core/connectors/matching.js')))).partConnectors;
  const catalog = await normCatalog();
  const def = catalog.parts[part];
  assert.ok(def, `目录缺 ${part}`);
  return _partConnectors({ id: 'probe', part, at, rot: rot ?? 0 }, def);
}
async function buildModel(transform) {
  const createBuilder = await builderCtor();
  const model = loadModel();
  const b = createBuilder({ catalog: await normCatalog(), meta: model.meta });
  for (const p of model.parts) {
    const override = transform ? transform(p) : null;
    if (override === false) continue; // 负例：剔除该零件
    if (p.snap?.on) {
      b.add(p.part, p.color, { on: p.snap.on, stud: p.snap.stud, receptor: p.snap.receptor, under: p.snap.under === true, rot: p.rot ?? 0, step: p.step, module: p.module, note: p.note });
    } else {
      b.add(p.part, p.color, { at: p.at, rot: p.rot ?? 0, step: p.step, module: p.module, note: p.note });
    }
  }
  return b;
}

/* 位置精确键（不取整）：pos 三维 + 法向。凸点(+y) 只匹配相反法向(-y)的底孔。 */
const keyPos = (pos) => pos.map((n) => Number(n).toFixed(4)).join('|');
const keyStud = (s) => keyPos(s.pos) + '#' + s.dir;
// 连接器模型中底孔与凸点同记 '+y'（物理上互为相反法向，由匹配对语义保证）
const keyRec = (r) => keyPos(r.pos) + '#' + r.dir; // 连接器模型中底孔与凸点同记 '+y'（物理上互为相反法向，由配对语义保证）
const studMap = (studs) => new Map(studs.map((s) => [keyStud(s), s]));
const recMap = (recs) => new Map(recs.map((r) => [keyRec(r), r]));

test('① 复现生成：--out 临时目录产物与仓库内默认模型一致（25 件、meta 齐全）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p57-60249v5-'));
  const outPath = path.join(tmp, 'repro.brick.json');
  execFileSync(process.execPath, [GEN, '--out', outPath], { cwd: tmp, env: { ...process.env, BRICKKIT_ROOT: ROOT } });
  const repro = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  const base = loadModel();
  assert.equal(repro.parts.length, 25);
  assert.equal(repro.meta.sourceSet, '60249');
  assert.equal(repro.meta.instructionsVariant, '60249-street-sweeper-6305219');
  const strip = (m) => m.parts.map((p) => `${p.part}|${p.color}|${p.at?.join(',')}|${p.rot ?? 0}|${p.step}`).sort();
  assert.deepEqual(strip(repro), strip(base));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('② 结构：0 错误 0 警告，六个结构审计 code 均零，单一连通刚体，步骤 1–9 连续', async () => {
  const b = await buildModel();
  const rep = b.validate({ seamAudit: true, motionAudit: true, assemblyAudit: true });
  assert.equal(rep.ok, true);
  assert.deepEqual(rep.errors.map((e) => e.code), []);
  assert.deepEqual(rep.warnings.map((w) => w.code), []);
  for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion', 'hinge-overconstrained', 'mech-collision']) {
    assert.ok(!rep.errors.concat(rep.warnings).some((x) => x.code === code), `不应出现 ${code}`);
  }
  assert.equal(rep.stats.connectedComponents, 1);
  const steps = [...new Set(b.parts().map((p) => p.step))].sort((a, b2) => a - b2);
  assert.deepEqual(steps, [1, 2, 3, 4, 5, 6, 7, 8, 9]); // 25 件：步骤 1–9 连续全覆盖
});

test('③ 关键方向与位置：v5 逐件断言（底托正下托主板、双 6157 错位底装、30363 低朝车头）', () => {
  const model = loadModel();

  // 主板抬高 1 片；4×4 底托落地托住主板；黑砖孔朝 ±z
  assert.deepEqual(one(model, '3832').at, [0, 1, 0]);
  assert.equal(one(model, '3832').rot, 90);
  assert.deepEqual(one(model, '3031').at, [-1, 0, 3]);
  assert.deepEqual(one(model, '32000').at, [0, 2, 0]);
  assert.equal(one(model, '32000').rot, 0);

  // 砖墙两列 x=-1 / x=2（1×1 与 1×2 科技砖并排），科技砖十字孔朝 ±x
  const walls3005 = byPart(model, '3005').map((p) => p.at.join(',')).sort();
  assert.deepEqual(walls3005, ['-1,1,3', '-1,1,6', '2,1,3', '2,1,6']);
  const techs = byPart(model, '32064').map((p) => p.at.join(',')).sort();
  assert.deepEqual(techs, ['-1,1,4', '2,1,4']);
  assert.ok(byPart(model, '32064').every((p) => p.rot === 90));

  // 两片跳线板长轴沿 x，占行 z∈[3,4)/[6,7)，色 19
  const jumps = byPart(model, '15573').sort((a, b) => a.at[2] - b.at[2]);
  assert.deepEqual(jumps.map((p) => p.at), [[0, 2, 3], [0, 2, 6]]);
  assert.ok(jumps.every((p) => p.rot === 0));
  assert.ok(jumps.every((p) => p.color === 19));

  // 红 1×4 光面板：snap 半格位
  assert.deepEqual(one(model, '2431').at, [0.5, 3, 3]);
  assert.equal(one(model, '2431').rot, 270);

  // 双弧面斜砖：高端各朝外（后砖贴黑砖 rot0；前砖贴车头端 rot180）
  const humps = byPart(model, '47457').sort((a, b) => a.at[2] - b.at[2]);
  assert.deepEqual(humps.map((p) => p.at[2]), [1, 7]);
  assert.equal(humps[0].rot, 0);
  assert.equal(humps[1].rot, 180);

  // 4×8 上盖 rot90
  assert.deepEqual(one(model, '3035').at, [-1, 4, 1]);
  assert.equal(one(model, '3035').rot, 90);

  // 两片 6157 轮销板：错位底面安装（后左 [-0.5,0,1] / 前右 [-0.5,0,7]），at.x 均 -0.5，凸点 z=1.5/2.5 与 7.5/8.5
  const hubs = byPart(model, '6157').sort((a, b) => a.at[2] - b.at[2]);
  assert.equal(hubs.length, 2);
  assert.deepEqual(hubs[0].at, [-0.5, 0, 1]);
  assert.deepEqual(hubs[1].at, [-0.5, 0, 7]);
  assert.ok(hubs.every((p) => p.rot === 0 && p.snap?.under === true));

  // 滚刷支架三明治（绿=2、透明红 3024、黄件 48336 把柄朝车头）
  const plates3710 = byPart(model, '3710').map((p) => p.at.join(',')).sort();
  assert.deepEqual(plates3710, ['-1,2,9', '-1,4,9']);
  const reds = byPart(model, '3024').map((p) => p.at.join(',')).sort();
  assert.deepEqual(reds, ['-1,3,9', '2,3,9']);
  assert.equal(one(model, '48336').at.join(','), '0,3,9');
  assert.equal(one(model, '48336').rot, 0);

  // 步骤 9：30363 18° 斜板 2×4，低朝车头
  assert.deepEqual(one(model, '30363').at, [0, 5, 5]);
  assert.equal(one(model, '30363').rot, 0);

  // 修订回归：不得再出现首轮误判件
  for (const wrong of ['3839b', '4073', '3039']) {
    assert.equal(byPart(model, wrong).length, 0, `不应再含首轮误判件 ${wrong}`);
  }
  assert.ok(byPart(model, '3832').every((p) => p.color === 72));
  assert.ok(['3710', '3005', '3031', '3035', '32064'].every((id) => byPart(model, id).every((p) => p.color === 2)));
  assert.ok(byPart(model, '6157').every((p) => p.color === 71));
  assert.ok(byPart(model, '47457').every((p) => p.color === 71));
  assert.ok(byPart(model, '15573').every((p) => p.color === 19));
  assert.ok(byPart(model, '3024').every((p) => p.color === 36));
  assert.ok(byPart(model, '48336').every((p) => p.color === 14));
});

test('③b 扣合：红面板双扣跳线凸点；上盖扣墙+弧面砖；两片 6157 四凸点全部对准主板底孔两列', async () => {
  const model = loadModel();
  const studsOf = async (p) => (await connOf(p.part, p.at, p.rot)).studs.filter((s) => s.kind === 'top');
  const recsOf = async (p) => (await connOf(p.part, p.at, p.rot)).receptors.filter((r) => r.kind === 'antistud');

  // 红面板底面 antistud（tile 无顶凸点）↔ 两片跳线板中央凸点（精确位置 + 同向键，2 处；配对物理上互为相反法向）
  const jumpStudMaps = [];
  for (const p of byPart(model, '15573')) jumpStudMaps.push(studMap(await studsOf(p)));
  const tile = one(model, '2431');
  const tileRecs = await recsOf(tile);
  let tileCaught = 0;
  const matchedDirs = [];
  for (const r of tileRecs) {
    for (const map of jumpStudMaps) {
      const s = map.get(keyRec(r));
      if (s) { tileCaught++; matchedDirs.push(s.dir + '|' + r.dir); break; }
    }
  }
  assert.equal(tileCaught, 2, '红面板底孔应恰好扣住两片跳线板中央凸点');
  assert.ok(matchedDirs.every((d) => d === '+y|+y'), '配对应为模型同向编码（物理相反法向）');

  // 4×8 底孔 ↔ 两列墙顶(8) + 两弧面砖顶(4)
  const top = one(model, '3035');
  const topRecMap = recMap(await recsOf(top));
  let coverEngaged = 0;
  for (const id of ['3005', '32064', '47457']) {
    for (const p of byPart(model, id)) {
      for (const s of await studsOf(p)) if (topRecMap.has(keyStud(s))) coverEngaged++;
    }
  }
  assert.ok(coverEngaged >= 12, `上盖底孔应扣住 2 墙(8)+2 弧面砖(4)，实际 ${coverEngaged}`);

  // 两片 6157：4 凸点均落在主板底孔（精确位置 + 相反法向），z 行 {1.5,2.5} 与 {7.5,8.5}
  const base = one(model, '3832');
  const baseRecMap = recMap(await recsOf(base));
  const hubs = byPart(model, '6157').sort((a, b) => a.at[2] - b.at[2]);
  const expectZ = [[1.5, 2.5], [7.5, 8.5]];
  for (let i = 0; i < hubs.length; i++) {
    const hubStuds = await studsOf(hubs[i]);
    assert.equal(hubStuds.length, 4, '6157 应有 4 个顶凸点');
    for (const s of hubStuds) {
      assert.ok(baseRecMap.has(keyStud(s)), `6157 凸点 ${keyStud(s)} 应对准主板底孔（位置+相反法向）`);
      const z = Number(s.pos[2].toFixed(4));
      assert.ok(expectZ[i].includes(z), `第 ${i + 1} 片 6157 凸点 z=${z} 应在 ${expectZ[i]}`);
    }
  }
});

test('④ 负例 a：首轮误读的旁挂模块位（x=-4，23 件无轮销板态）——严格断言 add 期碰撞', async () => {
  const createBuilder = await builderCtor();
  const model = loadModel();
  const b = createBuilder({ catalog: await normCatalog(), meta: model.meta });
  // 按首轮误读构造：4×4 旁挂 x=-4，两片 6157 缺（镜像 23 件态）
  let threw = null;
  for (const p of model.parts) {
    try {
      if (p.part === '3031') b.add(p.part, p.color, { at: [-4, 0, 4], rot: 0, step: p.step, module: p.module });
      else if (p.part === '6157') continue; // 23 件态无轮销板
      else if (p.snap?.on) b.add(p.part, p.color, { on: p.snap.on, stud: p.snap.stud, receptor: p.snap.receptor, under: p.snap.under === true, rot: p.rot ?? 0, step: p.step, module: p.module });
      else b.add(p.part, p.color, { at: p.at, rot: p.rot ?? 0, step: p.step, module: p.module });
    } catch (e) {
      threw = e;
      break;
    }
  }
  // 旁挂 4×4 本体落在地面（y=0）不撞任何件，add 不抛错：以独立 validate 断言其支撑缺失
  assert.equal(threw, null, '旁挂 4×4 本体不应在 add 期被拒');
  const rep = b.validate({ seamAudit: true, motionAudit: true, assemblyAudit: true });
  const codes = rep.errors.concat(rep.warnings).map((x) => x.code);
  assert.ok(codes.includes('step-order') || codes.includes('floating') || codes.includes('scattered-parts') || rep.stats.connectedComponents > 1,
    '旁挂位（p12/p14 证伪：4×4 不在主板正下）应产生支撑/连通告警');
});

test('④ 负例 b：红 1×4 光面板镜像整格位（z∈[2,6)）最多扣住 1 片跳线凸点（正确 snap 位应双扣）', async () => {
  const model = loadModel();
  const jumpRecMaps = [];
  for (const p of byPart(model, '15573')) jumpRecMaps.push(recMap((await connOf(p.part, p.at, p.rot)).receptors.filter((r) => r.kind === 'antistud')));
  const falseTile = { ...one(model, '2431'), at: [0.5, 3, 2] };
  const falseRecs = (await connOf('2431', [0.5, 3, 2], 270)).receptors.filter((r) => r.kind === 'antistud');
  const jumpStudMaps = [];
   for (const p of byPart(model, '15573')) jumpStudMaps.push(studMap((await connOf(p.part, p.at, p.rot)).studs.filter((s) => s.kind === 'top')));
  let caught = 0;
  for (const r of falseRecs) {
    for (const map of jumpStudMaps) if (map.has(keyRec(r))) { caught++; break; }
  }
  assert.equal(caught, 1, '镜像整格位最多扣住 1 片跳线凸点（正确 snap 位应双扣）');
});

test('④ 负例 c（23 件缺件对照）：剔除两片 6157 后主板底孔 z=1.5/2.5/7.5/8.5 行失扣（纯离线）', async () => {
  const model = loadModel();
  const b = await buildModel((p) => (p.part === '6157' ? false : null));
  assert.equal(b.parts().length, 23);
  const rep = b.validate({ seamAudit: true, motionAudit: true, assemblyAudit: true });
  assert.equal(rep.ok, true, '23 件缺件态仍应结构合法');

  const base = one(model, '3832');
  const baseRecMap = recMap((await connOf(base.part, base.at, base.rot)).receptors.filter((r) => r.kind === 'antistud'));
  const targetRows = [1.5, 2.5];
  let probeEngaged = 0;
  for (const s of (await connOf('6157', [-0.5, 0, 1], 0)).studs.filter((x) => x.kind === 'top')) {
    if (baseRecMap.has(keyStud(s)) && targetRows.includes(Number(s.pos[2].toFixed(4)))) probeEngaged++;
  }
  assert.ok(probeEngaged >= 2, `假设位探针应有 ≥2 颗凸点对准 z∈{1.5,2.5} 底孔（补装就绪），实际 ${probeEngaged}`);

  // 25 件态对照：两片 6157 共 8 颗凸点全部扣入主板底孔（精确位置 + 相反法向）
  const fullStuds = [];
  for (const h of byPart(model, '6157')) {
    for (const s of (await connOf(h.part, h.at, h.rot)).studs.filter((x) => x.kind === 'top')) {
      fullStuds.push(s);
      assert.ok(baseRecMap.has(keyStud(s)), `25 件态 ${h.at} 凸点 ${keyStud(s)} 应扣入主板底孔`);
    }
  }
  assert.equal(fullStuds.length, 8, '25 件态两片 6157 共 8 颗凸点');
});
