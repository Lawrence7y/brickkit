#!/usr/bin/env node
/**
 * 通用实拍前景分割 CLI（`auto-foreground`）——**可选增强**，默认不接管任何既有链路。
 *
 * 它把 `src/core/photos/auto-foreground.js` 跑成一个可复现、可审计、不覆盖源文件的命令行：
 *
 *   node tools/auto-foreground.mjs examples/mecha.reference.photos.json \
 *     --dir <照片目录> --out-dir out/af-masks --out-manifest out/af.photos.json
 *
 * ## 四条硬纪律（与 mask-gen.js / external-photo-mask.js 对称）
 *   1) **产物一律 `reviewed: false`**。本工具绝不替人签字；要看这份掩膜能不能进正式验收，
 *      必须人工核对后手动改 `reviewed`。任何"自动置 true"的实现都是本功能的红线违规。
 *   2) **不覆盖源**：源 `.photos.json` 与源照片目录都只读。输出清单一律写到 `--out-manifest`
 *      （默认 `--out-dir/photos.json`），并且拒绝与源清单/源照片目录同一路径。
 *   3) **双 SHA256 绑定 + 落盘自检**由库完成（掩膜字节 sha256 / 照片字节 photoSha256，
 *      写盘后立刻 `loadExternalPhotoMask` 回读比对，不一致就删文件报失败）。
 *   4) **不猜**：每张图都输出 `degraded` / `undecidable` / `crop` / `reasons`。
 *      无法判定的照片不会被静默跳过，也不会被"美化"成好看的结果。
 *
 * ## 输出
 *   · `<out-dir>/<photoId>.mask.png`      纯黑白二值掩膜（白 = 前景）
 *   · `<out-dir>/<photoId>.overlay.png`   审阅叠加图（前景绿 / 背景红），`--no-overlay` 可关
 *   · `--out-manifest`                    新清单（源清单 + 每张图的 foregroundMask patch）
 *   · `--report <path>`                   机器可读报告（逐图数字证据 + 汇总）
 *
 * ## 退出码
 *   0 = 全部成功；1 = 有照片失败（详见 report.failed）；2 = 参数/路径门禁拒绝。
 *
 * 复现（本机、离线、串行、像素上限封顶）：
 *   node tools/auto-foreground.mjs out/astra-ab/ab.photos.json --dir out/astra-ab/photos \
 *     --out-dir out/orca-general/t5/cli-masks --out-manifest out/orca-general/t5/cli.photos.json \
 *     --report out/orca-general/t5/cli-report.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  generateAutoForegroundMasks, AUTO_FOREGROUND_SCHEMA, AUTO_FOREGROUND_METHOD,
  AUTO_FOREGROUND_METHOD_P29, AUTO_FOREGROUND_DEFAULTS,
  AUTO_FOREGROUND_POLICIES, AUTO_FOREGROUND_POLICY_V1, AUTO_FOREGROUND_POLICY_P29,
  AUTO_FOREGROUND_SUBJECT_AUTO,
} from '../src/core/photos/auto-foreground.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 报告 schema：字段变更时递增，并同步 docs/auto-foreground.md。 */
export const AUTO_FOREGROUND_CLI_REPORT_SCHEMA = 'auto-foreground-cli-report/1';

