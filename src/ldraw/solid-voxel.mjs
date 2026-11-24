// Conservative rasterization of complete LDraw material surfaces.
// All input/output coordinates use ONE physical unit (studs on all three axes).
// The caller converts catalog Y plates only at the boundary.
const axes=['x','y','z'];
const sub=(a,b)=>a.map((x,i)=>x-b[i]);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const round=x=>Math.round(x*1e10)/1e10;
export function triangleIntersectsBox(t,b,epsilon=1e-9){
 const center=axes.map(a=>(b[a+'0']+b[a+'1'])/2),extent=axes.map(a=>(b[a+'1']-b[a+'0'])/2+epsilon);
 const p=t.map(v=>sub(v,center)),edges=[sub(p[1],p[0]),sub(p[2],p[1]),sub(p[0],p[2])];
 const principal=[[1,0,0],[0,1,0],[0,0,1]];
 const directions=principal.concat([cross(edges[0],edges[1])],edges.flatMap(e=>principal.map(a=>cross(e,a))));
 for(const L of directions){
  if(dot(L,L)<1e-24)continue;
  const projection=p.map(v=>dot(v,L)),r=extent.reduce((s,x,i)=>s+x*Math.abs(L[i]),0);
  if(Math.max(...projection)<-r||Math.min(...projection)>r)return false;
 }
 return true;
}
function extract(grid,state,clip){
 const {n,origin,pitch,index}=grid,[nx,ny,nz]=n,rows=[];let cells=0;
 for(let j=0;j<ny;j++){
  const mask=new Uint8Array(nx*nz);
  for(let k=0;k<nz;k++)for(let i=0;i<nx;i++)mask[k*nx+i]=state[index(i,j,k)]===1?1:0;
  for(let k=0;k<nz;k++)for(let i=0;i<nx;i++){
   if(!mask[k*nx+i])continue;
   let width=1;while(i+width<nx&&mask[k*nx+i+width])width++;
   let depth=1;outer:while(k+depth<nz){for(let x=i;x<i+width;x++)if(!mask[(k+depth)*nx+x])break outer;depth++;}
   for(let z=k;z<k+depth;z++)for(let x=i;x<i+width;x++)mask[z*nx+x]=0;
   rows.push({i0:i,i1:i+width,k0:k,k1:k+depth,j0:j,j1:j+1});cells+=width*depth;
  }
 }
 const groups=new Map();for(const r of rows){const key=[r.i0,r.i1,r.k0,r.k1].join(',');if(!groups.has(key))groups.set(key,[]);groups.get(key).push(r);}
 const merged=[];
 for(const rs of groups.values()){let last;for(const r of rs){if(last&&last.j1===r.j0)last.j1=r.j1;else{last={...r};merged.push(last);}}}
 const boxes=merged.map(r=>({
  x0:Math.max(clip.x0,origin[0]+r.i0*pitch),x1:Math.min(clip.x1,origin[0]+r.i1*pitch),
  y0:Math.max(clip.y0,origin[1]+r.j0*pitch),y1:Math.min(clip.y1,origin[1]+r.j1*pitch),
  z0:Math.max(clip.z0,origin[2]+r.k0*pitch),z1:Math.min(clip.z1,origin[2]+r.k1*pitch),
 })).filter(b=>axes.every(a=>b[a+'1']>b[a+'0'])).map(b=>Object.fromEntries(Object.entries(b).map(([k,v])=>[k,round(v)])));
 return {boxes,cells};
}
export function erodeVoxelOccupancy(grid,state,radius){
 if(!Number.isInteger(radius)||radius<1)throw new Error('erosion radius must be a positive integer');
 const [nx,ny,nz]=grid.n;
 for(const axis of [0,1,2]){
  const next=new Uint8Array(state.length),stride=axis===0?1:axis===1?nx*nz:nx;
  for(let j=0;j<ny;j++)for(let k=0;k<nz;k++)for(let i=0;i<nx;i++){
   const q=axis===0?i:axis===1?j:k,id=grid.index(i,j,k);
   if(q<radius||q>=grid.n[axis]-radius||state[id]!==1)continue;
   let full=true;for(let d=-radius;d<=radius;d++)if(state[id+d*stride]!==1){full=false;break;}
   if(full)next[id]=1;
  }
  state=next;
 }
 return state;
}
/**
 * Surface/voxel SAT marks every intersected boundary cell. External flood fill
 * preserves open cavities; enclosed regions are conservatively material.
 * Add redundant, contained boxes covering the tolerance-eroded union, so
 * greedy subdivision cannot hide overlaps from the unchanged box predicate.
 * Open/malformed source surfaces are not repaired or certified watertight here.
 */
