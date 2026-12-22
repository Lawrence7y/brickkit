// 会话模式（tools/session-serve.mjs 提供）：照片同步、机位待确认、纠正回执、任务状态、
// 当前版本产物与可恢复操作，全部只读消费 docs/photo-session-api.md 的同一份快照。
//
// 两处硬口径（照 docs/photo-loop-ui-copy.md 落地，不是装饰）：
//   1) 默认相机不是标定：照片默认 azimuth/elevation=0 且没有 roll → 一律显示「机位待标定（assumed）」，
//      绝不写「已标定 / 0° 即正面」。页面不猜 roll，也不把默认值当已确认。
//   2) 趋势分数不是验收：本地单张轮廓分与 status.diff.score 都只标「趋势 / 参考」；
//      「通过」只来自服务端字段（validate 的 errors 与 6 个结构码、diff 的 score≥0.6 且 structuralGate.passed，
//      或 status.json 的 loopState==='completed'），任何一项缺证据就写「未通过 / 待确认」。
//
// 本模块只通过 window.brickkit 暴露的接口与主查看器交互；非会话环境（file:// 或静态托管）下
// /api/info 拿不到，整体静默退出，查看器行为与原来一致。
import { validate } from '../core/core.js';
import { cat } from './geom.js';
import { createWorkflowController, analyzeVersionFreshness, deriveStaleAwareStatus } from './session-workflow.js';
import { createPartReviewController } from './session-part-review.js';
import { createRetakeController } from './session-retake.js';

const $ = (s) => document.querySelector(s);
const S = {
  active: false, session: null, version: -1, photos: [], status: {}, info: {}, model: null,
  pageModelSha: null,             // 页面当前模型对应的会话 modelVersion.sha（用于判断「我看到的 vs 当前」）
  lastImport: null, lastImportNote: '',
  selected: null,                 // 当前选中的零件（来自 bk:select）
  corrections: [],                // /api/corrections 的合并视图（按 seq 升序）
  tasks: [], artifacts: [],       // 来自快照；SSE update 会整体替换
  executors: null,                // GET /api/tasks 返回的已注册执行器白名单（null 表示未探测或极简服务）
  uploadState: { running: false, done: 0, total: 0, duplicate: 0, failed: [] },
  connection: 'idle',             // 'idle' | 'connecting' | 'live' | 'down'
  lastRefreshAt: null,
  lastError: null,
};

const STAGES_ZH = {
  inspect: '照片与机位检查', scaffold: '脚手架', validate: '结构校验',
  diagnose: '诊断', diff: '视觉对账', revise: '有限自动修订', export: '导出',
};
/** 阶段名（英文 id，来自 status.json）→ 中文；未知阶段原样显示。 */
const stageZh = (name) => (typeof name === 'string' && STAGES_ZH[name]) || (typeof name === 'string' ? name : '');
const TASK_KIND_ZH = {
  'photo-inspect': '照片与机位检查', 'photo-scaffold': '脚手架', 'photo-validate': '结构校验',
  'photo-diagnose': '诊断', 'photo-diff': '视觉对账', 'photo-revise': '有限自动修订', 'photo-export': '导出',
  'photo-optimize': '自动优化', 'photo-part-review': '零件复核', 'photo-register-retake': '补拍机位登记',
};
const ARTIFACT_KIND_ZH = {
  viewer: '3D 网页', booklet: '拼装图纸', ldraw: 'LDraw 文件',
  validate: '结构校验报告', diff: '视觉对账报告', diagnose: '诊断报告', revise: '修订报告',
  'loop-validate': '结构校验报告', 'loop-diff': '视觉对账报告', 'loop-diagnose': '诊断报告',
  'loop-inspect': '照片与机位检查报告', 'loop-scaffold': '脚手架', 'loop-revise': '修订报告',
};
const TASK_STATUS_ZH = {
  queued: { zh: '排队中', tone: 'attn' }, running: { zh: '执行中', tone: 'attn' },
  ok: { zh: '已执行完成', tone: 'ok' }, failed: { zh: '执行失败', tone: 'risk' },
  cancelled: { zh: '已取消', tone: 'attn' }, interrupted: { zh: '已中断（未判定成功）', tone: 'attn' },
  stale: { zh: '输入已变，未执行', tone: 'attn' },
};
const CORRECTION_STATE_ZH = {
  open: { zh: '已记录，待处理', tone: 'attn' }, queued: { zh: '排队中', tone: 'attn' },
  running: { zh: '执行中', tone: 'attn' }, applied: { zh: '已应用', tone: 'ok' },
  rejected: { zh: '未采纳（已保留原模型）', tone: 'risk' },
  'needs-photo': { zh: '待补照片', tone: 'attn' }, wontfix: { zh: '不处理', tone: 'attn' },
};
// 服务端 code → 中文短句（docs/photo-loop-ui-copy.md §4 的选摘；未列出的码原样附在后面，不吞掉）
const ERROR_ZH = {
  'unknown-kind': '任务类型未注册：本服务不执行任意命令，请检查执行器注入。',
  'task-run-disabled': '本服务未开放任务执行，请由本机进程或人工触发执行。',
  'task-not-queued': '任务已不在排队状态，不能再执行。',
  'task-foreign': '任务属于另一个服务进程，本进程不能执行或取消它。',
  'version-conflict': '模型/照片版本已变，请刷新后重新提交。',
  'stale-input': '执行前发现模型或照片版本已变，未执行（任务绑定的是入队时的版本）。',
  'artifact-stale': '产物对应旧版本，已拒绝作为当前结果下载。',
  'artifact-missing': '产物文件已被删除，请重新导出。',
  'model-unparseable': '模型文件不是合法 JSON，已停止读取；请修复后重试。',
  'no-model': '会话里还没有模型。',
  'bad-origin': '只允许回环访问，已拒绝该请求。',
  'busy': '本进程已有任务在执行，请等它结束后再试。',
  'internal-error': '服务端内部错误，请查看服务端日志。',
  'no-photos': '会话目录里没有照片，请先上传照片。',
  'manifest-missing': '缺少照片清单 photos.json，请先初始化清单并检查。',
  'manifest-would-lose-pose': '已有已标定机位的照片清单，已拒绝覆盖（保护实测 roll）。',
  'manifest-unreadable': '照片清单无法解析，请检查 photos.json。',
  'photo-init-failed': '照片清单初始化失败，请检查照片文件后重试。',
  'model-missing': '会话里还没有模型初稿（model.brick.json），请先由智能体或脚本写入模型。',
  'model-unreadable': '会话模型无法解析，请检查 model.brick.json。',
  'scale-mismatch': '量纲验收未通过，请按尺度差异调整模型后重跑。',
  'diagnose-failed': '诊断执行失败，请查看运行日志后重试。',
  'diff-failed': '视觉对账执行失败，请检查照片与清单后重试。',
  'export-gated': '导出前置条件未满足，已拒绝导出。',
  'export-command-failed': '导出命令执行失败，已清理半成品，请查看日志后重试。',
  'task-state-conflict': '任务状态已变化，请刷新后再试。',
  'network-error': '与本地服务的连接失败，请确认服务仍在运行后刷新恢复。',
};

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const fmtBytes = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
};
const fmtTime = (iso) => {
  if (typeof iso !== 'string' || !iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const shortSha = (sha) => (typeof sha === 'string' && sha ? sha.slice(0, 8) : '—');
const partLabel = (part, color) => `${part ?? '零件'}${color != null ? ` / 颜色 ${color}` : ''}`;

/** 服务端错误的中文说明：优先 error 原文，再附 code；两者都没有时给中性兜底。 */
function describeError(res, fallback = '服务端返回错误') {
  if (!res || typeof res !== 'object') return { text: fallback, code: null, details: null };
  const code = typeof res.code === 'string' ? res.code : null;
  const known = code && ERROR_ZH[code];
  const raw = typeof res.error === 'string' && res.error ? res.error : null;
  const text = known ? (raw && raw !== known ? `${known}（原文：${raw}）` : known) : (raw || fallback);
  return { text, code, details: res.details ?? null, known: Boolean(known) };
}

async function api(path, options) {
  let r;
  try {
    r = await fetch(path, { cache: 'no-store', ...options });
  } catch (err) {
    S.connection = 'down';
    const desc = describeError({ code: 'network-error', details: String(err?.message || err) }, '与本地服务连接失败，请确认服务已启动后刷新恢复');
    S.lastError = { at: new Date().toISOString(), path, ...desc };
    return { ok: false, httpStatus: 0, networkError: true, body: {}, ...desc };
  }
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  if (!r.ok) {
    S.lastError = { at: new Date().toISOString(), path, ...describeError(body, `请求失败（HTTP ${r.status}）`) };
    return { ok: false, httpStatus: r.status, body: body || {}, ...describeError(body, `请求失败（HTTP ${r.status}）`) };
  }
  // 成功的旁路请求不能清掉模型载入错误。模型解析失败后，状态/纠正/照片刷新仍会继续，
  // 这些请求成功不代表页面已经重新载入当前模型。只有同一路径恢复成功时才清除对应错误。
  if (S.lastError?.path === path) S.lastError = null;
  return { ok: true, httpStatus: r.status, body: body || {} };
}

// ------------------------------------------------------------------ 本地校验（只显示本页模型）

/**
 * 本地重算校验结论：状态条显示的 errors/warnings/uncertain 永远对应当前页面里的模型。
 * `seamAudit`/`motionAudit` 打开，口径与 CLI 的 validate --seam-audit --motion-audit 一致；
 * 6 个结构审计码单独计数——它们是 warning 级别，但结构上不达标，不能只报「0 错」就说通过。
 */
const STRUCTURAL_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];
// 给用户看的中文名（纯实现细节的 code 只留在 details/工具提示里）
const STRUCTURAL_ZH = {
  'seam-disconnected': '接缝未扣住',
  'vertical-through-seam': '垂直通缝',
  'cantilever-single-stud': '单点悬臂',
  'stud-intrusion': '凸点被顶住',
  'hinge-overconstrained': '合页过约束',
  'mech-collision': '机关互撞',
};
let checkCache = { model: null, result: null };
function localCheck(model) {
  if (!model) return null;
  // 同一份模型（对象引用不变）不重复付审计开销：renderAll 会被上传进度、SSE 多次触发。
  if (checkCache.model === model) return checkCache.result;
  try {
    const r = validate(model, cat, { seamAudit: true, motionAudit: true });
    const uncertain = (model.parts || []).filter((p) => p.status === 'uncertain');
    const inferred = (model.parts || []).filter((p) => p.status === 'inferred');
    const structural = STRUCTURAL_CODES.map((code) => ({
      code, count: (r.warnings || []).filter((w) => w.code === code).length
        + (r.errors || []).filter((e) => e.code === code).length,
    }));
    const structuralTotal = structural.reduce((n, s) => n + s.count, 0);
    const result = {
      ok: Boolean(r.ok) && r.errors.length === 0 && structuralTotal === 0,
      errors: r.errors.length, warnings: r.warnings.length,
      structural, structuralTotal,
      uncertain: uncertain.length, uncertainIds: uncertain.map((p) => p.id),
      inferred: inferred.length,
    };
    checkCache = { model, result };
    return result;
  } catch (err) {
    const result = { ok: false, errors: -1, warnings: -1, uncertain: 0, structural: [], structuralTotal: 0, error: String(err.message || err) };
    checkCache = { model, result };
    return result;
  }
}

// ------------------------------------------------------------------ 状态条

function ensureBar() {
  let bar = $('#session-bar');
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'session-bar';
  bar.className = 'session-bar';
  bar.innerHTML = `
    <span class="sb-chip sb-stage" id="sb-stage">会话</span>
    <span class="sb-chip" id="sb-loop" hidden></span>
    <span class="sb-chip" id="sb-check">校验 …</span>
    <span class="sb-chip" id="sb-uncertain" hidden></span>
    <span class="sb-chip" id="sb-diff" hidden></span>
    <span class="sb-chip" id="sb-mask" hidden></span>
    <span class="sb-chip sb-ver" id="sb-ver" hidden></span>
    <button class="sb-btn" id="sb-upload" type="button">上传照片</button>
    <span class="sb-photos" id="sb-photos" title=""></span>
    <input type="file" id="sb-file" accept="image/*" multiple hidden>`;
  const end = $('.bar-end') || $('#appbar');
  end.appendChild(bar);
  $('#sb-upload').addEventListener('click', () => $('#sb-file').click());
  $('#sb-file').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';                 // 允许连续选择同一批文件
    await uploadPhotos(files, { origin: 'bar' });
  });
  return bar;
}

