import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { proposeSnotSeamRepairs as solve } from '../src/core/repair/snot-seam.js';

const load=name=>JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`,import.meta.url)));
const catalog={parts:mergeCatalogParts(load('parts-ldraw').parts,load('parts').parts),colors:load('colors').colors};
function wall() {
  const b=createBuilder({catalog});
  b.add('3710',4,{at:[9,0,-3],step:1});
  for(let row=0;row<4;row++) for(let x=0;x<4;x++) {
    b.add('87087',4,{at:[9+x,1+row*3,-3],step:2+row});
  }
  return b.toJSON();
}

test('joint patch bridges four aligned columns without changing the input',()=>{
  const m=wall(),before=structuredClone(m);
  const {best,report}=solve(m,catalog,{maxGroup:4,maxEvaluations:200});
  assert.deepEqual(m,before);
  assert.ok(best);
  assert.equal(report.before.length,3);
  assert.equal(report.after.length,0);
  assert.equal(best.changes.removed.length,3);
  assert.equal(best.changes.replaced[0].to.part,'30414');
  assert.deepEqual(best.validation.errors,[]);
});

test('locked inner columns prevent multi-part retiling',()=>{
  const m=wall();
  const lockedIds=m.parts.filter(p=>p.at[0]===10).map(p=>p.id);
  const {best,report}=solve(m,catalog,{maxGroup:4,lockedIds});
  assert.equal(best,null);
  assert.ok(report.targets.some(t=>t.rejected.protected));
});

test('patch growth consumes the deterministic node budget',()=>{
  const m=wall(),opts={maxGroup:5,maxNodes:25};
  const a=solve(m,catalog,opts);
  assert.deepEqual(a,solve(m,catalog,opts));
  assert.equal(a.report.nodes,25);
  assert.equal(a.report.truncated,true);
  assert.equal(a.best,null);
  for(const maxGroup of [1,3.1,6]) assert.throws(()=>solve(m,catalog,{maxGroup}),RangeError);
});

test('a neighbouring wall spanning the same plane cannot stand in for a new local bridge',()=>{
  const b=createBuilder({catalog});
  b.add('3031',4,{at:[0,0,0],step:1});
  for(let row=0;row<2;row++) {
    const y=1+5*row, step=2+row;
    const add=(part,x,dy,z,rot=0)=>b.add(part,4,{at:[x,y+dy,z],rot,step});
    for(const z of [0,2]) {
      add('22885',0,0,z,270);
      add('22885',3,0,z,90);
    }
    add('22885',1,0,3);
    if(!row) {
      add('22885',1,0,0,180);
      add('3003',1,0,1);
      add('3022',1,3,1);
      add('3022',1,4,1);
    } else {
      add('99206',1,0,0,180);
      add('11211',1,2,0,180);
      add('3023',1,0,2);
      add('3023',1,1,2);
      for(let dy=2;dy<5;dy++) add('3022',1,dy,1);
    }
  }
  const {best,report}=solve(b.toJSON(),catalog,{maxGroup:4,maxNodes:3000000,maxEvaluations:500});
  assert.ok(report.before.some(t=>t.axis==='z'&&t.k===3));
  assert.equal(report.truncated,false);
  assert.equal(best,null);
  assert.ok(report.targets.some(t=>t.rejected.support));
});
