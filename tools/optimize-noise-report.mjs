// 分析重复渲染波动：总分与逐视角分别看。
import fs from 'node:fs';
import path from 'node:path';
import { measureScoreNoise } from '../src/core/optimize/policy.js';

const session = process.argv[2] || 'opt-noise';
const dir = path.resolve('work', session, 'optimize', 'noise');
const runs = fs.readdirSync(dir).filter((n) => /^run\d+$/.test(n)).sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
  .map((n) => JSON.parse(fs.readFileSync(path.join(dir, n, 'report.json'), 'utf8')));
console.log(`runs: ${runs.length}  model: ${session}`);
for (const r of runs) console.log(`  overall ${r.overall.score}  gate ${r.structuralGate.passed}  min ${r.overall.minPhotoScore}`);

const ids = runs[0].photos.map((p) => p.id);
console.log('\nper-view:');
let maxViewStdev = 0;
for (const id of ids) {
  const s = runs.map((r) => r.photos.find((p) => p.id === id)?.score).filter((v) => typeof v === 'number');
  const n = measureScoreNoise(s);
  maxViewStdev = Math.max(maxViewStdev, n.stdev || 0);
  console.log(`  ${id.padEnd(10)} n=${s.length} stdev=${(n.stdev ?? 0).toFixed(10)} spread=${(Math.max(...s) - Math.min(...s)).toFixed(10)} suggestedTol=${n.suggestedPerViewTolerance}`);
}

const overall = measureScoreNoise(runs.map((r) => r.overall.score));
console.log('\noverall:', JSON.stringify(overall));
console.log('max per-view stdev:', maxViewStdev);
console.log('\n判定：');
console.log(`  总分波动 stdev=${overall.stdev} → 默认 minScoreGain=0.003 ${overall.stdev === 0 ? '远大于噪声（保守但安全）' : '需按 3σ 重算'}`);
console.log(`  逐视角波动 max stdev=${maxViewStdev} → 默认 perViewTolerance=0.005 ${maxViewStdev === 0 ? '远大于噪声' : '需按 3σ 重算'}`);
console.log(`  标定建议值: minScoreGain=${overall.suggestedMinScoreGain} perViewTolerance=${Math.max(...ids.map((id) => measureScoreNoise(runs.map((r) => r.photos.find((p) => p.id === id)?.score).filter((v) => typeof v === 'number')).suggestedPerViewTolerance || 0))}`);
