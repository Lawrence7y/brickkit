# 3D 展示态阶段动画与乐高积木 VFX 设计规格书

- **日期**：2026-12-08
- **适用范围**：`src/editor/showcase-motion.js`、`src/editor/showcase/*`、`src/viewer/main.js`、`src/viewer/template.html`、`docs/数据格式.md`、`dist/viewer.html`
- **状态**：已实现并验收（`main@45e26368`，单元测试 35/35 + Playwright E2E 2/2 + 全量 E2E 142/142 全绿）

---

## 1. 目标与非目标

### 1.1 目标
1. 将现有展示态「持续性原地行驶/持续自转」升级为**阶段性电影感动作**：进入 3D 展示态快速完成一次特色入场 → 回归完全静止 → 连续 **12 秒无用户交互**后自动触发一次阶段性彩蛋（离场/重入或展姿）→ 再次静止并重置计时。
2. 完整实现用户定调的三大标杆品类剧本与两项全品类横切特性：
   - **车辆（`vehicle`）**：屏幕左侧高速切入 → 向侧后方偏转甩尾 → **270° 漂移回旋**（峰值切入**子弹时间**，左右后轮爆出多层**乐高圆板白色胎烟**，警灯闪烁）→ 车头正对用户刹停回弹；闲置触发「原地拉转速闪灯 → 漂移退场 → 270° 漂移返场」。
   - **飞机（`aircraft`）**：高空右→左通场（尾喷口喷出乐高尾焰与烟粒，过中线时**向用户侧大角度倾斜亮出机背**，双翼尖拉出**两道白色空气划痕**，倾斜峰值切入**子弹时间**）→ 左侧**更低高度**平飞进近降落；闲置触发「加力起飞离场 → 右→左倾斜子弹时间通场 + 低空降落」。
   - **火箭（`rocket`）**：上方垂直反推着陆（底部乐高火焰柱 + 地面翻涌白烟圈，触地悬停瞬间切入**子弹时间**）→ 缓冲落地熄火；闲置触发「倒计时震颤漫烟 → 点火升空离场 → 反推着陆返场」。
   - **人仔打招呼（全品类横切）**：自动识别人仔零件组（腿/躯干/头/帽）及正上方可掀车顶盖；入场刹停/落地后俏皮掀盖探身、转向用户点头 + 掀帽/摆身挥手致意，随后归位。
   - **随机趣味事件（全品类横切）**：以车辆漂移撞倒路边独立路障锥（如 `propObjs` 锥桶）为代表，按 ~45% 概率在甩尾时扫飞路障锥做刚体抛物线翻滚弹跳（若命中在子弹时间窗口内则同步慢放），下一次复位平滑立回。
3. **双层混合自动识别**：支持 `.brick.json` 可选 `showcase` 声明式覆盖；缺省时由离线启发式分类器依据纯几何比例、零件能力与 `mechanisms` 自动归类为 `vehicle` / `aircraft` / `rocket` / `creature` / `architecture` 并自动定位全部特效锚点，**零模型名/套装号硬编码**。
4. **纯乐高积木美学 VFX**：全部火焰、胎烟、尾烟、烟圈、翼尖划痕均由低面数 Three.js 乐高积木原语（圆板/凸点柱/圆锥/细带）对象池构成，零外部贴图资产，切换模型完整释放 GPU 资源。
5. **交互优先与确定性隔离**：任意用户交互立即平滑交回控制权；无头 `SHOT` 渲染（`brickkit render` / `diff`）与 `prefers-reduced-motion` 下完全关闭，确保正交投影与基准 100% 确定性。

### 1.2 非目标
- 不修改现有 `.brick.json` 零件静态坐标、不做物理碰撞求解器、不引入第三方动画库（GSAP 等）。
- 不在搭建态（`build`）、说明书态（`book`）、爆炸展开（`explode > 0`）或分步回放（`stepIdx < last`）中触发展示演出。
- 不改变 `brickkit validate`、`brickkit diff`、`brickkit render` 的任何计算口径。

---

## 2. 总体架构与文件边界

