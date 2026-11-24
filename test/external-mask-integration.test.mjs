import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { extractPhotoMask, extractPhotoMaskCached, scorePair, runDiff, calibratePhoto } from '../src/core/diff.js';
import { buildDiffProvenance, fileFingerprint } from '../src/core/diff-provenance.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mask-integration-'));
  const photo = await sharp({create:{width:6,height:4,channels:3,background:'#555555'}}).png().toBuffer();
  const make = async (x) => {
    const data = Buffer.alloc(24);
    for (let y=1;y<3;y++) for (let dx=0;dx<2;dx++) data[y*6+x+dx]=255;
    return sharp(data,{raw:{width:6,height:4,channels:1}}).png().toBuffer();
  };
  const bytes=await make(2);
  fs.writeFileSync(path.join(dir,'photo.png'),photo);
  fs.writeFileSync(path.join(dir,'mask.png'),bytes);
  const ref={file:'mask.png',sha256:sha(bytes),photoSha256:sha(photo),method:'test-independent-mask',reviewed:true};
  return {dir,photo,ref,make,cleanup(){
    assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('bk-mask-integration-'));
    fs.rmSync(dir,{recursive:true,force:true});
  }};
}

test('实拍掩膜入口保留与背景同色的实体，并携带绑定元数据',async()=>{
  const f=await fixture();try {
    const a=await extractPhotoMask(f.photo,{height:4,foregroundMask:f.ref,dir:f.dir});
    assert.equal(a.w,6); assert.equal(a.h,4);
    assert.equal(a.mask.reduce((s,v)=>s+v,0),4);
    assert.equal(a.mask[1*6+2],1); assert.equal(a.mask[0],0);
    assert.equal(a.externalMask.sha256,f.ref.sha256);
    assert.equal(a.degraded,false); assert.equal(a.maskConfidence,null);
  }finally{f.cleanup();}
});

test('缓存不能把同一照片的不同掩膜混用，磁盘掩膜被替换后也不能沿用旧缓存',async()=>{
  const f=await fixture();try {
    const a=await extractPhotoMaskCached(f.photo,{height:4,foregroundMask:f.ref,dir:f.dir});
    const b=await f.make(0);fs.writeFileSync(path.join(f.dir,'mask.png'),b);
    await assert.rejects(()=>extractPhotoMaskCached(f.photo,{height:4,foregroundMask:f.ref,dir:f.dir}),/hash|sha|哈希|指纹/i);
    const c=await extractPhotoMaskCached(f.photo,{height:4,foregroundMask:{...f.ref,sha256:sha(b)},dir:f.dir});
    assert.notDeepEqual([...a.mask],[...c.mask]);
  }finally{f.cleanup();}
});

test('scorePair使用绑定掩膜而不是重新按颜色吞掉主体',async()=>{
  const f=await fixture();try {
    const rgb=Buffer.alloc(6*4*3,255);
    for(let y=1;y<3;y++) for(let x=2;x<4;x++) for(let k=0;k<3;k++)rgb[(y*6+x)*3+k]=85;
    const render=await sharp(rgb,{raw:{width:6,height:4,channels:3}}).png().toBuffer();
    const pair=await scorePair(f.photo,render,{height:4,foregroundMask:f.ref,dir:f.dir});
    assert.equal(pair.silhouetteIoU,1);
  }finally{f.cleanup();}
});

test('不到1%的宽度拉伸也不能被当作等比缩放误差接受',async()=>{
  const f=await fixture();try{
    const photo=await sharp({create:{width:600,height:400,channels:3,background:'#555555'}}).png().toBuffer();
    const data=Buffer.alloc(597*400);
    for(let y=100;y<300;y++)for(let x=100;x<300;x++)data[y*597+x]=255;
    const bytes=await sharp(data,{raw:{width:597,height:400,channels:1}}).png().toBuffer();
    fs.writeFileSync(path.join(f.dir,'mask.png'),bytes);
    await assert.rejects(()=>extractPhotoMask(photo,{height:40,dir:f.dir,foregroundMask:{...f.ref,photoSha256:sha(photo),sha256:sha(bytes)}}),/纵横比|构图|aspect/i);
  }finally{f.cleanup();}
});

test('实际使用的不同掩膜必须形成不同的对账输入指纹',async()=>{
  const f=await fixture();try {
    const build = async ref => {
      const A=await extractPhotoMask(f.photo,{height:4,foregroundMask:ref,dir:f.dir});
      const entry={id:'front',file:'photo.png',kind:'exterior',foregroundMask:ref};
      return buildDiffProvenance({model:{parts:[]},photosSet:{photos:[entry]},traced:[{entry,outcome:'scored',externalMask:A.externalMask}],photoBytes:new Map([['front',fileFingerprint(f.photo)]])});
    };
    const a=await build(f.ref);
    const bytes=await f.make(0);fs.writeFileSync(path.join(f.dir,'mask.png'),bytes);
    const b=await build({...f.ref,sha256:sha(bytes)});
    assert.notEqual(a.inputsHash,b.inputsHash);
    assert.equal(a.photos[0].foregroundMask.actual.sha256,f.ref.sha256);
    assert.equal(b.photos[0].foregroundMask.actual.sha256,sha(bytes));
  }finally{f.cleanup();}
});

test('独立标定同样在几何烘焙和浏览器启动前验证原图绑定',async()=>{
  const f=await fixture();try{
    await assert.rejects(()=>calibratePhoto({parts:[]},{parts:{},colors:{}},path.join(f.dir,'photo.png'),{dir:f.dir,foregroundMask:{...f.ref,photoSha256:'0'.repeat(64)}}),/photo|照片|原图/i);
  }finally{f.cleanup();}
});

for(const invalid of ['unreviewed','stale'])test(`runDiff在启动浏览器前拒绝${invalid}掩膜，不能形成验收绿灯`,async()=>{
  const f=await fixture();try {
    const ref=invalid==='unreviewed'?{...f.ref,reviewed:false}:{...f.ref,photoSha256:'0'.repeat(64)};
    const photos={photos:[{id:'front',file:'photo.png',kind:'exterior',azimuth:0,elevation:0,foregroundMask:ref}]};
    await assert.rejects(()=>runDiff({parts:[]},{parts:{},colors:{}},photos,f.dir,{geom:'param',outDir:path.join(f.dir,'out')}),
      invalid==='unreviewed'?/review|审查|审核/i:/photo|照片|原图/i);
    assert.equal(fs.existsSync(path.join(f.dir,'out','report.json')),false);
  }finally{f.cleanup();}
});