/** 统一的版本新鲜度 + 旧成功文案失效口径；顶栏、五值状态、交付性质共用，避免各自判 stale。 */
function currentStatusView() {
  const st = S.status || {};
  const freshness = analyzeVersionFreshness({
    info: S.info || {},
    status: st,
    pageModelSha: S.pageModelSha,
    connection: S.connection,
    lastError: S.lastError,
  });
  return { st, freshness, view: deriveStaleAwareStatus({ status: st, freshness }) };
}

function paintBar(model) {
  const st = S.status || {};
  const statusView = currentStatusView();
  // 阶段：status.json 的 loopState 优先（那是处理结论），否则退回 status.stage 文本
  const stateZh = statusView.view.loop;
  $('#sb-stage').textContent = st.stage
    ? `阶段：${stageZh(st.stage)}`
    : (S.session ? `会话 ${S.session}` : '会话');

  const loop = $('#sb-loop');
  if (stateZh) {
    loop.hidden = false;
    loop.textContent = stateZh.short;
    loop.className = 'sb-chip ' + stateZh.tone;
    loop.title = stateZh.title;
  } else loop.hidden = true;

  const chk = localCheck(model);
  const chip = $('#sb-check');
  if (!chk) { chip.textContent = '尚无模型'; chip.className = 'sb-chip sb-neutral'; chip.title = ''; }
  else if (chk.error) { chip.textContent = '校验未完成'; chip.className = 'sb-chip sb-risk'; chip.title = chk.error; }
  else {
    const bad = chk.errors > 0 || chk.structuralTotal > 0;
    const codes = chk.structural.filter((s) => s.count > 0).map((s) => `${STRUCTURAL_ZH[s.code] || s.code} ${s.count} 处`).join('、');
    chip.textContent = bad
      ? `校验未通过：${chk.errors} 错 / ${chk.structuralTotal} 处结构问题`
      : chk.warnings ? `校验 0 错 / ${chk.warnings} 警` : '校验通过（0 错 0 警）';
    chip.className = 'sb-chip ' + (bad ? 'sb-risk' : chk.warnings ? 'sb-attn' : 'sb-ok');
    chip.title = bad
      ? (codes ? `结构问题：${codes}` : '校验发现错误，模型未通过')
      : '按本页模型现算的结论。它是候选结论：验收以会话里已登记的证据为准。';
  }
  const unc = $('#sb-uncertain');
  if (chk && chk.uncertain > 0) { unc.hidden = false; unc.textContent = `存疑 ${chk.uncertain} 件`; unc.className = 'sb-chip sb-attn'; unc.title = chk.uncertainIds.join(', '); }
  else unc.hidden = true;

  // diff：服务端 status.json 的结论；版本过期时旧分数不再冒充当前版本的双门槛通过。
  const diff = statusView.view.diff;
  const dchip = $('#sb-diff');
  if (!diff.hidden) {
    dchip.hidden = false;
    dchip.textContent = diff.text;
    dchip.className = 'sb-chip ' + diff.tone;
    dchip.title = diff.title;
  } else dchip.hidden = true;

  const mask = st.mask || {};
  const mchip = $('#sb-mask');
  const degraded = Array.isArray(mask.degraded) ? mask.degraded : [];
  if (st.mask) {
    mchip.hidden = false;
    mchip.textContent = degraded.length ? `主体框退化 ${degraded.length} 张` : '主体框正常';
    mchip.className = 'sb-chip ' + (degraded.length ? 'sb-risk' : 'sb-ok');
    mchip.title = degraded.length ? `这些照片只能按椭圆估主体框，对账分数不可信：${degraded.join(', ')}` : (mask.note || '');
  } else mchip.hidden = true;

  const ver = $('#sb-ver');
  const mv = S.info.modelVersion || S.info.model || {};
  const n = Number.isFinite(mv.n) ? mv.n : S.version;
  if (S.info.hasModel && n >= 0) {
    ver.hidden = false;
    ver.textContent = `模型 v${n}`;
    ver.title = `模型版本 ${n}（${shortSha(mv.sha ?? mv.sha256)}）· 照片 v${S.info.photoVersion ?? 0}（${S.info.photoCount ?? S.photos.length} 张）`;
  } else ver.hidden = true;

  const ph = $('#sb-photos');
  // photos 是含 sha256 的对象数组（docs/photo-session-api.md §4.1）；数量看 photoCount。
  const count = Number.isFinite(S.info.photoCount) ? S.info.photoCount : S.photos.length;
  const busy = S.uploadState.running ? ` · 上传中 ${S.uploadState.done}/${S.uploadState.total}` : '';
  ph.textContent = count ? `照片 ${count} 张${busy}` : '未上传照片';
  ph.title = S.photos.map((p) => p && p.file).filter(Boolean).join('\n');
}

// ------------------------------------------------------------------ 面板：五值状态 + 下一步

function renderLoopPanel() {
  const panel = $('#session-loop');
  if (!panel) return;
  if (!S.active) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const { st, view } = currentStatusView();
  const loopView = view.loop;
  const stateEl = $('#sl-state');
  const noteEl = $('#sl-state-note');
  const reasonsEl = $('#sl-state-reasons');

  if (loopView) {
    stateEl.textContent = `闭环状态：${loopView.label}`;
    stateEl.dataset.state = loopView.state;
    const reasons = Array.isArray(st.loopReasons) ? st.loopReasons : (st.exportGate?.reasons || []);
    if (reasons.length) {
      reasonsEl.hidden = false;
      reasonsEl.innerHTML = reasons.map((r) => `<li>${esc(r)}</li>`).join('');
    } else reasonsEl.hidden = true;
    noteEl.hidden = false;
    noteEl.textContent = loopView.note;
  } else {
    stateEl.textContent = '闭环状态：还没有处理结论，待确认。';
    stateEl.dataset.state = 'unknown';
    reasonsEl.hidden = true;
    noteEl.hidden = false;
    noteEl.textContent = '还没有任何一次结构校验 / 视觉对账结论写入本会话。页面上的本地比对分只是趋势，不替代它。';
  }

  // 交付性质（产品完整件性决策）：`status.delivery.formal` 由服务端按
  // 「check-photos.complete === true 且 exportGate 全过」判定。页面必须把它如实显示成
  // 「草稿预览（非正式交付）」——`loopState=completed` 只说明前置齐了，不等于可以正式交付。
  renderDelivery(view.delivery);

  const next = Array.isArray(st.nextActions) ? st.nextActions : [];
  if (next.length) {
    noteEl.hidden = false;
    noteEl.textContent += `\n下一步：${next.join('；')}`;
    noteEl.style.whiteSpace = 'pre-line';
  }

  // 可恢复操作：模型与页面内模型不一致 / 状态来自旧模型 / 连接中断
  renderRecovery();
  workflowController.render(panel);
}