为严守 `test/m4-optimizations.test.mjs` 的 F22 行数上限（`src/viewer/main.js <= 6300` 行，当前 6,242 行）及 `test/phase7-hygiene-and-ceilings.test.mjs` 的零套装名硬编码禁令，将展示动画系统按单一职责拆分为 4 个纯模块，统一经由 `src/editor/showcase-motion.js` 薄门面暴露给 `src/viewer/main.js`：

```text
src/editor/showcase-motion.js          # 兼容门面（< 180 行）：装配 4 个模块，暴露原有 API + 新扩展方法
src/editor/showcase/
  ├── classifier.js                    # 纯 JS 双层分类器 + 零件角色分组 + 特效锚点提取（零 WebGL 依赖，可 Node 单测）
  ├── director.js                      # 阶段状态机 + 12s 闲置计时 + 子弹时间曲线引擎 + 平滑中断（零 WebGL 依赖，可 Node 单测）
  ├── choreography.js                  # 5 套品类运动学剧本 + 人仔打招呼 + 路障撞击随机物理事件（仅依赖轻量向量/矩阵运算，可 Node 单测）
  └── lego-vfx.js                      # Three.js 纯乐高积木风格对象池 VFX（胎烟/尾焰/尾烟/烟圈/翼尖双划痕/警灯脉冲）
```

`src/viewer/main.js` 仅做最小接入（净增 ≤ 25 行）：
1. 创建 `showcaseMotion` 时传入 `{ root, triGrid, camera, controls, getCameraBasis, onRequestFrontView, onDirty }`。
2. 首次进入展示态（`!SHOT && !reduceMotion() && display.mode === '3d'`）触发 `showcaseMotion.playEntrance()`；当 `!userMoved.v` 且 URL 未显式指定 `?az=`/`?el=` 时，允许车辆等需要正面停靠的品类将展示初始机位对齐至模型正面微俯角（`frontAz`, `el = 22°`），使最终停靠姿态与静息几何 `Identity` 完全重合。
3. 用户任意 `pointerdown` / `wheel` / `keydown`（非纯修饰键）或 `controls.start` 事件：调用 `markDisplayActivity()` 并在演出进行中平滑中断 `showcaseMotion.interrupt()`。
4. 12 秒无操作触发 `showcaseMotion.playIdleCue()`（仅当未静音、未爆炸、处于完整步骤、处于 `display/3d` 且 `!SHOT && !reduceMotion()`）。
5. 复用并升级 `#btn-motion` 控件及 `window.__bk.motion` 调试接口。

---

## 3. 双层识别与数据格式（`classifier.js`）

### 3.1 `.brick.json` 可选 `showcase` 字段（100% 向后兼容）
可在模型顶层（与 `meta`、`parts`、`mechanisms` 同级）声明可选字段 `showcase`：

```json
{
  "showcase": {
    "archetype": "vehicle | aircraft | rocket | creature | architecture | none",
    "bulletTime": true,
    "events": {
      "knockProp": 0.45,
      "minifigWave": true
    },
    "anchors": {
      "nozzles": [[0, 2, -6]],
      "wingtips": [[-8, 3, -1], [8, 3, -1]],
      "thrusters": [[0, 0, 0]]
    }
  }
}
```

- 字段全部可选；缺省属性自动回退至离线分类器推断值。
- 当 `showcase.archetype === 'none'` 时，跳过一切展示动作与特效。
- 同步更新 `docs/数据格式.md` 说明该可选字段。

### 3.2 离线几何与零件能力分类器（无硬编码模型名）
输入：`objs`（含静息世界包围盒 `boxes`、零件号 `part`、颜色 `color`、目录定义 `def`）、`model.meta.front`、`model.mechanisms`、`model.showcase`。

1. **基础坐标系提取**：
   - `fwd` 由 `model.meta.front`（`+x / -x / +z / -z`，缺省 `+z`）决定；
   - `up = (0, 1, 0)`，`right = normalize(fwd × up)`，`axleAxis = normalize(up × fwd)`。
