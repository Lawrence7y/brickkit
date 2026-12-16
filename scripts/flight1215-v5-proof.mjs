import fs from 'node:fs';
import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {createCanvas} from '@napi-rs/canvas';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const dir=fileURLToPath(new URL('../out/flight1215-v5/',import.meta.url));
const pdf=await getDocument({data:new Uint8Array(fs.readFileSync(dir+'flight.booklet.pdf')),verbosity:0}).promise;
const steps=JSON.parse(fs.readFileSync(dir+'flight.brick.json')).steps;
const samples=[2,5,27,28,33,44,46,48,59,60,86,87];
const out=createCanvas(1560,4*374),ctx=out.getContext('2d');ctx.fillStyle='#dde3e9';ctx.fillRect(0,0,out.width,out.height);
const issues=[];
for(let n=1;n<=pdf.numPages;n++){
 const page=await pdf.getPage(n);const v=page.getViewport({scale:1});
 assert.ok(Math.abs(v.width-842)<2&&Math.abs(v.height-595)<2);
 const text=(await page.getTextContent()).items.map(x=>x.str).join('').replace(/\s/g,'');
 if(n>1&&n<=steps.length+1){const st=steps[n-2];if(!text.includes(st.title.replace(/\s/g,''))||!text.includes(st.note.replace(/\s/g,'')))issues.push([n,text.slice(0,80)]);}
 const index=samples.indexOf(n);
 if(index>=0){const canvas=createCanvas(Math.ceil(v.width),Math.ceil(v.height));await page.render({canvasContext:canvas.getContext('2d'),viewport:v}).promise;ctx.drawImage(canvas,index%3*520,Math.floor(index/3)*374,514,364);if(n===48||n===44)fs.writeFileSync(dir+`page-${n}.png`,canvas.toBuffer('image/png'));}
 page.cleanup();
}
fs.writeFileSync(dir+'pdf-preview.jpg',out.toBuffer('image/jpeg',92));console.log(pdf.numPages,issues.length,issues.slice(0,3));assert.deepEqual(issues,[]);
