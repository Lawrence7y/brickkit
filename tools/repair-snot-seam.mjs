import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { mergeCatalogParts } from '../src/core/core.js';
import { proposeSnotSeamRepairs } from '../src/core/repair/snot-seam.js';

const {positionals,values}=parseArgs({allowPositionals:true,options:{
  out:{type:'string'},lock:{type:'string',multiple:true},
  'plate-layer':{type:'boolean'},'cross-step':{type:'boolean'},'max-group':{type:'string'},'max-nodes':{type:'string'},'max-evaluations':{type:'string'},
}});
if(positionals.length!==1) throw new Error('repair-snot-seam.mjs model.brick.json [--out new.brick.json] [--lock ID] [--plate-layer | --cross-step] [--max-group 2..5] [--max-nodes N] [--max-evaluations N]');
const load=name=>JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`,import.meta.url),'utf8'));
const catalog={parts:mergeCatalogParts(load('parts-ldraw').parts,load('parts').parts),colors:load('colors').colors};
const bytes=fs.readFileSync(positionals[0]);
const {report,best}=proposeSnotSeamRepairs(JSON.parse(bytes),catalog,{
  plateLayer:values['plate-layer'],
  crossStep:values['cross-step'],
  lockedIds:values.lock,
  maxGroup:values['max-group']===undefined?undefined:Number(values['max-group']),
  maxNodes:values['max-nodes']===undefined?undefined:Number(values['max-nodes']),
  maxEvaluations:values['max-evaluations']===undefined?undefined:Number(values['max-evaluations']),
});
report.inputSha256=createHash('sha256').update(bytes).digest('hex');
report.changes=best?.changes??null;
report.validation=best?.validation??null;
if(best && values.out) fs.writeFileSync(values.out,JSON.stringify(best.model,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify(report,null,2));
