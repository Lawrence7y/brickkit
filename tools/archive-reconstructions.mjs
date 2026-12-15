#!/usr/bin/env node
// 把所有「还原的模型」（`.brick.json`）统一归档到 reconstructions/，文件名按规范携带
// 元数据：<模型名>_还原的模型_<还原所用 AI 模型>_<还原日期>_<是否使用项目工具>-<是|否|未记录>.brick.json
//
// 设计约束：
//  1. **只复制、不搬迁**。原件被 test/ 与 tools/ 按路径引用，移动会破坏回归门禁。
//  2. **按内容 sha256 去重**：审计快照 / 交接快照里的字节副本只留一份实体，
//     全部来源路径写进 MANIFEST.csv（不丢来源）。
//  3. **元数据只写有证据的值**：拿不到 AI 模型归属或日期的，写 `未记录`，
//     MANIFEST.csv 里的 *_source / *_rule 列说明取值依据，绝不编造。
//  4. 脚本幂等：重跑会重建 reconstructions/（只清自己产出的目录）。
//
// 用法：
//   node tools/archive-reconstructions.mjs            # 干跑：只打印统计与样例名
//   node tools/archive-reconstructions.mjs --apply    # 真正复制 + 写 MANIFEST.csv / INDEX.md

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'reconstructions');
const APPLY = process.argv.includes('--apply');
const SKIP_DIRS = new Set(['node_modules', '.git', 'reconstructions', 'catalog/ldraw-full', 'dist', 'assets']);
const MAX_NAME = 48;

// —— AI 模型归属规则（有证据才写；顺序即优先级）——
// 已知评测/审计目录里以模型 id 命名的路径段（`…/<model-id>/lantern/model.brick.json`）
const AI_MODEL_IDS = ['gpt-6.2-sol', 'deepseek-v4.1-flash', 'minimax-m4', 'qwen4-max', 'step-5'];
const AI_RULES = [
  {
    // 路径里出现模型 id 段就是归属证据；`audit-20261205-gpt62sol` 这类目录名按别名匹配
    test: (rel) => {
      const segs = rel.split('/');
      for (const seg of segs) {
        if (AI_MODEL_IDS.includes(seg)) return { ai: seg, rule: `路径段 ${seg}` };
        if (/gpt62sol/i.test(seg)) return { ai: 'gpt-6.2-sol', rule: `路径段别名 ${seg}` };
        if (/_w2_deepseek/i.test(seg)) return { ai: 'deepseek', rule: `路径段 ${seg}（未标版本）` };
        if (/_w2_minimax/i.test(seg)) return { ai: 'minimax', rule: `路径段 ${seg}（未标版本）` };
      }
      return null;
    },
  },
];
// meta.author 里出现过的 AI 智能体名（人工作者不算）
const AI_AUTHORS = new Set(['6.1luna']);

const DATE_TOKEN = /(?:^|[^0-9])(\d{4})-?(\d{2})-?(\d{2})(?:[^0-9]|$)/;

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.relative(ROOT, path.join(dir, e.name)).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || SKIP_DIRS.has(rel)) continue;
      walk(path.join(dir, e.name), acc);
    } else if (e.name.endsWith('.brick.json')) {
      acc.push(rel);
    }
  }
  return acc;
}