2. **品类判定优先级（按置信度顺序）**：
   - **`vehicle`**：命中轮/胎零件（`def.kind === 'wheel'` 或 `def.wheel` 或 `WHEEL_PART_IDS` 或正则命中且排除 `steering/mudguard/arch/axle/bracket`）数量 `≥ 2`。
   - **`aircraft`**：非 `vehicle`；且满足下列之一：
     - 含楔形机翼零件（`def.kind === 'wedge'` 或翼板族 `41769/41770/24299/24307/43722/43723/54383/54384/48183/30355/30356` ≥ 2）且横向翼展 `span / bodyLen ≥ 0.72`；或
     - 横向翼展 `span / bodyLen ≥ 1.05` 且横向截面较扁（`height / span ≤ 0.55`）且机身沿 `fwd` 具有尾喷口/圆锥或对称翼尖。
   - **`rocket`**：非 `vehicle` / `aircraft`；竖直瘦高（`height / max(width, depth) ≥ 1.9`）且圆柱/圆锥/圆砖占比 `≥ 0.30` 或顶部收窄（顶 25% 截面积 `≤ 0.45 ×` 中部截面积）且底部存在尾焰/圆锥/安定翼结构。
   - **`creature`**：非上述三类；且存在 `mechanisms.length ≥ 1`（排除纯门/窗开合）或高度与进深比符合立姿机甲/生物特征且无封闭建筑屋顶。
   - **`architecture`**：其余模型（建筑、灯笼、雕塑、静态摆件），含可选门/窗机关与透明发光芯。
3. **自动分组与锚点提取**：
   - **轮组与车体/道具分离（`vehicle`）**：共轴合并轮辋+轮胎为 `wheelGroups[]`，按沿 `fwd` 投影区分 `frontWheels` 与 `rearWheels`（用于后轮接地点胎烟发射）；基于静息包围盒 0.32 格邻接连通性区分主体 `bodyObjs` 与独立地面散件 `propObjs`（按连通块合并为 `propClusters[]`，例如单个路障锥的 `coneBase + cone` 合成一个整体刚体！）。
   - **灯件识别（全品类）**：筛选透明高亮色（LDraw 透明蓝 `33/43`、透明红 `36`、透明橙 `38/57`、透明黄 `46`、透明白 `40/47`）且位于车身顶部（`y ≥ bodyMinY + 0.72 * bodyH`）或前后保险杠外缘的零件作为 `lightObjs[]`；若同时存在红/蓝或位于车顶中央（高处 `y ≥ 0.82 * bodyH`），标记为 `hasEmergencyLightbar = true`。
   - **尾喷口与翼尖锚点（`aircraft`）**：
     - `nozzleAnchors[]`：机身尾部最后 20%（沿 `-fwd`）的圆锥/圆柱/圆板/斜喷口零件中心；若未命中则回退至机尾中轴线处 1 个默认尾喷口。
     - `wingtipAnchors[]`：沿 `+right` 与 `-right` 距离中轴线最远的左右两颗实体零件外缘端点（共 2 个，对称校准 y/fwd 高度）。
   - **火箭底部主喷口（`rocket`）**：底部 18% 高度内最底端圆锥/圆柱零件底面中心；若无则取底面中心。
   - **人仔与车顶盖（全品类横切）**：
     - 识别 `def.kind === 'minifig'` 或人仔标准件集合（`73200/76382/3626b/11303/973/970/...`），按空间邻接聚为 `minifigGroups[]`，每个组细分 `legs` / `torso` / `head` / `hat` 子角色。
     - 若人仔头顶正上方存在覆盖整个座舱顶部的板/车顶件及其上方附属灯件（如 `98281` + `2431`），将其归入该人仔关联的 `canopyObjs[]`（仅在打招呼时短暂俏皮掀开 ~22° 再合拢）。

---

## 4. 阶段状态机与子弹时间引擎（`director.js`）

### 4.1 状态流转
```text
          playEntrance()            done
[idle] ─────────────────► [entrance] ───► [rest]
                             │              │ ▲
               interrupt()   │              │ │ done
                             ▼              │ │
                        [returning] ────────┘ │ (12s 无交互)
                             ▲                ▼
               interrupt()   └────────── [idle_cue]
```

