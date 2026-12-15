// Builder 防呆账本（M4）+ 原子对称挂装原语（M5）的实现模块。
//
// 为什么单独成文件：`src/core/builder.js` 有模块化行数预算（test/m4-optimizations.test.mjs
// 断言 ≤ 2000 行）与「导出符号数恒为 9」的兼容断言，因此本模块承担全部实现，
// builder.js 只做三处一行级接线（import / installBuilderGuards / assert·save 闸门）。
//
// ── 一、tryAdd 失败账本 ─────────────────────────────────────────────────────
// 背景：`tryAdd` 不抛错，调用方用 `if (r.ok)` 探测分支；探测后忘记处理时零件会被静默丢弃。
// 账本把这些失败留到落盘时统一结算：
//   · `tryAdd` 失败 → 记录 `{ seq, part, color, on, slotKey, at, error, message, collidingWith }`；
//   · 同一 `slotKey` 后续成功 → 自动消解该 slotKey 的全部未消解记录（探测控制流的常见形态）；
//   · `ackTryFailure(seqOrSlotKey, reason)` → 显式放弃某条（reason 必填非空）；
//   · `probe: true` → 预期会失败的探测，只计数不进账本；
//   · `assert()` / `save()` 默认在存在未消解记录时抛中文错误，`{ allowUnhandledTryFailures: true }` 放行。
// 为什么 `add()` / `place()` / 内部原语不记账：它们失败即抛错（或自行回滚），不存在静默丢弃，
// 记进账本只会让「catch 住 add 再重试」的既有脚本整体变红。
//
// ── 二、addMirroredPair 的几何口径 ──────────────────────────────────────────
// 镜像不做「第二套规则」，而是复用 core 的 partCenter：partCenter 对 at 是仿射的
// （center = at + offset(rot, up, snot, def)），因此
//     c' = mirror(c)、at' = c' - offset(rot', up', snot', mirroredDef)
// 对六种 up（含 SNOT ±x/±z）与 4 个 rot 都精确成立，不需要按朝向写分支。
// 旋转角按反射共轭取：绕 x 镜像 rot' = (360-rot)%360；绕 z 镜像 rot' = (180-rot)%360。
// 手性件由「显式 mirrorPart → 目录 chiralPair → 内置互换表」三级解析；镜像本身不含手性，
// 只有换上对侧零件编号，实物才是左右手而非「同一件的反光」。

import { PLATE, partCenter, r6 } from '../geom/transforms.js';
import { partConnectors, connectorPairMatches } from '../connectors/matching.js';
import { MECH_AXIS_TOL, AXIS_VEC, mechCandidates, matchMechAxis, _metric3 } from '../collision/sweep.js';
import { loadRepoCatalog } from './catalog-source.js';

// 目录来源归一（默认目录 + 传入目录）统一在 catalog-source.js 里实现，这里只做 Builder 侧的入口别名。
export { normalizeBuilderCatalog, catalogSourceKind, repoSources, loadRepoCatalog } from './catalog-source.js';

/**
 * 枢轴实测定标的两个上限（单位：格）。
 * · `MECH_AXIS_TOL`（=15 格，在 sweep.js）是“已经落在实测轴线上”的判定容差，定标前后都不动它；
 * · `PIVOT_CALIBRATION_MAX` 只给 `calibratePivot:'force'` 的宽范围模式用。
 */
const PIVOT_CALIBRATION_MAX = 1;

/**
 * 加载并合并完整零件目录（catalog/parts-ldraw.json + catalog/parts.json + catalog/colors.json）。
 *
 * 必须与 CLI 的 `cat` 逐字段同源：**按字段**合并（精选目录决定「这件是什么」，扩展目录补实测
 * 连接器坐标），而不是早先的条目级 `{...ext, ...curated}`——后者会让精选目录定义过的件
 * （2540 / 63868 / 11476 / 3700 …）整条吞掉官方 .dat 实测出来的 bars/clips/holes，
 * 连接器退回按 kind 猜的位置，于是 Builder 与 CLI 对同一颗凸点算出两套坐标。
 * 实现与判定规则见 src/core/builder/catalog-source.js 文件头。
 */
export function loadFullCatalog(rootDir) {
  return loadRepoCatalog(rootDir);
}

/**
 * 内置左右手性件互换表（双向）。只列真实存在于 LDraw 的成对件；
 * 目录里已登记 chiralPair 的件优先用目录值，这里兜住目录未收录的对侧件号。
 */
const CHIRAL_PAIRS = [
  ['41769', '41770'],   // Wedge Plate 4×2 Right / Left
  ['41767', '41768'],   // Wedge Plate 4×2 Right / Left（旧编号）
  ['41747', '41748'],   // Wedge Plate 6×2 Right / Left
  ['43720', '43721'],   // Wedge Slope 4×2 Right / Left
  ['43722', '43723'],   // Wedge Plate 3×2 Right / Left
  ['43710', '43711'],   // Wedge Plate 4×2 Right / Left（旧编号）
  ['54383', '54384'],   // Wedge Plate 6×3 Right / Left
  ['50304', '50305'],   // Wedge Plate 8×3 Right / Left
  ['24299', '24307'],   // Wedge Plate 2×2 Left / Right
  ['29119', '29120'],   // Slope Curved 2×1 Cutout Right / Left
  ['47755', '47756'],   // Wedge Plate 6×4 Right / Left
  ['65426', '65429'],   // Wedge Plate 6×4 Right / Left（2022 编号）
];

