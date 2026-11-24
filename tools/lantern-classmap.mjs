
import fs from 'node:fs';
import { createRenderSession, prepareRender, rotatePrepared, extractPhotoMask, colorClassImage, COLOR_CLASS_NAMES } from '../src/core/diff.js';
import { buildModelGeometries } from '../src/ldraw/loader.mjs';
const cat = JSON.parse(fs.readFileSync('catalog/parts.json','utf8'));
const photosSet = JSON.parse(fs.readFileSync('examples/lantern.photos.gt.json','utf8'));
const model = JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const target = process.argv[3];
const baked = buildModelGeometries(model, cat);
const ses = await createRenderSession(model, baked);
const p = photosSet.photos.find(x=>x.id===target);
const A = await extractPhotoMask(fs.readFileSync('examples/lantern-photos-gt/'+p.file), { height: 512, subject: p.subject ?? null });
const az = p.id === target && Math.abs(p.elevation) >= 70 ? (p.azimuth - 45 + 360) % 360 : (p.azimuth + 345) % 360;
const rbuf = await ses.shot({ az, el: p.elevation, w: 640, h: 640, ortho: true });
const B = rotatePrepared(await prepareRender(rbuf, { height: 512 }), p.roll ?? 0);
await ses.close();
const CH = ['k','g','W','R','O','G','B','P','p'];
function mapOf(mask, classes, w, h, SX=44, SY=22) {
  const rows=[];
  for (let gy=0; gy<SY; gy++){
    let line='';
    for (let gx=0; gx<SX; gx++){
      const x0=Math.floor(gx*w/SX), x1=Math.floor((gx+1)*w/SX), y0=Math.floor(gy*h/SY), y1=Math.floor((gy+1)*h/SY);
      const votes=new Map();
      for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){const i=y*w+x; if(mask[i]){const k=classes[i]; votes.set(k,(votes.get(k)||0)+1);} }
      let best=-1,bn=0; for(const [k,v] of votes) if(v>bn){bn=v;best=k;}
      line += best<0 ? '.' : CH[best];
    }
    rows.push(line);
  }
  return rows;
}
const cls = colorClassImage(A.rgba, A.w*A.h);
const ra = mapOf(A.mask, cls, A.w, A.h);
const rb = mapOf(B.mask, B.classes, B.w, B.h);
console.log(target, 'photo', A.w+'x'+A.h, 'render', B.w+'x'+B.h, 'az', az, 'roll', p.roll);
console.log('PHOTO (left)                                        RENDER (right)');
for (let i=0;i<ra.length;i++) console.log(ra[i]+'  |  '+rb[i]);