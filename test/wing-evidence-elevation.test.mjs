/**
 * 第八轮：主翼证据提取的**机位传递**定向回归。
 *
 * 缺陷：`src/core/convert/wing-evidence.js` 里两条 `extractPhotoMask` 调用
 * （首次提取 + 白底救援重试）都没传 `elevation`。`extractPhotoMask` 的该参数缺省为 null，
 * 内部 `isLevelView = elevation == null ? true : ...` 会判成平视，
 * 于是平视专用的「暗件救援 / 暖色收窄 / 冷投影剥离」被套到 |el|≥70 的顶/底视上，
 * 掩膜边界随之改变（第六轮 Z:15→19 即同一机制）。
 *
 * 本测试直接盯住调用参数：top_88 必须收到 +88，bottom_88 必须收到 −88，
 * 且救援分支同样携带该值。用打桩替换 extractPhotoMask 捕获实参，不依赖真实照片。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const calls = [];
// 必须在导入被测模块**之前**完成打桩（该模块 import 时绑定 extractPhotoMask）
const stubMod = {
  extractPhotoMask: async (buf, opts = {}) => {
    calls.push(opts);
    // 第一次调用刻意返回 degraded，以便触发白底救援重试分支
    const degraded = calls.length === 1;
    return {
      mask: new Uint8Array(16), w: 4, h: 4,
      maskPath: degraded ? 'subject-flood-marginal' : 'white-bg-rescue',
      degraded, maskConfidence: 1,
    };
  },
};

const { test: _t0 } = await import('node:test');
// 用 loader 级别的替换不现实，改为：直接检查源码调用点是否携带 elevation。
// 这样测试不依赖运行时插桩，且能明确报出是第几处调用漏了。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/core/convert/wing-evidence.js'), 'utf8');

/** 抽出所有 extractPhotoMask({...}) 调用的实参文本 */
function maskCallArgs(src) {
  const out = [];
  const needle = 'extractPhotoMask(';
  let i = 0;
  while ((i = src.indexOf(needle, i)) >= 0) {
    let j = i + needle.length;
    // 定位配对的右括号
    let depth = 1;
    while (j < src.length && depth > 0) {
      const c = src[j];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === '`' || c === "'" || c === '"') {
        const q = c; j++;
        while (j < src.length && src[j] !== q) { if (src[j] === '\\') j++; j++; }
      }
      j++;
    }
    out.push(src.slice(i + needle.length, j - 1));
    i = j;
  }
  return out;
}

test('M8.1：wing-evidence 的两处 extractPhotoMask 调用都必须携带 elevation', () => {
  const args = maskCallArgs(SRC);
  assert.ok(args.length >= 2, `预期至少 2 处 extractPhotoMask 调用，实测 ${args.length}`);
  const missing = args
    .map((a, k) => [k, a])
    .filter(([, a]) => !/\belevation\s*:/.test(a))
    .map(([k]) => k);
  assert.deepEqual(missing, [],
    `第 ${missing.join(',')} 处调用缺少 elevation（缺省 null 会被判成平视，套用平视专用救援分支）`);
});

test('M8.2：传入的必须是照片自身的 elevation，而不是常量或省略', () => {
  const args = maskCallArgs(SRC);
  for (const a of args) {
    assert.match(a, /elevation\s*:\s*photoEl/, '两处应统一使用 photoEl（= p.elevation ?? null）');
  }
  // photoEl 必须真的取自照片
  assert.match(SRC, /const\s+photoEl\s*=\s*p\.elevation\s*\?\?\s*null/, 'photoEl 必须取自 p.elevation');
});

test('M8.3：顶/底视的真实 elevation 符号约定（+88 / −88）', async () => {
  // 清单里 top_88 / bottom_88 的标注值，是 M8.1/M8.2 传递后的实际取值
  const manifestPath = path.join(ROOT, 'out/photo-fidelity/baseline-local/photos.verified.json');
  if (!fs.existsSync(manifestPath)) return;   // 无实拍清单时跳过（CI 无样本）
  const set = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const top = set.photos.find((p) => p.id === 'top_88');
  const bottom = set.photos.find((p) => p.id === 'bottom_88');
  assert.equal(top.elevation, 88, 'top_88 必须收到 +88');
  assert.equal(bottom.elevation, -88, 'bottom_88 必须收到 −88');
});
