// 文档 + 事务历史（document.*）。工作台里唯一允许改模型的地方。
//
// 规则（PRD §8 / editor-contracts §4）：
//   · 每个 commitTransaction 是一笔事务：零件、颜色、连接、库存、姿态一起进、一起出；
//   · 任一 op 校验失败 → 整个事务回滚，revision 不变；
//   · 历史至少 100 笔，超出的从最旧开始丢；
//   · 临时预览、相机、滚动**不**进历史；
//   · 导入失败不得破坏当前模型（先在副本上解析校验，成功才替换）。

import { validate } from '../core/core.js';
import {
  WORKBENCH_EVENTS, DRAFT_SCHEMA_VERSION, HISTORY_MIN_DEPTH, ERROR_CODES, messageOf,
} from './contracts.js';
import { normalizePart, maxInstanceSeq, setInstanceSeq, jointPoseOf } from './engine-adapter.js';
import { buildMotionContext, admitJointRequest, inspectJoint, jointRange, poseValues } from './motion-check.js';
import { homeJointValue } from '../core/mechanism-pose.js';

const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));

export function emptyModel(name = '未命名搭建') {
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name, front: '+z' },
    parts: [],
    steps: [],
    modules: [],
    mechanisms: [],
  };
}

/**
 * @param {object} opts {
 *   cat,
 *   events,
 *   model?: 初始模型,
 *   jointState?: () => object,
 *   onAutosave?: (draft) => void,
 * }
 */