const DELIVERY_ID = 'sl-delivery';
function renderDelivery(deliveryView) {
  const panel = $('#session-loop');
  if (!panel) return;
  let el = document.getElementById(DELIVERY_ID);
  if (!deliveryView || !deliveryView.visible) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('p');
    el.id = DELIVERY_ID;
    el.className = 'sl-note sub';
    // 插在状态说明之后、下一步之前（用户第一眼能看到结论性质）
    const anchor = document.getElementById('sl-state-note');
    if (anchor && anchor.parentNode === panel) anchor.insertAdjacentElement('afterend', el);
    else panel.prepend(el);
  }
  el.dataset.delivery = deliveryView.dataset;
  el.hidden = false;
  el.textContent = deliveryView.text;
  el.style.color = deliveryView.stale || deliveryView.dataset === 'draft' ? 'var(--attention-text)' : '';
}

function renderRecovery() {
  const reload = $('#sl-reload-model');
  const refreshMsg = $('#sl-refresh-msg');
  if (!reload || !refreshMsg) return;
  const { text, reloadVisible } = composeRecoveryRows({ status: S.status || {}, info: S.info || {}, state: S });
  if (reloadVisible) reload.hidden = false;
  else reload.hidden = true;
  if (text) {
    refreshMsg.hidden = false;
    refreshMsg.textContent = text;
    refreshMsg.style.whiteSpace = 'pre-line';
    refreshMsg.title = S.lastError
      ? [S.lastError.code ? `错误码 ${S.lastError.code}` : null, S.lastError.details ? `详情 ${JSON.stringify(S.lastError.details)}` : null].filter(Boolean).join('\n')
      : '';
  } else {
    refreshMsg.hidden = true;
    refreshMsg.textContent = '';
    refreshMsg.title = '';
  }
}

/**
 * 恢复区文案的**纯函数**（审查 B2）。抽出来是为了让「三处 stale 来源任一为 true 都提示」
 * 可以被自动化直接验证，而不是只能靠人造会话状态去碰运气。
 *
 * 三处来源缺一不可：
 *   · `status.statusModelStale`  —— 某些包装层把 snapshot 字段合进 status；
 *   · `info.statusModelStale`    —— session-store 的 snapshot//api/info 一直有，页面此前从不读；
 *   · `status._meta.modelStale`  —— `/api/status` 的真实写法（server 把 statusInfo 放进 _meta）。
 */
export function composeRecoveryRows({ status = {}, info = {}, state = {} } = {}) {
  const rows = [];
  const freshness = analyzeVersionFreshness({
    info: info || {},
    status: status || {},
    pageModelSha: state?.pageModelSha ?? null,
    connection: state?.connection ?? 'live',
    lastError: state?.lastError ?? null,
  });
  const statusStale = freshness.modelStale;
  if (statusStale) rows.push('当前显示的状态对应旧版模型，请刷新后再判断结论。');
  let reloadVisible = false;
  if (freshness.pageMismatch) {
    rows.push('页面里显示的模型不是会话当前版本，可点「重新载入当前模型」。');
    reloadVisible = true;
  }
  if (freshness.connectionDown) rows.push('与本地服务的连接已断开；当前显示的内容可能已过期，请刷新页面后核对版本。');
  // 中文短句在前；机器码只作附录（title），不当产品文案（docs/photo-loop-ui-copy.md §1.2）
  if (state?.lastError) rows.push(`最近一次请求失败：${state.lastError.text}`);
  return { rows, text: rows.join('\n'), reloadVisible, statusStale };
}

function syncSessionMasksToWorkbench() {
  const api = typeof window !== 'undefined' ? window.brickkit : null;
  const pagePhotos = api?.photoState?.photos;
  if (!Array.isArray(pagePhotos) || !pagePhotos.length) return;
  const active = api.getActivePhoto?.() || null;
  for (const sp of S.photos || []) {
    if (!sp || !sp.file) continue;
    const match = pagePhotos.find((p) => p.file === sp.file || p.name === sp.file || p.id === sp.file);
    if (!match) continue;
    const maskInfo = sp.mask || sp.foregroundMask || (Array.isArray(S.info?.maskFiles) && S.info.maskFiles.find((m) => m.photoFile === sp.file));
    const maskFile = sp.maskFile || maskInfo?.maskFile || maskInfo?.file || null;
    const maskReviewed = Boolean(sp.maskReviewed || maskInfo?.reviewed);
    const maskSha256 = sp.maskSha256 || maskInfo?.sha256 || null;
    if (maskFile) match.maskFile = maskFile;
    if (maskSha256) match.maskSha256 = maskSha256;
    if (maskReviewed) match.maskReviewed = true;
    if (match === active && !match.maskData && (maskFile || maskReviewed) && !match._sessionMaskTried) {
      match._sessionMaskTried = true;
      api.rehydratePhotoMask?.(match);
    }
  }
}

function renderPhotos() {
  syncSessionMasksToWorkbench();
  const list = $('#sl-photos');
  const summary = $('#sl-photo-summary');
  if (!list || !summary) return;
  const photos = Array.isArray(S.photos) ? S.photos : [];
  const count = Number.isFinite(S.info.photoCount) ? S.info.photoCount : photos.length;
  const tier = S.status?.preset || S.status?.tier || S.info?.preset || S.info?.tier || null;
  const tierLabel = tier === 'ortho-minimal' ? '正交五向' : tier === 'set-bom' ? 'BOM约束' : tier === 'full-orbit' ? '14机位环拍' : tier;
  const baseSummary = count
    ? `会话里 ${count} 张照片，照片版本 v${S.info.photoVersion ?? 0}`
    : '会话里还没有照片。可在上方「导入照片 / 清单」或状态条「上传照片」导入，导入后会同步到会话。';
  summary.innerHTML = tierLabel
    ? `${esc(baseSummary)} <span class="sl-tag" title="分层预设">${esc(tierLabel)}</span>`
    : esc(baseSummary);

  if (!photos.length) {
    list.innerHTML = '<li class="sl-empty">暂无照片</li>';
  } else {
    list.innerHTML = photos.map((p) => {
      const maskInfo = p.mask || p.foregroundMask || (Array.isArray(S.info?.maskFiles) && S.info.maskFiles.find((m) => m.photoFile === p.file));
      const hasReviewedMask = maskInfo && maskInfo.reviewed === true;
      const maskBadge = hasReviewedMask
        ? '<span class="sl-tag ok" title="前景掩膜已审核并同步">已审核掩膜 ✓</span>'
        : '<span class="sl-tag attn" title="未审核外部掩膜，按降级处理">未审核/降级</span>';
      return `
      <li class="sl-row" title="内容指纹 ${esc(shortSha(p.sha256))}">
        <span class="sl-main">${esc(p.file)}</span>
        <span class="sl-right">${maskBadge} <span class="sl-tag">${fmtBytes(p.bytes)}</span></span>
        <span class="sl-sub">${p.uploadedAt ? `上传于 ${esc(fmtTime(p.uploadedAt) || p.uploadedAt)}` : '已同步到会话'}</span>
      </li>`;
    }).join('');
  }
  const msg = $('#sl-photo-msg');
  if (!msg) return;
  const u = S.uploadState;
  if (u.running) {
    msg.hidden = false;
    msg.textContent = `正在同步 ${u.done}/${u.total} 张…`;
  } else if (u.total) {
    msg.hidden = false;
    const parts = [`本次导入 ${u.total} 张`];
    if (u.uploaded) parts.push(`新上传 ${u.uploaded} 张`);
    if (u.duplicate) parts.push(`已存在相同内容 ${u.duplicate} 张（未重复创建）`);
    if (u.failed.length) parts.push(`失败 ${u.failed.length} 张：${u.failed.slice(0, 3).map((f) => `${f.name}（${f.reason}）`).join('、')}`);
    msg.textContent = parts.join('；');
  } else if (S.lastImportNote) {
    msg.hidden = false;
    msg.textContent = S.lastImportNote;
  } else msg.hidden = true;
}

/** 机位：页面已有照片时按本地字段判定（缺 roll = assumed），并合并服务端已标定字段；否则按 status.json 的 pose 结论。 */
function poseView() {
  const statusPose = S.status?.pose;
  const pagePhotos = window.brickkit?.photoState?.photos || [];
  const serverPhotos = Array.isArray(S.info?.photos) ? S.info.photos : [];
  if (Array.isArray(pagePhotos) && pagePhotos.length) {
    const rows = pagePhotos.map((p) => {
      const sp = serverPhotos.find((x) => x && (x.file === p.file || x.file === p.name || (x.id && x.id === p.id))) || null;
      const calibrated = sp && Number.isFinite(sp.roll);
      const kind = (calibrated && sp.kind) ? sp.kind : (p.kind || 'exterior');
      const critical = kind === 'exterior' || kind === 'bottom';
      const azimuth = calibrated && Number.isFinite(sp.azimuth) ? sp.azimuth : p.azimuth;
      const elevation = calibrated && Number.isFinite(sp.elevation) ? sp.elevation : p.elevation;
      const roll = calibrated ? sp.roll : p.roll;
      const hasAz = Number.isFinite(azimuth);
      const hasEl = Number.isFinite(elevation);
      const hasRoll = Number.isFinite(roll);
      const source = !hasAz || !hasEl ? 'unknown' : hasRoll ? 'measured' : 'assumed';
      return { id: p.id, file: p.file || p.name, kind, critical, source, azimuth, elevation, roll };
    });
    const critical = rows.filter((r) => r.critical);
    const unmeasured = critical.filter((r) => r.source !== 'measured');
    return {
      source: 'page',
      passed: critical.length > 0 && unmeasured.length === 0,
      total: rows.length, measured: critical.length - unmeasured.length, critical: critical.length,
      assumed: unmeasured.filter((r) => r.source === 'assumed'),
      unknown: unmeasured.filter((r) => r.source === 'unknown'),
      rows,
      nonCritical: rows.filter((r) => !r.critical && r.source !== 'measured'),
    };
  }
  if (statusPose && (statusPose.state || Number.isFinite(statusPose.total))) {
    return {
      source: 'status',
      passed: statusPose.passed === true,
      total: Number(statusPose.total) || 0,
      measured: Number(statusPose.measured) || 0,
      critical: Number(statusPose.scored) || 0,
      assumed: Array.isArray(statusPose.assumed) ? statusPose.assumed : [],
      unknown: Array.isArray(statusPose.unknown) ? statusPose.unknown : [],
      rows: Array.isArray(statusPose.photos) ? statusPose.photos : [],
      nonCritical: Array.isArray(statusPose.nonCritical) ? statusPose.nonCritical : [],
    };
  }
  return null;
}