| 状态 | 含义 | 退出条件 |
|---|---|---|
| `idle` | 尚未进入展示态、已切换至非 3D 模式、或处于 `SHOT` / `reduceMotion` | 切入 3D 展示态且非静音 → `entrance` |
| `entrance` | 播放入场剧本（车辆/飞机/火箭/生物/建筑） | 剧本自然结束 → `rest`（记录 `restEnteredAt`）；交互 → `returning` |
| `rest` | 完全静止零计算（`update()` 返回 `false`，不触发 `requestRender()`） | 无交互满 `12,000ms` 且未静音 → `idle_cue`；手动点重播 → `entrance` |
| `idle_cue` | 播放闲置彩蛋剧本（退场 + 返场，或展姿） | 自然结束 → `rest`（重置 `restEnteredAt`）；交互 → `returning` |
| `returning` | 用户打断后在 `0.28s` 内用指数缓动将变换、道具、粒子归零并清空 VFX | 归零完成 → `rest`（若 `immediate: true` 则 0ms 瞬时完成） |

- **静音（`muted`）语义**：仅关闭「自动入场」与「12s 自动闲置触发」，用户仍可随时点击「重播」手动播放一次。

### 4.2 统一子弹时间（Bullet-Time）公式
每个剧本在仿真时间轴上声明 0 或 1 个慢放窗口 `{ simStart, simEnd, minScale = 0.20, rampFrac = 0.25 }`（典型窗口宽度 `W = simEnd - simStart = 0.20s`）：
- 当仿真时间 `simT` 处于 `[simStart, simEnd]` 内，令归一化相位 `u = (simT - simStart) / W ∈ [0, 1]`：
  - 入场斜坡 `u ∈ [0, rampFrac]`：用五次 Hermite 缓动将 `timeScale` 从 `1.0` 平滑降至 `minScale`（0.20×）；
  - 平台段 `u ∈ [rampFrac, 1 - rampFrac]`：恒定 `timeScale = minScale`（0.20×）；
  - 出场斜坡 `u ∈ [1 - rampFrac, 1]`：用五次 Hermite 缓动将 `timeScale` 从 `minScale` 平滑拉回 `1.0`。
  - 对 `W = 0.20s, minScale = 0.20, rampFrac = 0.25` 的窗口：中段 `0.10s` 仿真时间展宽为 `0.50s` 真实时间，加两端斜坡共约 `0.69s` 真实时间（额外增加 ~`0.49s` 真实观感），丝滑出入绝无卡顿。
- 单帧步进：`realDt = clamp(dt, 0, 0.05)`，`simDt = realDt * timeScale`，`btIntensity = (1 - timeScale) / (1 - minScale) ∈ [0, 1]`。
- **全要素同步**：车身/机身姿态、轮组自转、人仔动画、被撞飞路障锥的抛物线重力积分、以及所有乐高粒子的位移与缩放全部使用 `simDt`，确保子弹时间内烟雾、火焰、翼尖划痕与飞出的路障锥浑然一体。

---

## 5. 品类剧本与横切事件设计（`choreography.js`）

所有空间轨迹基于 `bodyBox` 特征尺度 `S = max(width, length, height, 6)` 自适应缩放，并投影到当前相机水平正交基 `(toUser, screenRight, up)` 上，使任意大小模型与任意展示视角都具有一致的构图比例。

### 5.1 车辆（`vehicle`）
- **初始展示视角与终态朝向**：
  - 首次加载展示态且 `!userMoved.v`、无 URL `?az=`/`?el=` 参数时，将展示初始视角对齐至 `az = frontAz`（令 `meta.front` 正对用户）、`el = 22°`。此时入场结束恰好以 `motionMat = Identity` 停在舞台中央、车头直视用户，零跳变。
  - 若用户已手动旋转过视角后再触发 `replay` 或 `12s idle_cue`，则以当前相机的水平基 `(toUser, screenRight)` 实时计算 270° 漂移轨迹，使车头仍精确停在正对当前用户的朝向（以 `restYawOffset` 柔和保持在展示态，切入搭建/图纸/爆炸/分步或重置视角时立刻归零回 `Identity`）。
