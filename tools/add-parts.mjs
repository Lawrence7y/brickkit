// 按照片给模型补件：用 tools/try-place.mjs 求出合法落位后写入模型。
// 每加一件都重新跑 validate（穿模/扣合/步骤），失败即不写。
// 用法：node tools/add-parts.mjs <model.brick.json> <spec.json>
//   spec.json: [{ id, part, color, parent, prefer: { stud, receptor }, up, step, module, status, confidence, note, evidence }]
//   不给 prefer 时自动挑第一个不穿模的合法槽。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const [file, specFile] = process.argv.slice(2);
if (!file || !specFile) { console.error('用法：node tools/add-parts.mjs <model.brick.json> <spec.json>'); process.exit(2); }
const model = JSON.parse(fs.readFileSync(file, 'utf8'));
const specs = JSON.parse(fs.readFileSync(specFile, 'utf8'));

function legal(fileNow, parent, part, color, under = false) {
  const extra = under ? ['--under'] : [];
  const out = execFileSync('node', ['tools/try-place.mjs', fileNow, '--parent', parent, '--parts', part, '--color', String(color), '--json', '--limit', '40', ...extra], { encoding: 'utf8', maxBuffer: 8 << 20 });
  const r = JSON.parse(out);
  return r.results || [];
}

for (const s of specs) {
  if (model.parts.some((p) => p.id === s.id)) { console.log(`跳过 ${s.id}：id 已存在`); continue; }
  // 用临时文件试落位，避免污染原文件
  const tmp = `${file}.trytmp.json`;
  fs.writeFileSync(tmp, JSON.stringify(model, null, 2));
  let slots = [];
  try { slots = legal(tmp, s.parent, s.part, s.color ?? 0, Boolean(s.under)); } finally { fs.rmSync(tmp, { force: true }); }
  if (!slots.length) { console.log(`✗ ${s.id}: 父件 ${s.parent} 上没有 ${s.part} 的合法落位`); continue; }
  let slot = slots[0];
  if (s.prefer) {
    const hit = slots.find((x) => x.stud === s.prefer.stud && (s.prefer.receptor === undefined || x.receptor === s.prefer.receptor));
    if (hit) slot = hit;
    else console.log(`  ${s.id}: 指定槽 stud=${s.prefer.stud} 不可用，改用 stud=${slot.stud}`);
  }
  model.parts.push({
    id: s.id, part: s.part, color: s.color, at: slot.at,
    ...(slot.up ? { up: slot.up } : {}), ...(slot.rot ? { rot: slot.rot } : {}),
    mount: s.parent, stud: slot.stud, receptor: slot.receptor, ...(s.under ? { under: true } : {}),
    step: s.step, module: s.module, status: s.status ?? 'uncertain',
    ...(s.confidence !== undefined ? { confidence: s.confidence } : {}),
    ...(s.note ? { note: s.note } : {}), ...(s.evidence ? { evidence: s.evidence } : {}),
  });
  console.log(`✓ ${s.id}: ${s.part} 扣在 ${s.parent}#${slot.stud} at=[${slot.at.join(',')}] up=${slot.up}`);
}
fs.writeFileSync(file, JSON.stringify(model, null, 2) + '\n');
console.log(`\n共 ${model.parts.length} 件，已写入 ${file}`);
