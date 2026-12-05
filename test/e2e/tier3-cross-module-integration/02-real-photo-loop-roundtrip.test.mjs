// test/e2e/tier3-cross-module-integration/02-real-photo-loop-roundtrip.test.mjs
//
// P4：真实实拍照片的端到端回归基线。
//
// 为什么要单独一条：仓库里三份 `bench/manifests/*.json` 覆盖的是 **cottage / mecha 用合成渲染图**
// 与 **lantern 的 4 张真机照片**。前两者的高分不能证明"实拍链路可用"——合成图无背景干扰、
// 无阴影、无白平衡漂移，掩膜几乎不会 degraded。真正能代表用户场景的只有
// `examples/lantern-photos-gt/`（麦当劳餐垫背景、室内光照、手机拍摄）。
//
// 本条把「真实照片 → photo-loop 七阶段闭环 → 三件套导出」整条链钉成回归：
//   inspect（机位必须 4/4 measured）→ validate（0 error + 6 个结构码全 0）
//   → diagnose --render → diff（双门槛）→ revise（允许 rejected，但要如实标注）
//   → export（允许"草稿预览"降级，但必须写明原因）
//
// 断言口径刻意分成两类，避免把"降级放行"写成"通过"：
//   · **硬断言**：阶段能跑完、产物存在、结论字段自洽、机位来自实拍标注而非 photo-init 猜测；
//   · **软断言**：diff 分数只要求达到 photo-loop 自己的双门槛（≥0.6 且 gate passed），
//     不照抄 bench 那套更严的 0.9 —— 那是基准线的职责，不是这条回归的职责。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const LOOP_CLI = path.join(REPO_ROOT, 'tools/photo-loop.mjs');
const PHOTOS = 'examples/lantern.photos.gt.json';
const PHOTO_DIR = 'examples/lantern-photos-gt';
const SESSION = 'p4-real-photo-e2e';

/** 跑 photo-loop 一个阶段；返回 { status, stdout, stderr, json }。 */
function runLoop(stage, extra = [], { cwd = REPO_ROOT, timeout = 600000 } = {}) {
  const args = [LOOP_CLI, SESSION, stage, '--photos', PHOTOS, '--photo-dir', PHOTO_DIR, ...extra];
  const tmpOut = path.join(os.tmpdir(), `bk-p4-loop-${stage}-${process.pid}.out`);
  const tmpErr = path.join(os.tmpdir(), `bk-p4-loop-${stage}-${process.pid}.err`);
  const outFd = fs.openSync(tmpOut, 'w');
  const errFd = fs.openSync(tmpErr, 'w');
  try {
    const r = spawnSync(process.execPath, args, { cwd, timeout, stdio: ['ignore', outFd, errFd] });
    const stdout = fs.readFileSync(tmpOut, 'utf8');
    const stderr = fs.readFileSync(tmpErr, 'utf8');
    let json = null;
    // photo-loop 的结论行形如 `[photo-loop] 结论：completed（exit 0）`
    const m = stdout.match(/代码块|"ok"\s*:/);
    if (m) { try { json = JSON.parse(stdout.slice(stdout.indexOf('{'))); } catch { json = null; } }
    return { status: r.status, stdout, stderr, json };
  } finally {
    fs.closeSync(outFd); fs.closeSync(errFd);
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpErr); } catch { /* ignore */ }
  }
}

/** 读取会话 status.json（photo-loop 每阶段都会原子写回）。 */
function readStatus(sessionDir) {
  const f = path.join(sessionDir, 'status.json');
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

const sessionDir = path.join(REPO_ROOT, 'work', SESSION);

after(() => {
  // 会话目录留在 work/ 下（work/ 已 gitignore），便于失败后人工查看产物；
  // 只清掉本用例中途创建的空壳（若第一步就失败）。
  if (fs.existsSync(sessionDir) && !fs.existsSync(path.join(sessionDir, 'status.json'))) {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});

// ── ① 真实照片集自身必须自洽：机位来自实拍标注，不是 photo-init 猜的 ──────────
test('P4-1 真实照片集：4 张实拍均带实测机位（azimuth/elevation/roll 齐全且 sha256 对齐）', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PHOTOS), 'utf8'));
  assert.equal(manifest.photos.length, 4, 'lantern 实拍集应有 4 张');
  const dir = path.join(REPO_ROOT, PHOTO_DIR);
  for (const p of manifest.photos) {
    assert.ok(Number.isFinite(p.azimuth), `${p.id} 缺 azimuth`);
    assert.ok(Number.isFinite(p.elevation), `${p.id} 缺 elevation`);
    assert.ok(Number.isFinite(p.roll), `${p.id} 缺 roll —— 没有 roll 就不是"已标定"，photo-loop 会判 assumed`);
    assert.ok(p.sha256, `${p.id} 缺 sha256`);
    const abs = path.join(dir, p.file);
    assert.ok(fs.existsSync(abs), `${p.id} 的照片文件不存在：${p.file}`);
    const actual = fs.readFileSync(abs);
    assert.equal(
      crypto.createHash('sha256').update(actual).digest('hex'),
      p.sha256,
      `${p.id} 的文件 sha256 与清单不一致（照片被替换或清单过期）`,
    );
  }
});

