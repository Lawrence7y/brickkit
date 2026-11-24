// 60239 警察巡逻车 —— 全车总装（P18）
//
// 七个模块按官方说明书步骤顺序合拢：
//   buildChassisAndCabin  Step 1~15   底盘 / 行走系 / 座舱围框（26 件）
//   buildRearBumper       Step 16~21  后保险杠（5 件）
//   buildRearSpoilerDeck  Step 22~26  车尾扰流板与平台（9 件）
//   buildFrontBumper      Step 30~38  前保险杠（5 件）
//   buildSuperstructure   Step 28~29 & 39~44  上装 / 机盖 / 挡风 / 车顶（8 件）
//   buildWheels           Step 45     四组车轮（8 件）
//   buildMinifigAndCones  Step 46     警察人仔 + 2 个路障（8 件，accessory）
//
// 顺序约束：buildSuperstructure 必须在 buildFrontBumper 之后 —— 前脸小件（3020 大板 /
// 98138 大灯 / 3023b 中板）先落位，机盖与挡风才不会盖掉它们的支撑凸点。
// 2026-11-09 说明书还原修复详见 docs/60239-manual-fidelity-repair.md。
//
// 执行：node scripts/gen-60239.mjs
// 产物：examples/60239.brick.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, 'catalog', 'parts.json')) && fs.existsSync(path.join(dir, 'src', 'core', 'builder.js'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const env = process.env.BRICKKIT_ROOT;
  if (env && fs.existsSync(path.join(env, 'catalog', 'parts.json'))) return env;
  throw new Error(
    `找不到 brickkit 仓库根：从 ${start} 向上 12 级都没有 catalog/parts.json + src/core/builder.js。` +
    `请把脚本放回仓库内执行，或设置环境变量 BRICKKIT_ROOT 指向仓库根。`
  );
}

const ROOT = findRepoRoot(HERE);
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const { createBuilder } = await load('src/core/builder.js');
const { validate } = await load('src/core/core.js');
const chassis = await load('scripts/modules/60239-chassis.mjs');
const subs = await load('scripts/modules/60239-subassemblies.mjs');
const superMod = await load('scripts/modules/60239-superstructure.mjs');

const catalog = await chassis.loadCatalog();

const b = createBuilder({
  catalog,
  meta: {
    name: 'LEGO 60239 警察巡逻车',
    createdAt: '2026-11-07',
    // 车头在 -x：前保险杠 87609/3020、前机盖 93606、挡风玻璃 57783 全在 x<4，
    // 车尾扰流板 47456/3069b 在 x>9。旧值 '+x' 与实际车头相反（说明书 page-28/31/32）。
    front: '-x',
    buildScript: 'scripts/gen-60239.mjs',
    // 22889 侧围 6 格装不进 5.375 格轮距，各端 0.31 格贴合（见 60239-chassis.mjs 的 KNOWN_CONTACT_PAIRS）
    allowCollision: chassis.KNOWN_CONTACT_PAIRS,
    note:
      '按官方说明书 page-05..page-33 重建。七个模块：底盘/行走系/座舱围框、后保险杠、车尾扰流板、' +
      '前保险杠、上装与车顶、四组车轮、人仔与路障。' +
      '2026-11-09 说明书还原修复见 docs/60239-manual-fidelity-repair.md 与 test/60239-manual-fidelity.test.mjs；' +
      'BOM 全量对齐不等于全模型说明书还原完成。',
    // 每个已确认修复的说明书证据页，便于查看器/独立复核按页追溯。
    manualEvidence: {
      roofLight: 'page-31 Step43 / page-32 Step44 / page-33：2431 蓝警灯沿车宽 z 横向',
      headlights: 'page-25 Step35 / page-27 Step38：98138×2 同 y 层、沿 z 左右对称',
      rearWing: 'page-20 Step25 / page-21 Step27 / page-22 Step29 / page-31 Step43：47456+3069b 位于后舱两斜坡之间',
      hood: 'page-28 Step39 / page-31 Step43 / page-32 Step44：93606 长轴沿车长 x、车宽居中',
      front: 'page-01 封面 / page-28..33：车头在 -x（前保/机盖/挡风在 x<4）',
      minifig: 'page-04 Step1 / page-33：人仔掀顶坐入驾驶舱（下肢已落 seated-v1 真实屈腿姿态；坐进驾驶位仍为阻塞，见 knownIssues/fidelity）',
    },
  },
  allowCollision: chassis.KNOWN_CONTACT_PAIRS,
});

