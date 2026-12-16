import { chromium } from 'playwright';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const root=resolve('out/tool-check');fs.mkdirSync(root,{recursive:true});
const browser=await chromium.launch({executablePath:[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(f=>f&&fs.existsSync(f))});
try {
 for (const name of ['cottage','mecha']) {
  const file=resolve(root,`${name}.html`);
  execFileSync(process.execPath,['cli/brickkit.mjs','viewer',`examples/${name}.brick.json`,'--guide','-o',file]);
  const page=await browser.newPage({offline:true,viewport:{width:1380,height:920}});
  const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)});
  await page.goto(pathToFileURL(file).href+'#view=display');
  await page.waitForFunction(()=>window.brickkit?.state?.objs.length&&document.body.dataset.boot!=='booting');
  const inspect=()=>page.evaluate(()=>{
    const b=window.brickkit;
    return {motion:b.motion.getState(),joints:b.state.mechs.map(mm=>[mm.m.id,mm.cur,mm.target,mm.lo,mm.hi]),step:b.state.stepIdx};
  });
  await page.evaluate(()=>{window.brickkit.motion.stop({immediate:true});window.brickkit.motion.setMuted(true)});
  const original=await inspect();console.log(name,original);
  await page.locator('[data-flight=joint]').click();
  await page.waitForFunction(()=>window.brickkit.state.mechs.some(mm=>mm.showcaseOwned&&Math.abs(mm.cur-mm.target)>1));
  const state=await inspect();console.log(state);
  for(const [,v,target,lo,hi] of state.joints)assert.ok(v>=lo&&v<=hi);
  await page.screenshot({path:resolve(root,`${name}-joint.png`)});
  await page.mouse.click(480,430);
  await page.waitForFunction(()=>!window.brickkit.motion.getState().active);
  assert.deepEqual((await inspect()).joints,original.joints);
  await page.locator('[data-flight=inspect]').click();
  await page.waitForFunction(()=>window.brickkit.motion.getState().simT>.5);
  assert.equal((await inspect()).motion.stage,'左右巡看');
  await page.evaluate(()=>window.brickkit.motion.stop({immediate:true}));
  const index=original.joints.findIndex(([id])=>id==='door'||id==='wings_front');
  const button=page.locator(`[data-mech="${index}"]`);
  await button.click();await page.waitForFunction(i=>{const m=window.brickkit.state.mechs[i];return m.cur===m.target&&m.cur!==0},index);
  await button.click();await page.waitForFunction(i=>window.brickkit.state.mechs[i].cur===0,index);
  const steps=await page.evaluate(()=>{
    const b=window.brickkit,s=b.state;const issues=[];
    for(const [i,step] of s.steps.entries()){
      b.goStep(i,false);const visible=s.objs.filter(o=>o.group.visible);
      if(!visible.length||step.parts.length>2||step.sub&&visible.some(o=>o.sub!==step.sub)||step.attach&&visible.filter(o=>o.sub===step.attach).length!==s.plan.subs.get(step.attach).parts.length)issues.push(i+1);
    }
    return {count:s.steps.length,issues};
  });
  console.log(name,steps);assert.deepEqual(steps.issues,[]);
  assert.deepEqual(errors,[]);await page.close();
 }
} finally {await browser.close()}