function renderPose() {
  const list = $('#sl-pose');
  if (!list) return;
  const pose = poseView();
  if (!pose) {
    list.innerHTML = '<li class="sl-empty">还没有照片或机位记录；机位待确认。</li>';
    return;
  }
  const head = pose.passed
    ? `机位已标定（${pose.measured}/${pose.critical} 张有实测机位）`
    : `机位待标定：${pose.assumed.length} 张缺 roll（默认初值不算校准）、${pose.unknown.length} 张缺方位/俯仰`;
  const rows = pose.rows.length ? pose.rows : [
    ...pose.assumed.map((a) => ({ ...a, source: 'assumed' })),
    ...pose.unknown.map((u) => ({ ...u, source: 'unknown' })),
  ];
  list.innerHTML = `<li class="sl-row"><span class="sl-main"><b>${esc(head)}</b></span></li>` + rows.map((r) => {
    const src = r.source || r.poseSource;
    const tone = src === 'measured' ? 'ok' : 'attn';
    const zh = src === 'measured' ? '已标定' : src === 'assumed' ? '缺 roll（默认机位）' : '缺方位/俯仰';
    const angles = [Number.isFinite(r.azimuth) ? `方位 ${r.azimuth}°` : '方位 —', Number.isFinite(r.elevation) ? `俯仰 ${r.elevation}°` : '俯仰 —', Number.isFinite(r.roll) ? `旋转 ${r.roll}°` : '旋转 —'].join(' · ');
    const critical = r.critical !== false && r.kind !== 'detail' && r.kind !== 'manual';
    return `<li class="sl-row">
      <span class="sl-main">${esc(r.file || r.id || '照片')}${critical ? '' : '（不参与整机姿态）'}</span>
      <span class="sl-right"><span class="sl-tag ${tone}">${esc(zh)}</span></span>
      <span class="sl-sub">${esc(angles)}</span>
    </li>`;
  }).join('');
  if (!pose.passed) {
    $('#sl-posenote')?.remove();
    const note = document.createElement('li');
    note.id = 'sl-posenote';
    note.className = 'sl-row';
    note.innerHTML = '<span class="sl-main">下一步：对每张参与整机姿态的照片补齐旋转（roll），或用真实标定工具逐张标定。缺 roll 的默认机位不能当已标定。</span>';
    list.appendChild(note);
  }
}

function renderCorrections() {
  const list = $('#sl-corrections');
  const msg = $('#sl-corr-msg');
  if (!list) return;
  const rows = Array.isArray(S.corrections) ? S.corrections : [];
  const summary = S.info.corrections || {};
  if (msg) {
    if (!rows.length) { msg.hidden = true; msg.textContent = ''; }
    else {
      // 用服务端派生的 `openUnresolved` / `staleApplied`（与 API 一致），不再自己按历史 state 求和：
      // `handled` 是历史语义（当时出过结果），`applied` 换版后仍是 handled，但它不算当前已解决。
      const openUnresolved = Number.isFinite(summary.openUnresolved)
        ? summary.openUnresolved
        : (summary.open ?? 0) + (summary.queued ?? 0) + (summary.running ?? 0);
      const staleApplied = Number.isFinite(summary.staleApplied)
        ? summary.staleApplied
        : rows.filter((r) => r.effectiveState === 'stale').length;
      const effectiveHandled = Number.isFinite(summary.effectiveHandled)
        ? summary.effectiveHandled
        : rows.filter((r) => r.effectiveHandled === true).length;
      msg.hidden = false;
      msg.textContent = `共 ${summary.total ?? rows.length} 条：待处理 ${openUnresolved} 条，`
        + `当前有效已解决 ${effectiveHandled} 条${staleApplied ? `；另有 ${staleApplied} 条只应用到旧模型版本（不算当前已解决）` : ''}。`
        + '排队/执行中不会显示为已完成。';
    }
  }
  if (!rows.length) {
    list.innerHTML = '<li class="sl-empty">还没有纠正记录。点选画布上的零件，在信息卡里写下意见。</li>';
    return;
  }
  list.innerHTML = rows.slice().reverse().map((r) => {
    const st = CORRECTION_STATE_ZH[r.state] || { zh: '待确认', tone: 'attn' };
    const res = r.resolution;
    const resZh = res ? (CORRECTION_STATE_ZH[res.status]?.zh || res.status || '已出结果') : '';
    // 审查 B5 + 本轮产品语义：`applied` 是针对**某一版模型**的结论。模型换版后
    // resolution.modelShaAfter 不再等于当前 sha，页面必须显示「已应用到旧版本」。
    // 优先用服务端派生的 `effectiveState`（与 API 完全一致）；老服务端没有该字段时才回退本地比较。
    const currentSha = S.info?.modelVersion?.sha ?? null;
    const staleApplied = r.effectiveState === 'stale'
      || (r.effectiveState === undefined && r.state === 'applied' && res && res.modelShaAfter
        && currentSha && res.modelShaAfter !== currentSha);
    const note = staleApplied
      ? `回执：已应用到**旧版本**（提交结果对应模型 ${shortSha(res?.modelShaAfter)}，当前模型 ${shortSha(currentSha)}；当前模型不含该修改）。可点「继续处理」用同一零件再提交一条纠正，旧记录会保留为历史。`
      : res
        ? `回执：${resZh}${res.by ? `（处理者 ${res.by}）` : ''}${res.note ? ` · ${res.note}` : ''}`
        : (r.state === 'open' ? '尚未处理：处理状态只由执行结果写入，页面不会自行改判。'
          : r.state === 'queued' ? `已排队：${(r.queuedBy || []).length ? '等待任务执行' : '等待任务执行'}`
            : r.state === 'running' ? '执行中：结果出来前不会显示为已完成' : '');
    const tag = staleApplied ? { zh: '已应用到旧版本', tone: 'attn' } : st;
    // 重开/继续处理的明确入口：只有 stale（applied 但模型已换版）才给。
    // 点了会选中该零件并聚焦纠正输入框——新纠正生成新 key，旧 applied 行保持历史不动。
    // stale 行给两个明确入口：
    //   · 「确认仍在」→ POST /api/corrections/confirm（受控的 stale → superseded，清除阻断）
    //   · 「继续处理」→ 定位到零件重新提交（新 key，旧行保留）
    const redo = staleApplied && r.partId
      ? `<button class="sl-btn" type="button" data-correction-redo="${esc(r.partId)}" data-correction-key="${esc(r.correctionKey)}" data-correction-mode="confirm">确认仍在</button>`
        + `<button class="sl-btn" type="button" data-correction-redo="${esc(r.partId)}" data-correction-key="${esc(r.correctionKey)}" data-correction-mode="resubmit">继续处理</button>`
      : '';
    return `<li class="sl-row" data-correction="${esc(r.correctionKey)}">
      <span class="sl-main">${esc(partLabel(r.part, r.color))}${r.partId ? ` · ${esc(r.partId)}` : ''}</span>
      <span class="sl-right"><span class="sl-tag ${tag.tone}">${esc(tag.zh)}</span>${redo}</span>
      <span class="sl-sub">${esc(r.comment || '')}</span>
      ${note ? `<span class="sl-sub">${esc(note)}</span>` : ''}
      <span class="sl-sub">${esc(fmtTime(r.at) || r.at || '')}${Number.isFinite(r.modelVersion?.n) || Number.isFinite(r.modelVersionN) ? ` · 提交时模型 v${r.modelVersion?.n ?? r.modelVersionN}` : ''}${res && res.modelShaAfter ? ` · 结果对应模型 ${shortSha(res.modelShaAfter)}` : ''}</span>
    </li>`;
  }).join('');
  // 审查 B5：status.revise.unresolved 记录了「这一轮试过但没处理」的纠正，页面必须回显，
  // 否则用户看不到「哪几条没被处理」。
  const unresolved = Array.isArray(S.status?.revise?.unresolved) ? S.status.revise.unresolved : [];
  if (unresolved.length) {
    const items = unresolved.slice(0, 8).map((u) => `<li class="sl-row"><span class="sl-main">未处理：${esc(u.correctionKey || '')}</span><span class="sl-sub">${esc(u.reason === 'no-matching-action' ? '这一轮修订没有触及该零件（保持待处理，不会被标成已应用）' : String(u.reason || ''))}</span></li>`).join('');
    list.innerHTML += items;
  }
}

// ------------------------------------------------------------------ 自动优化（S10）
//
// 三种结论必须分开显示，不能互相伪装：
//   · 优化状态（converged / budget-exhausted / cancelled…）：只表示「本次预算内没有更多可采纳的改进」；
//   · 闭环状态（loopState）：结构校验 + 视觉对账 + 机位是否有当前版本证据；
//   · 交付性质（delivery.formal）：能不能作为正式交付。
// 停止优化 ≠ 可交付，optimize.status 永远不上调成 completed。

const OPT_STATUS_ZH = {
  idle: { zh: '未启动', tone: '' },
  running: { zh: '优化中', tone: 'attn' },
  'needs-input': { zh: '缺输入（未继续）', tone: 'risk' },
  converged: { zh: '已收敛', tone: 'ok' },
  'budget-exhausted': { zh: '预算耗尽', tone: 'attn' },
  cancelled: { zh: '已取消', tone: 'attn' },
  interrupted: { zh: '已中断', tone: 'risk' },
  failed: { zh: '失败', tone: 'risk' },
};