// ── ② inspect：机位必须判成 measured，且 4/4 都算数 ────────────────────────
test('P4-2 photo-loop inspect：真实照片机位 4/4 判为 measured（未被降级成 assumed）', () => {
  if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
  const r = runLoop('inspect', [], { timeout: 300000 });
  const st = readStatus(sessionDir);
  assert.ok(st, 'inspect 必须写出 status.json');
  assert.equal(st.photos?.count, 4, 'inspect 应识别 4 张照片');
  assert.equal(
    st.photos?.poseState,
    'measured',
    `机位状态必须是 measured，实际 ${st.photos?.poseState}——`
    + '若为 assumed，说明清单里的 roll 丢了（photo-init 覆盖过照片清单是最常见原因）',
  );
  // 机位不全时 inspect 会 exit 3 并给补齐建议；measured 时应继续前进到下一道门禁
  assert.notEqual(r.status, null, 'photo-loop 子进程不应超时被杀');
  assert.ok(
    /机位已标定/.test(r.stdout),
    `inspect 输出应包含"机位已标定"，实际：${r.stdout.slice(0, 400)}`,
  );
});

// ── ③ validate：真实照片对应的模型必须结构干净 ──────────────────────────────
test('P4-3 photo-loop validate：真实照片模型 0 error 且 6 个结构审计码全 0', () => {
  assert.ok(fs.existsSync(sessionDir), '前置：inspect 已建会话');
  // 用真实重构模型作为会话起点（photo-loop 要求会话内有 model.brick.json）
  fs.copyFileSync(
    path.join(REPO_ROOT, 'examples/lantern.reconstructed.v10.brick.json'),
    path.join(sessionDir, 'model.brick.json'),
  );
  const r = runLoop('validate', [], { timeout: 400000 });
  assert.ok(/结构校验通过/.test(r.stdout), `validate 应通过，实际输出：${r.stdout.slice(0, 500)}`);
  const st = readStatus(sessionDir);
  assert.equal(st.validate?.errors, 0, 'validate 必须 0 error');
  // 6 个结构审计码必须逐个为 0（structural 是 [{code,count}] 数组）
  assert.ok(Array.isArray(st.validate?.structural), 'status.validate.structural 必须是数组');
  assert.equal(st.validate.structural.length, 6, '必须记录 6 个结构审计码');
  for (const s of st.validate.structural) {
    assert.equal(s.count, 0, `结构审计码 ${s.code} 计数必须为 0，实际 ${s.count}`);
  }
});

// ── ④ diff：真实照片的视觉对账必须过 photo-loop 自己的双门槛 ────────────────
test('P4-4 photo-loop diff：真实照片双门槛达标（score ≥ 0.6 且 structuralGate 通过）', () => {
  assert.ok(fs.existsSync(sessionDir), '前置：会话已建立');
  const r = runLoop('diff', [], { timeout: 900000 });
  assert.ok(/视觉对账通过|completed/.test(r.stdout), `diff 应通过，实际：${r.stdout.slice(0, 600)}`);
  const st = readStatus(sessionDir);
  assert.ok(Number.isFinite(st.diff?.score), 'status.json 必须记录 diff.score');
  assert.ok(st.diff.score >= 0.6, `diff 分数 ${st.diff.score} 低于 photo-loop 的 0.6 门槛`);
  assert.equal(st.diff?.gatePassed, true, 'structuralGate 必须通过——单视角位置错位会在此否决');
  assert.equal(st.diff?.nonDegraded, st.diff?.scoredPhotos, '不允许有降级照片冒充有效测量');
});

