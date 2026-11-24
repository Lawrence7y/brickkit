import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manifestDigestOf } from '../tools/photo-loop.mjs';

test('外部掩膜声明与审查状态改变会使旧会话证据失效',()=>{
 const set={photos:[{id:'p',file:'photo.jpg',kind:'exterior',foregroundMask:{file:'mask.png',sha256:'a'.repeat(64),photoSha256:'b'.repeat(64),method:'seeded',reviewed:true}}]};
 const old=manifestDigestOf(set);
 for(const [field,value] of [['sha256','c'.repeat(64)],['file','other.png'],['reviewed',false],['photoSha256','d'.repeat(64)]]){
  const changed=structuredClone(set);changed.photos[0].foregroundMask[field]=value;
  assert.notEqual(manifestDigestOf(changed),old,field);
 }
});

test('掩膜声明不变，只替换磁盘PNG或删除文件也会使证据失效',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bk-mask-binding-'));
 try{
  // 此处只测试原始字节绑定，不把这些字节交给图像解码器。
  const file=path.join(dir,'mask.png');fs.writeFileSync(file,'mask-version-one');
  const set={photos:[{id:'p',file:'photo.jpg',foregroundMask:{file:'mask.png',sha256:'a'.repeat(64),reviewed:true}}]};
  const a=manifestDigestOf(set,dir);
  fs.writeFileSync(file,'mask-version-two');
  const b=manifestDigestOf(set,dir);assert.notEqual(a,b);
  assert.equal(path.resolve(file),path.join(dir,'mask.png'));
  fs.unlinkSync(file);assert.notEqual(manifestDigestOf(set,dir),b);
 }finally{
  assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('bk-mask-binding-'));
  fs.rmSync(dir,{recursive:true,force:true});
 }
});

test('未使用外部掩膜的原清单摘要保持不受目录参数影响',()=>{
 const set={photos:[{id:'p',file:'photo.jpg',azimuth:0,subject:[0,0,1,1]}]};
 assert.equal(manifestDigestOf(set),manifestDigestOf(set,'unused-directory'));
});