export function voxelizeSurfaces(triangles,{pitch=.01,tolerance=.04,maxCells=32_000_000}={}){
 if(!Number.isFinite(pitch)||pitch<=0||!Number.isFinite(tolerance)||tolerance<=0)throw new Error('pitch/tolerance must be positive finite physical lengths');
 const radius=tolerance/(2*pitch);
 if(Math.abs(radius-Math.round(radius))>1e-8||radius<1)throw new Error('pitch must exactly divide half the collision tolerance');
 if(!Array.isArray(triangles)||!triangles.length||triangles.some(t=>!Array.isArray(t)||t.length!==3||t.some(v=>!Array.isArray(v)||v.length!==3||!v.every(Number.isFinite))))throw new Error('triangles must contain finite physical 3D vertices');
 const bounds=Object.fromEntries(axes.flatMap((a,i)=>[[a+'0',Infinity],[a+'1',-Infinity]]));
 for(const t of triangles)for(const v of t)for(let a=0;a<3;a++){bounds[axes[a]+'0']=Math.min(bounds[axes[a]+'0'],v[a]);bounds[axes[a]+'1']=Math.max(bounds[axes[a]+'1'],v[a]);}
 const origin=axes.map(a=>(Math.floor(bounds[a+'0']/pitch)-2)*pitch),end=axes.map(a=>(Math.ceil(bounds[a+'1']/pitch)+2)*pitch);
 const n=end.map((v,i)=>Math.round((v-origin[i])/pitch)),total=n.reduce((a,b)=>a*b,1);
 if(!Number.isSafeInteger(total)||total>maxCells)throw new Error(`voxel cell limit exceeded: ${total} > ${maxCells}`);
 const [nx,ny,nz]=n,index=(i,j,k)=>(j*nz+k)*nx+i,state=new Uint8Array(total);
 const grid={n,origin,pitch,index},epsilon=pitch*1e-6;
 for(const t of triangles){
  const lo=[0,1,2].map(a=>Math.max(0,Math.floor((Math.min(...t.map(v=>v[a]))-origin[a]-epsilon)/pitch)));
  const hi=[0,1,2].map(a=>Math.min(n[a]-1,Math.floor((Math.max(...t.map(v=>v[a]))-origin[a]+epsilon)/pitch)));
  for(let j=lo[1];j<=hi[1];j++)for(let k=lo[2];k<=hi[2];k++)for(let i=lo[0];i<=hi[0];i++){
   const id=index(i,j,k);if(state[id]===1)continue;
   const b={x0:origin[0]+i*pitch,x1:origin[0]+(i+1)*pitch,y0:origin[1]+j*pitch,y1:origin[1]+(j+1)*pitch,z0:origin[2]+k*pitch,z1:origin[2]+(k+1)*pitch};
   if(triangleIntersectsBox(t,b,epsilon))state[id]=1;
  }
 }
 const boundaryCells=state.reduce((s,v)=>s+(v===1),0),queue=new Int32Array(total);let head=0,tail=0;
 const push=id=>{if(state[id]===0){state[id]=2;queue[tail++]=id;}};
 for(let j=0;j<ny;j++)for(let k=0;k<nz;k++){push(index(0,j,k));push(index(nx-1,j,k));}
 for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){push(index(i,j,0));push(index(i,j,nz-1));}
 for(let k=0;k<nz;k++)for(let i=0;i<nx;i++){push(index(i,0,k));push(index(i,ny-1,k));}
 while(head<tail){const id=queue[head++],i=id%nx,k=((id-i)/nx)%nz,j=(id-i-k*nx)/(nx*nz);if(i>0)push(id-1);if(i<nx-1)push(id+1);if(k>0)push(id-nx);if(k<nz-1)push(id+nx);if(j>0)push(id-nx*nz);if(j<ny-1)push(id+nx*nz);}
 let filledCells=0;for(let i=0;i<total;i++)if(state[i]===0){state[i]=1;filledCells++;}
 const material=extract(grid,state,bounds),interior=extract(grid,erodeVoxelOccupancy(grid,state,Math.round(radius)),bounds);
 if(material.cells!==boundaryCells+filledCells)throw new Error('meshing dropped occupied cells');
 const pad=tolerance/2-1e-8;
 const cover=interior.boxes.map(b=>Object.fromEntries(axes.flatMap(a=>[[a+'0',round(Math.max(bounds[a+'0'],b[a+'0']-pad))],[a+'1',round(Math.min(bounds[a+'1'],b[a+'1']+pad))]])));
 const samples=triangles.flatMap(t=>[...t,t[0].map((_,i)=>(t[0][i]+t[1][i]+t[2][i])/3),...t.map((v,j)=>v.map((x,i)=>(x+t[(j+1)%3][i])/2))]);
 let missed=0;for(const p of samples){const q=p.map((v,i)=>Math.floor((v-origin[i])/pitch));if(q.some((v,i)=>v<0||v>=n[i])||state[index(q[0],q[1],q[2])]!==1)missed++;}
 if(missed)throw new Error(`${missed}/${samples.length} official surface samples were lost`);
 return {boxes:material.boxes.concat(cover),stats:{pitch,tolerance,triangles:triangles.length,cells:total,boundaryCells,filledCells,materialCells:material.cells,interiorCells:interior.cells,materialBoxes:material.boxes.length,coverBoxes:cover.length,samples:samples.length,missedSamples:missed,bounds}};
}