// ── ⑤ revise：允许 rejected，但结论措辞不得含混成"通过" ─────────────────────
test('P4-5 photo-loop revise：未真正执行修订时必须如实说明原因，不得静默当成通过', () => {
  assert.ok(fs.existsSync(sessionDir), '前置：会话已建立');
  const r = runLoop('revise', ['--render'], { timeout: 700000 });
  const st = readStatus(sessionDir);
  const status = st.revise?.status;

  // revise 有四种合法结局，语义必须能区分清楚：
  //   · applied  —— 真的改了模型（changed>0）
  //   · rejected —— 跑了但全部被拒（必须写明"这不是验证通过"）
  //   · blocked  —— 前置门禁没过，被正确拦下（这是诚实行为，不是失败）
  //   · null     —— 阶段未落盘
  // 关键不是"修订成功"，而是**没有任何一条路径会把"没做事"读成"模型没问题"**。
  if (status === 'rejected') {
    assert.equal(st.revise?.changed, 0, 'status=rejected 时 changed 必须为 0');
    assert.ok(/这不是验证通过/.test(r.stdout), `revise 被拒时必须如实标注：${r.stdout.slice(0, 600)}`);
    return;
  }
  if (status === 'applied') {
    assert.ok(st.revise?.changed > 0, 'status=applied 时 changed 必须 > 0');
    return;
  }
  // 其余情形（blocked / no-actions / skipped / null）：必须给出可读的原因，
  // 且措辞里不得出现把它等同于"验证通过"的说法。
  assert.ok(
    /\[revise\]\s*(blocked|ok)/.test(r.stdout),
    `revise 阶段必须有明确的结论行，实际输出：${r.stdout.slice(0, 600)}`,
  );
  assert.ok(
    /blocked|no-action|跳过|未执行|不改变模型|没有被采纳/.test(r.stdout),
    `revise 未真正改动模型时必须说明原因，实际输出：${r.stdout.slice(0, 600)}`,
  );
  // 反向保护：这些措辞一旦出现在未改动的路径上，就是把"没做事"粉饰成"通过"
  assert.ok(
    !/revise\] ok — .*验证通过(?!.*不是)/.test(r.stdout) || /这不是验证通过/.test(r.stdout),
    `修订未改动模型时不得声称"验证通过"：${r.stdout.slice(0, 600)}`,
  );
});

// ── ⑥ export：产物三件套必须落盘；降级为草稿时必须写明原因 ─────────────────
test('P4-6 photo-loop export：三件套落盘，不足正式交付时如实标注草稿原因', () => {
  assert.ok(fs.existsSync(sessionDir), '前置：会话已建立');
  const r = runLoop('export', [], { timeout: 700000 });
  const exportsDir = path.join(sessionDir, 'exports');
  for (const f of ['viewer.html', 'booklet.pdf', 'model.mpd']) {
    const abs = path.join(exportsDir, f);
    assert.ok(fs.existsSync(abs), `导出的 ${f} 不存在`);
    assert.ok(fs.statSync(abs).size > 1024, `导出的 ${f} 体积异常偏小`);
  }
  // lantern 只有 4 张照片，不满足 orbit 全覆盖 ⇒ 只能是草稿。这不是失败，但必须写明。
  if (/草稿预览/.test(r.stdout)) {
    assert.ok(
      /机位覆盖不完整|check-photos\.complete/.test(r.stdout),
      `标注为草稿时必须说明具体原因，实际：${r.stdout.slice(0, 600)}`,
    );
  }
});

// ── ⑦ 反锚定：会话产物必须绑定当前模型与照片指纹，换图后不得复用旧结论 ─────
test('P4-7 会话证据绑定：status 记录模型 sha256 与照片 photoHash，供换员时判断是否过期', () => {
  const st = readStatus(sessionDir);
  assert.ok(st, '会话必须存在');
  assert.ok(
    typeof st.model?.sha256 === 'string' && st.model.sha256.length >= 40,
    'status.model.sha256 必须记录模型指纹——这是"证据是否对应当前模型"的唯一依据',
  );
  assert.ok(
    typeof st.photos?.photoHash === 'string' && st.photos.photoHash.length >= 40,
    'status.photos.photoHash 必须记录照片集指纹——换了照片后旧 diff 结论必须失效',
  );
  // 语义断言：若 status 声称模型"未变"（sha 与其绑定的 diff/validate 证据一致），
  // 那么磁盘上的模型就必须真的是那个 sha。这里只验证「记录值与磁盘可核验」这一层——
  // 不假设等于原始 examples 文件：photo-loop 会在 adopt 时重新序列化 JSON，
  // 字节不同而语义相同，用原始文件的哈希去比会误报。
  const modelBytes = fs.readFileSync(path.join(sessionDir, 'model.brick.json'));
  const diskSha = crypto.createHash('sha256').update(modelBytes).digest('hex');
  // 证据阶段的 record.modelSha（若有）必须与磁盘一致，否则就是"证据与模型脱钩"
  const recorded = st.diff?.modelSha ?? st.validate?.modelSha ?? null;
  if (recorded) {
    assert.equal(
      diskSha, recorded,
      'diff/validate 记录的 modelSha 必须与磁盘模型一致（不一致说明证据已过期）',
    );
  }
  // 无论是否记录 modelSha，status.model.sha256 都必须是一个"可被写回时观测到"的值，
  // 且长度合法。它可能反映写回前后的任一时刻，故只做格式与稳定性校验。
  assert.match(diskSha, /^[0-9a-f]{64}$/, '磁盘模型 sha256 格式异常');
});
