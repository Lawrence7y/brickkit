import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {execFileSync} from 'node:child_process';
const root=new URL('../out/flight1215-v5/',import.meta.url),dir=fileURLToPath(root);
fs.mkdirSync(dir+'frames',{recursive:true});
const browser=await chromium.launch({executablePath:[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&fs.existsSync(p))});
let index=0;
try{
 const page=await browser.newPage({viewport:{width:1440,height:960},offline:true});
 await page.goto(new URL('flight.viewer.html',root).href);
 await page.waitForFunction(()=>window.brickkit?.motion?.getState().simT>.8);
 await page.evaluate(()=>{const b=window.brickkit;b.motion.stop({immediate:true});b.motion.setMuted(true);b.setView(54,13,1.07,false);});
 for(const sequence of ['flight','patrol','check','hover']){
  const frames=await page.evaluate(async seq=>{
    const b=window.brickkit,src=document.querySelector('#c'),c=document.createElement('canvas');
    c.width=864;c.height=640;const ctx=c.getContext('2d');
    const frames=[];
    b.motion.replay({sequence:seq});
    const rect=src.getBoundingClientRect(),sx=src.width/rect.width,sy=src.height/rect.height;
    let t=0;
    while(b.motion.getState().active){
      await new Promise(requestAnimationFrame);
      const s=b.motion.getState();if(s.simT<t&&s.active)continue;
      ctx.fillStyle='#f6f4ee';ctx.fillRect(0,0,c.width,c.height);
      ctx.drawImage(src,(20-rect.x)*sx,(51-rect.y)*sy,1080*sx,800*sy,0,0,c.width,c.height);
      ctx.fillStyle='#172b3d';ctx.beginPath();ctx.roundRect(20,20,172,51,10);ctx.fill();
      ctx.font='bold 23px Microsoft YaHei';ctx.fillStyle='#fff';ctx.fillText(s.stage||'复位',39,54);
      frames.push(c.toDataURL('image/jpeg',.91).split(',')[1]);t+=1/20;
    }
    return frames;
  },sequence);
  console.log(sequence,frames.length);
  for(const data of frames)fs.writeFileSync(dir+'frames/'+String(index++).padStart(4,'0')+'.jpg',Buffer.from(data,'base64'));
 }
}finally{await browser.close();}
execFileSync('ffmpeg',['-loglevel','error','-y','-framerate','20','-i',dir+'frames/%04d.jpg','-frames:v',String(index),'-c:v','libx264','-pix_fmt','yuv420p','-crf','19','-movflags','+faststart',dir+'flight.mp4']);
execFileSync('ffmpeg',['-loglevel','error','-y','-i',dir+'flight.mp4','-t','13','-filter_complex','fps=12,scale=486:360:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer','-loop','0',dir+'flight.gif']);