/** 双向手性互换表：`{'41769': '41770', '41770': '41769', ...}`（冻结，防止调用方误改） */
export const CHIRAL_PAIR_TABLE = Object.freeze(Object.fromEntries(
  CHIRAL_PAIRS.flatMap(([a, b]) => [[a, b], [b, a]]),
));

/**
 * 解析某零件的手性对侧件号：显式 mirrorPart > 目录 chiralPair > 内置表 > 自身。
 * @param {string} part 零件号
 * @param {{def?: object|null, mirrorPart?: string|null, allowChiralSwap?: boolean, parts?: object|null}} opts
 *        def：目录条目（读 chiralPair）；parts：完整 catalog.parts（校验对侧件是否真的存在）
 * @returns {string} 对侧（或自身）件号
 */
export function chiralPartner(part, { def = null, mirrorPart = null, allowChiralSwap = true, parts = null } = {}) {
  if (allowChiralSwap === false) return part;
  if (mirrorPart != null) {
    if (typeof mirrorPart !== 'string' || !mirrorPart.trim()) {
      throw new Error(`addMirroredPair：mirrorPart 必须是非空零件号字符串，收到 ${JSON.stringify(mirrorPart)}`);
    }
    if (parts && !parts[mirrorPart]) {
      throw new Error(`addMirroredPair：mirrorPart 指定的对侧零件 ${mirrorPart} 不在目录中`);
    }
    return mirrorPart;
  }
  const fromCatalog = def && typeof def.chiralPair === 'string' && def.chiralPair.trim() ? def.chiralPair : null;
  if (fromCatalog && (!parts || parts[fromCatalog])) return fromCatalog;
  const fromTable = CHIRAL_PAIR_TABLE[part] || null;
  if (fromTable && (!parts || parts[fromTable])) return fromTable;
  return part;
}

/** SNOT 法向镜像：绕 x 镜像翻转 ±x，绕 z 镜像翻转 ±z（其余朝向不变） */
export function mirrorUp(up = '+y', axis = 'x') {
  if (axis === 'x') return up === '+x' ? '-x' : up === '-x' ? '+x' : up;
  if (axis === 'z') return up === '+z' ? '-z' : up === '-z' ? '+z' : up;
  throw new Error(`镜像轴只支持 'x' 或 'z'，收到 ${JSON.stringify(axis)}`);
}

/** 绕竖直轴旋转角的镜像：绕 x 镜像 θ→-θ；绕 z 镜像 θ→180-θ（反射共轭，含 180° 平移） */
export function mirrorRotY(rot = 0, axis = 'x') {
  if (!Number.isFinite(rot)) throw new Error(`镜像旋转角必须是数字，收到 ${JSON.stringify(rot)}`);
  const deg = ((rot % 360) + 360) % 360;
  if (axis === 'x') return (360 - deg) % 360;
  if (axis === 'z') return (180 - deg + 720) % 360;
  throw new Error(`镜像轴只支持 'x' 或 'z'，收到 ${JSON.stringify(axis)}`);
}

/** 点关于平面 x = centerX（或 z = centerZ）镜像 */
export function mirrorPoint(point, { axis = 'x', centerX = 0, centerZ = 0 } = {}) {
  if (axis === 'x') return [r6(2 * centerX - point[0]), point[1], point[2]];
  if (axis === 'z') return [point[0], point[1], r6(2 * centerZ - point[2])];
  throw new Error(`镜像轴只支持 'x' 或 'z'，收到 ${JSON.stringify(axis)}`);
}

/**
 * 纯几何镜像求解（不碰 builder 状态）：给基准件的 at/rot/up/snot，算出对侧件的同名四元组。
 *
 * @returns {{ok: true, placement: {part, at, rot, up, snot}, chiralSwapped: boolean, mirroredCenter: number[]}
 *          | {ok: false, error: string, message: string}}
 */
export function mirrorPlacement({
  part, at, rot = 0, up = '+y', snot = 0,
  def = null, mirroredDef = null, mirroredPart = null,
  axis = 'x', centerX = 0, centerZ = 0,
} = {}) {
  if (axis !== 'x' && axis !== 'z') {
    return { ok: false, error: 'unsupported-axis', message: `镜像轴只支持 'x' 或 'z'，收到 ${JSON.stringify(axis)}` };
  }
  if (!def) return { ok: false, error: 'missing-part', message: `零件 ${part} 不在目录中` };
  if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite)) {
    return { ok: false, error: 'invalid-at', message: `基准坐标 at 必须是 3 个有限数字，收到 ${JSON.stringify(at)}` };
  }
  const dstPart = mirroredPart || part;
  const dstDef = mirroredDef || def;

  const c = partCenter({ id: '_mp_src', part, at, rot, up, snot }, def);
  const cM = mirrorPoint(c, { axis, centerX, centerZ });
  const rotM = mirrorRotY(rot, axis);
  const upM = mirrorUp(up, axis);
  // offset 与 at 无关（partCenter 对 at 仿射），用 at=[0,0,0] 探针即可取到
  const offM = partCenter({ id: '_mp_dst', part: dstPart, at: [0, 0, 0], rot: rotM, up: upM, snot }, dstDef);
  const atM = [r6(cM[0] - offM[0]), r6(cM[1] - offM[1]), r6(cM[2] - offM[2])];

  // 基准是整数格时，镜像侧也必须是整数格：否则是 centerX/centerZ 与零件宽度奇偶不匹配
  const needInteger = at.every(Number.isInteger) && (up === '+y' || up === '-y');
  if (needInteger && !atM.every(Number.isInteger)) {
    const which = axis === 'x' ? `centerX=${centerX}` : `centerZ=${centerZ}`;
    return {
      ok: false,
      error: 'non-integer-at',
      message: `零件 ${part}（宽深 ${JSON.stringify(def.size)}）在 ${which} 下镜像得到的坐标 ${JSON.stringify(atM)} 不是整数格；`
        + `请让对称中心与零件跨度同奇偶（偶数宽配整数中心、奇数宽配半整数中心）`,
    };
  }
  return {
    ok: true,
    placement: { part: dstPart, at: atM, rot: rotM, up: upM, snot },
    chiralSwapped: dstPart !== part,
    mirroredCenter: cM,
  };
}

