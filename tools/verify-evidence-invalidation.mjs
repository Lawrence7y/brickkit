// 真实会话上的证据失效验收（AC-01）：改模型/照片/机位/库存/策略后，
// 旧快照必须判为失效，并给出机器可读的 code。
//
// 这不是纯函数单测的重复：这里用**真实会话文件**（真照片字节、真清单、真模型）
// 构造快照，再真实地修改磁盘内容，看 invalidateEvidence 是否逐项拦住。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildOptimizationSnapshot, invalidateEvidence } from '../src/core/optimize/snapshot.js';
import { stableHash } from '../src/core/session-store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const ok = (m) => console.log(`ok   ${m}`);
const bad = (m) => { console.log(`FAIL ${m}`); fails += 1; };

const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

function evidenceOf(snapshot) {
  return {
    modelSha: snapshot.modelSha,
    photoSetHash: snapshot.photoSetHash,
    manifestDigest: snapshot.manifestDigest,
    maskDigests: snapshot.maskDigests.map((m) => ({ id: m.id, file: m.file, sha256: m.sha256 })),
    poseDigest: snapshot.poseDigest,
    scaleDigest: snapshot.scaleDigest,
    inventoryDigest: snapshot.inventoryDigest,
    catalogDigest: snapshot.catalogDigest,
    policyDigest: snapshot.policyDigest,
    algorithmDigest: snapshot.algorithmDigest,
  };
}

