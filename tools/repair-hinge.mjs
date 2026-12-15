#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { proposeHingeRepairs, auditHingeCompatibility } from '../src/core/repair/hinge.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = (flag, fallback) => { const i = args.indexOf(flag); return i < 0 ? fallback : args[i + 1]; };
const modelPath = value('--model', null);
if (!modelPath || !fs.existsSync(modelPath)) {
  console.error('用法: node tools/repair-hinge.mjs --model <model.brick.json> [--out out/orca-general/t2/report.json]');
  process.exit(2);
}
const curated = JSON.parse(fs.readFileSync(path.join(root, 'catalog/parts.json'), 'utf8'));
const ext = JSON.parse(fs.readFileSync(path.join(root, 'catalog/parts-ldraw.json'), 'utf8'));
const catalog = { ...curated, parts: mergeCatalogParts(ext.parts, curated.parts) };
const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
const result = { audit: auditHingeCompatibility(model, catalog), ...proposeHingeRepairs(model, catalog) };
const out = value('--out', 'out/orca-general/t2/report.json');
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ out, candidates: result.candidates.length, evaluations: result.evaluations, truncated: result.truncated, audit: result.audit }, null, 2));