- **入场剧本（无/有人仔总仿真时长 `1.72s / 2.25s`，含子弹时间约 `2.21s / 2.74s` 真实时间）**：
  1. **高速切入（`0.00–0.42s`）**：起点在屏幕左侧 `(-2.1*S * screenRight, +0.15*S * toUser)`，车头朝右（`+screenRight`，3 点钟方向），高速冲向中心，轮胎高速滚动、车身轻微抬头后仰（加速俯仰）。
  2. **侧后方甩尾偏转（`0.42–0.78s`）**：接近中心前弧线拉向屏幕侧后方（`-toUser` 方向，12 点钟方向），车尾开始向外甩出、侧滑角（车身朝向与速度切线夹角）拉升至 ~42°。
  3. **270° 漂移回旋 + 子弹时间（`0.78–1.42s`）**：
     - 车体绕中心完成余下回旋（3 点 → 12 点 → 9 点 → **6 点正对用户**，累计逆时针转过精确 **270°**），采用正向过度转向角（`body.yaw = targetYaw + velYaw + slip`，车头始终领先速度切线切向弯心、车尾甩向弯外）；
     - **子弹时间窗口**落在侧滑角最大、车头前 3/4 正掠过镜头的高光区间（`simT ∈ [0.92, 1.12]`，`minScale = 0.20, rampFrac = 0.25`，真实拉长 ~0.69s）；
     - 漂移全程左右后轮接地点持续发射密集多层**乐高 1×1 圆板/凸点白色胎烟**；警灯高光脉冲交替闪烁；车身随离心力向外侧倾（`roll = +0.14`）。
  4. **刹停回弹（`1.42–1.72s`）**：车头沿中轴直线锁定 `6 点钟` 正对用户停住，胎烟收停并渐散；车身做一次沉稳单次阻尼点头与柔和侧倾回正（无高频抽动）后完全静止。
  5. **人仔致意尾声（`1.72–2.25s`，若检测到人仔）**：见 §5.6（尾段 `u = 0.90` 前完成合盖落座，留 10% 静止缓冲，自然收尾时定格精确终态无 1 帧闪现）。
- **闲置彩蛋剧本（12s 触发）**：
  1. 原地引擎预热高频微震 + 警灯快闪 + 后轮冒出两团起步白烟（`0.45s`）；
  2. 原地猛甩尾 **90° 加速漂移退场**，拖着胎烟冲出屏幕右侧（`0.85s`）；
  3. 幕外静默停顿（`0.25s`）；
  4. 完整执行一次上述 **270° 漂移入场**（含子弹时间与随机撞路障判定）回到用户面前停稳。

### 5.2 飞机（`aircraft`）
- **入场剧本（总仿真时长 `2.60s`，含子弹时间约 `3.09s` 真实时间）**：
  1. **高空右 → 左通场（`0.00–1.25s`）**：
     - 从右侧高位 `(+2.4*S * screenRight, +0.95*S * up, -0.35*S * toUser)` 高速飞向左侧，机头朝向飞行切线（`-screenRight`）；
     - **尾喷口特效**：`nozzleAnchors` 持续喷出乐高半透明圆锥尾焰（橙/黄/蓝核心）与灰白圆板烟粒拖尾；
     - **向用户侧大角度倾斜**：飞过中央区间时机身绕纵轴向用户侧滚转 **`55°`**（将整个机背与机翼上表面正面向用户亮出）；
     - **翼尖双划痕**：左右 `wingtipAnchors` 实时拉出**两道清晰细长的白色空气划痕丝带**（滚转与过载最大时透明度与锐度最高）；
     - **子弹时间窗口**：落在倾斜达峰值、机背正对用户的中心瞬间（`simT ∈ [0.52, 0.72]`，`minScale = 0.20, rampFrac = 0.25`，真实拉长 ~0.69s），随后恢复 1.0× 加速冲出屏幕左侧。
  2. **幕外转弯停顿（`1.25–1.50s`）**：尾迹收尾消散。
  3. **低空左 → 中降落（`1.50–2.60s`）**：
     - 从左侧**更低高度** `(-2.2*S * screenRight, +0.36*S * up)` 平稳切入（明显低于第一遍的 `+0.95*S`）；
     - 尾焰收弱为怠速微烟、翼尖划痕消退；临近中心时减速并机头上仰拉平（flare ~8°），顺滑对准展示停靠朝向触地，完成一次轻柔接地缓冲回弹后静止。
