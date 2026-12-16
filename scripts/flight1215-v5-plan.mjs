// The step order is a build sequence. Each bench operation works on a single connected piece.
import assert from 'node:assert/strict';
import {partsConnected} from '../src/core/core.js';
export function planAssembly(m,cat){
  const pieces=new Map(m.parts.map(p=>[p.id,p])), used=new Set(), main=[], steps=[], modules=[], guide=[];
  let group,ids,az,el;
  function begin(id,label,explode,a,e=24,sub=true){
    group={id,label,explode,...(sub?{subassembly:true}:{})};modules.push(group);ids=[];az=a;el=e;
  }
  const locks=(a,b)=>{const p=pieces.get(a),q=pieces.get(b);return partsConnected(p,cat.parts[p.part],q,cat.parts[q.part]);};
  function emit(title,detail,added,visible,view,offset){
    const [a,e]=view??[az,el];const join=Boolean(offset);
    steps.push({n:steps.length+1,title,note:detail,view:{az:a,el:e},...(join?{attach:group.id}:{})});
    guide.push({title,detail,az:a,el:e,added,visible:[...visible],join,offset});
  }
  function add(list,title,detail,view){
    const added=list.split(' '), target=group.subassembly?ids:main;
    assert.ok(added.length<=2);
    for(const id of added){
      assert.ok(pieces.has(id)&&!used.has(id),id);
      assert.ok(!target.length||target.some(other=>locks(id,other)),`no support: ${id}`);
      used.add(id); target.push(id);Object.assign(pieces.get(id),{step:steps.length+1,module:group.id});
    }
    emit(title,detail,added,target,view);
  }
  function join(title,detail,view){
    assert.ok(ids.some(id=>main.some(other=>locks(id,other))),group.id);
    group.insertFrom=group.explode.map((v,i)=>i===1?v*2.5:v);
    main.push(...ids);emit(title,detail,ids,main,view,group.explode);
  }
  for(const right of [true,false]){
    const s=right?'right':'left',color=right?'红':'深色',inner=right?246:114,outer=right?65:295;
    begin(s,color+'侧机芯',right?[0,0,0]:[-6,0,0],inner,23,!right);
    const put=(names,...args)=>add(names.split(' ').map(n=>s+'-'+n).join(' '),...args);
    put('panel',color+'侧长板','把 2×6 板竖放，底孔朝自己。下端留作底座连接处。');
    put('low-f low-b','下端两只折角','占最下方两排，左右各一只。两块四凸点侧面朝外，背靠背排列。');
    put('mid','横放短板','在折角上方紧贴一块 1×2 板，覆盖第三排两个孔。');
    put('high-f high-b','上端两只折角','第四、五排照下端的方向扣好。最顶一排暂时留空。');
    put('inner','压紧内侧','2×4 板与长板底端齐平，压住下方折角、短板和上方折角的下排。');
    put('link0','叠上 2×3 板','短边与底边齐平。上方露出一排底孔。');
    put('lower-seat link1','两端各压一条','两块 1×2 短板分别占首尾两排，中间空一排。');
    if(right){put('link2','加厚上端','只在上方短板的背面再扣一块 1×2 板。');add('double-stud','双面连接片','一面扣入刚加的短板，另一面的两颗凸点朝自己，稍后合并机芯。');}
    put('cap','接长顶部','用 2×2 板压住最顶一排，另一排伸出长板。');
    put('stripe','加装顶层夹板',right?'黄色 2×2 板与上一块完全对齐，四角压平。':'深色 2×2 板与上一块完全对齐，四角压平。');
    if(right)put('neck','盖住黄板','黑色 2×2 板贴齐黄板。侧面仍能看到一条黄色细边。');
    put('roof-f roof-b','顶端短折角','用两只短折角，侧凸点分别朝前和朝后。注意与下方的长折角区分。');
    if(right)add('bore','白色通孔砖','把白砖的两颗凸点扣进短折角的上排底孔。圆孔朝上，留作灯冠插座。',[inner,48]);
    put('cheese','翻面，装侧斜坡','在长板上方露出的两个凸点上装 1×2 小斜坡。薄边朝机顶，厚边贴着长板。',[outer,26]);
    if(!right)join('合并左右机芯','对准中央双面片与顶部白砖，平行压合两半。检查通孔朝上，两侧斜坡对称。',[326,25]);
  }
  for(const front of [true,false]){
    const s=front?'front':'back',z=front?1:-1,a=front?24:204,side=front?'黄翼面':'红翼面';
    begin(s+'-frame',front?'蓝底白横梁':'白底深色横梁',[0,0,6*z],a,18);
    const put=(names,...args)=>add(names.split(' ').map(n=>s+'-'+n).join(' '),...args);
    put('beam bar','横梁中央装轴板','2×6 板横放。轴板扣在下排正中两颗凸点，横杆悬在下边。');
    put('bracket0 bracket1','两侧装桥架','两只折角紧靠横轴两端，折边向下，两个侧面凸点区朝底面。',[a,-26]);
    put('left-cap right-cap','补齐上排两端','各用一块 1×2 板横放，从外缘向中间占两格。');
    put('left right','竖放外侧长条','最左和最右各扣一条 1×4，长条上、下各伸出一格。');
    put('cover','横板锁住两条长边','2×6 盖板扣住两根竖条中间两格，上下各露出一颗凸点。');
    join('装上'+side+'横梁','横杆朝下，底板背面的两端对准机芯下方两组四凸点折角，向内压紧。',[front?58:238,-15]);
  }
  begin('ties','底面跨接板',[0,-4,0],34,-50,false);
  add('bridge0 bridge1','翻到底面，跨接前后横梁','每块 2×2 光面板各跨接两只折角。两块板之间留两格，避开横轴。');
  for(const front of [true,false]){
    const s=front?'front':'back',a=front?32:212,side=front?'黄条':'白条';
    begin(s,side+'支柱',[0,0,front?5:-5],a,30);
    const put=(names,...args)=>add(names.split(' ').map(n=>s+'-'+n).join(' '),...args);
    put('brick strip','脚掌的台阶',front?'翻到 2×4 砖底面，灰条装在靠外的一排，位于端面板下方。':'翻到 2×4 砖底面，深色条装在靠内的一排，位于夹口下方。',[a,-36]);
    put('sole','叠上'+side,'在刚装的长条下原位再叠一条，另一排保持空着。',[a,-36]);
    put('clip0 clip1','翻正，夹口朝机身','两块 1×1 水平夹装在内排中间两格，开口同向，左右各空一格。',[a+130,35]);
    put('end','外排装折角',front?'长折角直接扣在外排正中，与夹板同层。四颗侧凸点朝外。':'短折角直接扣在外排正中，与夹板同层。侧面只用一排凸点，给合拢留空间。');
    put('top','顶盖跨接两排','用 2×2 光面板同时压住两只夹板和折角，顶盖四周对齐。');
    put('face','扣上深色端面','端面板上沿贴近顶盖下沿，向下遮住砖面。不要挡住横夹。',[a,6]);
    join('扣入'+side+'支柱',`让两个夹口同时对准${front?'灰':'黄'}色横杆，从外侧向内轻压。确认支柱能绕轴转动。`,[front?62:242,-28]);
  }
  for(const front of [true,false]){
    const s=front?'front':'back',a=front?27:207,z=front?1:-1,side=front?'黄翼':'红翼';
    begin(s+'-root',side+'翼根',[0,0,z*6],a+180,23);
    const put=(names,...args)=>add(names.split(' ').map(n=>s+'-'+n).join(' '),...args);
    put('plate upper','翼根背板','2×4 横板底孔朝自己，正中扣一块 2×2 板，两边各留一列。');
    put('inner0 inner1','左右单指合页','每侧一块，单指向外伸出。两根转轴都应竖直。');
    join('安装'+side+'翼根','横板凸点向外，背面对齐机芯中段两组四凸点支架，按住横板两端压紧。',[a+33,22]);
    for(const k of [0,1]){
      const label=side+((k===0)===front?'左片':'右片');
      begin(s+'-wing'+k,label,[k?5:-5,0,0],a+180,26);
      put('wing'+k+' arm'+k,'翼尖朝外','把双指合页扣在翼板宽端背面，双指开口朝机身。斜边向上，直边向下。');
      join('接上'+label,'双指夹住翼根的单指，上下对正后向内扣合。握住合页试转，避免掰翼尖。',[a-12,21]);
    }
  }
  begin('roof','前后顶坡',[0,5,0],25,34,false);
  add('front-slope','黄翼上方装黄坡','两颗外露凸点朝下方，薄边朝灯冠。底面同时扣住左右短折角。');
  add('back-slope','转到红翼面装绿坡','与黄坡相对，薄边同样朝上。确认两面都紧贴机顶。',[205,34]);
  for(const [s,label,a,offset] of [['front','蓝圆灯',24,[0,0,5]],['back','红圆灯',204,[0,0,-5]],['left','黄方灯',294,[-5,0,0]],['right','红方灯',114,[5,0,0]]]){
    begin(s+'-light',label,offset,a,28);
    add(`${s}-center ${s}-lamp`,'灯柱与居中板','将灯柱侧面方孔扣住居中板的单颗凸点。长板横放，灯柱窄端朝上。');
    add(s+'-lens','灯柱顶端装'+label,'把透明灯片压在窄端的凸点上，检查灯柱仍垂直于长边。');
    join('安装'+label,(s==='left'||s==='right')?'装在侧长板自上往下第二排，灯片朝上，小斜坡在正上方。':'装在翼根横板下排正中，左右各留一格，灯片朝上。',[a+30,18]);
  }
  begin('crown','旋转灯冠',[0,6,0],32,45);
  add('hub hub-pin','圆砖底部装半销','短端插入圆砖底部中心孔，开槽的一端向下，留在外面。',[32,-35]);
  add('light0 light3','黄蓝灯相对','翻正圆砖，黄色和蓝色圆灯分别扣在对角。');
  add('light1 light2','补上两颗红灯','两颗红灯占剩余对角，四灯高度一致。');
  join('把灯冠插回机顶','对准白砖圆孔，竖直压入半销。检查黄色灯朝深色侧、蓝色灯朝红侧。',[32,28]);
  assert.equal(used.size,m.parts.length);assert.equal(main.length,used.size);
  m.meta.buildMode='handheld';
  m.steps=steps;m.modules=modules;m.meta.guide=guide;
}
