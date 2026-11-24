// 快路径正确性验证：同一 (az, el) 用「完整重载」与「__bkShot 只调相机」两条路各截一张，
// 比较 **diff 真正用到的量**（掩膜、颜色直方图），而不是原始像素字节。
// 为什么比掩膜而不是像素：WebGL 的抗锯齿在两次绘制之间会有 1–2 级的通道抖动
//（实测 520/486400 字节、掩膜差异 0 像素、直方图最大差 0.0005），
// 那对分数没有影响；但如果掩膜或直方图变了，就说明快路径不可用。
// 用法：node tools/shot-path-parity.mjs <model.brick.json> [--az 0] [--el 5] [--w 320]
import fs from 'node:fs';
import { createRenderSession, prepareRender } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const az = Number(flag('az', 0)), el = Number(flag('el', 5)), w = Number(flag('w', 320));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const s = await createRenderSession(model, buildModelGeometries(model, cat));

// ① 第一次走完整加载（loaded=null）；② 同画幅第二次走 __bkShot 快路径
const first = await prepareRender(await s.shot({ az, el, w, h: w, ortho: true }));
const second = await prepareRender(await s.shot({ az, el, w, h: w, ortho: true }));
// ③ 换个机位，确认快路径确实换了姿态（否则说明它其实没生效）
const other = await prepareRender(await s.shot({ az: (az + 45) % 360, el, w, h: w, ortho: true }));
await s.close();

const maskDiff = (() => { let n = 0; for (let i = 0; i < first.mask.length; i++) if (first.mask[i] !== second.mask[i]) n++; return n; })();
const histMax = Math.max(...first.hist.map((v, i) => Math.abs(v - second.hist[i])));
const otherMaskDiff = (() => { let n = 0; for (let i = 0; i < first.mask.length; i++) if (first.mask[i] !== other.mask[i]) n++; return n; })();

const ok = maskDiff === 0 && histMax < 0.002 && otherMaskDiff > first.mask.length * 0.005;
console.log(JSON.stringify({
  ok,
  sameAngle: { maskDiffPx: maskDiff, histMaxDelta: +histMax.toFixed(5) },
  differentAngle: { maskDiffPx: otherMaskDiff, note: '应显著 > 0，否则快路径没生效' },
  thresholds: { maskDiffPx: '必须 = 0', histMaxDelta: '< 0.002', otherMaskDiff: '> 0.5% 像素' },
}, null, 2));
if (!ok) console.log('✗ 快路径会改变 diff 的实际输入，不能启用');