const refs = chassis.buildChassisAndCabin(b, {});
subs.buildRearBumper(b, refs);
subs.buildRearSpoilerDeck(b, refs);
subs.buildFrontBumper(b, refs);
superMod.buildSuperstructure(b, refs);   // 必须在 buildFrontBumper 之后
chassis.buildWheels(b, refs);
superMod.buildMinifigAndCones(b, refs);

// 模块归属（便于查看器分层爆炸）。
// 注意：`b.model()` 每次调用返回的是**新快照**，改快照不会影响 builder 内部状态，
// 随后 b.save() 会用内部状态重新序列化，module 又会丢失。所以这里先取快照、
// 改快照、再自己落盘（不要依赖 b.save 的副作用）。
const model = b.model();
for (const p of model.parts) {
  if (p.step <= 15) p.module = p.module || 'chassis';
  else if (p.step === 45) p.module = p.module || 'wheels';
  else if (p.step === 46) p.module = p.module || 'minifig_accessories';
  else if (p.step <= 21) p.module = p.module || 'rear_bumper';
  else if (p.step <= 26) p.module = p.module || 'rear_spoiler';
  else if (p.step >= 30 && p.step <= 38) p.module = p.module || 'front_bumper';
  else p.module = p.module || 'hood_fenders';
}

const res = validate(model, catalog, { seamAudit: true, motionAudit: true });

// BOM 对账
const bom = readJSON('examples/60239.bom.json');
const bomRef = {};
for (const e of bom.parts) bomRef[`${e.ldraw}/${e.color}`] = (bomRef[`${e.ldraw}/${e.color}`] || 0) + e.qty;
const mine = {};
for (const p of model.parts) mine[`${p.part}/${p.color}`] = (mine[`${p.part}/${p.color}`] || 0) + 1;
const missing = [], extra = [];
for (const k of new Set([...Object.keys(bomRef), ...Object.keys(mine)])) {
  const have = mine[k] || 0, want = bomRef[k] || 0;
  if (have < want) missing.push(`${k} ×${want - have}`);
  if (have > want) extra.push(`${k} ×${have - want}`);
}