/**
 * Redundant overlap coverage of an EXISTING box union, without re-meshing it.
 * Only whole grid cells contained in an individual material box are occupied.
 * Thus the reconstructed set S is a subset of the original material union.
 * Sequential cubic erosion followed by contained rectangle dilation produces
 * covers inside S. Partial boundary cells are deliberately excluded; original
 * material boxes remain unchanged, including their clipped boundary fragments.
 */
export function coverBoxUnion(boxes,{pitch=.01,tolerance=.04,maxCells=32_000_000}={}){
 const radius=tolerance/(2*pitch);
 if(!Number.isFinite(pitch)||pitch<=0||!Number.isFinite(tolerance)||tolerance<=0||!Number.isInteger(Math.round(radius))||radius<1||Math.abs(radius-Math.round(radius))>1e-8)throw new Error('pitch must exactly divide half the positive collision tolerance');
 if(!Array.isArray(boxes)||!boxes.length||boxes.some(b=>!b||axes.some(a=>!Number.isFinite(b[a+'0'])||!Number.isFinite(b[a+'1'])||b[a+'1']<=b[a+'0'])))throw new Error('material boxes must have finite positive extents');
 const bounds=Object.fromEntries(axes.flatMap(a=>[[a+'0',Math.min(...boxes.map(b=>b[a+'0']))],[a+'1',Math.max(...boxes.map(b=>b[a+'1']))]]));
 const origin=axes.map(a=>(Math.floor(bounds[a+'0']/pitch)-2)*pitch),end=axes.map(a=>(Math.ceil(bounds[a+'1']/pitch)+2)*pitch),n=end.map((v,i)=>Math.round((v-origin[i])/pitch)),total=n.reduce((a,b)=>a*b,1);
 if(!Number.isSafeInteger(total)||total>maxCells)throw new Error(`voxel cell limit exceeded: ${total} > ${maxCells}`);
 const [nx,,nz]=n,index=(i,j,k)=>(j*nz+k)*nx+i,grid={n,origin,pitch,index},state=new Uint8Array(total);
 for(const b of boxes){
  const lo=axes.map((a,i)=>Math.ceil((b[a+'0']-origin[i])/pitch-1e-8)),hi=axes.map((a,i)=>Math.floor((b[a+'1']-origin[i])/pitch+1e-8));
  for(let j=lo[1];j<hi[1];j++)for(let k=lo[2];k<hi[2];k++)for(let i=lo[0];i<hi[0];i++)state[index(i,j,k)]=1;
 }
 const interior=extract(grid,erodeVoxelOccupancy(grid,state,Math.round(radius)),bounds),pad=tolerance/2-1e-8;
 const cover=interior.boxes.map(b=>Object.fromEntries(axes.flatMap(a=>[[a+'0',round(b[a+'0']-pad)],[a+'1',round(b[a+'1']+pad)]])));
 return {boxes:cover,stats:{pitch,tolerance,cells:total,occupiedCells:state.reduce((s,v)=>s+v,0),interiorCells:interior.cells,coverBoxes:cover.length}};
}