// ── 三、未消解 tryAdd 失败账本 ───────────────────────────────────────────────

/** 账本条目默认 slotKey：显式 opts.slot > 父件:零件号 > abs:零件号 */
export function slotKeyOf(part, opts = {}) {
  if (opts && typeof opts.slot === 'string' && opts.slot.trim()) return opts.slot;
  const on = opts && opts.on != null && opts.on !== '' ? opts.on : 'abs';
  return `${on}:${part}`;
}

/** 创建账本（纯数据结构 + 计数；不依赖 builder 状态，便于单测） */
export function createTryLedger() {
  let seq = 0;
  const records = [];        // 全部记录（含已 ack 的，便于审计）
  const probe = { failures: 0 };
  const api = {
    /** 追加一条失败记录，返回它的 seq */
    record(entry = {}) {
      seq += 1;
      const rec = {
        seq,
        part: entry.part,
        color: entry.color,
        on: entry.on ?? null,
        slotKey: entry.slotKey ?? slotKeyOf(entry.part, entry),
        at: entry.at ?? null,
        error: entry.error ?? null,
        message: entry.message ?? null,
        collidingWith: entry.collidingWith ?? null,
        suggestedCandidates: entry.suggestedCandidates ?? null,
        acked: false,
        ackReason: null,
      };
      records.push(rec);
      return rec.seq;
    },
    /** 探测失败只计数（probe: true） */
    countProbe() { probe.failures += 1; return probe.failures; },
    get probeFailures() { return probe.failures; },
    /** 某个 slotKey 成功落位 → 自动消解该 slotKey 的全部未消解记录；返回消解条数 */
    resolve(slotKey) {
      let n = 0;
      for (const rec of records) {
        if (rec.acked) continue;
        if (rec.slotKey !== slotKey) continue;
        rec.acked = true;
        rec.ackReason = 'auto-resolved:同 slotKey 后续成功落位';
        n += 1;
      }
      return n;
    },
    /**
     * 显式确认放弃某次试探失败。seqOrSlotKey 为数字时按 seq 精确匹配，为字符串时按 slotKey 全部匹配。
     * reason 必须是非空字符串（防呆：不允许无声放弃）。
     * @returns {number} 本次确认的条数
     */
    ack(seqOrSlotKey, reason) {
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new Error(`ackTryFailure：必须给出非空 reason（说明为什么可以放弃这次试探失败），收到 ${JSON.stringify(reason)}`);
      }
      const pick = typeof seqOrSlotKey === 'number'
        ? records.filter((r) => r.seq === seqOrSlotKey && !r.acked)
        : typeof seqOrSlotKey === 'string' && seqOrSlotKey.trim()
          ? records.filter((r) => r.slotKey === seqOrSlotKey.trim() && !r.acked)
          : null;
      if (pick === null) {
        throw new Error(`ackTryFailure：第一个参数必须是失败记录的 seq（数字）或 slotKey（字符串），收到 ${JSON.stringify(seqOrSlotKey)}`);
      }
      if (!pick.length) {
        throw new Error(`ackTryFailure：没有找到未消解的失败记录 ${JSON.stringify(seqOrSlotKey)}（可能已被同 slotKey 的成功落位自动消解，或 seq 写错）`);
      }
      for (const rec of pick) { rec.acked = true; rec.ackReason = reason.trim(); }
      return pick.length;
    },
    /** 未消解失败（浅拷贝，调用方改它不影响账本） */
    unhandled() { return records.filter((r) => !r.acked).map((r) => ({ ...r })); },
    /** 全部记录（含已确认，供审计） */
    all() { return records.map((r) => ({ ...r })); },
    get size() { return records.length; },
  };
  return api;
}

/** 把未消解失败渲染成中文清单（assert/save 抛错与 CLI 汇报共用同一份文案） */
export function formatUnhandledTryFailures(failures) {
  return failures.map((f) => {
    const where = f.on ? `父件 ${f.on}` : `绝对坐标 ${f.at ? JSON.stringify(f.at) : '(未知)'}`;
    const hit = f.collidingWith ? `，与 ${f.collidingWith} 碰撞` : '';
    return `  - #${f.seq} 零件 ${f.part}（颜色 ${f.color}）→ ${where}：[${f.error}] ${f.message || ''}${hit}`;
  }).join('\n');
}

/**
 * 落盘/校验闸门：存在未消解 tryAdd 失败时抛中文错误。
 * @param {object} ledger createTryLedger() 的实例
 * @param {object} opts 调用方参数（`{ allowUnhandledTryFailures: true }` 显式放行）
 * @param {string} where 'assert' | 'save'（只影响文案）
 */
export function guardUnhandled(ledger, opts, where) {
  if (!ledger) return;
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.allowUnhandledTryFailures === true || o.allowInvalid === true) return;
  const failures = ledger.unhandled();
  if (!failures.length) return;
  throw new Error(
    `${where} 被拒绝：还有 ${failures.length} 次 tryAdd 失败未消解——这些零件已被丢弃，模型不完整：\n`
    + `${formatUnhandledTryFailures(failures)}\n`
    + `确属可接受请逐条 ackTryFailure(seq, '原因')；整体放行请传 { allowUnhandledTryFailures: true }。`,
  );
}

