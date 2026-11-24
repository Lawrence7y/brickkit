import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {buildPart} from '../src/ldraw/loader.mjs';
import {poseAssetFile} from '../src/ldraw/part-pose.mjs';
import {toLDrawWithPose} from '../src/ldraw/derived-export.mjs';
import {toLDraw} from '../src/core/core.js';
const cat=loadCatalog(),def=cat.parts['73200'],pose='seated-v1';
test('calibrated seated legs inherit BOM colour without changing their mesh or legacy shortcut semantics',()=>{
 const current=buildPart({partId:'73200',color:272,def,pose});
 const legacy=buildPart({partId:'73200',color:272,def:{...def,poseChildColorInheritance:undefined},pose});
 assert.deepEqual(Object.keys(current.groups),['272']);
 assert.deepEqual(Object.keys(legacy.groups),['14']);
 assert.deepEqual(current.groups['272'],legacy.groups['14'],'only the material key changes; every vertex stays identical');
 assert.equal(current.stats.missingFiles,0);
});
test('MPD and viewer share instance colour inheritance while the official-source-derived asset stays unchanged',()=>{
 const file=poseAssetFile('73200',pose),before=fs.readFileSync(file),sourceHash=crypto.createHash('sha256').update(before).digest('hex');
 const model={meta:{},steps:[{n:1,title:'Seated legs'}],parts:[{id:'legs',part:'73200',color:272,at:[0,0,0],rot:0,up:'+y',pose,step:1}]};
 const result=toLDrawWithPose(model,cat,{toLDraw});
 assert.equal(result.ok,true);assert.equal(result.poseSubfiles.length,1);
 const entry=result.poseSubfiles[0];assert.equal(entry.name,'73200-seated-v1-inherit.dat');assert.equal(entry.sourceSha256,sourceHash);
 assert.ok(result.text.split(/\r?\n/).some(l=>/^1 272 /.test(l)&&l.endsWith(entry.name)),'main MPD instance references the exact inherited-colour subfile');
 const body=result.text.split('0 FILE '+entry.name+'\n')[1].split('0 NOFILE')[0];
 const children=body.split(/\r?\n/).filter(l=>/^1 /.test(l));
 assert.equal(children.length,3);assert.ok(children.every(l=>/^1 16 /.test(l)));
 assert.deepEqual(fs.readFileSync(file),before);
 const raw={...cat,parts:{...cat.parts,'73200':{...def,poseChildColorInheritance:undefined}}};
 const old=toLDrawWithPose(model,raw,{toLDraw});
 assert.equal(old.poseSubfiles[0].name,'73200-seated-v1.dat');
 assert.equal(old.poseSubfiles[0].sha256,sourceHash);
});
test('real CLI viewer baking uses the same calibrated catalog as its embedded patch',()=>{
 const root=fileURLToPath(new URL('../',import.meta.url)),dir=fs.mkdtempSync(path.join(os.tmpdir(),'bk-cli-color-'));
 try{
  for(const calibrated of [true,false]){
   const input=path.join(dir,`${calibrated}.brick.json`),output=path.join(dir,`${calibrated}.viewer.html`),log=path.join(dir,`${calibrated}.log`);
   const model={meta:{minifigCavityCalibration:calibrated},steps:[{n:1,title:'Seated legs'}],parts:[{id:'legs',part:'73200',color:272,at:[0,0,0],pose,step:1}]};
   fs.writeFileSync(input,JSON.stringify(model));
   const fd=fs.openSync(log,'w');let r;try{r=spawnSync(process.execPath,[path.join(root,'cli/brickkit.mjs'),'viewer',input,'-o',output],{cwd:root,stdio:['ignore',fd,fd],timeout:120000});}finally{fs.closeSync(fd);}
   assert.equal(r.status,0,fs.readFileSync(log,'utf8'));
   const html=fs.readFileSync(output,'utf8'),marker='window.__LDRAW_GEOM__=',start=html.indexOf(marker);
   assert.ok(start>=0);
   const baked=JSON.parse(html.slice(start+marker.length,html.indexOf('</script>',start)));
   assert.deepEqual(Object.keys(baked.data['73200|272|pose=seated-v1'].groups),[calibrated?'272':'14']);
  }
 }finally{
  assert.equal(path.resolve(dir),dir);assert.ok(path.basename(dir).startsWith('bk-cli-color-'));
  fs.rmSync(dir,{recursive:true,force:true});
 }
});