const OPT_STOP_ZH = {
  converged: '连续若干轮没有更优候选',
  'no-improving-candidate': '本轮没有更优候选',
  'duplicate-candidate': '候选与已评估版本重复（已阻止来回循环）',
  'missing-evidence': '缺可用证据（诊断 / 对账 / 当前版本绑定）',
  'unsupported-structure': '当前结构不支持自动优化',
  'budget-exhausted': '达到轮次 / 渲染 / 时间预算',
  cancelled: '用户取消',
  interrupted: '进程中断（可从检查点恢复）',
  failed: '执行异常',
};

const OPT_DECISION_ZH = {
  accepted: { zh: '已采纳', tone: 'ok' },
  rejected: { zh: '未采纳', tone: 'old' },
  inconclusive: { zh: '无法判定', tone: 'attn' },
};

/** 优化面板：只显示「轮次 / 预算 / 当前最优 / 每条候选的去留与原因」。 */
function renderOptimize() {
  const sumEl = $('#sl-opt-summary');
  const listEl = $('#sl-opt-decisions');
  const noteEl = $('#sl-opt-note');
  const startBtn = $('#sl-opt-start');
  const cancelBtn = $('#sl-opt-cancel');
  if (!sumEl || !listEl) return;
  const opt = S.status?.optimize || null;
  const runningTask = (Array.isArray(S.tasks) ? S.tasks : [])
    .filter((t) => t.kind === 'photo-optimize' && (t.status === 'running' || t.status === 'queued'))
    .slice(-1)[0] || null;

  if (startBtn) {
    // 模型是否就绪以服务端快照的 `hasModel` 为准（initSession 也用它决定是否拉模型）；
    // 页面内的 `S.model` 只作为兜底——首帧 S.model 可能还没到。
    const modelReady = S.info?.hasModel === true || Boolean(S.model && Array.isArray(S.model.parts) && S.model.parts.length);
    startBtn.hidden = Boolean(runningTask);
    startBtn.disabled = !S.active || !modelReady;
    startBtn.title = !S.active
      ? '会话未连接：优化需要本机会话服务'
      : (!modelReady ? '还没有会话模型：先写入模型再优化' : '');
  }
  if (cancelBtn) cancelBtn.hidden = !runningTask;

  if (!opt) {
    sumEl.textContent = runningTask
      ? `优化任务已提交（${esc(TASK_STATUS_ZH[runningTask.status]?.zh || runningTask.status)}），等待首轮结果…`
      : '尚未运行自动优化。优化会在隔离副本上试算，只有整体评分改善且没有单视角退化的候选才会写回模型。';
    listEl.innerHTML = '';
    if (noteEl) noteEl.hidden = true;
    return;
  }

  const st = OPT_STATUS_ZH[opt.status] || { zh: opt.status || '待确认', tone: 'attn' };
  const used = opt.used || {};
  const budget = opt.budget || {};
  const bestScore = typeof opt.best?.overall === 'number' ? opt.best.overall.toFixed(4) : '—';
  const baseScore = typeof opt.baseline?.overall === 'number' ? opt.baseline.overall.toFixed(4) : '—';
  sumEl.innerHTML = `<span class="sl-tag ${st.tone}">${esc(st.zh)}</span> `
    + `轮次 ${Number(used.rounds ?? 0)}/${Number(budget.maxRounds ?? '—')} · 候选 ${Number(used.candidates ?? 0)} · 正式渲染 ${Number(used.finalRenderCalls ?? 0)} 次 · `
    + `当前最优 ${esc(bestScore)}（起始 ${esc(baseScore)}）`;

  const decisions = Array.isArray(opt.decisions) ? opt.decisions : [];
  listEl.innerHTML = decisions.length
    ? decisions.slice().reverse().map((d) => {
      const v = OPT_DECISION_ZH[d.decision] || { zh: '待确认', tone: 'attn' };
      const before = d.deltas?.perView?.[0]?.before;
      const delta = typeof d.deltas?.overall === 'number' ? `${d.deltas.overall >= 0 ? '+' : ''}${d.deltas.overall.toFixed(4)}` : null;
      // 单视角退化必须点名（整体分上涨也可能掩盖某个视角变差）
      const regressed = (d.deltas?.perView || []).filter((v2) => typeof v2.delta === 'number' && v2.delta < -0.005);
      const sub = [];
      if (delta) sub.push(`总分 ${delta}`);
      if (regressed.length) sub.push(`单视角退化：${regressed.map((r) => `${r.id} ${r.delta.toFixed(4)}`).join('，')}`);
      if (Array.isArray(d.reasons) && d.reasons.length) sub.push(d.reasons.join('；'));
      return `<li class="sl-row" data-opt-decision="${esc(d.candidateId || '')}">
        <span class="sl-main">第 ${Number(d.round ?? 0)} 轮 · ${esc(d.rule || '候选')}</span>
        <span class="sl-right"><span class="sl-tag ${v.tone}">${esc(v.zh)}</span></span>
        <span class="sl-sub">${esc(sub.filter(Boolean).join(' · '))}</span>
      </li>`;
    }).join('')
    : '<li class="sl-empty">本次优化没有产出候选。</li>';

  if (noteEl) {
    noteEl.hidden = false;
    const stop = opt.stopReason ? (OPT_STOP_ZH[opt.stopReason] || opt.stopReason) : null;
    noteEl.textContent = `${stop ? `停止原因：${stop}。` : ''}`
      + '「已收敛」只表示本次预算内没有更多可采纳的改进，不等于逐件还原正确、也不等于可正式交付；'
      + '导出与交付仍看「闭环状态」与「交付性质」。';
  }
}

async function startOptimize(btn) {
  if (btn) btn.disabled = true;
  try {
    const versions = S.info?.versions || {};
    const r = await api('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'photo-optimize',
        ...(versions.modelSha ? { inputVersion: { modelSha: versions.modelSha, photoHash: versions.photosHash } } : {}),
        params: {},
      }),
    });
    const msg = $('#sl-opt-msg');
    if (!r.ok) {
      if (msg) { msg.hidden = false; msg.textContent = `启动失败：${r.text}`; }
      return;
    }
    const task = r.body?.task;
    if (msg) { msg.hidden = false; msg.textContent = `已提交优化任务 ${task?.id || ''}：先执行首轮试算。`; }
    if (task?.id) await runTask(task.id, null);
  } finally {
    if (btn) btn.disabled = false;
    await refreshAll({});
  }
}

async function cancelOptimize(btn) {
  const runningTask = (Array.isArray(S.tasks) ? S.tasks : [])
    .filter((t) => t.kind === 'photo-optimize' && (t.status === 'running' || t.status === 'queued'))
    .slice(-1)[0];
  if (!runningTask) return;
  await cancelTask(runningTask.id, btn);
}

function renderTasks() {
  const list = $('#sl-tasks');
  const sumEl = $('#sl-task-summary');
  if (!list) return;
  const rows = Array.isArray(S.tasks) ? S.tasks : [];
  const sum = S.info.taskSummary || {};
  if (sumEl) {
    sumEl.textContent = rows.length
      ? `共 ${rows.length} 个任务：排队 ${sum.queued ?? 0} · 执行中 ${sum.running ?? 0} · 完成 ${sum.ok ?? 0} · 失败 ${sum.failed ?? 0} · 中断 ${sum.interrupted ?? 0} · 输入已变 ${sum.stale ?? 0}`
      : '还没有任务。任务只登记，执行由本机服务或人工触发。';
  }
  if (!rows.length) {
    list.innerHTML = '<li class="sl-empty">暂无任务</li>';
    return;
  }
  list.innerHTML = rows.slice().reverse().map((t) => {
    const st = TASK_STATUS_ZH[t.status] || { zh: '待确认', tone: 'attn' };
    const kindZh = TASK_KIND_ZH[t.kind] || '任务';
    const sub = [];
    if (t.status === 'queued') sub.push('已登记，尚未执行');
    if (t.status === 'running') sub.push('执行中；结果出来前不会显示为已完成');
    if (t.status === 'interrupted') sub.push('上次运行中断，未重跑也未判定成功；可刷新核对后重新发起');
    if (t.status === 'stale') sub.push('输入版本已变，未执行；请刷新后重新发起');
    if (t.status === 'failed' && t.error) {
      const known = ERROR_ZH[t.error.code];
      sub.push(`失败：${known || t.error.message || t.error.code || '原因未知'}`);
    }
    if (t.status === 'ok') sub.push('已完成执行，但不代表验证达标');
    if (t.inputVersionCurrent === false) sub.push('任务基于旧版本输入');
    const actions = [];
    if (t.status === 'queued') actions.push(`<button class="sl-btn" data-task-run="${esc(t.id)}" type="button">执行</button>`);
    if (t.status === 'queued' || t.status === 'running') actions.push(`<button class="sl-btn" data-task-cancel="${esc(t.id)}" type="button">取消</button>`);
    return `<li class="sl-row" data-task="${esc(t.id)}" title="${esc(t.id)}">
      <span class="sl-main">${esc(kindZh)}</span>
      <span class="sl-right"><span class="sl-tag ${st.tone}">${esc(st.zh)}</span>${actions.join('')}</span>
      <span class="sl-sub">${esc(sub.filter(Boolean).join('；'))}</span>
      <span class="sl-sub">创建 ${esc(fmtTime(t.createdAt) || '—')}${t.endedAt ? ` · 结束 ${esc(fmtTime(t.endedAt))}` : ''}</span>
    </li>`;
  }).join('');
  list.querySelectorAll('[data-task-run]').forEach((b) => b.addEventListener('click', () => runTask(b.dataset.taskRun, b)));
  list.querySelectorAll('[data-task-cancel]').forEach((b) => b.addEventListener('click', () => cancelTask(b.dataset.taskCancel, b)));
}

