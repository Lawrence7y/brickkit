import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
const root=new URL('../out/flight1215-v5/',import.meta.url),dir=fileURLToPath(root);
const browser=await chromium.launch({executablePath:[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&fs.existsSync(p))});
try{
 const page=await browser.newPage({offline:true,viewport:{width:1440,height:960}});
 const errors=[]; page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)});
 await page.goto(new URL('flight.viewer.html',root).href);
 await page.waitForFunction(()=>window.brickkit?.state?.objs?.length&&document.body.dataset.boot!=='booting');
 const shot=async name=>page.screenshot({path:dir+name+'.png'});
 const state=()=>page.evaluate(()=>{const b=window.brickkit;return {motion:b.motion.getState(),joints:Object.fromEntries(b.state.mechs.map(m=>[m.m.id,m.cur])),geo:window.__geomStat,step:b.state.stepIdx}});
 const api=async(cmd,opts)=>page.evaluate(([cmd,opts])=>window.brickkit.motion[cmd](opts),[cmd,opts]);
 const waitRun=async (seq,t)=>page.waitForFunction(([seq,t])=>{const s=window.brickkit.motion.getState();return s.sequence===seq&&s.simT>=t},[seq,t],{timeout:60000});
 const report={errors,initial:await state(),demos:{},manual:[]};console.log('loaded',report.initial);
 assert.equal(report.initial.geo.fallback,0);assert.equal(report.initial.geo.ldraw,106);
 await api('stop',{immediate:true}); await api('setMuted',true);
 const rest=()=>page.waitForFunction(()=>!window.brickkit.motion.getState().active&&window.brickkit.state.objs.every(o=>o.drop===1),null,{timeout:60000});
 await rest();const read=()=>page.evaluate(()=>window.brickkit.state.objs.map(o=>o.group.matrix.toArray()));const baseline=await read();
 await shot('controls');
 for(const [seq,t] of [['flight',4.9],['patrol',2.8],['check',2.1],['hover',3.6]]){
   await page.locator(`[data-flight="${seq}"]`).click();await waitRun(seq,t);const now=await state();report.demos[seq]=now;console.log(seq,now.joints);
   assert.notDeepEqual(await read(),baseline);if(seq==='flight'){await shot('bank');await rest();}else {await api('interrupt');await rest();}
   assert.deepEqual(await read(),baseline);
 }
 const ids=Object.keys(report.initial.joints);
 for(const [i,id] of ids.entries()){
   const button=page.locator(`[data-mech="${i}"]`);
   for(const open of [true,false]){
     await button.click();await page.waitForFunction(([i,open])=>{const mm=window.brickkit.state.mechs[i];return mm.cur===(open?mm.hi:mm.lo)},[i,open],{timeout:30000});
     if(open){assert.notDeepEqual(await read(),baseline);if(id==='fold')await shot('folded');}else assert.deepEqual(await read(),baseline);
   }
   report.manual.push(id);console.log(id,'ok');
 }
 await page.emulateMedia({reducedMotion:'reduce'});
 const bad=await page.evaluate(()=>{const b=window.brickkit,s=b.state;return s.model.meta.guide.flatMap((g,i)=>{b.goStep(i,false);const ids=s.objs.filter(o=>o.group.visible).map(o=>o.p.id);return ids.length===g.visible.length&&ids.every(id=>g.visible.includes(id))?[]:[i+1];});});
 report.stepIssues=bad;assert.deepEqual(bad,[]);
 await page.emulateMedia({reducedMotion:'no-preference'});await api('setMuted',false);
 await page.waitForFunction(()=>window.brickkit.motion.getState().phase==='idle_cue',null,{timeout:30000});report.auto=(await state()).motion;
 await page.mouse.click(540,410);await rest();assert.deepEqual(await read(),baseline);assert.deepEqual(errors,[]);
 fs.writeFileSync(dir+'browser-check.json',JSON.stringify(report,null,2));console.log('passed',report.auto);
}finally{await browser.close();}