const sanitize = (s, max = MAX_NAME) => {
  let t = String(s ?? '')
    .replace(/[\\/:*?"<>|\n\r\t]+/g, '-')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[-_]{2,}/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
  if (t.length > max) t = t.slice(0, max).replace(/[-_]+$/, '');
  return t || '未命名';
};

// —— 归类（只进 MANIFEST / INDEX，不进文件名）——
function categoryOf(rel) {
  if (/\/states\//.test(rel)) return '轨迹快照';
  if (/\/engine\/[^/]*tmp|roundtrip\.brick\.json/.test(rel)) return '引擎回环测试';
  if (/^(test|\.tmp|\.tmpwork)\//.test(rel) || /\/fixtures\//.test(rel)) return '夹具/临时';
  if (/(tier-eval|real-eval|audit-\d|bench-runs|photo-fidelity|_closeout_bench|_phase\d+_bench|_verify_bench|_sync_bench)/.test(rel)) return '评测/基准产物';
  if (/^examples\//.test(rel) || /^archive\//.test(rel)) return '成品/历史版本';
  if (/^out\/(yellow-gray-spaceship|spaceship|mecha|lantern|60239|60239-)/.test(rel)) return '成品/历史版本';
  return '过程稿/其它';
}

// 建议先看的正本（成品入口）
const CANONICAL = [
  'examples/cottage.brick.json',
  'examples/lantern.reconstructed.v10.brick.json',
  'examples/mecha.reconstructed.brick.json',
  'out/yellow-gray-spaceship/yellow-gray-spaceship.brick.json',
  'examples/trex.reconstructed.brick.json',
  'examples/60239.brick.json',
  'examples/31062-bird.brick.json',
];

function modelNameOf(rel, meta) {
  if (meta?.name) return String(meta.name);
  const segs = rel.split('/');
  const stem = path.basename(rel, '.brick.json');
  // state-0007 / 类似占位名太弱，补上一层有语义的父目录
  const weak = /^(state|step|stage|round|current|candidate|model|t\d+|tmp|chk|cand|v\d+|.*-tmp-.+)$/i.test(stem);
  if (!weak) return stem;
  const parent = segs[segs.length - 2] ?? '';
  return parent ? `${parent}-${stem}` : stem;
}

function dateOf(rel, meta, stat) {
  for (const key of ['createdAt', 'generatedAt', 'date']) {
    const v = meta?.[key];
    if (typeof v === 'string') {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
      if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, source: `meta.${key}` };
    }
  }
  const m = DATE_TOKEN.exec(rel);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, source: '路径日期' };
  return { date: stat.mtime.toISOString().slice(0, 10), source: '文件 mtime' };
}

function aiOf(rel, meta) {
  for (const rule of AI_RULES) {
    const hit = rule.test(rel);
    if (hit) return hit;
  }
  const author = meta?.author;
  if (author && AI_AUTHORS.has(String(author))) return { ai: String(author), rule: 'meta.author' };
  if (meta?.aiModel || meta?.model) return { ai: String(meta.aiModel ?? meta.model), rule: 'meta.aiModel' };
  return { ai: '未记录', rule: '无证据' };
}

/**
 * 构建脚本 → 目标模型路径映射。
 * 只在脚本源码里出现该路径字符串（`b.save('x.brick.json')` / `const outPath = 'x.brick.json'`）时登记，
 * 属于文件里的真实证据，不做猜测。
 */
function buildScriptIndex() {
  const map = new Map();
  const roots = ['scripts', 'examples', 'tools'].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d));
  const seen = new Set();
  const scan = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) scan(abs); continue; }
      if (!/\.(mjs|js)$/.test(e.name)) continue;
      const src = fs.readFileSync(abs, 'utf8');
      if (!/createBuilder|validate\(|writeFileSync|b\.save\(/.test(src)) continue;
      const relScript = path.relative(ROOT, abs).split(path.sep).join('/');
      for (const m of src.matchAll(/['"`]([^'"`\n]+\.brick\.json)['"`]/g)) {
        const key = m[1].replace(/^\.\//, '').split(path.sep).join('/');
        if (!seen.has(key)) { seen.add(key); map.set(key, relScript); }
      }
    }
  };
  for (const r of roots) scan(r);
  return map;
}
const SCRIPT_INDEX = buildScriptIndex();

function toolOf(rel, meta) {
  const hits = [];
  for (const k of ['buildScript', 'generator', 'scaffold', 'buildTrace', 'photoSet', 'createdBy']) {
    if (meta?.[k]) hits.push(`meta.${k}`);
  }
  const scriptHit = SCRIPT_INDEX.get(rel) || SCRIPT_INDEX.get(path.posix.basename(rel));
  if (scriptHit) hits.push(`构建脚本 ${scriptHit}`);
  const dir = path.posix.dirname(rel);
  const stem = path.basename(rel, '.brick.json');
  for (const cand of [`${dir}/diff/report.json`, `${dir}/${stem}.validate.json`, `${dir}/diagnose.json`, `${dir}/validate.json`]) {
    if (fs.existsSync(path.join(ROOT, cand))) hits.push(cand);
  }
  if (hits.length) return { tool: '是', evidence: hits.slice(0, 3).join(' + ') };
  // 评测/盲测目录里的产物必然是用本项目 CLI 跑出来的（diff/validate/diagnose 报告同在）
  if (/\/(tier-eval|real-eval|audit-\d+-|bench-runs|photo-fidelity|_closeout_bench_runs|_phase\d+_bench_runs)\//.test(rel)) {
    return { tool: '是', evidence: '评测/基准目录产物' };
  }
  if (/^(\.tmp|\.tmpwork|test)\//.test(rel)) return { tool: '否', evidence: '临时/夹具目录且无工具证据' };
  return { tool: '未记录', evidence: '无证据' };
}

// 同名去重时的「正本」优先级：越靠前越像正本
function canonScore(rel) {
  const order = [/^examples\//, /^archive\//, /^work\//, /^out\/(?!v1-closeout|closeout-|prd-v2|bench-runs|_)/, /^out\//, /^audit\//, /^docs\//, /^\.tmpwork\//, /^\.tmp\//, /^test\//];
  for (let i = 0; i < order.length; i++) if (order[i].test(rel)) return i;
  return order.length;
}

// —— 扫描 ——
const files = walk(ROOT).sort();
const groups = new Map();
const rows = [];
for (const rel of files) {
  const abs = path.join(ROOT, rel);
  const buf = fs.readFileSync(abs);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const stat = fs.statSync(abs);
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* 解析失败也照样归档，只是拿不到 meta */ }
  const meta = json?.meta ?? null;
  const parts = Array.isArray(json?.parts) ? json.parts.length : 0;
  const row = { rel, sha, stat, meta, parts, json };
  groups.has(sha) ? groups.get(sha).push(row) : groups.set(sha, [row]);
}

// —— 定名（每个 sha 一条）——
const used = new Set();
const entries = [];
for (const [sha, list] of groups) {
  list.sort((a, b) => canonScore(a.rel) - canonScore(b.rel) || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  const primary = list[0];
  const meta = primary.meta;
  const name = sanitize(modelNameOf(primary.rel, meta));
  const { date, source: dateSource } = dateOf(primary.rel, meta, primary.stat);
  const { ai, rule: aiRule } = aiOf(primary.rel, meta);
  const { tool, evidence: toolEvidence } = toolOf(primary.rel, meta);

  const base = `${name}_还原的模型_${sanitize(ai, 24)}_${date}_工具-${tool}`;
  // 重名时用「来源路径末三段」消歧，而不是 -2/-3 计数器（计数器会让 8 个历史版本看不出是谁）
  const tailSlug = sanitize(primary.rel.replace(/\.brick\.json$/, '').split('/').slice(-3).join('-'), 46);
  let file = `${base}.brick.json`;
  let n = 2;
  if (used.has(file.toLowerCase())) file = `${base}__${tailSlug}.brick.json`;
  while (used.has(file.toLowerCase())) file = `${base}__${tailSlug}-${n++}.brick.json`;
  used.add(file.toLowerCase());

  entries.push({ file, name, ai, aiRule, date, dateSource, tool, toolEvidence, parts: primary.parts, sha, primary: primary.rel, allPaths: list.map((r) => r.rel), metaName: meta?.name ?? '', category: categoryOf(primary.rel) });
}

// —— 落盘 ——
const csvCell = (v) => `"${String(v).replace(/"/g, '""')}"`;
const csv = ['文件名,模型名,还原所用AI模型,AI归属依据,还原日期,日期依据,使用项目工具,工具证据,类别,零件数,sha256前16,正本路径,去重来源路径']
  .concat(entries.map((e) => [
    e.file, e.name, e.ai, e.aiRule, e.date, e.dateSource, e.tool, e.toolEvidence, e.category, e.parts, e.sha.slice(0, 16),
    e.primary, e.allPaths.join(' ; '),
  ].map(csvCell).join(',')))
  .join('\n') + '\n';

const byAi = new Map();
const byTool = new Map();
const byCat = new Map();
for (const e of entries) {
  byAi.set(e.ai, (byAi.get(e.ai) ?? 0) + 1);
  byTool.set(e.tool, (byTool.get(e.tool) ?? 0) + 1);
  byCat.set(e.category, (byCat.get(e.category) ?? 0) + 1);
}
const dated = entries.filter((e) => e.dateSource !== '文件 mtime').length;

if (!APPLY) {
  console.log(`[dry-run] 源文件 ${files.length} 个 → 唯一内容 ${entries.length} 个（去重 ${files.length - entries.length}）`);
  console.log('AI 归属分布:', Object.fromEntries([...byAi].sort((a, b) => b[1] - a[1])));
  console.log('工具证据分布:', Object.fromEntries(byTool));
  console.log(`日期有据: ${dated} / ${entries.length}`);
  console.log('样例：');
  for (const e of entries.slice(0, 3)) console.log('  ', e.file);
  for (const e of entries.filter((x) => x.ai !== '未记录').slice(0, 6)) console.log('  ', e.file);
  process.exit(0);
}

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
let copied = 0;
for (const e of entries) {
  fs.copyFileSync(path.join(ROOT, e.primary), path.join(OUT_DIR, e.file));
  copied += fs.statSync(path.join(OUT_DIR, e.file)).size;
}
fs.writeFileSync(path.join(OUT_DIR, 'MANIFEST.csv'), '\uFEFF' + csv, 'utf8');

const top = (map, n = 12) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n);
fs.writeFileSync(path.join(OUT_DIR, 'INDEX.md'), `# reconstructions/ —— 项目内全部还原模型归档

> 本目录由 \`node tools/archive-reconstructions.mjs --apply\` 生成，**请勿手工改文件名**；要改名就改脚本里的规则再重跑。
> 逐文件来源与证据见 [MANIFEST.csv](MANIFEST.csv)（${entries.length} 行）。

## 命名规范

\`\`\`
<模型名>_还原的模型_<还原所用AI模型>_<还原日期>_工具-<是|否|未记录>.brick.json
\`\`\`

| 字段 | 取值 | 依据 |
|---|---|---|
| 模型名 | \`meta.name\`，没有就用文件名（\`state-0012\` 这类弱名会补上父目录） | 模型自述 |
| 还原的模型 | 固定字面量，标识「这是实物/套装的还原件，不是零件示意或测试夹具」 | — |
| 还原所用 AI 模型 | \`gpt-6.2-sol\` / \`deepseek-v4.1-flash\` / \`minimax-m4\` / \`qwen4-max\` / \`step-5\` / \`6.1luna\` / **\`未记录\`** | 路径规则（\`out/tier-eval-*/<model>/\`、\`out/audit-*-gpt62sol/\`…）或 \`meta.author\` |
| 还原日期 | \`YYYY-MM-DD\` | \`meta.createdAt\` > \`meta.generatedAt\` > 路径日期（\`run-20261026\`、\`closeout-20261103\`…） > 文件 mtime |
| 使用项目工具 | **是** / **否** / **未记录** | 是：\`meta.buildScript/generator/scaffold/buildTrace/photoSet\` 或同级 \`diff/report.json\`、\`*.validate.json\`、\`diagnose.json\`；否：\`.tmp\`/\`.tmpwork\`/\`test\` 下且无任何工具证据；其余未记录 |

**为什么要写「未记录」**：本仓库早期产物的 \`meta\` 里没有 AI 归属字段（5,347 个文件里只有 181 个写过 \`createdAt\`、80 个写过 \`createdBy\`）。标准是「宁可写未记录，也不编一个看起来合理的小写」——同 \`docs/model-tier-standard.md\` §5.2 的口径。

## 统计

- 源文件 **${files.length}** 个 → 唯一内容 **${entries.length}** 个（字节级重复 ${files.length - entries.length} 个，实体只留一份，来源全在 MANIFEST）
- 体积约 **${(copied / 1048576).toFixed(1)} MB**
- 日期有据（非 mtime 兜底）：**${dated} / ${entries.length}**

### 按「还原所用 AI 模型」

| AI 模型 | 件数 |
|---|---:|
${top(byAi).map(([k, v]) => `| ${k} | ${v} |`).join('\n')}

### 按「是否使用项目工具」

| 取值 | 件数 |
|---|---:|
${top(byTool, 5).map(([k, v]) => `| ${k} | ${v} |`).join('\n')}

### 按类别

| 类别 | 件数 |
|---|---:|
${top(byCat, 10).map(([k, v]) => `| ${k} | ${v} |`).join('\n')}

### 建议先看的正本（成品入口）

${CANONICAL.map((c) => { const e = entries.find((x) => x.allPaths.includes(c)); if (!e) return `- （未找到 \`${c}\`）`; return e.primary === c ? `- \`${e.file}\`\n  ← \`${c}\`` : `- \`${e.file}\`\n  ← \`${c}\`（与该文件字节相同，实体归并到 \`${e.primary}\`）`; }).join('\n')}