// meta.knownIssues：BOM 已全量对齐，这里只记录「与说明书位置的已知偏离」，
// 避免把结构性取舍当成静默事实。
const knownIssues = [
  '22889 侧围（6 格）与四个车轮内缘间距（5.375 格）装不下，各端 0.31 格贴合；' +
  '已在 meta.allowCollision 声明为合法贴合（validate 以 declared-overlap info 逐条报出）。',
  '前保险杠 3020 大板扣在 y=0.5 层（而非说明书的中层）：这是它与前机盖 93606 共存的唯一姿态，' +
  '扣 y=3 会占 y[3,8] 挡住机盖的 y[5.5,8.5]。',
  '47456 尾翼 + 3069b 玻璃已由车外 z4..8 移回后舱甲板 z1..5，扣在 34103 跳板顶面（page-20/21/22/31）；' +
  '旧落位 [10,7.5,4] 让玻璃悬出车宽，官方原位在两条 60477 后坡砖之间。',
  '93606 前机盖已改为长轴沿车长 x（rot 270, at[-2,5.5,2]），宽度覆盖 z2..4；' +
  '旧 rot 180 长轴沿 z 且仅占 z0..4 半侧车头（page-28 Step39 / page-31 Step43）。',
  '【L-01 已修复 2026-11-09】p050(60477) 由 [9,7.5,4] rot0（精确盒 z[4,8] 横向外挑 2 格）重解为 ' +
  '[9,7.5,1] rot180（坡面 z 镜像、精确盒 z[1,5] 收回车身 z[0,6] 内），扣 p047 stud#1/receptor#3，' +
  '顶凸点 [9.5,10.5,4.5] 与挡风玻璃共 z 仍锁车顶、y=10.5 不变；两坡砖 x 错开一格避免实体重叠' +
  '（page-20/21/22/31），坐标由 place→findCandidates→snapPart 求得。',
  '数件细节（85984 / 35480 / 2431 / 29119 / 29120 / 2420 / 93273）落在「离说明书原位最近的' +
  '零警告候选」上，不是原位；落位参数由增量贪心求解，改动前请重跑扫描。',
  '【坐姿·部分完成 + 明确阻塞 page-33】p161(73200) 已落 pose=seated-v1：屈腿 -90° 的显示网格、' +
  '碰撞多盒、颈柱连接器共用 jointTransform（R_x(-90)），BOM 件数/件号不变，站姿恒等。' +
  '但「坐进驾驶位」仍未完成，两条独立硬阻塞（不得凑绿）：' +
  '① rest-support.js 把 kind=minifig 质量代理判为不可靠 → 任何 restSupports 都是 uncertain ' +
  '（test/rest-support.test.mjs RS-20 钉死），不产生支撑边、floating 保留，重分类成 stable 属伪造；' +
  '② 全件实跑枚举：坐姿下肢最低盒落在 .375/.875 片半片偏移，11 个零穿模座舱摆位无一与真实' +
  '承重面达成 +y 面接触（最小间隙 0.125 片），findCandidates 返回 0 合法扣合点（73200 无底面 receptor）。' +
  '故 p161..p164 仍作为独立 accessory 立在车外，明确不等于说明书坐姿复原正确，未伪造扣合/未手写悬空坐标。',
  '【共用渲染问题·坐标帧 / LDraw 原点映射】54200/85984/93273/29119/29120/11477/15068 这 7 件的精选目录 ldrawOrigin[1]=2 ' +
  '与官方 .dat 底面原点不一致；loader.mjs 的 anchorYCorrection 已在烘焙入口按官方 DAT 几何修正，' +
  'render/viewer/diff/booklet 即时正确。残留仅 export-ldraw(.ldr/.mpd)：core.js ldrawLine 直读目录 ' +
  'ldrawOrigin，7 件导出仍偏 -16 LDU=2 片（docs/ldraw-anchor-fidelity-fix.md §7）。' +
  '干净解法是把 catalog/parts.json 这 7 件 ldrawOrigin[1] 2→0（自退役已验证），但会与 ' +
  'test/ldraw-anchor-fidelity.test.mjs:94 的既有基准断言冲突并使目录指纹漂移——本阶段按' +
  '「先报告路径、不静默更新期望锚或目录锁、不挪模型抵消」不改目录，登记为已知残留路径。',
  '【L-02 待确认·未改】前端白件（p100/p150/p151/p152/p153/p140 等）落在「离说明书原位最近的零警告' +
  '候选」而非 page-28/31/32 的机盖四周 y=6.5 平面；93606 的三档阶梯咬合被简化为单点扣合、p116 格栅偏角。' +
  '精确落位需 snapPart 重解且缺完整官方分件证据，标未知，不以挪模型坐标抵消。',
  '【L-03 待确认·未改】4 条 11209 外胎前底 y=0.308 / 后底 y=-0.692 不共面（差 1 片），p013/p014 轮轴 at[1] ' +
  '差 1.0；chassis.mjs 记为官方 3021 垫板刻意压低后轮拱 1 片的设计依据（page-32 Step45 为 4 轮同层装配）。' +
  '是否真实接地缺陷证据不足，须对照官方轮轴结构复核，标未知，不只凭 validate 通过判定四轮接地正确。',
];
if (missing.length) {
  knownIssues.unshift(
    `BOM 缺口 ${missing.length} 项 / 共 ${missing.reduce((s, m) => s + Number(m.split('×')[1]), 0)} 件（官方 91 件，当前 ${model.parts.length} 件）：${missing.join('、')}`
  );
}
// BOM 零缺口只说明件数/件号对齐；人仔坐姿与共用 LDraw 原点仍是未完成项，
// 不得据此把全模型标成 complete（本轮用户明确要求保留未完成项）。
model.meta.knownIssues = knownIssues;
model.meta.status = missing.length ? 'partial-structure-clean' : 'manual-fidelity-in-progress';
// 结构化 fidelity 合同：让 test 断言「真实交付状态」而不是硬编码一个 'complete'。
// 每个字段都可由模型数据或本会话实跑证据复核，不写未经证明的 "还原完成"。
model.meta.fidelity = {
  // BOM / 结构硬门槛（由 validate + BOM 对账实测，见 P18）
  bom: { parts: model.parts.length, bomTotal: bom.parts.reduce((s, e) => s + e.qty, 0), missingCount: missing.length, extraCount: extra.length },
  validate: { ok: res.ok, errors: res.errors.length, warnings: res.warnings.length, connectedComponents: res.stats.connectedComponents,
    seamAudit: true, motionAudit: true },
  // 已落地：实例级真实屈腿坐姿（网格/碰撞盒/连接器同源）
  posedMinifig: { part: 'p161', pose: 'seated-v1', meshBoxConnectorSharedTransform: true, bomUnchanged: true },
  // 已修复的独立评审问题
  fixed: { tailOverhangL01: 'p050 [9,7.5,4]rot0 z[4,8]→[9,7.5,1]rot180 z[1,5] 收回车宽并 z 镜像，顶凸点 z=4.5 仍锁车顶，snapPart 重解、0E/0W' },
  // 明确未完成（不冒充可用）：坐进驾驶位、共用 export-ldraw 坐标帧、L-02 前端白件、L-03 四轮接地
  inProgress: {
    minifigSeatedInCabin: 'blocked：minifig 质量代理 uncertain（RS-20）+ 坐姿盒半片偏移无合法 +y 面接触；不重分类、不伪造扣合',
    exportLdrawOrigin: 'residual：7 件 curated ldrawOrigin[1]=2，仅 export-ldraw 偏 -16 LDU；改目录会与基准断言冲突并漂移指纹，本阶段只报告路径',
    frontWhitePiecesL02: 'unknown：兜底贪心近邻非说明书原位，缺完整分件证据，待 snapPart 重解',
    wheelGroundContactL03: 'unknown：前后轮底差 1 片，是否真实接地缺陷待官方轮轴结构复核',
  },
  // 结构化结论：明确 in-progress，绝不标 complete
  verdict: 'manual-fidelity-in-progress',
  evidenceDoc: 'docs/60239-fidelity-integration.md',
};