export function createDocument({ cat, events, model = null, jointState = () => ({}), draftMeta = null }) {
  let state = {
    model: model ? clone(model) : emptyModel(),
    name: (model?.meta?.name) || '未命名搭建',
    revision: 0,
    dirty: false,
    status: 'saved',     // saved | saving | failed
    savedAt: draftMeta?.savedAt || null,
  };
  const undoStack = [];
  const redoStack = [];
  const depth = Math.max(HISTORY_MIN_DEPTH, 200);
  let seqInit = false;

  const modelOf = () => state.model;

  // 导入/初始化后把实例序号推进到已有 id 之上，避免新件与旧 id 撞车
  function syncSeq() {
    if (seqInit) return;
    setInstanceSeq(maxInstanceSeq(state.model));
    seqInit = true;
  }
  syncSeq();

  function snapshot(rev, extra = null) {
    return {
      model: clone(state.model),
      name: state.name,
      revision: rev,
      ...(extra || {}),
    };
  }
  function restore(snap) {
    state.model = clone(snap.model);
    state.name = snap.name;
    state.revision = snap.revision;
  }

  function emitChanged(reason) {
    events.emit(WORKBENCH_EVENTS.documentChanged, { model: state.model, revision: state.revision, name: state.name, dirty: state.dirty, reason });
    events.emit(WORKBENCH_EVENTS.historyChanged, { canUndo: undoStack.length > 0, canRedo: redoStack.length > 0, depth: undoStack.length });
  }
  function emitStatus() {
    events.emit(WORKBENCH_EVENTS.documentStatus, { status: state.status, revision: state.revision, savedAt: state.savedAt });
  }

  // ─────────────────────────────── ops
  /**
   * 单个 op 的执行器。全部在副本上跑，由 commitTransaction 统一决定是否落盘。
   * 每个执行器返回 { ok:true } 或 { ok:false, code, msg, parts }。
   */
  const OPS = {
    'add-part': (m, { part }) => {
      if (!part || !part.id || !part.part) return err(ERROR_CODES.missingAsset, '缺少零件实例数据');
      if (!cat.parts[part.part]) return err(ERROR_CODES.missingAsset, `目录里没有零件 ${part.part}`);
      if (m.parts.some((p) => p.id === part.id)) return err('instance-id-dup', `实例 id ${part.id} 已存在`);
      const p = normalizePart(part);
      m.parts.push(p);
      ensureStep(m, p.step);
      const st = (m.steps || []).find((s) => s.n === p.step);
      // steps[].parts 允许为空/缺失（旧模型与示例都这样写），这里补成数组再登记
      if (st) {
        if (!Array.isArray(st.parts)) st.parts = [];
        if (!st.parts.includes(p.id)) st.parts.push(p.id);
      }
      return ok();
    },
    'remove-parts': (m, { ids }) => {
      const set = new Set(ids || []);
      const removed = m.parts.filter((p) => set.has(p.id));
      if (!removed.length) return err('missing-reference', '要删除的零件不在模型中');
      m.parts = m.parts.filter((p) => !set.has(p.id));
      // steps 在旧模型/示例子模型里可能缺省（示例的 steps 有时只有 {n}）：不能直接 for..of
      if (Array.isArray(m.steps)) for (const s of m.steps) s.parts = (s.parts || []).filter((id) => !set.has(id));
      // 被删零件若参与关节，同步从 mechanisms 里摘掉（不留悬空引用）
      if (Array.isArray(m.mechanisms)) {
        for (const mech of m.mechanisms) mech.parts = (mech.parts || []).filter((id) => !set.has(id));
        m.mechanisms = m.mechanisms.filter((mech) => (mech.parts || []).length > 0);
      }
      return ok();
    },
    'set-color': (m, { ids, color }) => {
      if (cat.colors && !cat.colors[String(color)]) return err('color-unknown', `颜色代码 ${color} 不在颜色表中`);
      let n = 0;
      for (const p of m.parts) if (ids.includes(p.id)) { p.color = color; n += 1; }
      if (!n) return err('missing-reference', '要改色的零件不在模型中');
      return ok();
    },
    'set-pose': (m, { id, at, rot, up, snot }) => {
      const p = m.parts.find((x) => x.id === id);
      if (!p) return err('missing-reference', `零件 ${id} 不在模型中`);
      if (at !== undefined) {
        if (!Array.isArray(at) || at.length !== 3 || !at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          return err('at', '位置必须是 3 个有限数 [x, 层, z]');
        }
        p.at = [...at];   // 不允许静默舍入
      }
      if (rot !== undefined) p.rot = rot;
      if (up !== undefined) p.up = up;
      if (snot !== undefined) p.snot = snot;
      return ok();
    },
    'set-step': (m, { id, step }) => {
      const p = m.parts.find((x) => x.id === id);
      if (!p) return err('missing-reference', `零件 ${id} 不在模型中`);
      p.step = step;
      ensureStep(m, step);
      return ok();
    },
    'set-hidden': (m, { ids, hidden }) => {
      let n = 0;
      for (const p of m.parts) if (ids.includes(p.id)) { if (hidden) p.hidden = true; else delete p.hidden; n += 1; }
      if (!n) return err('missing-reference', '要隐藏的零件不在模型中');
      return ok();
    },
    /**
     * 关节姿态：写在模型的 mechanisms[].pose 上，**不碰零件装配基准坐标**（PRD §7）。
     * 姿态是独立字段，所以撤销时跟着同一笔事务一起回来；渲染层读 pose 而不是改 at/rot。
     *
     * 这里必须跑**完整运动准入**（与 UI/QA 同一个 admitJointRequest）：
     * document 是公开可调用的下层入口（window.brickkit.workbench.document），
     * 如果只在 requestJointValue 门口查、这里只查 range，那么「关节不合法」或「路径被挡」
     * 的姿态照样能落盘——子代理 A 已复现这条绕过。合法性与碰撞不能只在一层把守。
     *
     * 准入在 probe（已应用本事务前面 op 的副本）上跑，所以「同一笔事务里先改零件再改姿态」
     * 也是按改完之后的模型判定。
     */
    'set-joint': (m, { jointId, value }) => {
      const mech = (m.mechanisms || []).find((x) => x.id === jointId);
      if (!mech) return err('missing-reference', `模型里没有关节 ${jointId}`);
      // 只接受真正的数字：Number('45') / Number(true) / Number(null) 都会变成有限数，
      // 「传 null 把关节拉到 0」曾是一条实际可用的绕过。字符串数字也不行——调用方该自己转。
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return err('joint-value', `关节 ${jointId} 的值必须是有限数字（收到 ${JSON.stringify(value)}）`);
      }
      const v = value;
      const [lo, hi] = jointRange(mech);
      if (v < lo || v > hi) {
        // 到范围限位即停止，不越界写值（UI 侧会把请求值夹到端点再送进来）
        return err('locked-constraint', `关节 ${jointId} 的范围是 ${lo}～${hi}，不接受 ${v}`);
      }
      let gate;
      try {
        gate = admitJointRequest(buildMotionContext(m, cat), jointId, v, { base: poseValues(m)[jointId] });
      } catch (e) {
        return err('joint-admission', `关节 ${jointId} 的运动检查失败：${e.message || e}`);
      }
      if (!gate.ok) return err(gate.code || 'joint-rejected', gate.reason || `关节 ${jointId} 的这次变化不被允许`);
      mech.pose = gate.value;
      return ok();
    },
    'replace-part': (m, { id, part, color }) => {
      const p = m.parts.find((x) => x.id === id);
      if (!p) return err('missing-reference', `零件 ${id} 不在模型中`);
      if (!cat.parts[part]) return err(ERROR_CODES.missingAsset, `目录里没有零件 ${part}`);
      p.part = part;
      if (color !== undefined) p.color = color;
      return ok();
    },
    'review-part': (m, { id, status, reviewed, alt = null, promoteVersion = '0.3' }) => {
      const p = m.parts.find((x) => x.id === id);
      if (!p) return err('missing-reference', `零件 ${id} 不在模型中`);
      if (alt && typeof alt === 'object') {
        if (alt.part !== undefined) {
          if (!cat.parts[alt.part]) return err(ERROR_CODES.missingAsset, `目录里没有零件 ${alt.part}`);
          p.part = alt.part;
        }
        if (alt.color !== undefined) {
          if (cat.colors && !cat.colors[String(alt.color)]) return err('color-unknown', `颜色代码 ${alt.color} 不在颜色表中`);
          p.color = alt.color;
        }
        if (alt.at !== undefined) {
          if (!Array.isArray(alt.at) || alt.at.length !== 3 || !alt.at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
            return err('at', '位置必须是 3 个有限数 [x, 层, z]');
          }
          p.at = [...alt.at];
        }
        if (alt.rot !== undefined) p.rot = alt.rot;
        if (alt.up !== undefined) p.up = alt.up;
        if (alt.snot !== undefined) p.snot = alt.snot;
      }
      if (status !== undefined) p.status = status;
      if (reviewed !== undefined) p.reviewed = clone(reviewed);
      if (promoteVersion && (!m.version || Number.parseFloat(m.version) < Number.parseFloat(promoteVersion))) {
        m.version = promoteVersion;
      }
      return ok();
    },
    'set-name': (m, { name }) => {
      const n = String(name ?? '').trim();
      m.meta = { ...(m.meta || {}), name: n || '未命名搭建' };
      return ok();
    },
    'import-model': (m, { model: incoming }) => {
      // 整体替换：由 commitTransaction 负责在副本上先校验
      const next = clone(incoming);
      if (!Array.isArray(next.parts)) return err(ERROR_CODES.importInvalid, '文件里没有 parts 数组');
      normalizePoses(next);
      return { ok: true, replace: next };
    },
  };

  function err(code, msg, parts = []) { return { ok: false, code, msg, parts }; }
  function ok(extra) { return { ok: true, ...(extra || {}) }; }

  const _modelOverlapsCache = new WeakMap();

  function modelOverlaps(m) {
    if (!m) return new Set();
    const cached = _modelOverlapsCache.get(m);
    if (cached) return cached;
    const rep = validate(m, cat);
    const set = new Set(rep.errors
      .filter((e) => e.code === 'overlap' && Array.isArray(e.parts) && e.parts.length >= 2)
      .map((e) => [e.parts[0], e.parts[1]].sort().join('|')));
    _modelOverlapsCache.set(m, set);
    return set;
  }

  /**
   * 本事务**新引入**的 3D 穿模对：next 的 overlap 错误里去掉 old 已经有的同 id 对。
   *
   * 用 `validate` 的 overlap 结果而不是自己算盒：判据必须与模型文件的门禁同源
   *（partsCollide 含轮件/凹形件/整格占用的全部规则），自己算一套必然漂移。
   * 代价是每次都跑一遍 validate（O(n²) 裁剪，CP-02 已优化到可用）；编辑事务本来就不是热点路径。
   *
   * @returns {Array<{a:string,b:string}>}
   */
  function newOverlaps(next, old, repNext = null) {
    const pairs = (rep) => new Set(rep.errors
      .filter((e) => e.code === 'overlap' && Array.isArray(e.parts) && e.parts.length >= 2)
      .map((e) => [e.parts[0], e.parts[1]].sort().join('|')));
    const before = old ? modelOverlaps(old) : new Set();
    let nextSet;
    if (repNext) {
      nextSet = pairs(repNext);
      _modelOverlapsCache.set(next, nextSet);
    } else {
      nextSet = modelOverlaps(next);
    }
    const out = [];
    for (const key of nextSet) {
      if (before.has(key)) continue;
      const [a, b] = key.split('|');
      out.push({ a, b });
    }
    return out;
  }

  /**
   * 导入时把 each mechanism.pose 夹到它自己的 range 内。
   *
   * 为什么必须做：模型是不可信输入。`pose` 越界（range ±90 却写 1000）时，
   * 显示层会夹到 90、导出层照抄 1000、之后的每次请求又从 1000 出发去查路径（必然立刻撞），
   * 于是「屏幕上 90 / 文件里 1000 / 一动就报撞」三处永久分叉。子代理 A 实测到这个三点不一致。
   * 夹值在这里做，语义就是「导入时把越界姿态规范化成它自己声明的合法范围」，
   * 不静默接受越界值，也不因为一个越界字段拒绝整份文件。
   */
  function normalizePoses(model) {
    for (const mech of model.mechanisms || []) {
      if (!mech || !Number.isFinite(mech.pose)) continue;
      const [lo, hi] = jointRange(mech);
      if (mech.pose < lo) mech.pose = lo;
      else if (mech.pose > hi) mech.pose = hi;
    }
    return model;
  }

  /**
   * 事务后置复核：next 里每个「相对旧模型新增或改动过」的关节 pose，都要在**最终模型**上重跑准入。
   *
   * 判据只针对被本事务改过的 pose（`next.pose !== prev.pose`）：没改动的旧姿态属于「已保存状态」，
   * 不因为本事务改了别的零件而被追溯拒绝——那会让「删掉一个无关零件」把整个模型锁死。
   * 但**被本事务写入的**姿态必须对最终几何成立，这条不能让步：
   *   · 先 set-joint 再把挡块移进路径 → 结算时穿模 → 拒绝整笔事务；
   *   · 先 set-joint 再删掉把柄 → 关节已失去真实铰接 → 拒绝整笔事务。
   *
   * @returns {null | { code:string, msg:string, parts:string[] }}
   */
  function auditCommittedPoses(next, prev) {
    const prevById = new Map(((prev && prev.mechanisms) || []).map((m) => [m.id, m]));
    const changed = ((next && next.mechanisms) || []).filter((m) => {
      const old = prevById.get(m.id);
      return !old || old.pose !== m.pose;
    });
    if (!changed.length) return null;
    let ctx;
    try { ctx = buildMotionContext(next, cat); } catch (e) { return null; }
    for (const mech of changed) {
      if (!Number.isFinite(mech.pose)) continue;
      const leg = inspectJoint(ctx, mech.id);
      if (!leg.supported) {
        return { code: leg.code || 'joint-rejected', msg: `这笔改动会让关节 ${mech.id} 变成不可动状态（${leg.reason}），姿态 ${mech.pose} 不能保存`, parts: mech.parts || [] };
      }
      const [lo, hi] = jointRange(mech);
      if (mech.pose < lo || mech.pose > hi) {
        return { code: 'locked-constraint', msg: `关节 ${mech.id} 的姿态 ${mech.pose} 超出范围 ${lo}～${hi}`, parts: mech.parts || [] };
      }
      // 不能在当前姿态上「原地请求同一个值」来验证——admitJointRequest 对 base===value 会短路成
      // unchanged（那是给「滑到同一格」用的优化），于是路径根本不会被采样。
      // 结算要看的是「这个姿态在最终几何上**站不站得住**」，所以从合法的基准点走到它。
      // 从「模型声明的初始姿态」作为基准点：default > restAngle > range 下界（core/mechanism-pose）。
      // 不用当前 pose：本事务要判的就是 pose 本身站不站得住。
      const origin = homeJointValue(mech);
      const from = Math.abs(origin - mech.pose) < 1e-9 ? lo : origin;
      const gate = admitJointRequest(ctx, mech.id, mech.pose, { base: from, clamp: false });
      if (!gate.ok) {
        // 消息写成用户能懂的话：说清「哪个零件挡住了」而不是内部术语。
        // 用户看到的是「这笔改动把关节姿态弄成不成立」——挡块是新加的那一件。
        const who = gate.hits?.[0];
        const blockedBy = who ? `${who.b}（${who.a || mech.id} 会撞上它）` : '';
        const detailMsg = gate.code === 'collision'
          ? `与 ${blockedBy} 相撞，停在 ${Number(gate.lastOk).toFixed(1)}`
          : gate.reason;
        return {
          code: gate.code || 'joint-rejected',
          msg: `这笔改动会让关节 ${mech.id} 在 ${mech.pose}° 处不成立（${detailMsg}）。先把这个关节调回可动范围，或先移开/删掉挡住的零件`,
          parts: mech.parts || [],
        };
      }
    }
    return null;
  }

  /**
   * 死锁复核：本事务是否让某个**既有**姿态变成「从哪儿也回不去」。
   *
   * 场景（子代理 B 实测）：fold 已经提交在 -90°，此时加一块挡板。挡板本身不改 pose，
   * 但 -90° 已经是「门翻到了对面」，任何回程都会扫过挡板——于是关节卡死：
   * 用户既回不到 0°，也没法继续动，只能撤销整块挡板。模型层面这是合法状态
   *（pose 在 range 内、零件不穿模），但对使用者是硬锁。
   *
   * 判据：旧的 pose 在新模型上「原地站得住」且「能从至少一个允许值走回来」。
   * 只查既有 pose（本事务改过的那部分已由 auditCommittedPoses 覆盖），
   * 且只在确实新增/移动了零件时才需要查（纯 pose 变更不会造成这类死锁）。
   *
   * @returns {null | { code:string, msg:string, parts:string[] }}
   */
  function auditStrandedPoses(next, prev) {
    if (!prev) return null;
    const prevParts = JSON.stringify((prev.parts || []).map((p) => [p.id, p.part, p.at, p.rot ?? 0, p.up ?? '+y', p.snot ?? 0]));
    const nextParts = JSON.stringify((next.parts || []).map((p) => [p.id, p.part, p.at, p.rot ?? 0, p.up ?? '+y', p.snot ?? 0]));
    if (prevParts === nextParts) return null;   // 几何没变，不可能出现这类死锁
    let ctx;
    try { ctx = buildMotionContext(next, cat); } catch (e) { return null; }
    for (const mech of next.mechanisms || []) {
      if (!Number.isFinite(mech.pose)) continue;
      const leg = inspectJoint(ctx, mech.id);
      if (!leg.supported) continue;             // 关节整体失效已由别的判据处理
      const [lo, hi] = jointRange(mech);
      const at = Math.min(hi, Math.max(lo, mech.pose));
      // 「卡死」的判据不是「所有方向都走不动」（那太严：贴着挡板还能再挪半度），
      // 而是**回不到这个关节的初始姿态**。用户真正需要的逃生路径是「回到出厂的默认值」，
      // 因为那是模型声明的合法基准；连它都回不去，就等于这个关节已经废了。
      // 初始姿态同样走唯一口径（default > restAngle > range 下界）：只写 default 的旧模型
      // 仍是旧行为，只有 restAngle 的铰链则回到几何校验角，而不是 range 端点。
      const home = Math.min(hi, Math.max(lo, homeJointValue(mech)));
      if (Math.abs(at - home) < 1e-9) continue;                 // 本来就在初始姿态，无需逃生
      const gate = admitJointRequest(ctx, mech.id, home, { base: at, clamp: false });
      if (!gate.ok) {
        return {
          code: 'stranded-pose',
          msg: `这笔改动会让关节 ${mech.id} 卡在 ${at}°——已经回不到初始姿态 ${home}°（${gate.reason}）。先把这个关节调回可动范围，再做这笔改动`,
          parts: mech.parts || [],
        };
      }
    }
    return null;
  }

  function ensureStep(model, n) {
    const step = Number(n);
    if (!Number.isInteger(step) || step < 1) return;
    if (!Array.isArray(model.steps)) model.steps = [];
    if (!model.steps.some((s) => s.n === step)) model.steps.push({ n: step, title: '', parts: [] });
    model.steps.sort((a, b) => a.n - b.n);
  }

  /**
   * 提交一笔事务。
   * @param {object} tx { label, ops:[{op, ...}], selectionAfter?, jointsAfter? }
   * @returns {{ ok:true, revision:number } | { ok:false, errors:[{code,msg,parts}] }}
   */
  function commitTransaction(tx) {
    const ops = tx.ops || [];
    const nameOnly = ops.length > 0 && ops.every((o) => o.op === 'set-name');
    if (nameOnly) {
      const nextName = String(ops[ops.length - 1].name ?? tx.name ?? '').trim() || '未命名搭建';
      const before = { model: { ...state.model }, name: state.name, revision: state.revision, metaOnly: true, metaReason: 'set-name' };
      state.model = { ...state.model, meta: { ...(state.model.meta || {}), name: nextName } };
      state.name = nextName;
      state.revision += 1;
      state.dirty = true;
      state.status = 'saving';
      undoStack.push(before);
      if (undoStack.length > depth) undoStack.shift();
      redoStack.length = 0;
      emitChanged('set-name');
      emitStatus();
      return { ok: true, revision: state.revision };
    }

    const before = snapshot(state.revision);
    const working = clone(state.model);
    const errors = [];
    let replaceWith = null;

    for (const op of ops) {
      const fn = OPS[op.op];
      if (!fn) { errors.push({ code: 'unknown-op', msg: `未知操作 ${op.op}`, parts: [] }); continue; }
      // 在临时副本上执行，失败则该 op 不生效（但前面的 op 仍按「整事务」语义处理）
      const probe = clone(working);
      const res = fn(probe, op);
      if (!res.ok) { errors.push({ code: res.code, msg: res.msg, parts: res.parts || [] }); break; }
      if (res.replace) { replaceWith = res.replace; break; }
      working.parts = probe.parts;
      working.steps = probe.steps;
      working.modules = probe.modules;
      working.mechanisms = probe.mechanisms;
      working.meta = probe.meta;
    }

    if (!errors.length) {
      const next = replaceWith || working;
      // 结构校验：导入与整体替换必须过；普通编辑只拦「致命」错误，避免编辑中被旧缺陷卡死
      const rep = validate(next, cat);
      const fatal = rep.errors.filter((e) => ['part-unknown', 'id-dup', 'at', 'up', 'snot', 'rot', 'step'].includes(e.code));
      if (fatal.length) {
        for (const e of fatal.slice(0, 5)) errors.push({ code: e.code, msg: e.msg, parts: e.parts || [] });
      } else if (!replaceWith) {
        // 新增 3D 穿模必须拦（子代理 A 实测：set-pose 把零件塞进另一件、add-part 新增整块重叠件，
        // 都能 tx.ok=true 落盘）。判据是「**本事务新引入的**穿模」而不是「存在任何穿模」：
        // 存量模型可能本来就带着历史穿模（examples/60239.brick.json 有 4 处），
        // 用绝对判据会把「在这个模型上改一个无关零件」整体锁死——那比放过新穿模更糟。
        const added = newOverlaps(next, state.model, rep);
        if (added.length) {
          const list = added.slice(0, 3).map((o) => `${o.a}×${o.b}`).join('、');
          errors.push({
            code: 'overlap',
            msg: `这笔改动引入了 ${added.length} 处新的 3D 穿模（${list}${added.length > 3 ? ' 等' : ''}），已整笔拒绝`,
            parts: added.slice(0, 2).flatMap((o) => [o.a, o.b]),
          });
        }
      }
      if (!errors.length && !replaceWith) {
        // 事务后置复核：**整笔事务**落地前，对每个已写 pose 的关节重新跑一次运动准入。
        //
        // 为什么必须在最后统一复核，而不是只在 set-joint 那一 op 里查：
        // 后面的 op 可能把前面刚校验过的姿态作废——「先 set-joint 60，再把挡块移进路径」
        // 会让落盘姿态与零件穿模；「先 set-joint 60，再删掉把柄」会留下一个
        // 「面板说根本不能动、但已经存成 60°」的关节。子代理 A 实测三种变体全部可复现。
        //
        // 同时检查**已被本事务弄成不可达**的既有姿态（见 auditStrandedPoses）：
        // 加一块挡板本身不改 pose，却可能让当前姿态变成「从哪儿也回不去」的死锁。
        const poseErr = auditCommittedPoses(next, state.model) || auditStrandedPoses(next, state.model);
        if (poseErr) errors.push(poseErr);
      }
      if (errors.length) {
        // 落到下面的回滚分支
      } else if (replaceWith) {
        state.model = next;
        state.name = next.meta?.name || '未命名搭建';
        setInstanceSeq(maxInstanceSeq(next));
        state.revision += 1;
        state.dirty = true;
        state.status = 'saving';
        undoStack.push(before);
        if (undoStack.length > depth) undoStack.shift();
        redoStack.length = 0;
        emitChanged(tx.label || 'import');
        emitStatus();
        return { ok: true, revision: state.revision };
      } else {
        state.model = next;
        if (tx.name !== undefined) state.name = tx.name;
        state.revision += 1;
        state.dirty = true;
        state.status = 'saving';
        undoStack.push(before);
        if (undoStack.length > depth) undoStack.shift();
        redoStack.length = 0;
        emitChanged(tx.label || 'edit');
        emitStatus();
        return { ok: true, revision: state.revision };
      }
    }

    // 回滚：state 从未被改动
    restore(before);
    events.emit(WORKBENCH_EVENTS.toast, { message: errors[0] ? messageOfMsg(errors[0]) : '操作失败', bad: true });
    return { ok: false, errors };
  }

  function messageOfMsg(e) {
    return e.msg || messageOf(e.code);
  }

  function undo() {
    if (!undoStack.length) return { ok: false, reason: '没有可撤销的操作' };
    const snap = undoStack.pop();
    if (snap.metaOnly && snap.metaReason === 'set-name') {
      redoStack.push({ model: { ...state.model }, name: state.name, revision: state.revision, metaOnly: true, metaReason: 'set-name' });
      state.model = { ...state.model, meta: { ...(state.model.meta || {}), name: snap.name } };
      state.name = snap.name;
      state.revision += 1;
      state.dirty = true;
      state.status = 'saving';
      emitChanged('set-name'); emitStatus();
      return { ok: true, revision: state.revision, metaOnly: true };
    }
    redoStack.push(snapshot(state.revision));
    restore(snap);
    state.revision += 1;
    state.dirty = true;
    state.status = 'saving';
    emitChanged('undo'); emitStatus();
    return { ok: true, revision: state.revision };
  }
  function redo() {
    if (!redoStack.length) return { ok: false, reason: '没有可重做的操作' };
    const snap = redoStack.pop();
    if (snap.metaOnly && snap.metaReason === 'set-name') {
      undoStack.push({ model: { ...state.model }, name: state.name, revision: state.revision, metaOnly: true, metaReason: 'set-name' });
      state.model = { ...state.model, meta: { ...(state.model.meta || {}), name: snap.name } };
      state.name = snap.name;
      state.revision += 1;
      state.dirty = true;
      state.status = 'saving';
      emitChanged('set-name'); emitStatus();
      return { ok: true, revision: state.revision, metaOnly: true };
    }
    undoStack.push(snapshot(state.revision));
    restore(snap);
    state.revision += 1;
    state.dirty = true;
    state.status = 'saving';
    emitChanged('redo'); emitStatus();
    return { ok: true, revision: state.revision };
  }
  const canUndo = () => undoStack.length > 0;
  const canRedo = () => redoStack.length > 0;
  const historyDepth = () => undoStack.length;

  function getSnapshot() {
    return {
      model: state.model, revision: state.revision, dirty: state.dirty, status: state.status,
      name: state.name, savedAt: state.savedAt, canUndo: canUndo(), canRedo: canRedo(),
    };
  }

  /**
   * 序列化：
   *   as='model' → 与原 .brick.json 相同结构（可直接给 CLI / 图纸 / LDraw）
   *   as='draft' → 草稿（含待选、库存、关节姿态、视角、schemaVersion），**不**污染模型字段
   */
  function serialize({ as = 'draft', tray = null, view = null, evidence = null } = {}) {
    if (as === 'model') {
      const m = clone(state.model);
      m.meta = { ...(m.meta || {}), name: state.name };
      return JSON.stringify(m, null, 1);
    }
    return JSON.stringify({
      schemaVersion: DRAFT_SCHEMA_VERSION,
      kind: 'brickkit-workbench-draft',
      savedAt: new Date().toISOString(),
      name: state.name,
      model: clone(state.model),
      tray: tray ? clone(tray) : [],
      joints: jointPoseOf(state.model, jointState()),
      view: view ? clone(view) : null,
      evidence: evidence ? clone(evidence) : null,
      revision: state.revision,
    }, null, 1);
  }

  /**
   * 导入：先在副本上解析 + 校验，成功才替换。损坏文件不覆盖当前模型（PRD §8）。
   * @returns {{ ok:true, warnings:string[] }|{ ok:false, error:string }}
   */
  function importText(text) {
    if (!String(text ?? '').trim()) return { ok: false, error: '空文件：文件内容为空' };
    let parsed;
    try { parsed = JSON.parse(text); }
    catch { return { ok: false, error: 'JSON格式错误：请检查文件内容是否为有效的 JSON' }; }

    const isDraft = parsed && parsed.kind === 'brickkit-workbench-draft';
    const rawIncoming = isDraft ? parsed.model : parsed;
    if (!rawIncoming || typeof rawIncoming !== 'object' || Array.isArray(rawIncoming)) {
      return { ok: false, error: '不是模型文件：请打开有效的模型或工作台草稿 JSON' };
    }
    const incoming = (isDraft && parsed.name)
      ? { ...rawIncoming, meta: { ...(rawIncoming.meta || {}), name: parsed.name } }
      : rawIncoming;
    if (!Array.isArray(incoming.parts)) {
      return { ok: false, error: '不是模型文件：缺少 parts 数组' };
    }

    // 逐件检查目录：目录外零件的模型不能直接进编辑器（否则后续每一步都会失败）
    const unknown = [...new Set(incoming.parts.map((p) => p.part).filter((id) => !cat.parts[id]))];
    if (unknown.length) {
      return { ok: false, error: `目录里没有这些零件：${unknown.slice(0, 6).join(', ')}${unknown.length > 6 ? ` 等 ${unknown.length} 种` : ''}` };
    }
    const rep = validate(incoming, cat);
    const fatal = rep.errors.filter((e) => ['id-dup', 'at', 'up', 'snot', 'rot', 'step'].includes(e.code));
    if (fatal.length) return { ok: false, error: `模型结构有 ${fatal.length} 处错误：${fatal[0].msg}` };

    const res = commitTransaction({
      label: 'import',
      ops: [{ op: 'import-model', model: incoming }],
    });
    if (!res.ok) return { ok: false, error: res.errors[0]?.msg || '导入失败' };
    const warnings = rep.errors.slice(0, 5).map((e) => e.msg);
    return { ok: true, warnings, draft: isDraft ? parsed : null };
  }

  function setName(name) {
    const n = String(name ?? '').trim();
    return commitTransaction({ label: 'set-name', ops: [{ op: 'set-name', name: n || '未命名搭建' }], name: n || '未命名搭建' });
  }

  function markSaved(savedAt = new Date().toISOString()) {
    state.dirty = false;
    state.status = 'saved';
    state.savedAt = savedAt;
    emitStatus();
  }
  function markSaveFailed() {
    state.status = 'failed';
    emitStatus();
  }
  function markSaving() {
    state.status = 'saving';
    emitStatus();
  }

  function replaceModel(next, { label = 'load', name = null } = {}) {
    const res = commitTransaction({ label, ops: [{ op: 'import-model', model: next }] });
    if (res.ok && name) { state.name = name; }
    return res;
  }

  /**
   * 供 UI 只读访问（不得直接改写，写入一律走 commitTransaction）。
   *
   * ⚠️ 不变式（性能优化的前置条件，破坏它不会出错、但会让缓存失去意义）：
   * **已装上的 `state.model` 绝不允许就地修改**——每次 commitTransaction / undo / redo /
   * replaceModel 都必须换成一个新对象（本文件用 `clone()` 保证）。
   *
   * 依据：engine 侧把「模型对象身份」当作 revision 用（WeakMap 缓存连接图、刚体组件、
   * 运动上下文）。正因为"新事务 = 新对象"，这些缓存才能在不引入失效风暴的前提下命中，
   * 把启动期 302 次全量拓扑扫描降到 1 次（实测 jointPanel 1171.8ms → 37.1ms）。
   * 若将来有人就地改模型，缓存守卫会检测到并退化为旧行为（变慢，但**不会给出错答案**）。
   */
  function partsOf() { return state.model.parts || []; }
  function modelSnapshot() { return state.model; }

  return {
    getSnapshot, get model() { return state.model; }, modelSnapshot, partsOf,
    commitTransaction, undo, redo, canUndo, canRedo, historyDepth,
    serialize, importText, setName, markSaved, markSaveFailed, markSaving, replaceModel,
    emptyModel,
  };
}