- **闲置彩蛋剧本（12s 触发）**：
  - 原地加力喷火喷烟（`0.40s`）→ 短距抬头起飞斜冲出屏幕右上角（`0.80s`）→ 短停 `0.25s` → 完整再走一遍「高空右→左倾斜子弹时间通场 + 左侧低空降落」。

### 5.3 火箭（`rocket`）
- **入场剧本（总仿真时长 `2.20s`，含子弹时间约 `2.69s` 真实时间）**：
  1. **高空反推下降（`0.00–1.45s`）**：从正上方 `+2.3*S * up` 带极轻微姿态修正摆动垂直下降；底部 `thrusterAnchors` 持续喷出向下高速射出的**乐高红/橙/黄圆锥与圆柱火焰柱**。
  2. **触地悬停子弹时间 + 白烟圈（`0.85–1.55s`）**：距地 `0.35*S` 起，尾流冲击地面向四周 360° 翻涌扩散多层**乐高圆板白烟圈**；在即将触地的悬停瞬间（`simT ∈ [1.12, 1.32]`，`minScale = 0.20, rampFrac = 0.25`，真实拉长 ~0.69s）切入 **0.20× 子弹时间**，火焰柱与向外炸开的乐高白烟圈在慢放中极具张力。
  3. **着陆熄火（`1.55–2.20s`）**：平稳落座原点，做一次沉稳的底盘压缩回弹，火焰快速收灭、地面白烟圈缓慢消散，回归静止。
- **闲置彩蛋剧本（12s 触发）**：
  - 发射前倒计时高频微震 + 底部漫溢低空乐高白烟（`0.65s`）→ 主引擎全力点火喷火垂直加速冲出屏幕顶部（`0.85s`）→ 短停 `0.35s` → 从上方完整执行一次反推着陆回来。

### 5.4 自动识别品类（`creature` / `architecture`）
- **`creature`（机甲/动物/生物）**：
  - *入场*：从微高处轻快跃落至舞台中心（带英雄式下蹲缓冲 + 可选 0.25s 轻微慢放落地），随后临时驱动自身 `mechanisms` 做一次无持久化展示摆动（如振翅、抬臂挥动、张口，不修改 `model.mechanisms[].pose`）并优雅回正。
  - *闲置 12s*：原地做一次警觉转头/挥臂或振翅小动作，不离场、不干扰视角。
- **`architecture`（建筑/灯笼/通用展品）**：
  - *入场*：干净利落的垂直微落台（`0.45*S` → `0`）+ 轻微回弹定稳；若含透明件则做一次柔和的暖光脉冲呼吸。
  - *闲置 12s*：透明窗/灯芯温柔闪烁呼吸，或将门/窗类 `mechanisms` 轻微开合窥探一次后合拢。

### 5.5 随机趣味事件：车辆漂移撞倒路障锥
- **触发条件**：`archetype === 'vehicle'` 且 `propClusters.length >= 1` 且 `events.knockProp > 0`（默认概率 `0.45`，支持通过 `window.brickkit.motion.replay({ forceKnockProp: true })` 确定性触发供测试验证）。
- **物理与视觉表现**：
  - 每次入场或闲置返场开局抽取是否触发及目标路障块（优先选取离漂移弧外缘最近的 1 个锥桶，其余锥桶保持静止）；
  - 当车尾在漂移段（约 `simT ≈ 0.88–0.98s`，恰好紧邻或进入子弹时间窗口！）掠过该锥桶时，触发刚体撞击：赋予锥桶沿切线向外上方飞出的初速度、3 轴角速度与重力加速度；
  - 撞击地面 `y = propGroundY` 时发生 2 次衰减弹跳（恢复系数 `0.42`）并斜倒停在舞台边缘不飞出失控；
  - 全程采用统一 `simDt` 积分——若命中发生在子弹时间，锥桶会跟着车身与胎烟一起**慢动作腾空翻滚**；
  - 车辆进入下一轮演出或用户打断复位时，倒地锥桶在 `0.28s` 内平滑翻正滑回原始坐标。