const args = process.argv.slice(2);
const flag = (name, dflt = null) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = args[i + 1];
  return v == null || v.startsWith('--') ? true : v;
};
const has = (name) => args.includes(`--${name}`);
const listFlag = (name) => {
  const v = flag(name, null);
  if (v == null || v === true) return null;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
};
const numFlag = (name, dflt) => {
  const v = flag(name, null);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

function usage(msg) {
  if (msg) process.stderr.write(`\n[auto-foreground] ${msg}\n`);
  process.stderr.write(`
用法：
  node tools/auto-foreground.mjs <photos.json> --dir <照片目录> --out-dir <掩膜目录> [选项]

必填：
  <photos.json>          源照片清单（只读，绝不会被改写）
  --dir <目录>           源照片所在目录（只读）

输出：
  --out-dir <目录>       掩膜输出目录（必需；不得等于 --dir）
  --out-manifest <文件>  新清单路径，默认 <out-dir>/photos.json；不得等于源清单
  --report <文件>        机器可读报告 JSON（可选）
  --no-overlay           不写审阅叠加图

范围：
  --photo-ids a,b,c      只处理这些 id
  --kinds exterior,top   只处理这些 kind（给了 --photo-ids 时不再按 kind 过滤）

调参（全部与具体图无关，只影响这个通用算法的精度/内存）：
  --height <px>          工作高度，默认 ${AUTO_FOREGROUND_DEFAULTS.height}
  --max-pixels <n>       像素上限（内存封顶），默认 ${AUTO_FOREGROUND_DEFAULTS.maxPixels}

策略（默认 v1 = 原有算法，行为与产物逐字节不变）：
  --policy <v1|p29>      p29：软证据前景模型 + 证据强度分诊 + 细脊救援（白底浅色件/阴影/
                         细翼/透景孔洞），产物 method 带“+p29”后缀，仍是 reviewed:false。
  --auto-subject         显式开启“自动主体定位”：用候选框（proposeSubject / permissive 大碎片并集）
                         + 可靠性评分自动选框，并给非 base 候选启用颜色闸门（仅 p29 生效）。
                         结果写进新清单的 photos[].subject / subjectAuto，并附完整候选评分。

其他：
  --force                目标掩膜已绑定另一张照片时允许覆盖
  --reestimate-gate <k>  可选（仅 p29 生效）：迭代重估门控倍率，屏障 < k × priorCut 的
                         「背景→前景」重估翻转撤销（防背景泄漏）；默认 0 = 关闭（既有行为不变）
  --json                 把逐图汇总以单行 JSON 打到 stdout（便于脚本消费）
  --quiet                只打汇总行
  -h, --help             本帮助

说明：产物掩膜一律 reviewed:false —— 本工具不替人签字；要进正式验收必须人工核对后手动置 true。
`);
  process.exit(2);
}

const VALUE_FLAGS = new Set([
  'dir', 'out-dir', 'out-manifest', 'report', 'photos', 'photo-ids', 'kinds', 'height', 'max-pixels', 'policy',
  'reestimate-gate',
]);
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--')) {
    if (VALUE_FLAGS.has(a.slice(2))) i++;   // 跳过该 flag 的值
    continue;
  }
  positional.push(a);
}
if (has('help') || has('h')) usage();

const manifestArg = positional[0] || flag('photos', null);
if (!manifestArg || manifestArg === true) usage('缺少源照片清单 <photos.json>');
const dirArg = flag('dir', null);
if (!dirArg || dirArg === true) usage('缺少 --dir <照片目录>');
const outDirArg = flag('out-dir', null);
if (!outDirArg || outDirArg === true) usage('缺少 --out-dir <掩膜输出目录>');

const manifestPath = path.resolve(manifestArg);
const dir = path.resolve(dirArg);
const outDir = path.resolve(outDirArg);
const outManifestPath = flag('out-manifest', null) === null || flag('out-manifest', true) === true
  ? path.join(outDir, 'photos.json')
  : path.resolve(flag('out-manifest'));
const reportPath = flag('report', null) === null || flag('report', true) === true
  ? null : path.resolve(flag('report'));

const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
/** 路径是否相同（大小写不敏感比较，Windows 下也成立） */
const samePath = (a, b) => realOr(a).toLowerCase() === realOr(b).toLowerCase();

// ---- 输入门禁：只读源，绝不写回 ----
if (!fs.existsSync(manifestPath)) usage(`源清单不存在：${manifestPath}`);
if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) usage(`照片目录不存在：${dir}`);
if (samePath(outManifestPath, manifestPath)) usage('拒绝执行：--out-manifest 指向源清单，本工具不覆盖源');
if (samePath(outDir, dir)) usage('拒绝执行：--out-dir 与源照片目录相同，掩膜会写进源目录');
if (reportPath && samePath(reportPath, manifestPath)) usage('拒绝执行：--report 指向源清单');
if (reportPath && samePath(reportPath, outManifestPath)) usage('拒绝执行：--report 与 --out-manifest 是同一文件');

