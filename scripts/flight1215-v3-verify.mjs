// Exercise the actual exported file offline and verify every displayed transform at each stop.
import {chromium} from 'playwright';
import {Matrix4,Vector3} from 'three';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const dir=new URL('../out/flight1215-v3/',import.meta.url);
const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(f=>f&&fs.existsSync(f));
const browser=await chromium.launch({executablePath:exe,headless:true});
try{
  const page=await browser.newPage({viewport:{width:1360,height:900},offline:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(new URL('base.viewer.html',dir).href);
  const button=page.locator('button[data-mech="0"]'),slider=page.locator('[data-mr="0"]');
  await button.waitFor({state:'visible'});
  const report=[];
  async function check(value){
    await page.waitForFunction(v=>window.brickkit?.state.mechs[0]?.cur===v&&window.brickkit.state.objs.every(o=>o.drop===1),value);
    const rows=await page.evaluate(()=>window.brickkit.state.objs.map(o=>({id:o.p.id,module:o.p.module,base:o.base.elements,actual:o.group.matrix.elements})));
    assert.equal(rows.length,36);
    const front=Math.max(0,(value-10)*90/80),back=-Math.min(90,value*90/80);
    for(const o of rows){
      const expected=new Matrix4().fromArray(o.base);
      if(o.module!=='frame'){
        const yellow=o.module==='front';
        const pivot=new Vector3(0,2.3,yellow?1.9:-1.9);
        const rot=new Matrix4().makeTranslation(...pivot.toArray()).multiply(new Matrix4().makeRotationX((yellow?front:back)*Math.PI/180)).multiply(new Matrix4().makeTranslation(...pivot.negate().toArray()));
        expected.premultiply(rot);
      }
      assert.ok(o.actual.every((n,i)=>Math.abs(n-expected.elements[i])<1e-7),`${o.id} at ${value}`);
    }
    report.push({slider:value,front,back,checked:rows.length,button:await button.textContent()});
  }
  await check(0);await button.click();await check(90);
  assert.equal(await button.textContent(),'展开');
  await page.screenshot({path:'out/flight1215-v3/ui-closed.png'});
  await button.click();await check(0);
  for(const v of [5,45,80,90,0]){await slider.fill(String(v));await check(v);}
  assert.equal(await button.textContent(),'合拢');
  assert.deepEqual(errors,[]);
  console.log(report);
  fs.writeFileSync(new URL('browser-check.json',dir),JSON.stringify({offline:true,errors,report},null,2));
}finally{await browser.close();}
