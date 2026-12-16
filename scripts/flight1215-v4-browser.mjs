import fs from 'node:fs';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {Matrix4} from 'three';
import {chromium} from 'playwright';
const root=new URL('../out/flight1215-v4/',import.meta.url),dir=fileURLToPath(root);
const browser=await chromium.launch({executablePath:[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(s=>s&&fs.existsSync(s))});
try{
  const page=await browser.newPage({viewport:{width:1360,height:900},offline:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(new URL('flight.viewer.html',root).href);
  const toggle=page.locator('.mech').filter({hasText:'双脚合拢'}).locator('button');await toggle.waitFor();
  const slider=page.locator('.mech').filter({hasText:'双脚合拢'}).locator('input[type=range]');
  const ids=await page.evaluate(()=>window.brickkit.state.mechs.map(m=>m.m.id));
  const wait=async(id,angle)=>page.waitForFunction(([key,a])=>{
    const s=window.brickkit.state;return s.mechs.find(m=>m.m.id===key).cur===a&&s.objs.every(o=>o.drop===1);
  },[id,angle],{timeout:24000});
  const read=()=>page.evaluate(()=>Object.fromEntries(window.brickkit.state.objs.map(o=>[o.p.id,o.group.matrix.elements.slice()])));
  await wait('fold',0);const base=await read();const count=Object.keys(base).length;
  const report={offline:true,errors,count,positions:[],tested:[],geometry:await page.evaluate(()=>window.__geomStat)};
  assert.equal(count,104);assert.equal(report.geometry.fallback,0);assert.equal(report.geometry.ldraw,count);
  const frames=JSON.parse(fs.readFileSync(dir+'evidence/motion-keyframes.json')).keyframes;
  const hinge=JSON.parse(fs.readFileSync(dir+'flight.brick.json')).mechanisms.find(m=>m.id==='fold');
  async function verify(frame){
    const mark=frames.find(f=>f.frame===frame);await wait('fold',90*frame/96);
    const rows=await read();let worst=0;
    for(const [id,original] of Object.entries(base)){
      const expected=new Matrix4().fromArray(original);const i=hinge.groups.findIndex(ids=>ids.includes(id));
      if(i>=0){
        const y=2.3,z=i?-1.9:1.9,degrees=i?-mark.backWhiteDeg:mark.frontYellowDeg;
        expected.premultiply(new Matrix4().makeTranslation(0,y,z).multiply(new Matrix4().makeRotationX(degrees*Math.PI/180)).multiply(new Matrix4().makeTranslation(0,-y,-z)));
      }
      for(let k=0;k<16;k++)worst=Math.max(worst,Math.abs(expected.elements[k]-rows[id][k]));
    }
    assert.ok(worst<1e-6,`frame ${frame}: ${worst}`);report.positions.push({frame,worst});
  }
  assert.equal(await toggle.textContent(),'合拢');await toggle.click();await verify(96);assert.equal(await toggle.textContent(),'展开');
  await page.screenshot({path:dir+'controls.png'});await toggle.click();await verify(0);
  await page.emulateMedia({reducedMotion:'reduce'});
  for(const {frame} of [...frames.slice(1),frames[0]]){
    await slider.evaluate((el,v)=>{el.value=String(v);el.dispatchEvent(new Event('input',{bubbles:true}));},90*frame/96);
    await verify(frame);
  }
  report.tested.push('fold');
  for(const [i,id] of ids.entries()){
    if(id==='fold')continue;
    const btn=page.locator(`[data-mech="${i}"]`);
    await btn.click({timeout:8000});await wait(id,id==='detach-crown'?1:20);const opened=await read();assert.notDeepEqual(opened,base);
    await btn.click({timeout:8000});await wait(id,0);assert.deepEqual(await read(),base);report.tested.push(id);
  }
  for(const [i,id] of ids.entries())if(id.includes('-arm')){
    await page.locator(`[data-mech="${i}"]`).click({timeout:8000});await wait(id,20);
  }
  await toggle.click();await verifyCombined();
  async function verifyCombined(){
    await wait('fold',90);
    const folded=await read();
    for(const id of ['front-wing0','back-wing0','front-wing1','back-wing1'])assert.ok(Math.abs(folded[id][14])<Math.abs(base[id][14]));
    await page.screenshot({path:dir+'all-folded.png'});
    report.combined=true;
  }
  assert.deepEqual(errors,[]);fs.writeFileSync(dir+'browser-check.json',JSON.stringify(report,null,2));console.log(report);
}finally{await browser.close();}
