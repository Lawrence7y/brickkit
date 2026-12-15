import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { mergeCatalogParts } from '../src/core/core.js';
import { repairOuterBridge } from '../src/core/repair/outer-bridge.js';

const hash = data => createHash('sha256').update(data).digest('hex');
function main([file,...args]) {
  if (!file || file==='--help') {
    console.log('node tools/repair-outer-bridge.mjs model.brick.json [--allow-exterior] [--lock id,id] [--max-evaluations n] [--out new.brick.json]');
    return file?0:2;
  }
  const opts={lockedIds:[]};let out;
  while (args.length) {
    const flag=args.shift();
    if (flag==='--allow-exterior') {opts.allowExterior=true;continue;}
    const value=args.shift();
    if (!value || value.startsWith('--')) throw new Error(`Missing argument ${flag}`);
    if (flag==='--lock') opts.lockedIds.push(...value.split(','));
    else if (flag==='--max-evaluations') opts.maxEvaluations=Number(value);
    else if (flag==='--out' && !out) out=value;
    else throw new Error(`Unexpected argument ${flag}`);
  }
  if (out && !opts.allowExterior) throw new Error('--out requires --allow-exterior');
  const read=name=>JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`,import.meta.url)));
  const catalog={parts:mergeCatalogParts(read('parts-ldraw').parts,read('parts').parts),colors:read('colors').colors};
  const bytes=fs.readFileSync(file);
  const {model,report}=repairOuterBridge(JSON.parse(bytes),catalog,opts);
  report.inputSha256=hash(bytes);
  if (model && out) {
    const text=JSON.stringify(model,null,2)+'\n';
    fs.writeFileSync(out,text,{flag:'wx'});
    report.outputSha256=hash(text);
  }
  console.log(JSON.stringify(report,null,2));
  return model || !opts.allowExterior ? 0:1;
}
try {process.exitCode=main(process.argv.slice(2));}
catch (error) {console.error(error.message);process.exitCode=2;}
