#!/usr/bin/env node
// Reproducible overlap coverage; preserves the material profile byte-for-byte.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {coverBoxUnion,voxelizeSurfaces,compactVoxelBoxes} from '../src/ldraw/solid-voxel.mjs';
import {posePartBoxes,POSES} from '../src/core/part-pose.js';
import {buildPoseDatText,poseAssetFile} from '../src/ldraw/part-pose.mjs';
import {createLdrawReader,collectInstances,sha256Text} from '../src/core/minifig-native-interfaces.js';
import {buildPartFromText} from '../src/ldraw/loader.mjs';
import {effectiveLdrawOrigin} from '../src/ldraw/anchor.mjs';
const root=new URL('../',import.meta.url),source=new URL('src/core/minifig-cavity-boxes.json',root),poseSource=new URL('src/core/part-pose.js',root),output=new URL('src/core/minifig-collision-covers.json',root);
const bytes=fs.readFileSync(source),profile=JSON.parse(bytes),curated=JSON.parse(fs.readFileSync(new URL('catalog/parts.json',root))),parts={};
const reader=createLdrawReader();
for(const [id,record]of Object.entries(profile.parts)){
 collectInstances(reader,id);
 const frame=profile.frames?.[id];
 if(!frame||JSON.stringify(frame.size)!==JSON.stringify(curated.parts[id].size)||JSON.stringify(frame.ldrawOrigin)!==JSON.stringify(curated.parts[id].ldrawOrigin))throw new Error('Material coordinate frame changed; remeasure the full material profile before building covers: '+id);
 const poses=['stand-v1',...Object.keys(POSES).filter(p=>POSES[p].part===id)];
 parts[id]={};
 for(const pose of poses){
  let material;
  if(POSES[pose]?.measuredBoxes){
   const text=buildPoseDatText(pose),file=poseAssetFile(id,pose),origin=effectiveLdrawOrigin(id,curated.parts[id]);
   if(process.argv.includes('--check')){if(fs.readFileSync(file,'utf8').split('\r\n').join('\n')!==text)throw new Error('Stale pose DAT: '+file);}else{if(fs.existsSync(file))fs.readFileSync(file,'utf8');fs.writeFileSync(file,text);}
   const baked=buildPartFromText(text,{resolve:r=>reader.load(r).text,color:16,origin:[origin[0]??0,origin[1]*.4,origin[2]??0]});
   if(baked.stats.missingFiles||baked.stats.cycles||baked.stats.tooDeep||baked.stats.malformed)throw new Error('Incomplete posed source geometry: '+id+'/'+pose);
   const tris=[],surfaceSamples=[];
   for(const arr of Object.values(baked.groups))for(let i=0;i<arr.length;i+=9){
    const tri=[arr.slice(i,i+3),arr.slice(i+3,i+6),arr.slice(i+6,i+9)];
    tris.push(tri);
    for(const p of tri.concat([tri[0].map((_,k)=>(tri[0][k]+tri[1][k]+tri[2][k])/3)]))surfaceSamples.push([p[0],p[1]/.4,p[2]]);
   }
   const measured=voxelizeSurfaces(tris);
   const rawMaterial=measured.boxes.slice(0,measured.stats.materialBoxes).map(b=>[b.x0,b.x1,b.y0/.4,b.y1/.4,b.z0,b.z1]);
   material=compactVoxelBoxes(rawMaterial,{macroPitch:.05,plateY:true,surfaceSamples,sampleBin:.1});
  }else material=pose==='stand-v1'?record.boxes:posePartBoxes(record.boxes,pose,id,curated.parts[id].ldrawOrigin[1],record.boxRoles);
  const physical=material.map(([x0,x1,y0,y1,z0,z1])=>({x0,x1,y0:y0*.4,y1:y1*.4,z0,z1}));
  if(physical.some(b=>b.x1<b.x0||b.y1<b.y0||b.z1<b.z0))throw new Error('Inverted material box: '+id+'/'+pose);
  const solid=physical.filter(b=>b.x1>b.x0&&b.y1>b.y0&&b.z1>b.z0);
  const measured=coverBoxUnion(solid);measured.stats.zeroThicknessBoxes=physical.length-solid.length;
  const rawCover=measured.boxes.map(b=>[b.x0,b.x1,b.y0/.4,b.y1/.4,b.z0,b.z1]);
  const coverBoxes=compactVoxelBoxes(rawCover,{macroPitch:.05,plateY:true});
  measured.stats.coverBoxes=coverBoxes.length;
  parts[id][pose]={boxes:coverBoxes,stats:measured.stats,...(POSES[pose]?.measuredBoxes?{posedBoxes:material}:{})};
  console.log(JSON.stringify({part:id,pose,materialBoxes:material.length,...measured.stats}));
 }
}
// 文本源统一走 sha256Text（CRLF→LF 归一化），与消费端 loadCollisionCovers 同口径；
// `.dat` 碎片仍由 reader.sources() 按原始字节计算（`.gitattributes` 用 `-text` 钉死）。
const result={version:1,sourceSha256:sha256Text(bytes),catalogSourceSha256:sha256Text(fs.readFileSync(new URL('catalog/parts.json',root))),frames:profile.frames,poseSourceSha256:sha256Text(fs.readFileSync(poseSource)),poseBuilderSourceSha256:sha256Text(fs.readFileSync(new URL('src/ldraw/part-pose.mjs',root))),sourceHashes:reader.sources(),meshLoaderSha256:sha256Text(fs.readFileSync(new URL('src/ldraw/loader.mjs',root))),method:'whole material-contained cells; sequential cubic erosion; contained overlapping boxes; originals unchanged',physicalUnits:'studs',pitch:.01,tolerance:.04,parts};
const text=JSON.stringify(result)+'\n';
if(process.argv.includes('--check')){
 if(fs.readFileSync(output,'utf8').split('\r\n').join('\n')!==text)throw new Error('Collision cover data is stale; run node tools/build-minifig-collision-covers.mjs');
 console.log('Collision cover artifact reproduces exactly');
}else{fs.writeFileSync(output,text);console.log(fileURLToPath(output));}
