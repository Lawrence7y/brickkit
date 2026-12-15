import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { mergeCatalogParts } from '../src/core/core.js';
import { repairWingSupport } from '../src/core/repair/wing-support.js';

function main([file, ...args]) {
  if (!file || file === '--help') {
    console.log('node tools/repair-wing-support.mjs model.brick.json [--lock id,id] [--max-evaluations n] [--max-samples n] [--out new.brick.json]');
    return file ? 0 : 2;
  }
  const options = { lockedIds: [] };
  let output;
  while (args.length) {
    const flag = args.shift(), value = args.shift();
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--lock') options.lockedIds.push(...value.split(','));
    else if (flag === '--out' && !output) output = value;
    else if (flag === '--max-evaluations') options.maxEvaluations = Number(value);
    else if (flag === '--max-samples') options.maxSamples = Number(value);
    else throw new Error(`Unknown or duplicate argument ${flag}`);
  }
  const read = name => JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`, import.meta.url)));
  const catalog = { parts: mergeCatalogParts(read('parts-ldraw').parts, read('parts').parts), colors: read('colors').colors };
  const input = fs.readFileSync(file);
  const { model, report } = repairWingSupport(JSON.parse(input), catalog, options);
  report.inputSha256 = createHash('sha256').update(input).digest('hex');
  report.locks = options.lockedIds;
  if (output && model) {
    fs.writeFileSync(output, JSON.stringify(model, null, 2) + '\n', { flag: 'wx' });
    report.output = output;
  }
  console.log(JSON.stringify(report, null, 2));
  return model ? 0 : 1;
}
try { process.exitCode = main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 2; }
