// Rebuild the inspection copy. The strict validation exit status is preserved separately.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const dir='out/flight1215-v5',model=dir+'/flight.brick.json',photos=dir+'/flight.photos.json';
const run=(name,args,{allowWarnings=false}={})=>{
  const proc=spawnSync(process.execPath,['cli/brickkit.mjs',...args,'--parts-dir',dir+'/parts-pack'],{encoding:'utf8',maxBuffer:100*1024*1024});
  if(proc.error)throw proc.error;
  fs.writeFileSync(`${dir}/${name}.json`,proc.stdout);
  if(proc.stderr)console.error(proc.stderr);
  const result=JSON.parse(proc.stdout);
  if(proc.status!==0&&!(allowWarnings&&proc.status===1&&!result.errors?.length&&result.warnings?.length))throw Error(name+' '+proc.stdout.slice(0,480));
  console.log(name,proc.status,result.pages??result.overall?.score??result.warnings?.length??'');
  return result;
};
const cli=(name,cmd,...args)=>run(name,[cmd,model,...args]);
const mode=process.argv[2]||'assets';
if(mode==='audit'){
  const folder=process.argv[3]||'D:/bingdown/飞行器';
  const r=run('strict',['validate',model,'--photos',photos,'--strict-assembly','--submodel','--seam-audit','--motion-audit','--assembly-audit','--fail-on-warning','--pretty'],{allowWarnings:true});
  fs.writeFileSync(dir+'/strict.exit',String(r.warnings.length?1:0));
  const d=cli('compare-summary','diff','--photos',photos,'--dir',folder,'--out-dir',dir+'/diff');
  assert.ok(d.structuralGate.passed&&d.overall.score>=.6);
  const obs=run('observations-check',['check-observations',dir+'/flight.observations.json','--model',model,'--diff-report',dir+'/diff/report.json']);
  assert.ok(obs.ok&&!obs.warnings.length);
  cli('diagnosis','convert-diagnose','--photos',photos,'--dir',folder);
  if(r.warnings.length)process.exitCode=1;
}else if(mode==='views'){
  fs.mkdirSync(dir+'/views',{recursive:true});
  const wings='front-arm0:20,front-arm1:20,back-arm0:20,back-arm1:20';
  for(const [name,az,el,...opt] of [['front',0,4],['back',180,4],['left',270,5],['right',90,5],['top',0,88],['bottom',90,-88],['preview',32,22],['open',90,-12],['mid',90,-12,'--mech','fold:29'],['closed',90,-12,'--mech','fold:90'],['folded',56,-14,'--mech','fold:90,'+wings],['wings',0,78,'--mech',wings],['exploded',32,25,'--explode','62','--emode','module']]){
    const r=cli('views/'+name,'render','-o',dir+'/views/'+name+'.png','--az',String(az),'--el',String(el),'--w','1050','--h','1010',...opt);
    assert.equal(r.fallback,0);
  }
}else if(mode==='assets'){
  cli('viewer-export','viewer','-o',dir+'/flight.viewer.html');
  cli('ldraw-export','export-ldraw','-o',dir+'/flight.ldr');
  const src=JSON.parse(fs.readFileSync(model)),parts=src.parts.slice().sort((a,b)=>a.step-b.step);
  const lines=fs.readFileSync(dir+'/flight.ldr','utf8').split(/\r?\n/);
  assert.equal(lines.filter(l=>/^1 .*\.dat$/i.test(l)).length,parts.length);
  assert.equal(lines.filter(l=>/^1 .*\.ldr$/i.test(l)).length,src.modules.filter(m=>m.subassembly).length);
  const mpd=lines.filter(l=>l!=='0 NOFILE');
  const lib=path.join(dir,'parts-pack/parts');
  for(const file of fs.readdirSync(lib).filter(f=>f.endsWith('.dat')))mpd.push('0 FILE '+file,fs.readFileSync(path.join(lib,file),'utf8').trim().replace(/\r?\n/g,'\r\n'));
  fs.writeFileSync(dir+'/flight.mpd',mpd.concat('0 NOFILE','').join('\r\n'));
}else if(mode==='booklet'){
  cli('booklet-export','booklet','-o',dir+'/flight.booklet.pdf');
}else throw Error('expected assets, booklet, audit or views');