/**
 * save() 第二参数的鸭子类型分派：既支持旧签名 `save(file, overrideModel)`，
 * 也支持新签名 `save(file, { allowUnhandledTryFailures: true })`。
 * @returns {{overrideModel: object|null, opts: object}}
 */
export function saveGateArgs(overrideModel, opts) {
  const looksLikeOpts = overrideModel && typeof overrideModel === 'object' && !Array.isArray(overrideModel)
    && !('parts' in overrideModel) && !('format' in overrideModel)
    && ('allowUnhandledTryFailures' in overrideModel || 'allowInvalid' in overrideModel);
  if (looksLikeOpts) return { overrideModel: null, opts: overrideModel };
  return { overrideModel: overrideModel ?? null, opts: opts && typeof opts === 'object' ? opts : {} };
}

// ── 四、带账本的 tryAdd / require / addMirroredPair ─────────────────────────

/** 包装后的 tryAdd：与裸 tryAdd 行为逐位一致，额外记账与自动消解（自身仍不抛错） */
export function guardedTryAdd(builder, part, color, opts = {}) {
  const res = builder._tryAddCore(part, color, opts);
  const ledger = builder._tryLedger;
  if (!ledger) return res;
  const slotKey = slotKeyOf(part, opts);
  if (res.ok) {
    ledger.resolve(slotKey);
    return res;
  }
  // _skipLedger：内部原语（add/place/attach）显式声明「失败会自己抛错或回滚」，不记账
  if (opts && (opts._skipLedger === true || opts.probe === true)) {
    if (opts.probe === true) ledger.countProbe();
    return res;
  }
  ledger.record({
    part, color, on: opts?.on ?? null, slotKey,
    at: Array.isArray(opts?.at) ? [...opts.at] : null,
    error: res.error, message: res.message,
    collidingWith: res.collidingWith ?? null,
    suggestedCandidates: res.suggestedCandidates ?? null,
  });
  return res;
}

/** 必选放置：失败立即抛错，错误对象带 code / collidingWith / suggestedCandidates / detail */
export function requirePart(builder, part, color, opts = {}) {
  const res = builder._tryAddCore(part, color, opts);
  if (res.ok) return res.part;
  const hit = res.collidingWith ? `，碰撞对手 ${res.collidingWith}` : '';
  const sugg = Array.isArray(res.suggestedCandidates) && res.suggestedCandidates.length
    ? `；可用候选 ${res.suggestedCandidates.length} 个（如 stud=${res.suggestedCandidates[0].stud}）` : '';
  const err = new Error(
    `require：零件 ${part}（颜色 ${color}）是必选件，但无法落位——[${res.error}] ${res.message}${hit}${sugg}。`
    + `这是 require（不是 tryAdd），不允许静默丢弃。`,
  );
  err.code = res.error;
  err.collidingWith = res.collidingWith ?? null;
  err.suggestedCandidates = res.suggestedCandidates ?? null;
  err.tryAddResult = res;
  throw err;
}

/** 校验新件与指定父件之间至少存在一对真实扣合（凸点↔底孔） */
function assertMounted(builder, catalog, placed, parentId, label) {
  if (!parentId) return;
  const parent = builder.getPart(parentId);
  if (!parent) throw new Error(`addMirroredPair：${label}父件 ${parentId} 不存在（还没有 add 过）`);
  const pDef = catalog.parts[parent.part];
  if (!pDef) throw new Error(`addMirroredPair：${label}父件 ${parentId}（${parent.part}）不在目录中`);
  const pConn = partConnectors(parent, pDef);
  const cConn = partConnectors(placed, catalog.parts[placed.part]);
  const hit = pConn.studs.some((s) => cConn.receptors.some((r) => connectorPairMatches(s, r)))
    || pConn.receptors.some((r) => cConn.studs.some((s) => connectorPairMatches(s, r)));
  if (!hit) {
    throw new Error(
      `addMirroredPair：${label}零件 ${placed.part} 与父件 ${parentId}（${parent.part}）没有任何凸点↔底孔扣合——`
      + `父件在该侧不对称、镜像中心写错，或对侧应改用 leftOn/rightOn 指定另一个父件`,
    );
  }
}

/** 以「落位 → 立即撤销」实现干跑：完全复用 tryAdd 的校验面，不引入第二套检查逻辑 */
function dryRun(builder, catalog, spec, color, id, parentId, label) {
  const res = builder._tryAddCore(spec.part, color, {
    id, at: [...spec.at], rot: spec.rot, up: spec.up, snot: spec.snot, step: 1, allowFloat: true,
  });
  if (!res.ok) {
    throw new Error(`addMirroredPair：${label}零件 ${spec.part} 预检失败——[${res.error}] ${res.message}`);
  }
  try {
    assertMounted(builder, catalog, res.part, parentId, label);
  } finally {
    builder.remove(res.part.id);
  }
}

/**
 * 原子对称挂装：左右两侧先各自预检（无穿模 / 与已有模型无冲突 / 与父件真扣合），
 * 两侧都通过才同时入模；任一侧失败则**两侧都不留**并抛出指明根因的中文错误。
 *
 * @param {object} builder createBuilder 实例
 * @param {object} catalog 目录（含 parts）
 * @returns {{left: object, right: object}}
 */
