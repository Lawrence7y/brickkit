import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {partBoxes,boxesCollide} from '../src/core/core.js';
import {measureChain,applyMinifigCavityCalibration} from '../src/core/minifig-native-interfaces.js';
const cat=loadCatalog();
const shift=(boxes,x)=>boxes.map(b=>({...b,x0:b.x0+x,x1:b.x1+x}));
function substantialWitness(a,b){
 const large=v=>v.filter(q=>q.x1-q.x0>.040001&&q.y1-q.y0>.100001&&q.z1-q.z0>.040001);
 for(const x of large(a))for(const y of large(b))if(Math.min(x.x1,y.x1)-Math.max(x.x0,y.x0)>.040001&&Math.min(x.y1,y.y1)-Math.max(x.y0,y.y0)>.100001&&Math.min(x.z1,y.z1)-Math.max(x.z0,y.z0)>.040001)return true;
 return false;
}
test('measured hollow head still reports a real quarter-stud overlap',()=>{
 const def=cat.parts['3626b'],p={part:'3626b',at:[0,0,0],rot:0},boxes=partBoxes(p,def);
 const material=partBoxes(p,{...def,collisionCovers:undefined});
 assert.equal(substantialWitness(material,shift(material,.25)),false,'material-only detection relies on a floating-point boundary, rather than a substantial overlap witness');
 assert.ok(substantialWitness(boxes,shift(boxes,.25)),'contained cover must supply a real witness beyond boundary rounding');
 assert.ok(boxesCollide(boxes,shift(boxes,.25)),'fine subdivision must not conceal overlapping head walls');
 assert.equal(boxesCollide(boxes,shift(boxes,4)),null);
});
test('collision cover leaves every original material box unchanged',()=>{
 for(const part of ['73200','76382','3626b','11303','2432']){
  const def=cat.parts[part],p={part,at:[0,0,0],rot:0},full=partBoxes(p,def),material=partBoxes(p,{...def,collisionCovers:undefined});
  assert.ok(full.length>material.length,part+' needs contained overlap coverage across meshing seams');
  assert.deepEqual(full.slice(0,material.length),material);
 }
});
test('calibration rejects a changed native origin or footprint instead of reusing stale material',()=>{
 for(const [part,field,value]of [['73200','ldrawOrigin',[0,6,0]],['76382','size',[4,2]]]){
  const raw=loadCatalog({calibrated:false});raw.parts[part]={...raw.parts[part],[field]:value};
  assert.throws(()=>applyMinifigCavityCalibration(raw),e=>e.code==='collision-cover-frame-mismatch');
 }
});
test('collision covers validate and reproduce from DAT sources with different line endings', (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-cover-checkout-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  for (const rel of ['src/core', 'src/ldraw', 'catalog/ldraw', 'catalog/parts.json',
    'tools/build-minifig-collision-covers.mjs', 'package.json']) {
    const dest = path.join(temp, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(root, rel), dest, { recursive: true });
  }

  const artifact = JSON.parse(fs.readFileSync(path.join(temp, 'src/core/minifig-collision-covers.json'), 'utf8'));
  for (const { path: sourcePath } of artifact.sourceHashes) {
    const file = path.join(temp, sourcePath);
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replaceAll('\r\n', '\n'));
  }
  const dat = artifact.sourceHashes.find((source) => source.path === 'catalog/ldraw/p/rect.dat');
  assert.ok(dat, 'the shared primitive must be covered by a source hash');
  const datPath = path.join(temp, dat.path);
  const lineFeeds = fs.readFileSync(datPath, 'utf8');
  assert.match(lineFeeds, /\n/);
  const checkoutProbe = `
    import fs from 'node:fs';
    import { applyMinifigCavityCalibration } from './src/core/minifig-native-interfaces.js';
    applyMinifigCavityCalibration(JSON.parse(fs.readFileSync('catalog/parts.json')));
  `;
  const run = (args) => spawnSync(process.execPath, args, { cwd: temp, encoding: 'utf8', timeout: 180000 });
  const checkLoad = () => {
    const loaded = run(['--input-type=module', '--eval', checkoutProbe]);
    assert.equal(loaded.status, 0, loaded.error?.message || loaded.stderr);
  };
  checkLoad();
  const built = run(['tools/build-minifig-collision-covers.mjs', '--check']);
  assert.equal(built.status, 0, built.error?.message || built.stderr);
  assert.match(built.stdout, /Collision cover artifact reproduces exactly/);

  fs.writeFileSync(datPath, lineFeeds.replaceAll('\n', '\r\n'));
  checkLoad();
  fs.writeFileSync(datPath, `${lineFeeds}\n0 Changed source\n`);
  const stale = run(['--input-type=module', '--eval', checkoutProbe]);
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /collision-cover-stale/);
});

test('adding contained coverage does not invalidate native chain contacts',()=>{
 for(const rot of [0,270]){
  const members=measureChain(cat,null,{id:'hips',part:'73200',at:[0,0,0],pose:'seated-v1',rot}).members;
  const entries=members.map(p=>({p,boxes:partBoxes(p,cat.parts[p.part])}));
  for(let i=0;i<entries.length;i++)for(let j=0;j<i;j++)assert.equal(boxesCollide(entries[i].boxes,entries[j].boxes),null,`${rot}: ${entries[i].p.id}/${entries[j].p.id}`);
 }
});