let photosSet;
try {
  photosSet = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
  usage(`源清单不是合法 JSON：${e.message}`);
}
if (!photosSet || !Array.isArray(photosSet.photos)) usage('源清单缺少 photos 数组');

const photoIds = listFlag('photo-ids');
const kinds = listFlag('kinds');
const height = numFlag('height', AUTO_FOREGROUND_DEFAULTS.height);
const maxPixels = numFlag('max-pixels', AUTO_FOREGROUND_DEFAULTS.maxPixels);
const force = has('force');
const autoSubject = has('auto-subject');
const policyArg = flag('policy', AUTO_FOREGROUND_POLICY_V1);
if (policyArg === true || !AUTO_FOREGROUND_POLICIES.includes(String(policyArg))) {
  usage(`--policy 只能是 ${AUTO_FOREGROUND_POLICIES.join(' / ')}，实际：${policyArg === true ? '(缺值)' : policyArg}`);
}
const policy = String(policyArg);
const reestimateGateVal = (() => {
  // --reestimate-gate 严格解析：缺值（结尾或紧接着另一个 --flag）、空白、非十进制数字、
  // 负数、非有限值一律在分割/写盘之前拒绝（退出 2）；合法 0、0.5 与不传（=0）行为不变。
  const raw = flag('reestimate-gate', null);
  if (raw == null) return 0;
  if (raw === true) usage('--reestimate-gate 缺少取值（必须是非负有限十进制数，例如 0 或 0.5）');
  const s = typeof raw === 'string' ? raw : '';
  if (s === '' || s !== s.trim() || !/^\d+(?:\.\d+)?$/.test(s)) {
    usage(`--reestimate-gate 取值非法（必须是非负有限十进制数，例如 0 或 0.5）：${JSON.stringify(raw)}`);
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) usage(`--reestimate-gate 必须是非负有限数：${JSON.stringify(raw)}`);
  return n;
})();
const writeOverlay = !has('no-overlay');
const quiet = has('quiet');
const asJson = has('json');

const t0 = Date.now();
// 若目标清单已存在（上一次的产物），把它里面的 foregroundMask 绑定当作“旧绑定”交给库：
// 这样换过照片却沿用旧掩膜时，库的 `af-photo-changed` 门禁才会真正生效（否则源清单里没有绑定，
// 每次都会被当成第一次生成而默默覆盖）。未变更的照片仍会重新生成并重新绑定。
let baseSet = photosSet;
let reusedBindings = 0;
if (fs.existsSync(outManifestPath)) {
  try {
    const prev = JSON.parse(fs.readFileSync(outManifestPath, 'utf8'));
    if (prev && Array.isArray(prev.photos)) {
      const byId = new Map();
      for (const q of prev.photos) {
        if (q && typeof q.id === 'string' && q.foregroundMask && typeof q.foregroundMask === 'object') byId.set(q.id, q.foregroundMask);
      }
      if (byId.size) {
        reusedBindings = byId.size;
        baseSet = {
          ...photosSet,
          photos: photosSet.photos.map((p) => (p && byId.has(p.id) ? { ...p, foregroundMask: byId.get(p.id) } : p)),
        };
        if (!quiet) {
          process.stdout.write(`检测到上次产物清单：沿用 ${byId.size} 份旧掩膜绑定做换图校验（源清单仍然只读）\n`);
        }
      }
    }
  } catch (e) {
    process.stderr.write(`[auto-foreground] 上次产物清单不可用（${e.message}），本次按首次生成处理\n`);
  }
}
let res;
try {
  res = await generateAutoForegroundMasks(baseSet, {
    dir, outDir, photoIds, kinds, height, maxPixels, writeOverlay, force, policy, autoSubject,
    ...(reestimateGateVal > 0 ? { p29: { reestimateGate: reestimateGateVal } } : {}),
  });
} catch (e) {
  process.stderr.write(`\n[auto-foreground] 生成失败：${e.message}\n`);
  process.exit(1);
}
const elapsedMs = Date.now() - t0;

// ---- 写新清单（源清单对象未被修改：库返回的是深拷贝后的 photos 数组） ----
fs.mkdirSync(path.dirname(outManifestPath), { recursive: true });
fs.writeFileSync(outManifestPath, `${JSON.stringify(res.updatedPhotosSet, null, 2)}\n`);