function renderArtifacts() {
  const list = $('#sl-artifacts');
  const msg = $('#sl-artifact-msg');
  if (!list) return;
  const rows = Array.isArray(S.artifacts) ? S.artifacts : [];
  const current = rows.filter((a) => a.stale !== true);
  const stale = rows.filter((a) => a.stale === true);
  if (msg) {
    msg.textContent = rows.length
      ? `当前版本可用 ${current.length} 个，旧版本 ${stale.length} 个（旧版本产物不能当当前结果下载）。`
      : '还没有产物。导出成功后，本次导出的文件会登记在这里。';
  }
  if (!rows.length) {
    list.innerHTML = '<li class="sl-empty">暂无产物</li>';
    return;
  }
  list.innerHTML = rows.slice().reverse().map((a) => {
    const isStale = a.stale === true;
    const ver = `模型 v${a.modelVersion?.n ?? '—'} · 照片 v${a.photoVersion?.version ?? '—'}`;
    const href = `/api/artifacts/${encodeURIComponent(a.id)}/file`;
    const kindZh = ARTIFACT_KIND_ZH[a.kind] || '产物';
    const file = (a.file || '').split('/').pop();
    return `<li class="sl-row" data-artifact="${esc(a.id)}" title="${esc(a.id)}">
      <span class="sl-main">${esc(kindZh)} · ${esc(file)}</span>
      <span class="sl-right">
        <span class="sl-tag ${isStale ? 'old' : 'ok'}">${isStale ? '旧版本' : '当前版本'}</span>
        ${isStale ? '' : `<a class="sl-link" href="${href}" download>下载</a>`}
        ${isStale ? `<a class="sl-link" href="${href}?allowStale=1" download>下载旧版</a>` : ''}
      </span>
      <span class="sl-sub">${esc(ver)} · ${fmtBytes(a.bytes)} · ${esc(fmtTime(a.createdAt) || '')}${a.taskId ? ` · 任务 ${esc(a.taskId)}` : ''}</span>
      ${isStale ? '<span class="sl-sub">绑定旧版本，已拒绝作为当前结果；确需查看请用「下载旧版」并自行标注。</span>' : ''}
    </li>`;
  }).join('');
}

function renderAll(model) {
  paintBar(model ?? S.model);
  renderLoopPanel();
  renderOptimize();
  partReviewController.render();
  retakeController.render();
  renderPhotos();
  renderPose();
  renderCorrections();
  renderTasks();
  renderArtifacts();
  try { window.dispatchEvent(new CustomEvent('bk:session')); } catch {}
}

// ------------------------------------------------------------------ 数据拉取

// 并发刷新（SSE hello/update/photo/correction + 手动「刷新会话」+ 上传完成）会同时发起同一批
// 请求，而**响应到达顺序不保证**：先发起的旧响应可能后到，把刚写好的新状态回退成旧值。
// 服务端轮询只在「有变化」时才广播，所以回退之后不会再有人纠正它——表现为
// `#sl-refresh-msg` 里的提示（如「当前显示的状态对应旧版模型」「模型文件不是合法 JSON」）
// 被清空后再也不出现，等待只能超时，重试也无用。
// 口径：按「后发起者胜」丢弃过期响应；只在更新的结果已经落地时才丢，不会白丢一次成功。
let snapshotSeq = 0, snapshotApplied = 0;
function applySnapshotBody(body, seq) {
  if (!body || body.ok === false) return false;
  if (seq < snapshotApplied) return false;      // 更新的快照已落地，这份是过期响应
  snapshotApplied = seq;
  S.info = body;
  S.session = body.session || S.session;
  S.version = Number.isFinite(body.version) ? body.version : S.version;
  S.photos = Array.isArray(body.photos) ? body.photos : [];
  S.tasks = Array.isArray(body.tasks) ? body.tasks : [];
  S.artifacts = Array.isArray(body.artifacts) ? body.artifacts : [];
  return true;
}

async function pullSnapshotBody(body) {
  applySnapshotBody(body, ++snapshotSeq);
}

async function pullInfo() {
  const seq = ++snapshotSeq;
  const r = await api('/api/info');
  if (!r.ok) return false;
  return applySnapshotBody(r.body, seq);
}

let statusSeq = 0, statusApplied = 0;
async function pullStatus() {
  const seq = ++statusSeq;
  const r = await api('/api/status');
  if (seq < statusApplied) return;              // 更新的 status 已落地，这份是过期响应
  statusApplied = seq;
  S.status = r.ok ? (r.body || {}) : {};
  if (r.ok) S.status._meta = r.body?._meta || null;
}

let correctionsSeq = 0, correctionsApplied = 0;
async function pullCorrections() {
  const seq = ++correctionsSeq;
  const r = await api('/api/corrections');
  if (!r.ok || seq < correctionsApplied) return; // 更新的纠正列表已落地，这份是过期响应
  correctionsApplied = seq;
  S.corrections = Array.isArray(r.body.corrections) ? r.body.corrections : [];
  if (r.body.summary) S.info.corrections = r.body.summary;
}

/** 软探测服务端已注册的执行器白名单：极简桩服务若未实现 GET /api/tasks，静默跳过不写 lastError。 */
async function pullTasksMeta() {
  try {
    const r = await fetch('/api/tasks', { cache: 'no-store' });
    if (!r.ok) return;
    const body = await r.json().catch(() => null);
    if (body && Array.isArray(body.executors)) S.executors = body.executors;
  } catch { /* ignore */ }
}

let pullModelGen = 0;

async function pullModel(reason) {
  const gen = ++pullModelGen;
  const targetShaAtStart = S.info?.modelVersion?.sha ?? null;
  const versionBeforePull = S.version;
  try {
    const r = await fetch(`/api/model?t=${Date.now()}`, { cache: 'no-store' });
    if (gen !== pullModelGen) return false;
    if (!r.ok) {
      // 404 no-model / 422 model-unparseable 都不得沿用旧模型冒充当前版本，也不得在加载失败时推进版本号。
      // 保留 S.pageModelSha：它记录的是「页面里现在显示的那份模型」，用来在恢复区显示
      // 「页面模型 ≠ 会话当前模型」并提供重新载入（清空会让按钮误以为一致而隐藏）。
      S.version = versionBeforePull;
      if (r.status === 422) {
        S.lastError = { at: new Date().toISOString(), path: '/api/model', ...describeError({ code: 'model-unparseable' }, '模型文件不可解析') };
      } else if (r.status === 404) {
        S.lastError = { at: new Date().toISOString(), path: '/api/model', ...describeError({ code: 'no-model' }, '会话里还没有模型') };
      } else {
        S.lastError = { at: new Date().toISOString(), path: '/api/model', ...describeError({ code: `http-${r.status}` }, '无法获取会话模型') };
      }
      renderAll(null);
      return false;
    }
    const text = await r.text();
    if (gen !== pullModelGen) return false;
    let model;
    try { model = JSON.parse(text); } catch {
      S.version = versionBeforePull;
      S.lastError = { at: new Date().toISOString(), path: '/api/model', ...describeError({ code: 'model-unparseable' }, '模型文件不是合法 JSON') };
      renderAll(null);
      window.brickkit?.toast?.('无法载入会话模型：模型文件不是合法 JSON', true);
      return false;
    }
    const api2 = window.brickkit;
    if (api2?.loadModel) {
      const res = api2.loadModel(model, { keepCamera: true });
      if (res && res.ok === false) {
        console.warn('[session] 模型无法加载：', res.reason);
        S.version = versionBeforePull;
        S.lastError = {
          at: new Date().toISOString(),
          path: '/api/model',
          ...describeError({ code: res.code || 'model-invalid', details: res.reason }, res.reason || '模型校验未通过，无法载入'),
        };
        renderAll(null);
        api2.toast?.(`无法载入会话模型：${res.reason || '结构错误'}`, true);
        return false;
      }
    }
    if (gen !== pullModelGen) return false;
    S.lastError = null;
    S.version = Number.isFinite(S.info?.version) ? S.info.version : S.version;
    S.model = model;
    S.pageModelSha = targetShaAtStart ?? S.info.modelVersion?.sha ?? null;
    renderAll(model);
    if (reason === 'model' && api2?.toast) api2.toast(`已接收新模型 v${S.version}（${model.parts?.length ?? 0} 件）`);
    return true;
  } catch (err) {
    if (gen !== pullModelGen) return false;
    console.warn('[session] 拉取模型失败', err);
    S.version = versionBeforePull;
    S.lastError = { at: new Date().toISOString(), path: '/api/model', ...describeError({ code: 'network-error' }, '拉取会话模型失败') };
    renderAll(null);
    return false;
  }
}

/** 刷新 = 重新拉 info/status/corrections（可选重载模型）。恢复语义：不重试、不重跑，只核对版本。 */
async function refreshAll({ reloadModel = false, reconnect = false } = {}) {
  const wasDown = S.connection === 'down';
  const ok = await pullInfo();
  await Promise.all([pullStatus(), pullCorrections(), pullTasksMeta()]);
  if (ok && (wasDown || reconnect)) {
    if (typeof EventSource === 'function') connectEvents();
    else setConnection('live');
  }
  if (reloadModel && S.info.hasModel) await pullModel('init');
  else if (reloadModel) renderAll(null);
  else renderAll();
  S.lastRefreshAt = new Date().toISOString();
  const msg = $('#sl-refresh-msg');
  // 只有「没有任何恢复提示」时才写「已刷新…」——否则会把「状态对应旧模型 / 页面模型落后 /
  // 连接断开 / 最近请求失败」这类**必须被看见**的提示覆盖掉（审查 B2 的同一类问题）。
  const recovery = composeRecoveryRows({ status: S.status || {}, info: S.info || {}, state: S });
  if (msg && !S.lastError && !reloadModel && !recovery.text) {
    const n = S.info.modelVersion?.n ?? S.version;
    msg.hidden = false;
    msg.textContent = `已刷新：模型 v${n} · 照片 v${S.info.photoVersion ?? 0}（${S.info.photoCount ?? S.photos.length} 张）· ${fmtTime(S.lastRefreshAt)}`;
  }
  return ok;
}

// ------------------------------------------------------------------ 照片上传（全入口、按内容去重）

