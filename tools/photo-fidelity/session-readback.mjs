/**
 * 会话采用后的读回验收（问题 3 / 第五节）。
 *
 * 依次记录四步：候选生成 → 正式采用 → 消费者读取 → 评分，
 * 并对「正式模型」与「评分输入」计算**结构摘要**（件号/颜色/位置/朝向/安装关系），
 * 报告路径、摘要、件数与会话状态。任何一步不一致都必须如实报错，不得四舍五入成"一致"。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const sessionRoot = process.argv[2] || path.join(ROOT, 'out/photo-fidelity/round2/session/root');
const sessionId = process.argv[3] || 'r2-ship';
const work = path.join(sessionRoot, 'work', sessionId);

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * 结构摘要：只取「决定模型身份」的字段（件号/颜色/位置/朝向/安装关系/步骤/机关），
 * 按稳定顺序序列化后取哈希。**与文件字节摘要不同**：格式空白、键顺序不影响它。
 */
function structuralDigest(model) {
  if (!model || !Array.isArray(model.parts)) return null;
  const parts = model.parts.map((p) => ({
    id: p.id ?? null,
    part: p.part ?? null,
    color: p.color ?? null,
    at: Array.isArray(p.at) ? p.at.map((v) => +Number(v).toFixed(4)) : null,
    rot: p.rot ?? 0,
    up: p.up ?? null,
    snot: p.snot ?? null,
    on: p.on ?? null,
    stud: p.stud ?? null,
    receptor: p.receptor ?? null,
    step: p.step ?? null,
    module: p.module ?? null,
    status: p.status ?? null,
  })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const steps = Array.isArray(model.steps)
    ? model.steps.map((s) => ({ n: s.n ?? null, title: s.title ?? null, parts: Array.isArray(s.parts) ? s.parts.slice().sort() : null }))
    : null;
  const mech = Array.isArray(model.mechanisms) ? model.mechanisms : null;
  const payload = JSON.stringify({
    format: model.format ?? null,
    version: model.version ?? null,
    meta: { name: model.meta?.name ?? null, front: model.meta?.front ?? null },
    parts, steps, mech,
  });
  return {
    sha256: sha256(payload),
    partCount: parts.length,
    distinctPartNos: new Set(parts.map((p) => p.part)).size,
    distinctColors: new Set(parts.map((p) => p.color)).size,
    stepCount: steps ? steps.length : 0,
    mechanismCount: mech ? mech.length : 0,
    canonicalBytes: payload.length,
  };
}

const report = { sessionRoot, sessionId, steps: {} };

// ---- 1) 候选：loop/scaffold.brick.json ----
const candidateFile = path.join(work, 'loop', 'scaffold.brick.json');
const candidate = readJson(candidateFile);
report.steps.candidate = {
  path: path.relative(ROOT, candidateFile).replace(/\\/g, '/'),
  exists: fs.existsSync(candidateFile),
  fileSha256: fs.existsSync(candidateFile) ? sha256(fs.readFileSync(candidateFile)) : null,
  structural: structuralDigest(candidate),
};

// ---- 2) 正式采用：<session>/model.brick.json ----
const formalFile = path.join(work, 'model.brick.json');
const formal = readJson(formalFile);
report.steps.formal = {
  path: path.relative(ROOT, formalFile).replace(/\\/g, '/'),
  exists: fs.existsSync(formalFile),
  fileSha256: fs.existsSync(formalFile) ? sha256(fs.readFileSync(formalFile)) : null,
  structural: structuralDigest(formal),
};

// ---- 3) 消费者读取：各阶段实际使用的模型路径（run.json 里记录的命令行 + bindings） ----
const runsDir = path.join(work, 'runs');
const stageOf = {};
if (fs.existsSync(runsDir)) {
  for (const d of fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const r = readJson(path.join(runsDir, d.name, 'run.json'));
    if (!r) continue;
    const args = [];
    const cmdLogDir = path.join(runsDir, d.name);
    for (const f of fs.readdirSync(cmdLogDir).filter((x) => /^cmd-\d+.*\.log$/.test(x)).sort()) {
      const txt = fs.readFileSync(path.join(cmdLogDir, f), 'utf8');
      const m = txt.match(/# args: (.*)/);
      if (m) { try { args.push({ log: f, args: JSON.parse(m[1]) }); } catch { /* ignore */ } }
    }
    const modelArgs = args.flatMap((a) => a.args.filter((x) => typeof x === 'string' && /model[^/\\]*\.brick\.json$/.test(x)));
    stageOf[r.stage] = {
      runId: r.runId, status: r.status,
      bindings: { modelSha: r.bindings?.modelSha ?? null, photoHash: r.bindings?.photoHash ?? null, manifestDigest: r.bindings?.manifestDigest ?? null },
      modelPathsInCommands: [...new Set(modelArgs)].map((p) => path.relative(ROOT, p).replace(/\\/g, '/')),
      commands: args.map((a) => ({ log: a.log, argv: a.args.slice(1, 4).join(' ') })),
    };
  }
}
report.steps.consumers = stageOf;

// ---- 4) 评分：diff 报告里记录的模型摘要 ----
const diffRun = Object.values(stageOf).find((s) => s.runId && String(s.runId).startsWith('diff-'));
let diffReport = null;
if (diffRun) {
  const dir = path.join(runsDir, diffRun.runId);
  const summary = readJson(path.join(dir, 'diff.summary.json'));
  const full = readJson(path.join(dir, 'report.json')) || readJson(path.join(dir, 'diff', 'report.json'));
  diffReport = {
    runId: diffRun.runId,
    summaryPath: path.relative(ROOT, path.join(dir, 'diff.summary.json')).replace(/\\/g, '/'),
    evaluation: summary?.evaluation ?? null,
    provenanceModel: full?.provenance?.model ?? null,
  };
}
report.steps.scoring = diffReport;

// ---- 结论：逐项比对，不一致必须显式列出 ----
const formalStruct = report.steps.formal.structural;
const candStruct = report.steps.candidate.structural;
const modelShas = Object.entries(stageOf)
  .filter(([, v]) => v.bindings?.modelSha)
  .map(([k, v]) => ({ stage: k, modelSha: v.bindings.modelSha }));
const uniqueShas = [...new Set(modelShas.map((m) => m.modelSha))];

report.consistency = {
  formalEqualsCandidateStructurally: !!(formalStruct && candStruct && formalStruct.sha256 === candStruct.sha256),
  formalStructuralSha: formalStruct?.sha256 ?? null,
  candidateStructuralSha: candStruct?.sha256 ?? null,
  stageModelShas: modelShas,
  allStagesShareSameModelSha: uniqueShas.length === 1,
  uniqueModelShaCount: uniqueShas.length,
  diffReportModelSummary: diffReport?.provenanceModel?.summary ?? null,
  diffReportModelHash: diffReport?.provenanceModel?.hash ?? null,
  note: 'modelSha 是 stableHash(模型 JSON)（与 session-store 同口径）；structuralSha 是本脚本对「件号/颜色/位置/朝向/安装关系」序列化后的哈希。两者口径不同，但都必须各自一致。',
};

const outFile = path.join(ROOT, 'out/photo-fidelity/round2/session-readback.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