export function addMirroredPairTo(builder, catalog, part, color, opts = {}) {
  const {
    at, rot = 0, up = '+y', snot = 0, axis = 'x',
    centerX = 0, centerZ = 0, on, leftOn, rightOn, step = 1,
    module, note, id, status, evidence, mirrorPart = null, allowChiralSwap = true,
    rightColor, mirrorColor,
  } = opts || {};
  const rightCol = rightColor ?? mirrorColor ?? color;
  if (axis !== 'x' && axis !== 'z') {
    throw new Error(`addMirroredPair：axis 只支持 'x' 或 'z'，收到 ${JSON.stringify(axis)}`);
  }
  if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite)) {
    throw new Error(`addMirroredPair：必须传入基准件的 3 个数字坐标 at: [x, 层, z]，收到 ${JSON.stringify(at)}`);
  }
  const def = catalog.parts[part];
  if (!def) {
    throw new Error(`addMirroredPair：零件编号 ${part} 不在目录中（catalog.parts），先用 "brickkit catalog" 查真实编号`);
  }
  if (catalog.colors && !catalog.colors[String(color)]) {
    throw new Error(`addMirroredPair：颜色代码 ${color} 不在颜色表中（catalog.colors）`);
  }
  if (catalog.colors && !catalog.colors[String(rightCol)]) {
    throw new Error(`addMirroredPair：右侧颜色代码 ${rightCol} 不在颜色表中（catalog.colors）`);
  }
  const mirroredPart = chiralPartner(part, { def, mirrorPart, allowChiralSwap, parts: catalog.parts });
  const mirroredDef = catalog.parts[mirroredPart];
  const mirror = mirrorPlacement({
    part, at, rot, up, snot, def, mirroredDef, mirroredPart, axis, centerX, centerZ,
  });
  if (!mirror.ok) {
    throw new Error(`addMirroredPair：镜像侧几何求解失败——${mirror.message}`);
  }

  const baseSpec = { part, at: [...at], rot, up, snot };
  const mirrorSpec = { ...mirror.placement, at: [...mirror.placement.at] };
  const baseParent = leftOn ?? on ?? null;
  const mirrorParent = rightOn ?? leftOn ?? on ?? null;
  const sideLabel = axis === 'x' ? ['左侧', '右侧'] : ['前侧', '后侧'];

  // ① 双侧预检（干跑：落位 → 校验扣合 → 撤销）。任一侧失败 → 两侧都没入模，直接抛根因。
  dryRun(builder, catalog, baseSpec, color, '_mp_dry_left', baseParent, sideLabel[0]);
  dryRun(builder, catalog, mirrorSpec, rightCol, '_mp_dry_right', mirrorParent, sideLabel[1]);

  // ② 双侧提交。镜像侧提交时才第一次与基准侧做穿模比对——失败即撤销基准侧。
  const commitOpts = (spec, partId) => ({
    at: [...spec.at], rot: spec.rot, up: spec.up, snot: spec.snot,
    step, allowFloat: !spec.at.every(Number.isInteger) || spec.up !== '+y' || spec.snot !== 0,
    ...(partId !== undefined ? { id: partId } : {}),
    ...(module !== undefined ? { module } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  });
  const baseNote = note ?? (mirror.chiralSwapped ? `addMirroredPair（${sideLabel[0]}，对手性件 ${mirroredPart}）` : `addMirroredPair（${sideLabel[0]}）`);
  const left = builder.add(part, color, { ...commitOpts(baseSpec, id), note: baseNote });
  const rightId = id !== undefined
    ? (id.startsWith('m_') ? id.slice(2) : `m_${id}`)
    : `m_${left.id}`;   // 自动编号时沿用 mirror() 的 m_ 前缀约定，且不会与后续自动 id 撞号
  let right;
  try {
    right = builder.add(mirroredPart, rightCol, {
      ...commitOpts(mirrorSpec, rightId),
      note: note ?? (mirror.chiralSwapped ? `addMirroredPair（${sideLabel[1]}，对手性件 ${part}）` : `addMirroredPair（${sideLabel[1]}）`),
    });
  } catch (e) {
    builder.remove(left.id);   // 严格原子性：右侧失败则左侧一并回滚
    const err = new Error(
      `addMirroredPair：${sideLabel[1]}落位失败（${e.message}）——本次调用已整体回滚，`
      + `${sideLabel[0]} ${left.id} 也已撤销，模型里不会留下半成品`,
    );
    err.code = e.code ?? 'mirrored-pair-rollback';
    err.cause = e;
    throw err;
  }
  return { left, right };
}

function normalizeVecAxis(axis, fallback = [1, 0, 0]) {
  if (Array.isArray(axis) && axis.length === 3 && axis.every(Number.isFinite)) return [...axis];
  if (typeof axis === 'string') {
    const a = axis.trim().toLowerCase();
    if (a === 'x' || a === '+x') return [1, 0, 0];
    if (a === '-x') return [-1, 0, 0];
    if (a === 'y' || a === '+y') return [0, 1, 0];
    if (a === '-y') return [0, -1, 0];
    if (a === 'z' || a === '+z') return [0, 0, 1];
    if (a === '-z') return [0, 0, -1];
  }
  return [...fallback];
}

/**
 * 批量双侧对称机翼/护翼原语：多层手性配对一次挂载，任一层失败则整组原子回滚。
 */
