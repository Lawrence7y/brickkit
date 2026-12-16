// Original reconstruction geometry, in LDU. Local +Z is the lamp's stem axis.
// The jumper is the scale reference in MVIMG_211603/211610. Mold details are inferred.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export const root=fileURLToPath(new URL('../out/flight1215-v4/parts-pack/',import.meta.url));
const definitions={
  bk1215lamp:{name:'Ribbed lamp with side socket',zh:'五环侧插灯柱（实拍建件）',kind:'snot',category:'snot',size:[1,1],h:3,noTopStuds:true,studs:0,
    sideStuds:[[0,.75,1.5,'+z']],antistudCells:[[0,0]],boxes:[[-.5,.5,0,3.125,-.5,.5],[-.39,.39,.9,2.85,.5,1.3],[-.48,.48,.675,3.075,1.3,1.5]],ldrawOrigin:[0,0,0],needsExactBoxCheck:true},
  bk1215dual:{name:'Double-sided plate 1 x 2',zh:'双面凸点片 1×2（实拍建件）',kind:'plate',category:'plate',size:[2,1],h:1,studs:2,antistudCells:[],sideStuds:[[-.5,0,0,'-y'],[.5,0,0,'-y']],ldrawOrigin:[0,1,0]},
  bk1215drum:{name:'6143 round brick with central recess',zh:'圆砖 6143（底孔校准）',kind:'round',category:'round',size:[2,2],h:3,studs:4,ldrawOrigin:[0,3,0],
    antistudCells:[[0,0],[1,0],[0,1],[1,1]],antistudCenter:true,needsExactBoxCheck:true,
    // 6143s01: stud4a starts at 18 LDU, leaving a 6 LDU deep central socket.
    boxes:[[-1,1,.75,3,-1,1],[-1,-.3,0,.75,-1,1],[.3,1,0,.75,-1,1],[-.3,.3,0,.75,-1,-.3],[-.3,.3,0,.75,.3,1]]},
  // clh6c centre is 10 LDU beyond the edge, clh4's is 6+4. Both sit 2 LDU below the top.
  bk1215single:{name:'44567a side hinge plate',zh:'侧向单指合页 44567a',kind:'clip',category:'hinge',size:[2,1],h:1,studs:2,clips:[[0,.3,1,'+z']],ldrawOrigin:[0,1,0]},
  bk1215fork:{name:'44302a hinge plate',zh:'双指合页 44302a',kind:'barplate',category:'hinge',size:[1,2],h:1,studs:2,bars:[[0,.3,1.5,'x',.45]],ldrawOrigin:[0,1,0]},
  // 4274's insertion end is -X in the official file. Register the two datums separately.
  bk1215pin:{name:'4274 half pin, longitudinal frame',zh:'半销带凸点 4274（轴向校准）',kind:'technic',category:'technic',size:[1,1],h:.25,subGrid:true,studs:1,antistudCells:[],pins:[[0,0,0,'y']],boxes:[[-.4,.4,0,.25,-.4,.4]],ldrawOrigin:[0,.25,0]},
};
function lamp(){
  const faces=[];
  const vertex=([x,y,z])=>[x,-y,-z].map(v=>+v.toFixed(5)).join(' ');
  const quad=(...pts)=>faces.push('4 16 '+pts.map(vertex).join(' '));
  const ring=(z,r,flute=0)=>Array.from({length:48},(_,i)=>{
    const a=i*Math.PI/24,rad=r+(i%2)*flute;
    return [rad*Math.cos(a),15+rad*Math.sin(a),z];
  });
  function join(a,b){for(let i=0;i<a.length;i++){const j=(i+1)%a.length;quad(a[i],a[j],b[j],b[i]);}}
  // The flat mounting face has a square recess, with a round opening in the tail.
  function side(y,r){return [[-r,y,-r],[r,y,-r],[r,y,r],[-r,y,r]];}
  const socket=6.25;
  join(side(0,socket),side(5,socket));quad(...side(5,socket));
  function strip(x0,x1,z0,z1){quad([x0,0,z0],[x1,0,z0],[x1,0,z1],[x0,0,z1]);}
  strip(-9,9,-10,-socket);strip(-9,9,socket,10);
  strip(-9,-socket,-socket,socket);strip(socket,9,-socket,socket);
  const section=(z,r)=>{
    const a=ring(z,r).slice(0,25);
    a.push([-9,0,z],[9,0,z]);return a;
  };
  let prev=section(-10,9);
  // Sweep the D-shaped end. Keep its flat face open for the jumper socket.
  const cap=(a,b)=>{
    const outer=a.slice(0,25);
    for(let i=25;i<48;i++){
      const t=i*Math.PI/24,x=Math.cos(t),y=Math.sin(t),k=Math.min(9/Math.abs(x),15/Math.abs(y));
      outer.push([x*k,15+y*k,b[0][2]]);
    }
    join(outer,b);
  };
  cap(prev,ring(-10,6));
  for(let n=0;n<5;n++)for(let j=1;j<=8;j++){
    const next=section(-10+4*n+j/2,9+Math.sin(Math.PI*j/8));
    for(let k=0;k<27;k++)if(k!==25){const u=(k+1)%27;quad(prev[k],prev[u],next[u],next[k]);}
    prev=next;
  }
  cap(prev,ring(10,7,.6));join(ring(-10,6),ring(10,6));
  join(ring(10,7,.6),ring(26,7,.6));join(ring(26,7,.6),ring(26,9.5));
  join(ring(26,9.5),ring(30,9.5));join(ring(30,9.5),ring(30,6));
  join(ring(10,6),ring(30,6));
  faces.push('1 16 0 -15 -30 1 0 0 0 0 -1 0 1 0 stud.dat');
  return faces;
}
export function install(catalog){
  const dir=path.join(root,'parts');fs.mkdirSync(dir,{recursive:true});
  const ref=(x,y,flip)=>`1 16 ${x} ${y} 0 1 0 0 0 ${flip} 0 0 0 ${flip} stud.dat`;
  const files={bk1215single:['1 16 0 0 0 1 0 0 0 1 0 0 0 1 44567a.dat'],bk1215fork:['1 16 0 0 0 0 0 1 0 1 0 -1 0 0 44302a.dat'],bk1215drum:['1 16 0 0 0 1 0 0 0 1 0 0 0 1 6143.dat'],bk1215lamp:lamp(),bk1215dual:['1 16 0 4 0 20 0 0 0 4 0 0 0 10 box.dat',...[-10,10].flatMap(x=>[ref(x,0,1),ref(x,8,-1)])],bk1215pin:['1 16 0 0 0 0 1 0 -1 0 0 0 0 1 4274.dat']};
  for(const [id,lines] of Object.entries(files))fs.writeFileSync(path.join(dir,id+'.dat'),[`0 ${definitions[id].name}`,`0 Name: ${id}.dat`,'0 Author: BrickKit','0 BFC NOCERTIFY',...lines,''].join('\n'));
  fs.writeFileSync(path.join(root,'parts.json'),JSON.stringify({parts:definitions},null,2));
  Object.assign(catalog.parts,definitions);
  return catalog;
}