/**
 * Inner-bounded supervoxel greedy cuboid compaction for [x0,x1,y0,y1,z0,z1] (y in plates when plateY=true).
 * Never expands outside the 0.01-stud voxel envelope, preserving tight clearances while shrinking box counts ~15-25x.
 */
export function compactVoxelBoxes(boxes,{macroPitch=.05,plateY=true,surfaceSamples=null,sampleBin=.1,splitWidthForNonWitness=0}={}){
 if(!Array.isArray(boxes)||!boxes.length)return [];
 const yScale=plateY?.4:1;
 let minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9,minZ=1e9,maxZ=-1e9;
 for(const [x0,x1,y0,y1,z0,z1] of boxes){
  if(x0<minX)minX=x0;if(x1>maxX)maxX=x1;
  if(y0*yScale<minY)minY=y0*yScale;if(y1*yScale>maxY)maxY=y1*yScale;
  if(z0<minZ)minZ=z0;if(z1>maxZ)maxZ=z1;
 }
 const ox=Math.floor(minX*100+1e-6),oy=Math.floor(minY*100+1e-6),oz=Math.floor(minZ*100+1e-6);
 const nx=Math.max(1,Math.ceil(maxX*100-1e-6)-ox),ny=Math.max(1,Math.ceil(maxY*100-1e-6)-oy),nz=Math.max(1,Math.ceil(maxZ*100-1e-6)-oz);
 const g01=new Uint8Array(nx*ny*nz);
 for(const [x0,x1,y0,y1,z0,z1] of boxes){
  const a0=Math.max(0,Math.round(x0*100)-ox),a1=Math.min(nx,Math.round(x1*100)-ox);
  const b0=Math.max(0,Math.round(y0*yScale*100)-oy),b1=Math.min(ny,Math.round(y1*yScale*100)-oy);
  const c0=Math.max(0,Math.round(z0*100)-oz),c1=Math.min(nz,Math.round(z1*100)-oz);
  for(let x=a0;x<a1;x++)for(let y=b0;y<b1;y++){
   const base=(x*ny+y)*nz;
   for(let z=c0;z<c1;z++)g01[base+z]=1;
  }
 }
 const packAtStep=S=>{
  const bx=Math.ceil(nx/S),by=Math.ceil(ny/S),bz=Math.ceil(nz/S);
  const occ=new Uint8Array(bx*by*bz),need=new Uint8Array(bx*by*bz);
  for(let i=0;i<bx;i++)for(let j=0;j<by;j++)for(let k=0;k<bz;k++){
   let sum=0,total=0;
   for(let dx=0;dx<S&&i*S+dx<nx;dx++)for(let dy=0;dy<S&&j*S+dy<ny;dy++)for(let dz=0;dz<S&&k*S+dz<nz;dz++){
    total++;if(g01[((i*S+dx)*ny+(j*S+dy))*nz+(k*S+dz)])sum++;
   }
   if(total>0&&sum===total){const id=(i*by+j)*bz+k;occ[id]=1;need[id]=1;}
  }
  const res=[];
  for(let i=0;i<bx;i++)for(let j=0;j<by;j++)for(let k=0;k<bz;k++){
   if(!need[(i*by+j)*bz+k])continue;
   let i1=i+1;while(i1<bx&&occ[(i1*by+j)*bz+k])i1++;
   let k1=k+1;ozLoop:while(k1<bz){for(let ii=i;ii<i1;ii++)if(!occ[(ii*by+j)*bz+k1])break ozLoop;k1++;}
   let j1=j+1;oyLoop:while(j1<by){for(let ii=i;ii<i1;ii++)for(let kk=k;kk<k1;kk++)if(!occ[(ii*by+j1)*bz+kk])break oyLoop;j1++;}
   for(let ii=i;ii<i1;ii++)for(let jj=j;jj<j1;jj++)for(let kk=k;kk<k1;kk++)need[(ii*by+jj)*bz+kk]=0;
   res.push([
    +((ox+i*S)/100).toFixed(4),+(Math.min(ox+nx,ox+i1*S)/100).toFixed(4),
    +(((oy+j*S)/100)/yScale).toFixed(4),+((Math.min(oy+ny,oy+j1*S)/100)/yScale).toFixed(4),
    +((oz+k*S)/100).toFixed(4),+(Math.min(oz+nz,oz+k1*S)/100).toFixed(4),
   ]);
  }
  return res;
 };
 const S0=Math.max(1,Math.round(macroPitch*100));
 let out=packAtStep(S0);
 if(!out.length&&S0>2)out=packAtStep(2);
 if(!out.length)out=packAtStep(1);
 if(Array.isArray(surfaceSamples)&&surfaceSamples.length){
  const bins=new Map();
  for(const [x,yp,z] of surfaceSamples){
   if(out.some(b=>x>=b[0]-1e-7&&x<=b[1]+1e-7&&yp>=b[2]-1e-7&&yp<=b[3]+1e-7&&z>=b[4]-1e-7&&z<=b[5]+1e-7))continue;
   const key=`${Math.floor(x/sampleBin)},${Math.floor((yp*yScale)/sampleBin)},${Math.floor(z/sampleBin)}`;
   let a=bins.get(key);
   if(!a){a=[x,x,yp,yp,z,z];bins.set(key,a);}
   else{if(x<a[0])a[0]=x;if(x>a[1])a[1]=x;if(yp<a[2])a[2]=yp;if(yp>a[3])a[3]=yp;if(z<a[4])a[4]=z;if(z>a[5])a[5]=z;}
  }
  for(const [x0,x1,y0,y1,z0,z1] of bins.values()){
   out.push([
    +(x0-.0005).toFixed(4),+(x1+.0005).toFixed(4),
    +(y0-.001).toFixed(4),+(y1+.001).toFixed(4),
    +(z0-.0005).toFixed(4),+(z1+.0005).toFixed(4),
   ]);
  }
 }
 if(splitWidthForNonWitness>0){
  const sliced=[];
  for(const b of out){
   const dx=b[1]-b[0],dy=b[3]-b[2],dz=b[5]-b[4];
   if(dx>splitWidthForNonWitness+1e-6&&dy>.100001&&dz>.040001){
    for(let x=b[0];x<b[1]-1e-9;){
     const nextX=Math.min(b[1],+(x+splitWidthForNonWitness).toFixed(4));
     sliced.push([x,nextX,b[2],b[3],b[4],b[5]]);
     x=nextX;
    }
   }else sliced.push(b);
  }
  out=sliced;
 }
 return out;
}
