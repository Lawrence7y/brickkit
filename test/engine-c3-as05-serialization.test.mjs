// AS-05 序列化等价（HANDOFF-C §3 C3-4 / PRD v2 AS-05，原 A 报告记 partial）：
//   ① 100 次连续 recompute 零漂移（真实 60239.fixed：91 件、83 条 snap 依赖、SNOT + 轮件 + 人仔）；
//   ② save/load（JSON 往返）后再 recompute：与保存前逐位一致，stateHash 一致；
//   ③ 0.3 → compileToLegacy 编译确定性：同源两次编译逐位一致、编译产物 core.validate 零错误、
//      编译产物 save/load 后 stateHash 一致；数值差在冻结容差 profile（transformEpsLdu 1e-6 LDU）内。
// 证据写入 out/prd-v2/run-20261026-c/C/engine/as05-serialization.json。
//
// 【2026-11 P16 落盘后的口径调整 —— 这不是放宽判据，是更换被测对象】
//   60239.fixed 的 83 条 snap 里有 15 条建立在旧目录的**近似几何**上，其中 2 条
//   （p004/p005 → p001 底孔 #54/#58）在 28324 改成官方 .dat 实测的 24 个底孔后，索引直接越界。
//   旧目录之所以解得开，是因为 28324 当时没有 antistudCells，引擎按「2×2 以上默认满格」生成了
//   72 个受体 —— 那 48 个多出来的受体全是假的（.dat 里 28324 只有 24 处底腔）。
//   所以本文件改为：在被测模型上**显式声明「已知失效的 snap」**，先断言它们确实按预期报错
//   （证明修复生效），再用剩下 81 条可解依赖做 100 次确定性回归。
//   `KNOWN_BROKEN_SNAP` 是白名单且逐条注明原因；新增失效项会让测试直接红，不会被无声吞掉。
//
// 【2026-11-08 连接层统一后的第二次口径收紧 —— 仍然不是放宽判据，是钉住新引擎查出的真缺陷】
//   同期（2026-11-07 23:37）core.js「连接层统一」移除了整数网格快径（studs 网格 + antiCellKeys +
//   footprint 兜底）。旧快径在 28324 这类「实测顶凸点全在半片层」的件上，因 measuredStudCells
//   为空而回退 topLayer(p,def)=at+h 伪造整片顶面假凸点——28324 的 40 颗实测顶凸点分三档
//   （catalog/parts.json P16-A 逐颗实测：ly 0.5×8 / 1.5×8 / 2.5×24，与官方
//   catalog/ldraw/parts/28324.dat 的 stug-1x4 实例 Y_dat=16/0/8 逐一对应，无一颗在整数层）。
//   而 60239.fixed 冻结摆位把车顶簇 8 个直接桥件（p022/p023/p024/p025/p029/p031/p033/p045）
//   全部按整数层 at[1]=3 摆在 ly 2.5 的翼板凸点上（逐件 Δy=0.5 片 > partsConnected 的 0.2 片容差）
//   ——旧快径把这些边「圆」成连接，新引擎如实判不扣合，车顶 58 件悬浮（floating:p022+…+p091）。
//   判别证据（.tmpwork/regr-probe/ 三份探针，均只 import core.js + 目录 + fixture）：
//   · HEAD 对照：同一份目录，`git show HEAD:src/core/core.js` → 20 errors / scattered 17 件
//     （= 本文件原钉集合，假凸点兜底掩盖）；现工作区 core.js → 21 errors / scattered 27 件。
//   · 二件判别：p001+p022 在 raw 摆位 at[1]=3 不扣合（Δy=0.5）；recompute 解出 at[1]=2.5 后
//     凸点/底孔逐位重合（Δ=0）→ 缺陷只在冻结摆位，不在引擎（二件模型 ok=true 零错误）。
//   · 全模型判别：stripKnownBroken+recompute 后 floating 消失（0 条），58 件簇经解算坐标
//     重新连回车身 → 悬浮唯一原因是「冻结整数摆位 × 半片层实测凸点」。
//   据此按 :178 自述口径把第 21 条 floating 与 27 件 scattered 名单逐件钉进集合（见 ② 内注释）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recompute, validate, mergeCatalogParts } from '../src/core/core.js';
import { inspectFromModel } from '../src/core/actions-v1/state.js';
import { compileToLegacy } from '../src/core/assembly-v1/compile.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_OUT = path.join(ROOT, 'out', 'prd-v2', 'run-20261026-c', 'C', 'engine');

