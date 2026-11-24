#!/usr/bin/env node
// tools/60239-contact-candidates.mjs
// 可重复「重力搁置接触候选」求解（**只读**模型/目录，输出 JSON，不改任何文件、不 render、不导出）。
//
// 走 src/core/contact-solver.js 的**组件模式**（2026-11-10 修复轮）：
//   · component = 完整人仔链 4 件（坐姿腿 73200 + 躯干 76382 + 头 3626b + 帽 11303），
//     逐成员 offset 是组件本地偏移，由 solver 按候选 rot 做**刚体旋转**（足迹中心基准）；
//   · 每个 rot 都核组件链是否真的扣合（auditComponentChain）；
//   · 承重面 top 必须是真实盒顶面；承重件与**邻件**（车身/车顶）一起进零穿模 + 凸点侵入；
//   · 车顶（p095/p096）必须在 obstacles 里（关闭车顶），候选逐个算 roofClearance。
//
// 用法：
//   node tools/60239-contact-candidates.mjs                      # 默认：含关闭车顶
//   node tools/60239-contact-candidates.mjs --plan               # 额外输出可写进 model 的 restSupports
//   node tools/60239-contact-candidates.mjs --without-roof       # 诊断用：不把车顶算进障碍（**结论不可用于落地**）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const core = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'core.js')).href);
const { solveRestContacts, serializeRestSupportPlan, buildComponentProbe } = await import(
  pathToFileURL(path.join(ROOT, 'src', 'core', 'contact-solver.js')).href
);
const { loadCatalog } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'modules', '60239-chassis.mjs')).href);

const cat = await loadCatalog();
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', '60239.brick.json'), 'utf8'));
const def = (n) => cat.parts[n];
const byId = new Map(model.parts.map((p) => [p.id, p]));
const wantPlan = process.argv.includes('--plan');
const includeRoof = !process.argv.includes('--without-roof');

// ── 完整人仔链 4 件（与 scripts/modules/60239-superstructure.mjs 的 p161..p164 同件号）──
// offset 取真实 snap 链的**本地**偏移：躯干扣胯顶插柱 +6 片、头扣躯干颈柱 +12 片（+1,+1 格）、
// 帽扣头顶凸点 +15 片。这些数值由 test/p16c-cabin-minifig.test.mjs ⑾ 的 snapPart 结果钉死。
const POSE = 'seated-v1';
const COMPONENT = {
  id: 'minifig-seated-chain',
  members: [
    { key: 'p161', part: '73200', pose: POSE, poseRequired: true, offset: [0, 0, 0] },
    { key: 'p162', part: '76382', offset: [0, 6, 0] },
    { key: 'p163', part: '3626b', offset: [1, 12, 1] },
    { key: 'p164', part: '11303', offset: [1, 15, 1] },
  ],
  links: [['p161', 'p162'], ['p162', 'p163'], ['p163', 'p164']],
};
const MEMBER_IDS = new Set(COMPONENT.members.map((m) => m.key));
const ROOF_IDS = ['p095', 'p096'];

const boxesFor = (part, pose, at, rot) => core.partBoxes({ id: 'probe', part, at, rot, pose }, def(part));
const connectorsFor = (part, pose, at, rot) => core.partConnectors({ id: 'probe', part, at, rot, pose }, def(part));
const defFor = (part) => def(part);

// ── 座舱容纳范围 = 车顶 98281 (p095) 的真实盒足迹 ──
// 用「车顶投影」而非底盘井口（后者只是座椅井底，放不下整条链）。
const roofBoxes = core.partBoxes(byId.get('p095'), def('98281'));
const containment = {
  x: [Math.min(...roofBoxes.map((b) => b.x0)), Math.max(...roofBoxes.map((b) => b.x1))],
  z: [Math.min(...roofBoxes.map((b) => b.z0)), Math.max(...roofBoxes.map((b) => b.z1))],
};

// ── 承重面：真实盒顶面，位于座舱范围内（每个盒的 y1）；排除人仔自身 ──
const bearings = [];
for (const p of model.parts) {
  if (MEMBER_IDS.has(p.id)) continue;
  const bx = core.partBoxes(p, def(p.part));
  if (!bx.length) continue;
  const conn = core.partConnectors(p, def(p.part));
  for (const b of bx) {
    if (b.x0 < containment.x[1] && b.x1 > containment.x[0] && b.z0 < containment.z[1] && b.z1 > containment.z[0] && b.y1 >= 0.5 && b.y1 <= 7) {
      bearings.push({ id: p.id, top: b.y1, boxes: bx, def: def(p.part), conn, boxIndex: bx.indexOf(b) });
    }
  }
}

// ── 障碍：全车（含关闭车顶，除非 --without-roof）──
const obstacles = model.parts
  .filter((p) => !MEMBER_IDS.has(p.id))
  .filter((p) => includeRoof || !ROOF_IDS.includes(p.id))
  .map((p) => ({ id: p.id, def: def(p.part), boxes: core.partBoxes(p, def(p.part)), conn: core.partConnectors(p, def(p.part)) }));

const result = solveRestContacts({
  component: COMPONENT, boxesFor, connectorsFor, defFor,
  partsConnected: core.partsConnected,
  bearings, obstacles, containment,
  // 98281 是中空壳：不设扁平 solidCeiling，净高完全由真实盒碰撞 + roofIds 的盒底面判。
  clearance: { roofIds: includeRoof ? ROOF_IDS.filter((id) => byId.has(id)) : [] },
  studIntrusionFindings: core.studIntrusionFindings,
  opts: { rots: [0, 90, 180, 270], step: 0.5, faceTol: 0.05 },
});

const probe = buildComponentProbe(COMPONENT, { boxesFor, connectorsFor, defFor });
const plan = wantPlan ? serializeRestSupportPlan(result.candidates, { idPrefix: 'seat' }) : null;

const out = {
  tool: 'tools/60239-contact-candidates.mjs',
  mode: result.config.mode,
  members: COMPONENT.members.map((m) => ({ key: m.key, part: m.part, pose: m.pose ?? null, offset: m.offset })),
  engine: 'core.partBoxes/partConnectors/partsConnected/studIntrusionFindings + contact-solver.solveRestContacts',
  contactImpl: result.config.contactImpl,
  yDerivation: 'at.y = bearing.top − min(posed component boxes at=[0,0,0]).y0（几何反解，非手算）',
  chainTopOffset: probe.topOffsetAt([0, 0, 0], 0),
  poseEvidence: result.config.poseEvidence,
  containment,
  includeRoof,
  roofIds: includeRoof ? ROOF_IDS.filter((id) => byId.has(id)) : [],
  roofClearanceMode: '中空壳：用真实盒碰撞 + 车顶盒底面净高（不设扁平 solidCeiling 一刀切）',
  fatal: result.config.fatal ?? null,
  chainBroken: result.config.chainBroken ?? null,
  bearingCount: bearings.length,
  obstacleCount: obstacles.length,
  studCoverage: result.config.studCoverage,
  candidateCount: result.candidates.length,
  candidates: result.candidates.slice(0, 40),
  rejectedReasons: result.rejected,
  ...(plan ? { restSupportsPlan: plan.restSupports, planStats: plan.stats } : {}),
  note: '几何可行 ≠ 支撑稳定：minifig 质量代理由 rest-support.js 判（有界稳定证明需要足迹完全落在支撑多边形内，否则 uncertain）；本脚本只回答「几何是否有解 + 姿态是否真实 + 车顶净高是否够」。',
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