### 5.6 全品类横切动作：人仔打招呼
- **触发条件**：`minifigGroups.length >= 1` 且 `events.minifigWave !== false`。
- **动作编排（时长 ~0.55s，衔接在入场刹停/落地后，及偶尔的闲置结尾）**：
  1. 若头顶存在关联 `canopyObjs`（如警车车顶 `98281` + 警灯 `2431`），以车顶后缘为铰链轻巧掀起 `~24°`（`0.12s`）；
  2. 人仔 `torso + head + hat` 整体轻快上探 `0.35` 格（仿佛从驾驶舱探出头），并朝向用户方向偏转；
  3. `head` 做 1 次友好点头 + 轻微歪头，`hat` 在顶点微微俏皮上抬 `0.18` 格并微倾（经典乐高「掀帽致意」感），`torso` 伴随左右轻摆挥手律动（2 个节拍）；
  4. 顺滑落回原位，车顶盖轻巧合拢归零（`motionMat = Identity`）。
  - 对于敞篷车或独立站立人仔（无 `canopyObjs`），直接执行轻跳 + 转向用户 + 点头掀帽摆身挥手。

---

## 6. 纯乐高积木 VFX 系统（`lego-vfx.js`）

全部特效挂载于独立 `vfxGroup`（挂在 `root` 下，所有 Mesh 均设 `mesh.raycast = () => {}` 不阻塞选件点选），严格遵循对象池复用原则：

| 特效类型 | 几何原语（纯乐高风格） | 材质与配色 | 池容量与行为 |
|---|---|---|---|
| **轮胎烟雾**（车辆） | 低面数 1×1 圆板 + 顶部微凸点（`CylinderGeometry` 合并） | 哑光白/极浅灰 `MeshStandardMaterial`，粗糙度 `0.85`，透明度渐隐 | 池 48 个；后轮接地点喷出，随机微旋、尺寸先膨大（0.45→1.35）再消散、缓慢上浮 |
| **喷气/火箭尾焰**（飞机/火箭） | 1×1 圆锥 + 1×1 圆砖叠层原语 | 高亮半透明橙/黄/蓝（带 `emissive` 微辉光，无需后处理） | 池 36 个；沿喷口反方向高速喷射并迅速收缩渐隐 |
| **喷气尾烟 / 火箭烟圈**（飞机/火箭） | 1×1 圆板/凸点团 | 浅灰/乳白半透明积木塑料 | 池 64 个；飞机向后拖尾扩散；火箭触地沿径向 360° 贴地外扩翻滚上升 |
| **翼尖双空气划痕**（飞机） | 两条动态环形缓冲 `BufferGeometry` 细窄丝带（每侧 28 段采样历史翼尖世界坐标） | 半透明亮白平滑衰减，中心实边缘淡 | 固定 2 条双侧丝带；仅在大速度与向用户侧滚转时高亮，降落阶段渐隐清空 |
| **灯件脉冲**（警车/灯笼/建筑） | 不新增冗余几何，在演出期间给 `lightObjs` 的临时材质副本或轻量叠加发光罩施加红/蓝交替或暖光脉冲 | 复用原 LDraw 色号，结束 100% 恢复原材质属性 | 零材质泄漏，复位时严格恢复静息状态 |

---

## 7. UI 控件、接口兼容与边界保障

1. **按钮与交互（`template.html` + `main.js`）**：
   - 将现有 `#btn-motion` 文案升级为清晰的阶段控制：默认展示「演示」（播放中显示「停止」），同时在旁提供静音开关 `#btn-motion-mute`（「自动 / 静音」，`aria-pressed` 同步状态）用于关闭/开启 12s 自动触发。
   - 保持 `window.brickkit.motion` 原有 `start / stop / toggle / getState` 100% 兼容，新增：
     - `replay(opts)`：立刻重播一次入场动画（支持 `{ forceKnockProp, forceArchetype }` 供自动化测试使用）；
     - `playIdleCue(opts)`：立刻触发一次闲置彩蛋；
     - `interrupt()`：平滑打断并归零；
     - `setMuted(bool)`：切换自动触发静音态；
     - `getState()` 返回 `{ active, running, phase, mode, archetype, muted, simT, timeScale, btIntensity, bulletTimeActive, wheelGroups, props, hasMinifig, knockedProp, activeParticles, activeTrails }`。