const cat = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};
const FIXED_PATH = path.join(ROOT, 'examples/60239.fixed.brick.json');
const clone = (m) => JSON.parse(JSON.stringify(m));
const PLATE_LDU = 8, STUD_LDU = 20;

/**
 * 已知失效的 snap（2026-11 P16 落盘后）：这些依赖建立在旧目录的近似几何上，
 * 修正为官方 .dat 实测几何后必然解不开。每条都必须写明「为什么失效」——
 * 这是白名单不是垃圾桶：不在表里的失效会让测试报错。
 */
const KNOWN_BROKEN_SNAP = new Map([
  ['p004', '28324 底孔从「默认满格 72 个」改为 .dat 实测 24 个，snap 里 stud #54 越界'],
  ['p005', '同上，snap 里 stud #58 越界'],
  // 2026-11 曾登记 p037/p039（22889 当时被判 0 个底孔），P16-B 补上 stud4f2w 底管后
  // 两件已能真实扣合（8 格底孔，k=1..4），故从白名单移除。
  // 若这里重新出现，说明 22889 的 antistudCells 又被写回空数组 —— 那是回归。
]);

/** 摘掉已知失效的 snap 依赖（把 p.snap 删掉），返回新模型；不改原对象。 */
const stripKnownBroken = (model) => {
  const m = clone(model);
  for (const p of m.parts) if (p.snap && KNOWN_BROKEN_SNAP.has(p.id)) delete p.snap;
  return m;
};

test('AS-05 ⓪ 【P16 修复生效性】已知失效的 snap 必须真的解不开（且只限白名单内）', () => {
  // 前提：白名单里的每一条，在**未摘除**时都必须抛错 —— 证明修复确实生效，
  // 而不是「测试把问题藏起来了」。这是本文件对被修改行为的正向守护。
  const raw = clone(JSON.parse(fs.readFileSync(FIXED_PATH, 'utf8')));
  for (const id of KNOWN_BROKEN_SNAP.keys()) {
    const child = raw.parts.find((p) => p.id === id);
    assert.ok(child && child.snap, `${id} 应带 snap 记录`);
    // 只摘掉**其它**已知失效项，保留该件自己的 snap：这样报错一定来自它本身
    const solo = clone(raw);
    for (const p of solo.parts) if (p.snap && p.id !== id && KNOWN_BROKEN_SNAP.has(p.id)) delete p.snap;
    assert.throws(
      () => recompute(solo, cat),
      /不存在底孔|没有第 \d+ 号底孔/,
      `${id} 在新几何下必须报「底孔不存在/越界」（旧目录靠虚假受体才解得开）`,
    );
  }
  // 反向：不在白名单里的 snap 一条都不许失效
  const stripped = stripKnownBroken(raw);
  recompute(stripped, cat);   // 若抛错，说明还有别的失效依赖没被登记
});

test('AS-05 ① 60239.fixed 连续 100 次 recompute 零漂移（模型 JSON 与 stateHash 逐字节一致）', () => {
  const original = stripKnownBroken(JSON.parse(fs.readFileSync(FIXED_PATH, 'utf8')));
  const first = clone(original);
  recompute(first, cat);
  const baselineJson = JSON.stringify(first);
  const baselineHash = inspectFromModel(clone(first), cat, { mainRootNodeId: 'p001' }).stateHash;
  assert.equal(first.parts.length, 91);

  const hashes = [baselineHash];
  for (let i = 1; i < 100; i++) {
    const model = clone(original);
    recompute(model, cat);                       // 从同一权威源第 i 次重算
    const json = JSON.stringify(model);
    assert.equal(json, baselineJson, `第 ${i + 1} 次重算的模型 JSON 与第 1 次不一致`);
    const h = inspectFromModel(model, cat, { mainRootNodeId: 'p001' }).stateHash;
    assert.equal(h, baselineHash, `第 ${i + 1} 次重算的 stateHash 与第 1 次不一致`);
    hashes.push(h);
    // 幂等：对已求解模型原地再算一次不改变任何坐标
    recompute(model, cat);
    assert.equal(JSON.stringify(model), json, `第 ${i + 1} 轮原地重算改变了模型`);
  }
  fs.mkdirSync(ENGINE_OUT, { recursive: true });
  fs.writeFileSync(path.join(ENGINE_OUT, 'as05-recompute-100x.json'), JSON.stringify({
    gate: 'AS-05', item: '100x-recompute-drift',
    model: 'examples/60239.fixed.brick.json',
    parts: 91, snapDeps: original.parts.filter((p) => p.snap && p.snap.on).length,
    iterations: 100, allJsonByteIdentical: true, allStateHashIdentical: true,
    stateHashFirst: baselineHash, stateHashes: hashes,
  }, null, 2) + '\n');
});

