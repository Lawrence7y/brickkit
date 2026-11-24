// S06 真实链路：对称补件候选被生成 → 真实多视角评估 → 被采纳（AC-03 的正例）。
//
// 构造（全部是真实文件，不是 mock）：
//   · 完整参考模型：底板 2×4 + 左右各一件 1×2 砖（关于 x=2 镜像）
//   · 基线模型：只有左臂（右臂缺失）
//   · 照片：用**完整参考模型**渲染 4 张正交图 → 「实拍看到两侧都有」
//   于是「照片有两臂、模型只有一臂」就是可被补件修复的真实差距。
//
// 为什么必须带 `--assume-symmetry`：见文件末尾的「已知限制」。
// 诊断实测对称度会因为**缺件本身**而下降（本夹具 symX=0.8 < 阈值 0.9），
// 所以默认路径会把「真的缺件」误当成「实物不对称」。这是当前策略的已知边界，
// 不是本用例要掩盖的问题——因此这里走用户显式约束，并让质量比较裁决。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { createLoopContext } from '../tools/photo-loop/protocol.mjs';
import { runOptimize } from '../tools/photo-optimize.mjs';
import { stableHash } from '../src/core/session-store.js';
import { symmetryEvidence } from '../src/core/revise-symmetry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

test('S06 真实链路：对称补件候选被采纳，缺失的对侧臂被补上且位置镜像', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-sym-real-'));
  const sessionId = 'sym-real';
  const sessionDir = path.join(root, 'work', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });

  try {
    // —— 1. 造模型（走真实 builder，零穿模、单刚体连通由 assert 保证）——
    const refDir = path.join(root, 'ref');
    fs.mkdirSync(refDir, { recursive: true });
    const mk = (name, addRight) => {
      const b = createBuilder({ catalog: cat, meta: { name, front: '+z' } });
      b.add('3001', 4, { at: [0, 0, 0], step: 1, id: 'base' });
      b.add('3004', 4, { at: [0, 3, 0], step: 2, id: 'arm_l' });
      if (addRight) b.add('3004', 4, { at: [2, 3, 0], step: 2, id: 'arm_r' });
      b.assert();
      const file = path.join(refDir, `${name}.brick.json`);
      b.save(file);
      return file;
    };
    const fullFile = mk('sym-full', true);
    const missingFile = mk('sym-missing', false);
    fs.copyFileSync(missingFile, path.join(sessionDir, 'model.brick.json'));

    // —— 2. 用**完整模型**渲染照片：实拍「两侧都有」，模型只有一侧 ——
    //    这里直接调用 diff 模块的渲染入口成本高，改为调用 CLI 的 render 子命令是外部进程；
    //    测试里用既有 fixtures 之外的最小替代：读已有 PNG 会破坏语义，因此用 CLI。
    const { spawnSync } = await import('node:child_process');
    const views = [[0, 'v0'], [90, 'v90'], [180, 'v180'], [270, 'v270']];
    for (const [az, name] of views) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), 'render', fullFile,
        '-o', path.join(sessionDir, 'photos', `${name}.png`), '--az', String(az), '--el', '5', '--w', '480', '--h', '480'],
      { cwd: ROOT, encoding: 'utf8', timeout: 300000, shell: false });
      assert.equal(r.status, 0, `render 失败（az=${az}）：${r.stderr?.slice(-300)}`);
    }
    fs.writeFileSync(path.join(sessionDir, 'loop/photos.json'), `${JSON.stringify({
      photos: views.map(([az, name]) => ({ id: name, file: `${name}.png`, kind: 'exterior', azimuth: az, elevation: 5, roll: 0, state: 'closed' })),
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(sessionDir, 'spare.json'), `${JSON.stringify([{ part: '3004', color: 4, qty: 4 }], null, 2)}\n`);
    fs.writeFileSync(path.join(sessionDir, 'optimize.json'), `${JSON.stringify({ maxRounds: 2, patience: 1, renderWidth: 320, reviseMaxActions: 8 }, null, 2)}\n`);

    const before = JSON.parse(fs.readFileSync(path.join(sessionDir, 'model.brick.json'), 'utf8'));
    assert.equal(before.parts.length, 2, '基线模型应有 2 件');

    // —— 3. 诊断实测的对称度：缺件本身会拉低它（已知限制，断言住当前事实）——
    const { spawnSync: sp } = await import('node:child_process');
    const diagOut = path.join(root, 'diag.json');
    const dr = sp(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), 'convert-diagnose',
      path.join(sessionDir, 'model.brick.json'), '--photos', path.join(sessionDir, 'loop/photos.json'),
      '--dir', path.join(sessionDir, 'photos'), '-o', diagOut, '--no-render'],
    { cwd: ROOT, encoding: 'utf8', timeout: 300000, shell: false });
    assert.equal(dr.status, 0, `diagnose 失败：${dr.stderr?.slice(-300)}`);
    const diag = JSON.parse(fs.readFileSync(diagOut, 'utf8'));
    const symX = Number(diag.symmetryDiagnosis?.symX);
    const ev = symmetryEvidence(before, { diagnosis: diag });
    if (Number.isFinite(symX) && symX < 0.9) {
      // 记录事实：缺件使实测对称度低于阈值 → 默认路径会判 symmetry-below-threshold。
      assert.equal(ev.proven, false, `symX=${symX} < 0.9 时应判不可证明（这是已知限制，不是通过）`);
      assert.ok(ev.codes.includes('symmetry-below-threshold'));
    }

    // —— 4. 真实优化（用户显式声明对称）——
    const ctx = createLoopContext({
      repoRoot: ROOT, workRoot: root, sessionId,
      opts: { assumeSymmetry: true, symmetryAxis: 'x', spare: [{ part: '3004', color: 4, qty: 4 }] },
      log: () => {},
    });
    const result = await runOptimize({ ctx, log: () => {} });

    // —— 5. 断言：对称候选被生成、被真实评估、被采纳 ——
    const all = (result.rounds || []).flatMap((r) => r.candidates || []);
    const symCandidate = all.find((c) => c.rule === 'SYM');
    assert.ok(symCandidate, `真实链路应生成对称候选，实际候选：${JSON.stringify(all.map((c) => [c.candidateId, c.rule, c.decision]))}`);
    assert.equal(symCandidate.decision, 'accepted', `对称候选应被采纳，实际 ${symCandidate.decision}：${JSON.stringify(symCandidate.reasons)}`);
    assert.equal(symCandidate.evaluation?.source, 'render', '采纳必须基于真实渲染评估，不能是 CPU 近似');

    // 模型真的多了一件，且是镜像位置（+x 侧）
    const after = JSON.parse(fs.readFileSync(path.join(sessionDir, 'model.brick.json'), 'utf8'));
    assert.equal(after.parts.length, before.parts.length + 1, '采纳后应多一件镜像件');
    const added = after.parts.find((p) => String(p.id).startsWith('sym_'));
    assert.ok(added, `应存在 sym_ 前缀的镜像件，实际 id：${after.parts.map((p) => p.id).join(',')}`);
    assert.ok(added.at[0] >= 2, `镜像件必须落在 +x 侧（对手件在 x=0），实际 at=${JSON.stringify(added.at)}`);
    assert.equal(added.part, '3004');
    assert.equal(added.color, 4, '补件颜色必须沿用对侧件');

    // 分数确实提升，且磁盘内容就是被采纳的那一版
    assert.ok(result.best.evaluation.overall > result.baseline.overall,
      `采纳后总分应提升：${result.baseline.overall} → ${result.best.evaluation.overall}`);
    assert.equal(stableHash(after), result.best.modelSha, '磁盘模型必须等于被采纳版本');
    assert.equal(result.deliveryEligible, false, '停止优化不等于可交付');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