async function sha256Hex(buf) {
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return null;
}

/**
 * 上传一批照片。去重口径（docs/photo-session-api.md §3.2）：
 * 先按内容 sha256 与快照里已有的照片比对，同内容直接记「已存在相同记录，未重复创建」，
 * 不重复发 POST；服务端自己也会按内容去重（同名不同内容加 -1 后缀），这里是第二道。
 *
 * 多批并发（用户在上一批还没传完时又导入/选择）会**排队**而不是丢弃：
 * 丢弃会让用户以为照片已同步，实际服务端 0 张。
 * @param {File[]} files
 * @param {{ origin?: string }} opts
 */
let uploadQueue = Promise.resolve();
function uploadPhotos(files, opts = {}) {
  const run = () => uploadBatch(files, opts);
  const next = uploadQueue.then(run, run);
  uploadQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function uploadBatch(files, { origin = 'panel' } = {}) {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f.name === 'string');
  if (!list.length) return { uploaded: 0, duplicate: 0, failed: [] };
  S.uploadState = { running: true, done: 0, total: list.length, uploaded: 0, duplicate: 0, failed: [] };
  renderPhotos();
  const known = new Map();
  for (const p of S.photos) if (p && p.sha256 && p.file) known.set(p.sha256, p.file);
  const log = [];

  for (const f of list) {
    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      const sha = await sha256Hex(buf);
      if (sha && known.has(sha)) {
        S.uploadState.duplicate++;
        log.push(`${f.name}：已存在相同记录（${known.get(sha)}），未重复创建`);
        continue;
      }
      const r = await fetch(`/api/photos?name=${encodeURIComponent(f.name)}`, {
        method: 'POST',
        headers: { 'content-type': f.type || 'application/octet-stream' },
        body: buf,
      });
      let j = null; try { j = await r.json(); } catch { j = null; }
      if (!r.ok || !j) {
        const why = describeError(j, `上传失败（HTTP ${r.status}）`);
        S.uploadState.failed.push({ name: f.name, reason: why.text });
        log.push(`${f.name}：${why.text}`);
        continue;
      }
      if (j.duplicate) {
        S.uploadState.duplicate++;
        log.push(`${f.name}：服务端已有相同内容（${j.file}），未重复创建`);
      } else {
        S.uploadState.uploaded++;
        log.push(`${f.name}：已上传（${j.file}）`);
      }
      if (j.sha256) known.set(j.sha256, j.file);
    } catch (err) {
      S.uploadState.failed.push({ name: f.name, reason: String(err.message || err) });
      log.push(`${f.name}：${String(err.message || err)}`);
    } finally {
      S.uploadState.done++;
      renderPhotos();
    }
  }

  S.uploadState.running = false;
  renderPhotos();
  const u = S.uploadState;
  const summary = `照片同步（${origin === 'bar' ? '状态条' : origin === 'import' ? '导入' : '选择器'}）：新上传 ${u.uploaded} 张，已存在 ${u.duplicate} 张，失败 ${u.failed.length} 张`;
  S.lastImportNote = summary;
  const toast = window.brickkit?.toast;
  if (toast) toast(u.failed.length ? `${summary}：${u.failed[0].name} ${u.failed[0].reason}` : summary, u.failed.length > 0);
  renderPhotos();
  // 上传后重拉快照：photoVersion / photoCount 以服务端为准，不从本地推断
  await pullInfo();
  renderAll();
  return { uploaded: u.uploaded, duplicate: u.duplicate, failed: u.failed, log };
}

/** 把查看器里「刚导入、还没有原始 File」的清单条目显式告知用户，不假装已上传。 */
function explainImport(detail) {
  const info = detail || {};
  const files = Array.isArray(info.files) ? info.files : [];
  if (!S.active) return;
  if (info.source === 'manifest' && !files.length) {
    // 清掉上一批的上传统计，否则这条说明会被旧的「本次导入 N 张」盖住
    S.uploadState = { running: false, done: 0, total: 0, uploaded: 0, duplicate: 0, failed: [] };
    S.lastImportNote = '这次导入的是照片清单（内嵌图片，没有原始文件），无法上传到会话。请用「导入照片 / 清单」重新选择原始图片文件。';
    return false;
  }
  return true;
}

// ------------------------------------------------------------------ 任务动作（执行 / 取消）

async function runTaskRequest(id) {
  return api(`/api/tasks/${encodeURIComponent(id)}/run`, { method: 'POST' });
}

async function runTask(id, btn) {
  if (!id) return;
  if (btn) { btn.disabled = true; btn.textContent = '执行中…'; }
  const r = await runTaskRequest(id);
  const toast = window.brickkit?.toast;
  if (!r.ok) {
    if (toast) toast(`未能执行 ${id}：${r.text}`, true);
  } else {
    const t = r.body.task || {};
    if (toast) toast(`任务 ${id}：${(TASK_STATUS_ZH[t.status] || {}).zh || t.status}`);
  }
  await refreshAll();
}

const workflowController = createWorkflowController({
  getState: () => ({
    active: S.active,
    info: S.info,
    status: S.status,
    model: S.model,
    pageModelSha: S.pageModelSha,
    tasks: S.tasks,
    corrections: S.corrections,
    artifacts: S.artifacts,
    connection: S.connection,
    lastError: S.lastError,
    uploadState: S.uploadState,
    executors: S.executors,
  }),
  apiFetch: api,
  runTaskById: runTaskRequest,
  cancelTaskById: async (id) => api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  refreshAll,
  pullModel,
  triggerUpload: () => {
    const photoInput = $('#photo-files') || $('#sb-file');
    photoInput?.click();
  },
  focusCorrections: () => {
    const target = $('#sl-corrections [data-correction-redo]') || $('#sl-corrections') || $('#sl-corr-msg');
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  },
  focusArtifacts: () => {
    const target = $('#sl-artifacts a.sl-link') || $('#sl-artifacts');
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  },
  onRender: () => renderAll(),
  onToast: (msg, isErr) => window.brickkit?.toast?.(msg, Boolean(isErr)),
});