export function addSymmetricWingsTo(builder, catalog, layers, opts = {}) {
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new Error('symmetricWings：layers 必须是非空数组');
  }
  const {
    axis = 'x', centerX = 0, centerZ = 0, step = 1,
    module, status, evidence,
  } = opts || {};
  const pairs = [];
  const placed = [];
  try {
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!layer || typeof layer !== 'object') {
        throw new Error(`第 ${i + 1} 层规格必须是对象`);
      }
      const { part, color, ...rest } = layer;
      const mergedOpts = {
        axis, centerX, centerZ, step,
        ...(module !== undefined ? { module } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...rest,
      };
      const pair = addMirroredPairTo(builder, catalog, part, color, mergedOpts);
      pairs.push(pair);
      placed.push(pair.left, pair.right);
    }
  } catch (e) {
    for (let i = placed.length - 1; i >= 0; i--) {
      try { builder.remove(placed[i].id); } catch {}
    }
    const err = new Error(`symmetricWings：批量双翼挂装失败（${e.message}）——已整组回滚，未留下半成品`);
    err.code = e.code ?? 'symmetric-wings-rollback';
    err.cause = e;
    throw err;
  }
  return {
    pairs,
    left: pairs.map((p) => p.left),
    right: pairs.map((p) => p.right),
  };
}

/**
 * 铰链枢轴的**实测定标**（默认只做「旧目录兼容迁移」）。
 *
 * 为什么需要它：`mechanisms[].pivot` 历来是调用方手算的。精选件的连接器曾经是「按 kind 猜位置」
 * 的合成值（例：48336 的侧把柄被猜成两根杆 [0.5,0.5,1.22] / [1.5,0.5,1.22]，取中点 [1,0.5,1.22]
 * 当枢轴）。目录改成按字段合并、继承官方 .dat 实测坐标后（真把柄是 1 根杆在 [1,1,1.5]、span 0.7），
 * 同一份手算 pivot 就比真实转轴偏 0.34 格，`validate --motion-audit` 于是报 `mech-axis`——
 * 几何是对的，过期的是那个手算数字。
 *
 * 但「任意 1 格内的近轴修正」会掩盖真实建模错误（轴装错一个零件、枢轴写到别的铰链上），
 * 所以默认（mode='legacy'）只做**可证明的旧目录迁移**，需同时满足三条：
 *   ① 当前目录里与声明轴平行的候选轴线只有**一条**（多条可选 = 歧义，不猜）；
 *   ② 声明 pivot **正好落在合并前精选目录的同一把柄/销轴线上**（≤ MECH_AXIS_TOL）——
 *      即这个数字确实来自旧合成连接器，而不是随手写歪的；
 *   ③ 迁移只在垂直方向平移（沿轴位置保留），迁移后落在实测轴线上。
 * 任一不满足就原样返回，把超差交给 validate 报 `mech-axis`。
 * `calibratePivot: 'force'` 才放宽成「任何 ≤ PIVOT_CALIBRATION_MAX 格的近轴修正」（调试/批量归档用），
 * `calibratePivot: false` 完全关闭。任何模式下 `MECH_AXIS_TOL` 都不动。
 *
 * @param {object} builder createBuilder 实例（用 getPart / parts 读取已落位的零件）
 * @param {object} catalog 归一后的 catalog（与 validate 用的同一份，含合并前的 curated 来源）
 * @param {object} mech  即将写入 mechanisms[] 的条目（读 type / pivot / axis / parts）
 * @param {{mode?:'legacy'|'force'|'off'}} [opts]
 * @returns {{pivot:number[], calibrated:boolean, mode:string, from?:number[], to?:number[],
 *            dist?:number, via?:string, reason?:string, evidence?:object}}
 */
export function calibrateHingePivot(builder, catalog, mech, opts = {}) {
  const mode = opts.mode === undefined ? 'legacy' : opts.mode;
  const p0 = mech && mech.pivot;
  const pass = (extra = {}) => ({ pivot: Array.isArray(p0) ? [...p0] : p0, calibrated: false, mode, ...extra });
  if (mode === 'off' || !mech || mech.type !== 'hinge') return pass();
  if (!Array.isArray(p0) || p0.length !== 3 || !p0.every(Number.isFinite)) return pass();
  const ax = normalizeVecAxis(mech.axis, [0, 0, 0]);
  const u = unitVec(metricOf(ax));
  if (!u) return pass({ reason: 'zero-axis' });              // axis 是零向量：交给审计报错
  const movingIds = new Set(Array.isArray(mech.parts) ? mech.parts : []);
  if (!movingIds.size || !builder || typeof builder.getPart !== 'function') return pass({ reason: 'no-parts' });
  const movingParts = [...movingIds].map((id) => builder.getPart(id)).filter(Boolean);
  const allParts = typeof builder.parts === 'function' ? builder.parts() : movingParts;
  const fixedParts = allParts.filter((p) => !movingIds.has(p.id));
  const byId = new Map([...movingParts, ...fixedParts].map((p) => [p.id, p]));
  const defOf = (p) => catalog.parts[p.part];
  // 连接器按零件只算一次：mechCandidates 内部是 moving × fixed 全配对，大模型上重复算两次是白花 O(n²)
  const connCache = new Map();
  const connOf = (id) => {
    if (connCache.has(id)) return connCache.get(id);
    const partObj = byId.get(id);
    let conn = null;
    if (partObj) {
      try {
        conn = partConnectors(partObj, defOf(partObj));
      } catch {
        conn = null;                      // 目录缺件/几何异常：当「没有连接器」，不把定标变成抛错
      }
    }
    connCache.set(id, conn);
    return conn;
  };
  const near = [];
  for (const cand of mechCandidates(movingParts, fixedParts, defOf, connOf)) {
    if (cand.source !== 'connector' || !cand.axis || cand.spherical) continue;   // 球铰没有轴线
    const e = matchMechAxis(p0, ax, cand);
    if (!e.parallel || !Number.isFinite(e.dist)) continue;
    if (e.dist <= MECH_AXIS_TOL) return pass({ dist: e.dist, reason: 'already-on-axis' });
    near.push({ cand, dist: e.dist });
  }
  if (!near.length) return pass({ reason: 'no-target' });    // 模型里没有可迁移的轴类接口
  // 同一根轴上的多个候选合成一条线；剩下多条不同轴线 = 歧义，不猜
  const lines = [];
  for (const { cand, dist } of near) {
    const same = lines.find((l) => l.axis === cand.axis && matchMechAxis(l.pivot, AXIS_VEC[l.axis], cand).dist <= MECH_AXIS_TOL);
    if (same) { same.dist = Math.min(same.dist, dist); continue; }
    lines.push({ pivot: cand.pivot, axis: cand.axis, dist, cand });
  }
  if (lines.length > 1) return pass({ reason: 'ambiguous-axis', candidateLines: lines.length });
  const target = lines[0];
  let evidence = null;
  if (mode === 'force') {
    if (target.dist > PIVOT_CALIBRATION_MAX) return pass({ dist: target.dist, reason: 'too-far' });
  } else {
    evidence = legacyHandleEvidence(catalog, byId, target, p0, ax);
    if (!evidence) return pass({ dist: target.dist, reason: 'not-legacy-axis' });
  }
  const pv = metricOf(p0);
  const delta = subVec(metricOf(target.pivot), pv);
  const along = dotVec(delta, u);
  const perp = subVec(delta, [u[0] * along, u[1] * along, u[2] * along]);
  const to = [r6(pv[0] + perp[0]), r6((pv[1] + perp[1]) / PLATE), r6(pv[2] + perp[2])];
  return {
    pivot: to, calibrated: true, mode, from: [...p0], to, dist: target.dist,
    via: target.cand.kinds, ...(evidence ? { evidence } : {}),
  };
}