test('AS-05 ② save/load（JSON 往返）后 recompile 与保存前逐位等价', () => {
  const model = stripKnownBroken(JSON.parse(fs.readFileSync(FIXED_PATH, 'utf8')));
  recompute(model, cat);
  const beforeJson = JSON.stringify(model);
  const beforeHash = inspectFromModel(clone(model), cat, { mainRootNodeId: 'p001' }).stateHash;

  // 保存 → 读取（模拟落盘/网络）
  const saved = fs.mkdtempSync(path.join(ENGINE_OUT, 'as05-tmp-'));
  const file = path.join(saved, 'roundtrip.brick.json');
  fs.mkdirSync(ENGINE_OUT, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(JSON.parse(beforeJson)));   // 紧凑写盘（无格式化）
  const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));

  recompute(loaded, cat);
  const afterJson = JSON.stringify(loaded);
  const afterHash = inspectFromModel(clone(loaded), cat, { mainRootNodeId: 'p001' }).stateHash;
  assert.equal(afterJson, beforeJson, 'save/load 后模型 JSON 不等价');
  assert.equal(afterHash, beforeHash, 'save/load 后 stateHash 不一致');
  // 编译口径（compileToLegacy 是 0.3 入口，0.2 模型直接做 inspect 等价已覆盖；此处再对逐件几何严格断言）
  //
  // 注意：这里校验的是**原始 fixture**（未摘除失效 snap 的 60239.fixed），
  // 不是上面 save/load 用的 stripped 副本 —— 两者是同一个文件的不同视图：
  //   · stripped 视图回答「求解器是否确定性、序列化是否等价」；
  //   · 原始视图回答「新几何在旧摆位上查出哪些真实缺陷」，是本集合要钉住的对象。
  const rawFixture = clone(JSON.parse(fs.readFileSync(FIXED_PATH, 'utf8')));
  const v = validate(clone(rawFixture), cat);
  assert.equal(v.ok, false);
  // 【2026-11 转角件碰撞盒修正后暴露的真实摆位缺陷】
  // 2×2 corner（2420/2357/14719）的碰撞盒原本把 L 形的缺格方向搞反了：官方几何的双向首撞
  // 高度图（heightMapColumns）显示缺的是本地格 (sx-1,0)，其余三格有材料；旧实现覆盖
  // (0,0)(1,0)(0,1) 却漏掉 (1,1) —— 空腔当实体、实心当空腔。修正后 60239.fixed 露出两处
  // 一直存在、被旧盒错位掩盖的真实重叠：
  //   · p082(2420) 与 p068(3023b) 在格子 [8,9,1]；
  //   · p083(2420) 与 p073(2431) 在格子 [9,10,5]。
  //
  // 【2026-11 P18 落盘后：集合从 10 条扩到 20 条】
  // P18 把 16 件扩充分类件（2432/11303/15207/18892/22889/28324/47456/52107/73081/73200/
  // 76382/87609/93606/43722a/43723a/3626b）从 `catalog/patches/` 正式合并进 `catalog/parts.json`，
  // 这批件的精确碰撞盒与底孔几何第一次进入 `validate`。新增的 10 条全部落在
  // **`examples/60239.fixed.brick.json` 的旧摆位**上 —— 该文件是 P15 时期的冻结基线，
  // 刻意不跟随后续几何修正，因此它如实暴露的是「旧摆位 × 新几何」的冲突，不是目录写错：
  //   · p001(28324) × p002/p004(50745) —— 4 个 50745 轮拱仍倒挂在 y=-5，与底盘实体相交；
  //   · p003/p005/p007/p009/p011/p013(11209 轮胎) × p030/p045/p052/p053/p054/p056/p057/p060 ——
  //     轮胎的 24 盒圆柱近似与车头/车尾贴近的板件相交（轮拱倒挂后车身件整体压进轮井）；
  //   · p014(73200) × p032(4162)、p015(76382) × p046(27263) —— 人仔腿/手臂越界（同前）。
  //
  // 曾经出现、现已消失的（记录用，防止回退）：见下方 10 条基线项。
  // P16 用官方 .dat 一手几何重写了 19 件（底盘 28324 / 轮轴砖 18892 / 轮拱 50745 / 轮毂轮胎 /
  // 双倒斜砖 22889 / SNOT 件 / 人仔四件套 等）。碰撞盒与连接器变精确后，一批**一直存在、
  // 被旧近似几何掩盖**的真实缺陷如实浮现。逐条归类（全部是 60239.fixed 的摆位问题，
  // 不是目录几何写错；可交付模型 60239.brick.json 会在 P18 按新几何重建）：
  //
  //   · p001(28324) × p002/p004 —— 4 个 50745 轮拱被**倒挂在 y=-5**，与底盘实体相交。
  //     P14 补了 50745 的下垂拱脚盒后本应就报，但当时 28324 还缺 antistudCells，
  //     虚假受体让轮拱「合法」挂在底盘下方；P16 改用实测 24 个底孔后彻底暴露。
  //   · p014(73200) × p032(4162)、p015(76382) × p046(27263) —— 人仔腿/手臂越界。
  //     P16 把人仔件从「单实心盒」改为按 .dat 分解盒，手臂与腿的真实边界变精确。
  //   · p030/p032 × p033(15207)、p037(22889) × p038/p082 ——
  //     P16 给 15207 补了竖壁盒、给 22889 用三盒表达双端倒斜，车身侧围与车顶簇的真实冲突浮现。
  //   · p068(3023b) × p082(2420)、p073(2431) × p083(2420) —— 转角件缺格方向修正后暴露（前述）。
  //
  // 曾经出现、现已消失的（记录用，防止回退）：
  //   · `floating:p037+…` —— P16-B 一度把 22889 判成 0 个底孔（`.dat` 的底管用的是
  //     `stud4f2w.dat`，不在 `ANTISTUD_PRIMITIVES` 白名单里，生成器漏抽），车顶簇因此整体悬空。
  //     补上 8 格底孔（k=1..4）后该 floating 消失，散件从 46 件降到 17 件。
  //   · `overlap:p001+p027/p028/p048/p049/p050` —— 座舱内饰件与 28324 槽底的重叠；
  //     P16-A 修正 28324 的 boxes（曾误把槽中段填到 ly 2，实为 ly 0.5 薄底）后消失。
  //
  // 这个集合现在精确钉住「新几何在旧摆位上查出的全部缺陷」：多一条 = 出现新回归，
  // 少一条 = 有缺陷被修掉（届时应同步收紧集合，而不是让它漂）。
  //
  // 【2026-11-08 连接层统一后：集合从 20 条扩到 21 条】
  // 新增的唯一一条 `floating:p022+…+p091`（58 件悬浮簇）是**诚实检出**，非引擎误报：
  //   · 成因：28324 的 40 颗实测顶凸点全在半片层（ly 0.5×8 / 1.5×8 / 2.5×24，官方 28324.dat
  //     的 stug-1x4 实例 Y_dat=16/0/8 逐一对应），而冻结摆位把车顶簇 8 个直接桥件
  //     （p022/p023/p024/p025/p029/p031/p033/p045）全部按整数层 at[1]=3 摆在 ly 2.5 的
  //     翼板凸点上——逐件 Δy=0.5 片，超出 connectorPairMatches 的 0.2 片竖向容差。
  //   · HEAD 对照：同一份目录，HEAD core.js 的整数网格快径在 28324 上因 measuredStudCells
  //     为空而回退 topLayer=at+h=3 伪造整片顶面假凸点（并把该假凸点供到 frozen 的 at[1]=3
  //     网格键上），因此旧引擎 0 条 floating；连接层统一移除该兜底后如实报出。
  //   · 二件判别：p001+p022 在 raw 摆位不扣合；recompute 解出 at[1]=2.5 后逐位重合、
  //     validate 零错误；全模型 stripKnownBroken+recompute 后 floating 消失——
  //     缺陷唯一来源是冻结摆位，本集合按既有口径把它钉住（58 件 id 逐一列出，不许漂）。
  assert.deepEqual(
    v.errors.map((e) => `${e.code}:${(e.parts || []).slice().sort().join('+')}`).sort(),
    [
      // 车顶/车尾簇悬浮（连接层统一后如实检出：8 个直接桥件全部 Δy=0.5 片扣不上 28324 的
      // ly 2.5 实测凸点；58 件 = p022..p026, p029..p033, p035..p043, p045..p047, p051, p057..p091）
      'floating:p022+p023+p024+p025+p026+p029+p030+p031+p032+p033+p035+p036+p037+p038+p039+p040+p041+p042+p043+p045+p046+p047+p051+p057+p058+p059+p060+p061+p062+p063+p064+p065+p066+p067+p068+p069+p070+p071+p072+p073+p074+p075+p076+p077+p078+p079+p080+p081+p082+p083+p084+p085+p086+p087+p088+p089+p090+p091',
      // 底盘 / 轮拱 / 轮胎（50745 倒挂 + 11209 轮胎盒近似）
      'overlap:p001+p002', 'overlap:p001+p004',
      'overlap:p003+p009', 'overlap:p005+p013',
      'overlap:p007+p052', 'overlap:p009+p030',
      // 27263 的原点和凹形实体修正后，p009+p045 的旧实心矩形误报消失；冻结摆位不变。
      'overlap:p009+p053',
      'overlap:p011+p054', 'overlap:p011+p057',
      'overlap:p013+p056', 'overlap:p013+p060',
      // 人仔腿/手臂越界
      'overlap:p014+p032', 'overlap:p015+p046',
      // 车门 / 侧围 / 车尾楔形板
      'overlap:p030+p033', 'overlap:p032+p033',
      'overlap:p037+p038', 'overlap:p037+p082',
      // 转角件缺格方向修正后暴露（P17 已有）
      'overlap:p068+p082', 'overlap:p073+p083',
    ],
  );
  assert.equal(v.warnings.length, 1);
  assert.equal(v.warnings[0].code, 'scattered-parts');
  // 散件名单（2026-11 P16 落盘后：8 件 → 46 件 → P16-B 补 22889 底管后收到 17 件；
  // 2026-11-08 连接层统一后 17 件 → 27 件）。warning 判据本身未变（= 不在**最大**连通
  // 分量里的非配件件；本模型现报「15 个连通块，最大块占比 61.5%」），变的只是图形状：
  //   · 58 件车顶簇从主体脱离（见上方 floating 第 21 条）后，脱离簇自己成了全模型
  //     **最大**的连通分量；于是含根件 p001 的地面簇整体变成少数分量，其全部非配件件
  //     ——含 p001 本身——被如实列进「没连到主体」名单。27 件 = 原 17 件 + p001、p027、
  //     p028、p033、p034、p044、p045、p048、p049、p050。
  //   · 原 17 件身份不变：p002..p005（50745 轮拱本体）、p006..p013（倒挂轮拱）、
  //     p052..p056（靠 28324 旧虚假满格受体重接的件）。
  //   · 新增 10 件中已逐件验证的成因：p033(15207) 与 p045(27263) 是车顶簇 8 个直接桥件
  //     之二（raw at[1]=3 × 目标凸点 ly 2.5，Δy=0.5 片扣不上），故同时出现在 floating
  //     与本名单两个集合里；其余 8 件（p001/p027/p028/p034/p044/p048/p049/p050）都不在
  //     floating 名单里（对地面有支撑路径、仍留在地面侧少数分量），被列出纯粹是上面
  //     「最大分量换位」的直接后果——若车顶桥件重新扣合，这 8 件会随之退出名单。
  // 这个列表与上面的 errors 集合同源：都是「新几何在旧摆位上如实报出断连」。
  assert.deepEqual(v.warnings[0].parts.slice().sort(), [
    'p001', 'p002', 'p003', 'p004', 'p005', 'p006', 'p007', 'p008', 'p009', 'p010', 'p011', 'p012', 'p013',
    'p027', 'p028', 'p033', 'p034', 'p044', 'p045', 'p048', 'p049', 'p050',
    'p052', 'p053', 'p054', 'p055', 'p056',
  ]);
  // 【半片层锚点（2026-11-08）】把 floating 的**成因**本身钉住，双向防漂：
  //   · raw 冻结摆位 p022 at[1]=3（整数层）——若有人按 §建议「收紧冻结摆位」改了 fixture，
  //     这里变红，强制同步重钉上面两个集合（不许静默换基线）；
  //   · recompute 解出 at[1]=2.5（28324 实测翼板凸点层）——若引擎半片层判据再被
  //     「圆」回整数（假凸点兜底复活），这里同样变红。
  assert.equal(rawFixture.parts.find((p) => p.id === 'p022').at[1], 3, '60239.fixed 冻结摆位 p022 应在整数层 3（本集合钉的就是这个旧摆位）');
  assert.equal(model.parts.find((p) => p.id === 'p022').at[1], 2.5, 'recompute 应把 p022 解到 28324 实测翼板凸点的半片层 2.5（连接层统一判据锚点）');
  fs.rmSync(saved, { recursive: true, force: true });
});