b.save('examples/60239.brick.json');
// b.save 会用它内部状态重新序列化，把我们加到快照上的 module / knownIssues 冲掉。
// 所以再读回成品、把这两项补进去，然后覆盖写盘（这是 module 字段落盘的唯一可靠方式）。
const final = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/60239.brick.json'), 'utf8'));
final.meta = { ...final.meta, ...model.meta };
const moduleById = new Map(model.parts.map((p) => [p.id, p.module]));
for (const p of final.parts) {
  const m = moduleById.get(p.id);
  if (m) p.module = m;
}
fs.writeFileSync(path.join(ROOT, 'examples/60239.brick.json'), JSON.stringify(final, null, 2) + '\n');

const acc = model.parts.filter((p) => p.accessory === true).length;
console.log(`\n已写出 examples/60239.brick.json：${model.parts.length} 件 / ${Object.keys(mine).length} 种 / 配件 ${acc} 件`);
console.log(`validate → ok=${res.ok} errors=${res.errors.length} warnings=${res.warnings.length} 连通块=${res.stats.connectedComponents}`);
for (const e of res.errors) console.log('  E', e.code, e.msg);
for (const w of res.warnings) console.log('  W', w.code, w.msg);

const bomTotal = bom.parts.reduce((s, e) => s + e.qty, 0);
console.log(`BOM 对账：官方 ${bomTotal} 件，模型 ${model.parts.length} 件，缺 ${missing.length} 项 / 多 ${extra.length} 项`);
if (missing.length) { console.log('  缺：'); for (const m of missing) console.log('   -', m); }
if (extra.length) { console.log('  多：'); for (const m of extra) console.log('   +', m); }