/**
 * 「这个 pivot 来自合并前精选目录的同一根把柄/销轴」的证据。
 *
 * 做法：用**合并前的精选目录条目**（`catalog.curated`，由 catalog-source 归一模块附带）在本条机构
 * 涉及的每个零件上重算连接器，取与新候选同 kind、带 `axis` 的轴类接口（旧目录把把柄合成成两根杆、
 * 把夹口合成成中心点，但轴线是真的），再检查声明 pivot 是否正好落在其中一条轴线上（≤ MECH_AXIS_TOL）。
 * 命中即证明手算数字来自旧合成位置。旧目录没有 `axis` 的接口、或 pivot 与旧轴不共线时一律不迁移。
 *
 * @returns {{source:string, part:string, kind:string, oldAxis:object, newAxis:object}|null}
 */
function legacyHandleEvidence(catalog, byId, target, p0, ax) {
  const oldParts = catalog && catalog.curated;
  if (!oldParts || typeof oldParts !== 'object') return null;
  const wantKinds = new Set(String(target.cand.kinds || '').split('↔').filter(Boolean));
  if (!wantKinds.size) return null;
  for (const partObj of byId.values()) {
    const oldDef = oldParts[partObj.part];
    if (!oldDef) continue;
    let conn = null;
    try {
      conn = partConnectors(partObj, oldDef);
    } catch {
      continue;
    }
    for (const anchor of [...conn.studs, ...conn.receptors]) {
      if (!anchor.axis || !wantKinds.has(anchor.kind)) continue;
      const e = matchMechAxis(p0, ax, { pivot: anchor.pos, axis: anchor.axis });
      if (!e.parallel || e.dist > MECH_AXIS_TOL) continue;
      return {
        source: 'curated-legacy-connector',
        part: partObj.part,
        kind: anchor.kind,
        oldAxis: { pivot: [...anchor.pos], axis: anchor.axis },
        newAxis: { pivot: [...target.pivot], axis: target.axis },
      };
    }
  }
  return null;
}

/** 世界坐标 [x 格, y 片, z 格] → 米制格向量（y 乘 PLATE），与 sweep.js 的核对口径一致 */
const metricOf = (pt) => _metric3(pt);
const subVec = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dotVec = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unitVec = (v) => {
  const n = Math.hypot(v[0], v[1], v[2]);
  return n > 1e-12 ? [v[0] / n, v[1] / n, v[2] / n] : null;
};

/**
 * 铰链/滑轨/可拆卸子组件语义原语：一次性注册 module + 放置全部零件 + 注册 mechanism。
 */