2. **错误处理与边界兜底**：
   - 任意零件缺 `localBox` 或退化包围盒（零体积）时安全跳过该件锚点计算，不抛异常。
   - 切模型（`loadModel` / `rebuild`）立即清空所有粒子池、翼尖缓冲与临时状态，再重建分类结果；销毁时调用 `dispose()` 释放所有共享几何与材质。
   - 浏览器切后台导致 `dt` 骤增（如 `dt = 5s`）：强制 `clamp(dt, 0, 0.05)`，避免模型瞬间飞出或粒子爆帧。
   - `SHOT` 模式（无头 `render`/`diff`）与 `reduceMotion()` 下 `rebuild()` 照常分类但不启动任何动画，`update()` 恒返回 `false`，保证零帧干扰。

---

## 8. 验证与验收标准

1. **单元测试（纯 Node，`test/showcase-fx.test.mjs`）**：
   - **分类器**：实测 `examples/60239.brick.json` → `vehicle`（含 4 轮组、2 个独立锥桶道具簇、1 个人仔组 + 车顶盖、高处警灯）；合成固定翼飞机 → `aircraft`（含尾喷口 + 左右翼尖 2 锚点）；合成火箭 → `rocket`（含底部主喷口）；`examples/mecha.brick.json` / `31062-bird.brick.json` → `creature`；`examples/cottage.brick.json` / `lantern.reconstructed.v10.brick.json` → `architecture`；显式 `model.showcase.archetype` 覆盖生效且 `archetype: 'none'` 禁用。
   - **导演与子弹时间**：验证 `entrance → rest → (12s) → idle_cue → rest` 完整流转；验证子弹时间窗口内 `timeScale` 平滑降至 `~0.20` 且拉长真实时长；验证 `interrupt()` 在 `0.28s` 内归零、`stop({ immediate: true })` 瞬时归零；验证 `muted` 与 `reduceMotion` 行为。
   - **剧本运动学与随机事件**：
     - 车辆：起于屏幕左侧、漂移累计偏航角 = `270° ± 1°`、结束时车头精确对齐 `meta.front` 且所有零件回 `Identity`；`forceKnockProp: true` 时路障锥产生有效抛物线位移与弹跳并在复位后归零；人仔与车顶在尾声产生有效位移并归零。
     - 飞机：通场段高度明显高于降落段（`flybyY > landingY * 1.8`）、中段滚转角向用户侧达到 `~55°`、翼尖轨迹点有效更新、结束归零。
     - 火箭：从上方降落、触地前触发子弹时间、落地归零。
2. **仓库门禁与静态扫描**：
   - `node --test test/m4-optimizations.test.mjs` 通过（`src/viewer/main.js <= 6300` 行）。
   - `node --test test/phase7-hygiene-and-ceilings.test.mjs` 通过（`src/` 下零套装名/套装号硬编码）。
   - `npm run build` 干净重建 `dist/viewer.html`。
3. **浏览器 E2E（Playwright，新增测试 + 全量 `npm run test:e2e`）**：
   - 加载 `dist/viewer.html`（`60239` 默认展示态）：确认自动进入 `entrance` 阶段、期间 `bulletTimeActive` 与胎烟粒子激活、结束自动回到 `rest` 且 `running === false`；
   - 触发用户 `pointerdown` 中断正在播放的演出：确认立刻切入 `returning` 并在 `< 500ms` 内回到静止 `rest`；
   - 通过 `window.__bk.motion.replay({ forceKnockProp: true })` 验证随机撞路障事件与人仔打招呼触发及结束后完美归位；
   - `SHOT` 模式（无头截图参数）打开 `dist/viewer.html`：确认 `phase === 'idle'` 且首帧模型零偏移，全量 `npm run test:e2e`（140+ 用例）与 `npm test` 全绿。