function mkSession() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-evidence-'));
  const photosDir = path.join(dir, 'photos');
  fs.mkdirSync(photosDir, { recursive: true });
  for (const f of ['flat_0.png', 'flat_180.png']) {
    fs.copyFileSync(path.join(ROOT, 'bench/fixtures/cottage-photos', f), path.join(photosDir, f));
  }
  const manifest = {
    photos: [
      { id: 'flat_0', file: 'flat_0.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed' },
      { id: 'flat_180', file: 'flat_180.png', kind: 'exterior', azimuth: 180, elevation: 0, roll: 0, state: 'closed' },
    ],
  };
  fs.writeFileSync(path.join(dir, 'photos.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'model.brick.json'), `${JSON.stringify(read(path.join(ROOT, 'examples/cottage.brick.json')), null, 2)}\n`);
  return { dir, photosDir, manifestFile: path.join(dir, 'photos.json'), modelFile: path.join(dir, 'model.brick.json') };
}

const session = mkSession();
const model = read(session.modelFile);
const manifest = read(session.manifestFile);
const policy = { minScoreGain: 0.003, perViewRegressionTolerance: 0.005, maxRounds: 5 };
const algorithm = { renderWidth: 320, mode: 'joint', spare: ['3004|14|24'] };

const snap = () => buildOptimizationSnapshot({
  model: read(session.modelFile),
  photos: read(session.manifestFile),
  photosDir: session.photosDir,
  policy,
  algorithm,
  objective: 'appearance',
  inventory: [{ partId: '3004', color: 14 }],
  catalog: { partsSha: 'catalog-sha', colorsSha: 'colors-sha' },
});

const base = snap();

/** 每个用例都从干净基线重建，避免上一步的改动污染下一步（否则得到假阳性）。 */
function resetSession() {
  fs.writeFileSync(session.modelFile, `${JSON.stringify(model, null, 2)}\n`);
  fs.writeFileSync(session.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const f of ['flat_0.png', 'flat_180.png']) {
    fs.copyFileSync(path.join(ROOT, 'bench/fixtures/cottage-photos', f), path.join(session.photosDir, f));
  }
}

resetSession();
{
  const r = invalidateEvidence(base, evidenceOf(base));
  if (!r.valid) bad(`同内容应判有效，实际 codes=${r.codes.join(',')}`);
  else ok('同内容 → 证据有效');
}

const cases = [
  ['模型改一件', () => {
    const m = read(session.modelFile);
    m.parts[0] = { ...m.parts[0], color: 15 };
    fs.writeFileSync(session.modelFile, `${JSON.stringify(m, null, 2)}\n`);
  }, 'model-mismatch'],
  ['照片字节被改', () => {
    fs.writeFileSync(path.join(session.photosDir, 'flat_0.png'), Buffer.concat([
      fs.readFileSync(path.join(session.photosDir, 'flat_0.png')), Buffer.from('x'),
    ]));
  }, 'photo-set-mismatch'],
  ['机位 roll 被改', () => {
    const m = read(session.manifestFile);
    m.photos[0].roll = 7;
    fs.writeFileSync(session.manifestFile, `${JSON.stringify(m, null, 2)}\n`);
  }, 'manifest-mismatch'],
  ['清单顺序被重排（不应失效）', () => {
    const m = read(session.manifestFile);
    m.photos = m.photos.slice().reverse();
    fs.writeFileSync(session.manifestFile, `${JSON.stringify(m, null, 2)}\n`);
  }, null],
];

for (const [label, mutate, expectedCode] of cases) {
  resetSession();
  mutate();
  const now = snap();
  // 用**旧快照的证据**去校验新快照，模拟「拿旧报告判新输入」
  const r = invalidateEvidence(now, evidenceOf(base));
  if (expectedCode === null) {
    if (!r.valid) bad(`${label} 不应让证据失效，实际 codes=${r.codes.join(',')}`);
    else ok(`${label} → 证据仍有效（顺序无关）`);
  } else if (r.codes.includes(expectedCode)) {
    ok(`${label} → ${expectedCode}`);
  } else {
    bad(`${label} 期望 ${expectedCode}，实际 codes=${r.codes.join(',') || '(无)'}`);
  }
}
resetSession();

// 库存 / 目录 / 策略变化（不需要改磁盘，直接构造）
{
  const inv = buildOptimizationSnapshot({
    model: read(session.modelFile), photos: read(session.manifestFile), photosDir: session.photosDir,
    policy, algorithm, objective: 'appearance',
    inventory: [{ partId: '3004', color: 14 }, { partId: '3004', color: 14 }],
    catalog: { partsSha: 'catalog-sha', colorsSha: 'colors-sha' },
  });
  const r = invalidateEvidence(inv, evidenceOf(base));
  if (r.codes.includes('inventory-mismatch')) ok('库存数量变化 → inventory-mismatch');
  else bad(`库存变化未检出：${r.codes.join(',')}`);

  const pol = buildOptimizationSnapshot({
    model: read(session.modelFile), photos: read(session.manifestFile), photosDir: session.photosDir,
    policy: { ...policy, minScoreGain: 0.01 }, algorithm, objective: 'appearance',
    inventory: [{ partId: '3004', color: 14 }],
    catalog: { partsSha: 'catalog-sha', colorsSha: 'colors-sha' },
  });
  const rp = invalidateEvidence(pol, evidenceOf(base));
  if (rp.codes.includes('policy-mismatch')) ok('采纳阈值变化 → policy-mismatch');
  else bad(`策略变化未检出：${rp.codes.join(',')}`);

  const cat = buildOptimizationSnapshot({
    model: read(session.modelFile), photos: read(session.manifestFile), photosDir: session.photosDir,
    policy, algorithm, objective: 'appearance',
    inventory: [{ partId: '3004', color: 14 }],
    catalog: { partsSha: 'catalog-sha-2', colorsSha: 'colors-sha' },
  });
  const rc = invalidateEvidence(cat, evidenceOf(base));
  if (rc.codes.includes('catalog-mismatch')) ok('目录变化 → catalog-mismatch');
  else bad(`目录变化未检出：${rc.codes.join(',')}`);
}

// 证据未绑定模型（历史报告）→ 不能静默通过
{
  const r = invalidateEvidence(base, { ...evidenceOf(base), modelSha: null });
  if (r.codes.includes('model-mismatch')) ok('证据未绑定模型 → model-mismatch（不静默通过）');
  else bad(`未绑定模型未被拦：${r.codes.join(',')}`);
}

fs.rmSync(session.dir, { recursive: true, force: true });
console.log(fails ? `EVIDENCE CHECKS FAILED (${fails})` : 'EVIDENCE CHECKS PASSED');
process.exitCode = fails ? 1 : 0;