export function addHingedAssemblyTo(builder, catalog, spec = {}) {
  const {
    id, label, type = 'hinge', pivot, axis = 'x', range = [0, 45], restAngle = 0,
    slideVector, offset, explode, step = 1, status, evidence, parts: partSpecs = [],
  } = spec || {};
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error(`hingedAssembly：模块 id 必须是非空字符串，收到 ${JSON.stringify(id)}`);
  }
  if (!['hinge', 'slide', 'removable'].includes(type)) {
    throw new Error(`hingedAssembly：type 只能是 hinge / slide / removable，收到 ${JSON.stringify(type)}`);
  }
  if (!Array.isArray(partSpecs) || partSpecs.length === 0) {
    throw new Error(`hingedAssembly：parts 必须是非空数组（模块 ${id}）`);
  }
  const prevSnapshot = builder.model();
  const prevModules = Array.isArray(prevSnapshot.modules) ? prevSnapshot.modules : null;
  const mod = builder.addModule({ id, label: label || id, ...(explode ? { explode: [...explode] } : {}) });
  const placed = [];
  try {
    for (let i = 0; i < partSpecs.length; i++) {
      const item = partSpecs[i];
      if (!item || typeof item !== 'object') {
        throw new Error(`第 ${i + 1} 个零件规格必须是对象`);
      }
      const { part, color, ...rest } = item;
      const pOpts = {
        ...rest,
        module: id,
        step: item.step ?? step,
        ...(status !== undefined && item.status === undefined ? { status } : {}),
        ...(evidence !== undefined && item.evidence === undefined ? { evidence } : {}),
      };
      placed.push(builder.add(part, color, pOpts));
    }
  } catch (e) {
    for (let i = placed.length - 1; i >= 0; i--) {
      try { builder.remove(placed[i].id); } catch {}
    }
    if (prevModules !== null) builder.setModules(prevModules);
    else builder.setModules([]);
    const err = new Error(`hingedAssembly：子组件 ${id} 装配失败（${e.message}）——已回滚`);
    err.code = e.code ?? 'hinged-assembly-rollback';
    err.cause = e;
    throw err;
  }

  const mechAxis = normalizeVecAxis(type === 'slide' ? (slideVector ?? axis) : axis, [1, 0, 0]);
  const mechEntry = {
    id,
    label: label || id,
    type,
    module: id,
    parts: placed.map((p) => p.id),
    ...(pivot !== undefined ? { pivot: [...pivot] } : {}),
    ...(type === 'hinge' || type === 'slide' ? { axis: mechAxis } : {}),
    ...(type === 'hinge' || type === 'slide' ? { range: Array.isArray(range) ? [...range] : [0, 45] } : {}),
    ...(type === 'hinge' && restAngle !== undefined ? { restAngle } : {}),
    ...(type === 'removable' ? { offset: normalizeVecAxis(offset ?? slideVector ?? axis, [0, 1, 0]) } : {}),
    ...(slideVector ? { slideVector: [...slideVector] } : {}),
    ...(Array.isArray(evidence) && evidence.length ? { evidence: [...evidence] } : {}),
  };
  const mechs = Array.isArray(prevSnapshot.mechanisms) ? [...prevSnapshot.mechanisms] : [];
  // 枢轴实测定标：默认只做「已证实来自旧合成连接器的同一根把柄轴」的迁移（细节见 calibrateHingePivot 注释）。
  // 这是就地纠正「目录改成实测连接器后手算数字过期」的差异，而不是放宽 mech-axis 的 0.15 格门槛。
  // calibratePivot: false 关闭；'force' 才放宽成 ≤1 格的任意近轴修正（调试用）。
  const pivotMode = !spec || spec.calibratePivot === undefined || spec.calibratePivot === true
    ? 'legacy'
    : (spec.calibratePivot === 'force' ? 'force' : 'off');
  const pivotCalibration = pivotMode === 'off' ? null : calibrateHingePivot(builder, catalog, mechEntry, { mode: pivotMode });
  if (pivotCalibration && pivotCalibration.calibrated) mechEntry.pivot = [...pivotCalibration.pivot];
  const idx = mechs.findIndex((m) => m && m.id === id);
  if (idx >= 0) mechs[idx] = mechEntry;
  else mechs.push(mechEntry);
  builder.setMechanisms(mechs);
  return { module: mod, mechanism: mechEntry, parts: placed, pivotCalibration };
}

/**
 * 把以上能力接到一个 createBuilder 实例上（builder.js 内只调一行）。
 * 挂载面：`_tryAddCore`（未包装的原始实现）、`_tryLedger`（闸门用）、
 * `tryAdd`（带账本）、`require`、`ackTryFailure`、`getUnhandledTryFailures`、`addMirroredPair`、`symmetricWings`、`hingedAssembly`。
 */
export function installBuilderGuards(builder, catalog) {
  const ledger = createTryLedger();
  builder._tryLedger = ledger;
  builder._tryAddCore = builder.tryAdd.bind(builder);
  builder.tryAdd = (part, color, opts = {}) => guardedTryAdd(builder, part, color, opts);
  builder.require = (part, color, opts = {}) => requirePart(builder, part, color, opts);
  builder.ackTryFailure = (seqOrSlotKey, reason) => ledger.ack(seqOrSlotKey, reason);
  builder.getUnhandledTryFailures = () => ledger.unhandled();
  builder.getTryFailureLedger = () => ledger.all();
  builder.addMirroredPair = (part, color, opts = {}) => addMirroredPairTo(builder, catalog, part, color, opts);
  builder.symmetricWings = (layers, opts = {}) => addSymmetricWingsTo(builder, catalog, layers, opts);
  builder.addWingPair = builder.symmetricWings;
  builder.hingedAssembly = (spec = {}) => addHingedAssemblyTo(builder, catalog, spec);
  builder.addMechanismModule = builder.hingedAssembly;
  builder.addModule = (idOrObj, label, extra = {}) => {
    const mod = typeof idOrObj === 'object' && idOrObj !== null
      ? { ...idOrObj }
      : { ...(extra && typeof extra === 'object' ? extra : {}), id: idOrObj, label: label || idOrObj };
    if (!mod.id || typeof mod.id !== 'string') {
      throw new Error(`addModule：模块 id 必须是非空字符串，收到 ${JSON.stringify(mod.id)}`);
    }
    if (!mod.label) mod.label = mod.id;
    const mods = Array.isArray(builder.model().modules) ? builder.model().modules : [];
    const idx = mods.findIndex((m) => m && m.id === mod.id);
    if (idx >= 0) mods[idx] = mod;
    else mods.push(mod);
    builder.setModules(mods);
    return JSON.parse(JSON.stringify(mod));
  };
  builder.module = (idOrObj, label, extra = {}) => builder.addModule(idOrObj, label, extra);
  builder.toJSON = () => builder.model();
  return builder;
}