test('AS-05 ③ 0.3 冻结夹具编译确定性 + 编译产物 save/load 等价（profile 容差内）', () => {
  const fixtures = [
    'docs/prd-v2/implementation-A/contracts/fixtures/assembly-minimal.assembly.brick.json',
    'docs/prd-v2/implementation-A/contracts/fixtures/positive-component-instance.assembly.brick.json',
  ];
  const report = [];
  for (const rel of fixtures) {
    const srcText = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const srcA = JSON.parse(srcText);
    const c1 = compileToLegacy(clone(srcA), cat);
    assert.equal(c1.ok, true, `${rel} 编译失败：${JSON.stringify(c1.problems || []).slice(0, 400)}`);
    const c2 = compileToLegacy(JSON.parse(srcText), cat);   // 全新解析的同一源
    assert.equal(c2.ok, true);
    const s1 = JSON.stringify(c1.snapshot), s2 = JSON.stringify(c2.snapshot);
    assert.equal(s1, s2, `${rel} 两次编译产物不一致`);

    // 编译产物过 core.validate（与 validateAssembly 同一几何真值）
    const v = validate(clone(c1.snapshot), cat);
    assert.equal(v.ok, true, `${rel} 编译产物 validate 未通过：${JSON.stringify(v.errors).slice(0, 300)}`);

    // 编译产物 save/load：stateHash 必须一致
    const h1 = inspectFromModel(clone(c1.snapshot), cat, { mainRootNodeId: c1.snapshot.parts[0].id }).stateHash;
    const loaded = JSON.parse(JSON.stringify(c1.snapshot));
    const h2 = inspectFromModel(loaded, cat, { mainRootNodeId: loaded.parts[0].id }).stateHash;
    assert.equal(h2, h1, `${rel} 编译产物 save/load 后 stateHash 不一致`);

    // 数值口径：全部零件中心（LDU）与再次编译结果差 ≤ transformEpsLdu（contracts-1.0 冻结 1e-6）
    const c3 = compileToLegacy(clone(srcA), cat);
    let maxD = 0;
    for (let i = 0; i < c1.snapshot.parts.length; i++) {
      const a = c1.snapshot.parts[i], b = c3.snapshot.parts[i];
      assert.equal(a.id, b.id);
      const d = Math.max(
        Math.abs(a.at[0] - b.at[0]) * STUD_LDU,
        Math.abs(a.at[1] - b.at[1]) * PLATE_LDU,
        Math.abs(a.at[2] - b.at[2]) * STUD_LDU,
      );
      if (d > maxD) maxD = d;
    }
    assert.ok(maxD <= 1e-6, `${rel} 重编译最大中心差 ${maxD} LDU 超出 transformEpsLdu 1e-6`);
    report.push({ fixture: rel, parts: c1.snapshot.parts.length, maxRecompileDeltaLdu: maxD, stateHash: h1 });
  }
  fs.mkdirSync(ENGINE_OUT, { recursive: true });
  fs.writeFileSync(path.join(ENGINE_OUT, 'as05-serialization.json'), JSON.stringify({
    gate: 'AS-05', item: 'save-load-compile-equivalence',
    toleranceProfile: 'default-2026-10-26', transformEpsLdu: 1e-6,
    fixtures: report, verdict: 'verified',
  }, null, 2) + '\n');
});