/** 零件复核面板：只读白名单任务 + 候选前后对比，绝不自动应用候选。 */
const partReviewController = createPartReviewController({
  getState: () => ({
    active: S.active,
    session: S.session,
    info: S.info,
    tasks: S.tasks,
    executors: S.executors,
    connection: S.connection,
    pageModelSha: S.pageModelSha,
  }),
  apiFetch: api,
  runTaskById: (id) => api(`/api/tasks/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  refreshAll,
  onToast: (msg, isErr) => window.brickkit?.toast?.(msg, Boolean(isErr)),
  selectPart: (id) => window.brickkit?.selectPart?.(id),
});

/** 补拍登记：复用原 /api/photos，登记与重新复核各起一个白名单任务；不写模型/清单重建。 */
const retakeController = createRetakeController({
  getState: () => ({
    active: S.active,
    session: S.session,
    info: S.info,
    tasks: S.tasks,
    executors: S.executors,
    connection: S.connection,
    pageModelSha: S.pageModelSha,
  }),
  apiFetch: api,
  runTaskById: runTaskRequest,
  refreshAll,
  onToast: (msg, isErr) => window.brickkit?.toast?.(msg, Boolean(isErr)),
  getReviewSnapshot: () => partReviewController.currentSnapshot(),
  suppressReview: (reason) => partReviewController.setExternalInvalid(reason),
  adoptReviewTask: (task) => partReviewController.adoptTask(task),
});

async function cancelTask(id, btn) {
  if (!id) return;
  if (btn) { btn.disabled = true; }
  const r = await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
  const toast = window.brickkit?.toast;
  if (!r.ok) { if (toast) toast(`未能取消 ${id}：${r.text}`, true); }
  else if (toast) toast(`已取消 ${id}`);
  await refreshAll();
}

// ------------------------------------------------------------------ 纠正

/** 点选纠正：选中零件后在信息卡里追加一个最小表单 */
function attachCorrection(p) {
  const card = $('#infocard');
  if (!card || card.hidden) return;
  if ($('#sb-correction')) $('#sb-correction').remove();
  const box = document.createElement('div');
  box.id = 'sb-correction';
  box.className = 'sb-correction';
  box.innerHTML = `<label class="sub" for="sb-correction-text">这件不对？写下你的意见（会落盘给 Harness 下一轮读取）</label>
    <textarea id="sb-correction-text" rows="2" placeholder="例如：这件应该是浅蓝不是粉色 / 这里还应有一根杆"></textarea>
    <div class="sb-correction-row"><span class="sub" id="sb-correction-msg"></span><button class="btn small primary" id="sb-correction-send" type="button">提交纠正</button></div>`;
  card.appendChild(box);
  $('#sb-correction-send').addEventListener('click', async () => {
    const text = $('#sb-correction-text').value.trim();
    if (!text) { $('#sb-correction-msg').textContent = '先写点内容'; return; }
    const body = {
      partId: p.id, part: p.part, color: p.color, at: p.at, comment: text,
      // 版本绑定：以页面看到的模型版本为准，服务端不一致会 409 而不是把意见挂到别的模型上
      ...(S.info.modelVersion?.sha || S.info.photoHash
        ? { expect: { ...(S.info.modelVersion?.sha ? { modelSha: S.info.modelVersion.sha } : {}), ...(S.info.photoHash ? { photoHash: S.info.photoHash } : {}) } }
        : {}),
    };
    try {
      const r = await fetch('/api/corrections', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      let j = null; try { j = await r.json(); } catch { j = null; }
      const msg = $('#sb-correction-msg');
      if (!r.ok || !j?.ok) {
        const why = describeError(j, `提交失败（HTTP ${r.status}）`);
        msg.textContent = `未提交：${why.text}`;
        return;
      }
      if (j.duplicate) {
        msg.textContent = '已存在相同记录，未重复创建';
        window.brickkit?.toast?.('已存在相同记录，未重复创建');
      } else {
        msg.textContent = '已记录，待处理（不会显示为已完成）';
        $('#sb-correction-text').value = '';
        window.brickkit?.toast?.(`已记录对 ${p.id} 的纠正，尚未处理`);
      }
      await refreshAll();
    } catch (err) { $('#sb-correction-msg').textContent = `未提交：${err.message}`; }
  });
  $('#sb-correction-text').focus();
}

// ------------------------------------------------------------------ 启动

export async function initSession() {
  if (typeof location !== 'undefined' && !/^https?:$/i.test(location.protocol)) return false;
  let info;
  try {
    const r = await fetch('/api/info', { cache: 'no-store' });
    if (!r.ok) return false;
    info = await r.json();
    if (!info || !info.ok) return false;
  } catch { return false; }                      // 非会话环境：静默退出
  S.active = true;
  await pullSnapshotBody(info);
  S.version = Number.isFinite(info.version) ? info.version : 0;
  S.photos = Array.isArray(info.photos) ? info.photos : [];
  ensureBar();
  const hint = $('#photo-sync-hint');
  if (hint) hint.hidden = false;
  await Promise.all([pullStatus(), pullCorrections(), pullTasksMeta()]);
  if (info.hasModel) await pullModel('init'); else renderAll(null);
  renderAll();
  wirePanel();
  connectEvents();
  startModelVerify();
  window.addEventListener('bk:photos', (e) => {
    // 所有导入入口（状态条 / 文件选择器 / 画面拖放 / 清单）都在 loadPhotos 顶层记录原始文件；
    // 这里只负责：能上传就上传，不能上传就明确说明原因。
    const detail = e.detail || {};
    if (!explainImport(detail)) { renderAll(); return; }
    if (detail.files?.length) uploadPhotos(detail.files, { origin: 'import' }).catch((err) => console.warn('[session] 照片同步失败', err));
    else renderAll();
  });
  window.addEventListener('bk:select', (e) => {
    S.selected = e.detail || null;
    if (S.selected) attachCorrection(S.selected);
    else $('#sb-correction')?.remove();
  });
  window.addEventListener('bk:model', (e) => renderAll(e.detail));
  return true;
}

function wirePanel() {
  // 「继续处理」：委托在面板上，因为纠正列表是每次 render 重建的。
  // 行为 = 选中该零件（抬起信息卡上的纠正表单）+ 给输入框一个提示前缀，用户改完再提交。
  // 新提交会生成新的 correctionKey；旧 applied 行保留为历史（append-only），不会被改写。
  const panel = $('#session-loop');
  workflowController.wire(panel);
  partReviewController.wire(panel);
  retakeController.wire(panel);
  if (panel && panel.dataset.redoWired !== '1') {
    panel.dataset.redoWired = '1';
    panel.addEventListener('click', async (e) => {
      const btn = e.target?.closest?.('[data-correction-redo]');
      if (!btn) return;
      const partId = btn.getAttribute('data-correction-redo');
      const key = btn.getAttribute('data-correction-key') || '';
      const mode = btn.getAttribute('data-correction-mode') || 'resubmit';
      const prev = Array.isArray(S.corrections) ? S.corrections.find((c) => c.correctionKey === key) : null;
      const m = document.getElementById('sb-correction-msg');

      // 模式 A（「确认仍在当前模型」）：调用受控入口把 stale 结算成 superseded。
      // 这是清除阻断的明确路径；失败时如实报错并建议重新提交，不静默当成功。
      if (mode === 'confirm') {
        btn.disabled = true;
        try {
          const r = await fetch('/api/corrections/confirm', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ correctionKey: key, by: 'page', note: '页面确认该修改仍在当前模型' }),
          });
          let j = null; try { j = await r.json(); } catch { j = null; }
          if (!r.ok || !j?.ok) {
            const why = describeError(j, `确认失败（HTTP ${r.status}）`);
            if (m) m.textContent = `未能确认：${why.text}；可改用「继续处理」重新提交一条纠正。`;
            return;
          }
          await refreshAll();
          // refreshAll 会重渲染整块面板（消息节点被替换），所以确认文案要在刷新之后再写。
          // 注意：`#sl-corr-msg` 是会话面板的纠正汇总，`#sb-correction-msg` 是信息卡表单里的消息。
          // 两者都存在，这里两处都写（用户在哪个区块操作都能看到结果）。
          for (const id of ['sl-corr-msg', 'sb-correction-msg']) {
            const el = document.getElementById(id);
            if (el) el.textContent = '已确认该修改仍在当前模型（记录为 superseded，历史 applied 保留）';
          }
        } catch (err) {
          if (m) m.textContent = `未能确认：${err.message}；可改用「继续处理」重新提交一条纠正。`;
        } finally { btn.disabled = false; }
        return;
      }

      // 模式 B（默认，「继续处理」）：定位到零件并聚焦输入框；重新提交会新增一条纠正，
      // 旧 applied 记录保留为历史（不会因此自动清除阻断）。
      window.brickkit?.selectPart?.(partId);
      const box = document.getElementById('sb-correction-text');
      if (box) {
        if (!box.value) box.value = prev?.comment ? `${prev.comment}（换版后重新处理）` : '';
        box.focus();
      }
      if (m) m.textContent = '已定位到该零件：修改意见后重新提交会新增一条纠正，原「已应用到旧版本」记录保留为历史';
    });
  }
  const refresh = $('#sl-refresh');
  if (refresh) {
    refresh.addEventListener('click', async () => {
      refresh.disabled = true;
      try { await refreshAll(); } finally { refresh.disabled = false; }
    });
  }
  const reload = $('#sl-reload-model');
  if (reload) {
    reload.addEventListener('click', async () => {
      reload.disabled = true;
      try { await pullModel('model'); } finally { reload.disabled = false; }
    });
  }
  // 自动优化（S10）：启动 / 取消。参数不在主界面暴露——默认值与门禁由服务端策略决定。
  const optStart = $('#sl-opt-start');
  if (optStart) optStart.addEventListener('click', () => startOptimize(optStart));
  const optCancel = $('#sl-opt-cancel');
  if (optCancel) optCancel.addEventListener('click', () => cancelOptimize(optCancel));
}

let es = null;
function connectEvents() {
  if (typeof EventSource !== 'function') return;
  try { es?.close(); } catch { /* ignore */ }
  es = new EventSource('/api/events');
  setConnection('connecting');
  es.addEventListener('open', () => setConnection('live'));
  es.addEventListener('hello', async (e) => {
    setConnection('live');
    let data = {}; try { data = JSON.parse(e.data); } catch { /* keep */ }
    await pullSnapshotBody(data);
    await Promise.all([pullStatus(), pullCorrections()]);
    renderAll();
  });
  es.addEventListener('update', async (e) => {
    let data = {}; try { data = JSON.parse(e.data); } catch { /* keep */ }
    const prevVersion = S.version;
    await pullSnapshotBody(data);
    await Promise.all([pullStatus(), pullCorrections()]);
    const snapshotModelSha = typeof data.modelVersion?.sha === 'string' ? data.modelVersion.sha : null;
    const modelChanged = data.reason === 'model'
      || (snapshotModelSha !== null && snapshotModelSha !== S.pageModelSha);
    if (modelChanged) {
      const ok = await pullModel('model');
      if (ok === false) { S.version = prevVersion; renderAll(null); }
    } else renderAll();
  });
  es.addEventListener('correction', async () => { await pullCorrections(); renderAll(); });
  es.addEventListener('photo', async () => { await pullInfo(); renderAll(); });
  es.addEventListener('photo-mask', async () => { await pullInfo(); renderAll(); });
  es.addEventListener('error', () => {
    // EventSource 会自己按 retry 重连；这里只如实提示「可能过期」，不假装自愈
    setConnection('down');
  });
}

/**
 * SSE 兜底复核（低频，只在模型版本对不上时才动手）。
 *
 * 服务端的 `store.snapshot()`（/api/info 与广播快照都走它）内部会先 `refresh()`，把磁盘上的
 * 变化**吃掉**；轮询 tick 随后再 `refresh()` 就看不到变化，于是**再也不会广播 update**。
 * 实测：会话模型被写坏后页面全程收不到任何 update，`S.info` 永远停在旧快照，
 * `#sl-reload-model` 与「模型文件不是合法 JSON」提示永不出现——等待只能超时，重试也无用。
 *
 * 这里用一次低频 `/api/info` 复核补上这个洞：只有当服务端模型 sha 与页面已载入的那份
 * 不一致时才重拉模型；其余情况不写任何状态、不重渲染，行为与原来完全一致。
 */
let verifyTimer = null;
function startModelVerify(intervalMs = 4000) {
  if (verifyTimer || typeof setInterval !== 'function') return;
  verifyTimer = setInterval(async () => {
    if (!S.active || (typeof document !== 'undefined' && document.hidden)) return;
    const shaBefore = S.info?.modelVersion?.sha ?? null;
    if (!(await pullInfo())) return;
    const shaNow = S.info?.modelVersion?.sha ?? null;
    if (!shaNow || shaNow === shaBefore || shaNow === S.pageModelSha) return;
    const prevVersion = S.version;
    const ok = await pullModel('model');
    if (ok === false) { S.version = prevVersion; renderAll(null); }
  }, intervalMs);
}

function setConnection(state) {
  S.connection = state;
  const el = $('#sl-conn');
  if (el) {
    el.textContent = state === 'live' ? '已连接' : state === 'down' ? '连接已断开（内容可能过期）' : '连接中…';
    el.className = 'sub';
  }
  renderRecovery();
}

export const sessionState = S;

/**
 * 测试/自动化钩子：把恢复区文案按「给定 status/info/state」算出来（纯函数，不碰 DOM）。
 * 中文产品文案里不出现实现细节，因此这里只返回拼接后的文本，由调用方断言「有没有提示」。
 */
export function recoveryTextForTest({ status = {}, info = {}, state = {} } = {}) {
  return composeRecoveryRows({ status, info, state }).text;
}