const failures = res.failed.map((f) => ({ id: f.id, code: f.error, msg: f.msg }));
const summary = {
  schema: AUTO_FOREGROUND_CLI_REPORT_SCHEMA,
  method: policy === AUTO_FOREGROUND_POLICY_P29 ? AUTO_FOREGROUND_METHOD_P29 : AUTO_FOREGROUND_METHOD,
  policy,
  algorithmSchema: AUTO_FOREGROUND_SCHEMA,
  sourceManifest: manifestPath,
  photoDir: dir,
  outDir,
  outManifest: outManifestPath,
  params: { height, maxPixels, photoIds, kinds, force, writeOverlay, policy, autoSubject, reestimateGate: reestimateGateVal },
  reusedBindings,
  counts: {
    total: Array.isArray(res.updatedPhotosSet.photos) ? res.updatedPhotosSet.photos.length : 0,
    generated: res.generated.length,
    failed: failures.length,
    skipped: res.warnings.filter((w) => w.code === 'af-skipped').length,
    degraded: res.generated.filter((g) => g.degraded).length,
    undecidable: res.generated.filter((g) => g.undecidable).length,
    cropSuspect: res.generated.filter((g) => g.crop && g.crop.suspect).length,
    reviewedTrue: 0,     // 本工具恒为 0：绝不自动签字
  },
  elapsedMs,
  photos: res.generated.map((g) => ({
    id: g.id,
    file: g.file,
    maskFile: g.maskFile,
    overlayFile: g.overlayFile,
    width: g.width,
    height: g.height,
    sha256: g.sha256,
    photoSha256: g.photoSha256,
    reviewed: false,
    degraded: g.degraded,
    undecidable: g.undecidable,
    crop: g.crop,
    confidence: g.confidence,
    reasons: g.reasons,
    policy: g.policy,
    subjectStrategy: g.subjectSelection ? AUTO_FOREGROUND_SUBJECT_AUTO : null,
    ...(g.subjectSelection ? { subjectSelection: g.subjectSelection } : {}),
    stats: g.stats,
    selfCheck: g.selfCheck,
  })),
  failed: failures,
  warnings: res.warnings.map((w) => ({ code: w.code, photo: w.photo, msg: w.msg })),
};

if (reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(summary, null, 2)}\n`);
}

if (asJson) {
  process.stdout.write(`${JSON.stringify(summary)}\n`);
} else {
  if (!quiet) {
    for (const p of res.generated) {
      const flags = [
        p.degraded ? 'degraded' : null,
        p.undecidable ? 'undecidable' : null,
        p.crop && p.crop.suspect ? `crop:${(p.crop.sides || []).join('/') || '?'}` : null,
        `fg:${(p.stats.foregroundRatio * 100).toFixed(1)}%`,
        `holes:${p.stats.holes}`,
        `conf:${p.confidence}`,
        p.reasons.length ? `reasons:${p.reasons.join(',')}` : null,
      ].filter(Boolean).join(' ');
      const msNote = p.stats.elapsedMs != null ? ` ${p.stats.elapsedMs}ms` : '';
      process.stdout.write(`  ${String(p.id).padEnd(16)} ${p.width}x${p.height}${msNote} ${flags}\n`);
    }
    for (const f of failures) process.stdout.write(`  FAIL ${f.id}: ${f.code} — ${f.msg}\n`);
  }
  process.stdout.write(
    `auto-foreground（policy=${policy}${autoSubject ? ', auto-subject' : ''}）：生成 ${res.generated.length} / 失败 ${failures.length} / `
    + `降级 ${summary.counts.degraded} / 无法判定 ${summary.counts.undecidable} / `
    + `裁切可疑 ${summary.counts.cropSuspect} —— ${elapsedMs} ms，全部 reviewed:false\n`,
  );
  process.stdout.write(`清单 → ${path.relative(ROOT, outManifestPath) || outManifestPath}\n`);
  process.stdout.write(`掩膜 → ${path.relative(ROOT, outDir) || outDir}\n`);
}

process.exit(failures.length ? 1 : 0);
