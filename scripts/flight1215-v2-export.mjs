// Run from the repository root. Build in isolation so local changes to dist/viewer.html stay untouched.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {bom} from '../src/core/core.js';
const dir='out/flight1215-v2';
const file=dir+'/flight.brick.json';
const model=JSON.parse(fs.readFileSync(file));
const catalog=loadRepoCatalog();
const temp=fs.mkdtempSync(path.resolve(dir,'local-build-'));
const links=[];
const run=(args,opts={})=>execFileSync(process.execPath,args,{stdio:'inherit',...opts});
const cli=(cmd,...args)=>run(['--import','./scripts/flight1215-v2-ldraw.mjs',path.join(temp,'cli/brickkit.mjs'),cmd,file,...args]);
function produce(){
try {
  for(const name of ['src','catalog','tools','examples','node_modules','schema','bench','assets']){
    if(!fs.existsSync(name))continue;
    const link=path.join(temp,name);
    fs.symlinkSync(path.resolve(name),link,process.platform==='win32'?'junction':'dir');links.push(link);
  }
  fs.mkdirSync(path.join(temp,'cli'));fs.copyFileSync('cli/brickkit.mjs',path.join(temp,'cli/brickkit.mjs'));
  run([path.resolve('build.mjs')],{cwd:temp});
  cli('viewer','-o',dir+'/flight.viewer.html');
  // The booklet interprets every reverse snap as a bottom installation. Side-facing
  // sockets and the downward pin on the crown are fitted from the side or above.
  const print=structuredClone(model);
  for(const p of print.parts)if(p.snap?.under&&p.up!=='-y')delete p.snap;
  const printFile=path.join(temp,'print.brick.json');
  fs.writeFileSync(printFile,JSON.stringify(print));
  run(['--import','./scripts/flight1215-v2-ldraw.mjs',path.join(temp,'cli/brickkit.mjs'),'booklet',printFile,'-o',dir+'/flight.booklet.pdf']);
  if(process.argv.includes('--booklet-only'))return;
  cli('export-ldraw','-o',dir+'/initial.ldr');
  const lines=fs.readFileSync(dir+'/initial.ldr','utf8').trimEnd().split(/\r?\n/);
  const aligned=lines.map(line=>{
    if(!/^1 .* (44301|44302|63868)\.dat$/.test(line))return line;
    // Postmultiply the exported orientation by the same DAT-to-catalog rotation as the viewer.
    const a=line.split(' ');
    for(const i of [5,8,11]) [a[i],a[i+2]]=[String(-Number(a[i+2])),a[i]];
    return a.join(' ');
  });
  const instances=aligned.filter(l=>l.startsWith('1 '));
  const ordered=model.parts.slice().sort((a,b)=>a.step-b.step);
  if(instances.length!==ordered.length||ordered.some((p,i)=>!instances[i].endsWith(` ${p.part}.dat`)||instances[i].split(' ')[1]!==String(p.color)))throw Error('LDraw 顺序与模型不一致');
  fs.writeFileSync(dir+'/flight.ldr',aligned.join('\r\n')+'\r\n');
  const mpd=['0 FILE flight.ldr','0 '+model.meta.name,'0 Name: flight.ldr','0 Author: BrickKit'];
  for(const m of model.modules)mpd.push(`1 16 0 0 0 1 0 0 0 1 0 0 0 1 ${m.id}.ldr`);
  for(const m of model.modules){
    mpd.push(`0 FILE ${m.id}.ldr`,'0 '+m.label,`0 Name: ${m.id}.ldr`,'0 Author: BrickKit');
    let prev;
    ordered.forEach((p,i)=>{
      if(p.module!==m.id)return;
      if(prev&&p.step!==prev)mpd.push('0 STEP');
      mpd.push(instances[i]);prev=p.step;
    });
  }
  fs.writeFileSync(dir+'/flight.mpd',mpd.concat('0 NOFILE','').join('\r\n'));
  const rows=bom(model,catalog).map(p=>[p.part,p.def.zh||p.def.name,p.color,p.col.zh,p.qty]);
  fs.writeFileSync(dir+'/parts.csv','\ufeff'+[['零件编号','名称','LDraw 色号','颜色','数量'],...rows].map(r=>r.join(',')).join('\r\n')+'\r\n');
  fs.mkdirSync(dir+'/views',{recursive:true});
  for(const [name,az,el,...opts] of [['front',0,4],['back',180,4],['left',270,5],['right',90,5],['top',0,88],['bottom',90,-88],['preview',32,22],['folded',35,55,'--mech','front-arm0:45,front-arm1:45,back-arm0:45,back-arm1:45'],['exploded',42,28,'--explode','65','--emode','module']]){
    cli('render','-o',`${dir}/views/${name}.png`,'--az',String(az),'--el',String(el),'--w','1100','--h','1040',...opts);
  }
}finally{
  for(const link of links)fs.unlinkSync(link);
  fs.rmSync(temp,{recursive:true});
}
}
produce();
