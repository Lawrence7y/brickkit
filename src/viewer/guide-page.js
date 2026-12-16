import { Vector3, Matrix4 } from 'three';
import { partConnectors, connectorPairMatches } from '../core/core.js';
import { cat, colorOf, esc } from './geom.js';

// Keep a newly built unit rigid. Loose pieces approach on the axis of the
// clutch they actually share with a previously installed part.
function approach(o, installed) {
  const own = partConnectors(o.p, o.def);
  for (const prev of installed) {
    const other = partConnectors(prev.p, prev.def);
    for (const [male, female, sign] of [[other,own,1],[own,other,-1]]) {
      for (const s of male.studs) {
        const receptor = female.receptors.find(r => connectorPairMatches(s,r));
        if (!receptor) continue;
        const bar = s.kind==='bar' && receptor.kind==='clip';
        if (!bar && !['top','side'].includes(s.kind)) continue;
        const dir = bar ? receptor.dir : s.dir;
        if (!/^[+-][xyz]$/.test(dir)) continue;
        const v = new Vector3();
        v[dir[1]] = (dir[0] === '+' ? 1 : -1) * sign * (bar ? -1 : 1);
        return v;
      }
    }
  }
  return null;
}

function arrow(ctx, from, to) {
  const dx=to[0]-from[0], dy=to[1]-from[1], length=Math.hypot(dx,dy);
  if (length < 35) return;
  const end=length*.9, head=Math.min(34,length*.28);
  ctx.save();ctx.translate(...from);ctx.rotate(Math.atan2(dy,dx));
  ctx.beginPath();ctx.moveTo(length*.14,-6);ctx.lineTo(end-head,-6);ctx.lineTo(end-head,-19);
  ctx.lineTo(end,0);ctx.lineTo(end-head,19);ctx.lineTo(end-head,6);ctx.lineTo(length*.14,6);ctx.closePath();
  ctx.lineJoin='round';ctx.strokeStyle='#fff';ctx.lineWidth=8;ctx.stroke();ctx.fillStyle='#de4229';ctx.fill();ctx.restore();
}

export function guidePage(book, st, i, g, foot, hint) {
  const {plan,objs}=book, current=new Set(g.added), visible=new Set(g.visible);
  const show=o=>visible.has(o.p.id), isNew=o=>current.has(o.p.id), installed=objs.filter(o=>show(o)&&!isNew(o));
  const sub=plan.subs.get(st.sub||st.attach),view={az:g.az,el:g.el};
  const pose=()=>book.pose({show,fade:o=>!isNew(o)});
  const W=1160,H=1000;
  const done=pose();
  const final=book.url(book.shot(done,{W,H,view,pad:.045,lw:2.1}));
  const moves=[];
  if (installed.length) {
    if (st.attach) {
      const box=book.pose({show:isNew});
      const delta=new Vector3(...g.offset).normalize().multiplyScalar(Math.max(6,box.getSize(new Vector3()).length()*.8));
      moves.push({center:box.getCenter(new Vector3()),delta,group:objs.filter(isNew)});
    } else for(const o of objs.filter(isNew)) {
      const delta=approach(o,installed);
      if(!delta)continue;
      const box=book.pose({show:x=>x===o});
      moves.push({center:box.getCenter(new Vector3()),delta:delta.multiplyScalar(2.8),group:[o]});
    }
  }
  let exploded='';
  if(moves.length){
    const box=pose();
    for(const move of moves)for(const o of move.group){
      o.group.matrix.premultiply(new Matrix4().makeTranslation(...move.delta.toArray()));
      o.group.matrixWorldNeedsUpdate=true;
      box.union(o.localBox.clone().applyMatrix4(o.group.matrix));
    }
    const source=book.shot(box,{W,H,view,pad:.05,lw:2.1});
    const c=document.createElement('canvas');c.width=W;c.height=H;
    const ctx=c.getContext('2d');ctx.drawImage(source,0,0);
    for(const {center,delta} of moves)arrow(ctx,book.px(center.clone().add(delta),W,H),book.px(center,W,H));
    exploded=book.url(c);
  }
  const parts=st.attach ? [{url:book.subThumb(sub.id).url,qty:1,name:sub.label}] : book.invRowsOf(p=>current.has(p.id)).map(r=>({
    url:book.partThumb(r.part,r.color,r.pose).url, qty:r.qty,
    name:`${colorOf(r.color).zh} · ${String(r.part).startsWith('bk') ? cat.parts[r.part].zh : r.part}`,
  }));
  const items=parts.map(p=>`<div class="gi-item"><img src="${p.url}" alt="${esc(p.name)}"><div><b>${p.qty}×</b><br>${esc(p.name)}</div></div>`).join('');
  const label=st.attach?'整组装回':st.sub?`单独拼装　${sub.label}　${sub.steps.indexOf(st.n)+1} / ${sub.steps.length}`:'主体拼装';
  const unsure=objs.some(o=>isNew(o)&&o.p.status!=='confirmed');
  const figure=(url,text)=>`<figure><figcaption>${text}</figcaption><img src="${url}" alt="${esc(st.title)} ${text}"></figure>`;
  return `<article class="page guide-page${st.sub?' is-sub':''}${st.attach?' is-attach':''}" data-step="${i+1}" data-az="${g.az}" data-el="${g.el}">
    <header><b>${String(st.n).padStart(2,'0')}</b><div><small>${esc(label)}</small><h3>${esc(st.title)}</h3></div><div class="gi-list">${items}</div></header>
    <div class="gi-detail">${esc(st.note)}${hint?`<span>${esc(hint)}</span>`:''}</div>
    <div class="gi-diagrams">${exploded?figure(exploded,st.attach?'对准接口':'安装方向'):''}${figure(final,exploded?'装好后':st.sub?'单独拼装':'当前状态')}</div>
    <div class="gi-key">浅色为已装部分　·　本色为本步新增${unsure?'　·　含推断件，请对照实物':''}</div>${foot()}</article>`;
}