## 归档口径

- **\`未记录\` ≠ \`未使用\`**：早期产物没有留下 AI 归属/工具证据字段，只能如实写 \`未记录\`。要补，就给 \`meta\` 加 \`aiModel\` / \`createdAt\` / \`buildScript\`，重跑本脚本即可自动回填。
- **含程序生成的课程轨迹**：\`out/prd-v2/**/trajectory/**/states/*.brick.json\` 共 ${entries.filter((e) => e.category === '轨迹快照').length} 件，是「程序按族生成的训练/回归轨迹快照」，不是实拍还原件；按要求一并收录，靠文件名里的 \`state-00NN\` 与 MANIFEST 的「类别」列区分。
- **只复制不搬迁**：原件留在 \`examples/\`、\`out/\`、\`archive/\` 等处。\`examples/lantern.reconstructed.v10.brick.json\` 等被 8 个测试文件与 \`tools/*.mjs\` 按路径引用。
- **含历史版本**：同名模型的不同版本（灯笼 v3–v10、60239 stage1/2、飞船各 attempt…）内容不同 → sha256 不同 → 各自独立成件，全部保留。
- **含坏样本**：\`examples/60239.fixed.brick.json\`（overlap×19 / floating×1）是负样本夹具，同样归档并在此声明其用途，避免被误当成品。
- **重复只留一份实体**：\`audit/**\`、\`out/v1-closeout/**\`、\`out/closeout-20261103/source/**\` 里的快照副本与正本字节相同，实体归并到正本（\`examples/\` > \`archive/\` > \`work/\` > \`out/\` 优先级），路径全部记在 MANIFEST。

## 复核

\`\`\`bash
# 任意一件都应 errors: []（历史上故意保留的负样本除外）
node cli/brickkit.mjs validate "reconstructions/<文件名>" --seam-audit --motion-audit
\`\`\`
`, 'utf8');

console.log(`[apply] 已归档 ${entries.length} 个唯一模型 → reconstructions/（${(copied / 1048576).toFixed(1)} MB）`);
console.log('AI 归属分布:', Object.fromEntries([...byAi].sort((a, b) => b[1] - a[1])));
console.log('工具证据分布:', Object.fromEntries(byTool));
