# Phase 30 四翼共轴补强

## 结果

`out/orca-round3/support/reinforced.brick.json` 是可复核的结构候选，仍有原来的 8 条竖向通缝。输入为上一轮 `out/orca-round2/repair/final.brick.json`，SHA-256 前后均为 `df1f129b0dbf4ee360e7be25b26bc63338f4b0823a89f3dd060e0053ea89a8fd`。候选 SHA-256 为 `a66c8c97cba3e86136bd1055b15650f81e31c86b250a56df58c51ab0971cf382`。独立重放输出逐字节一致。

| 检查 | 第二轮输入 | 补强候选 |
|---|---:|---:|
| 零件数 | 96 | 104 |
| 穿模 | 0 | 0 |
| 悬空件 | 8 | 0 |
| errors / warnings | 1 / 9 | 0 / 8 |
| scattered-parts | 1 | 0 |
| vertical-through-seam | 8 | 8 |
| 合页族错误 / 警告 | 0 / 0 | 0 / 0 |
| 六面 joint 均分 | 0.87006 | 0.86818 |
| 视觉结构门禁 | 通过 | 通过 |

每翼增加一对互补叶，共 4 件 44301 和 4 件 44302。两块原长板 r65、r69 保持编号、颜色、坐标基准和步骤，在原法向上移至 `snot: 2`，整面重扣 r68、r72 外盖空闲凸点。每组枢轴垂直偏差校正 0.2 格，原静态角、轴向、组件类别与全部原成员保留。新增动叶加入对应活动组。两支点轴向相距 1 格。

| 组 | 原杆端与固定端 | 新杆端与固定端 | 两动叶共同扣住 | 原静态角 |
|---|---|---|---|---:|
| wing88 | r89 ↔ r66 | r89-support-1 ↔ r66-support-1 | r90 | 45° |
| wing90 | r91 ↔ r67 | r91-support-1 ↔ r67-support-1 | r92 | −45° |
| wing92 | r93 ↔ r70 | r93-support-1 ↔ r70-support-1 | r94 | −45° |
| wing94 | r95 ↔ r71 | r95-support-1 ↔ r71-support-1 | r96 | 45° |

`final-audit.json` 记录两侧逐件锚定路径、接口、补件、重扣、预算、审计和角度。以 wing88 为例，原静叶经 r26 连到底座，新静叶经 r68、r67、r27 连到底座。验证其中一条路径时不能经过同组另一片静叶，也不能借道活动件。两条路径允许在主体内部汇合。新增支点提供第二条几何连接，未实测锁止扭矩、承重和材料间隙。

## 搜索和拒绝条件

`src/core/repair/wing-support.js` 只处理存在悬空的静态斜装子组件，优先保持原有合页型号。用目录互补性和实际杆夹匹配识别原轴，活动件上未占用的底孔与原动叶顶凸点之差给出平移候选，只保留沿杆轴至少一格的位移。对配对静叶应用同一平移。若被一片薄板占位，只尝试在原法向上最多四片范围内找到原相邻盖板的完整扣合面。其余形状或无支撑位置拒绝。新增件沿用各自原叶的颜色、步骤和法向。只允许新增两片不同叶形成第二个接口。原模型中的 `mechanisms` 受结构锁保护，保留声明并沿用验证器运动审计，搜索不会将子组件改成机构。

每次试放重新检查两对已知互补接口、固定端到原地面件的凸点路径、两动叶对同一翼件的实际扣合及所有跨组连接。跨组刚性锁、额外触点、缺少锚定、未知齿形、声明冲突、人工锁、结构锁或新增审计问题均拒绝。对装配至休止以及目标子组件声明的完整 `range` 逐段采样，步长至多 5°。每一姿态运行 seam/motion、合页兼容及跨组扣合检查，另做同步展开。原稿未声明 `range`，本次仅检查 40 个独立姿态和 10 个同步姿态。不能据此证明任意多翼异步组合或连续实际行程安全。

默认最多 12 组，每组最多 8 个位置，16 次组合评估及 512 个采样姿态。达到预算且无法完整验证时拒绝。输入原始 96 件故障夹具仍带 4 处穿模，直接运行会报 `unsafe-baseline`。须先完成上一轮静叶修复。CLI 默认只向标准输出打印报告，`--out` 仅对改进候选独占创建新文件。退出码 0 表示有改善，1 表示无合格候选，2 表示参数或文件错误。

## 重放

```sh
d=out/orca-round3/support
m=out/orca-round2/repair/final.brick.json
p=out/orca-round2/repair/input-copy
node tools/repair-wing-support.mjs "$m"
node tools/repair-wing-support.mjs "$m" --max-evaluations 16 --max-samples 512 --out "$d/new.brick.json"
node tools/repair-wing-support.mjs "$m" --lock r65,r69
node cli/brickkit.mjs validate "$d/reinforced.brick.json" --photos "$p/six.photos.json" --seam-audit --motion-audit
node cli/brickkit.mjs diff "$d/reinforced.brick.json" --photos "$p/six.photos.json" --dir "$p/photos" --out-dir "$d/recheck"
node --test test/general-{planner,planner-cli,hinge-compatibility,hinge-repair,seam}.test.mjs test/phase30-*.test.mjs test/seam-core-parity.test.mjs
```

运行 `brickkit render` 输出 900×1000 的四向（az 0/90/180/270，el 5）和顶底（az 0，el ±88）视图，见 `render-*.png`、`orthogonal.png`。`review.png` 和 `six/report.json` 对照实拍。翼色方位和展开方向基本一致，肩部增厚，翼尖与腿间轮廓有差异。最低单面 0.83567。`check-photos` 有六个正交机位，缺少环拍，未发现配套 observations。六面掩膜为既有粗多边形，不能单独证明内部支撑。回归见 `tests.log`，84 项通过。`refusal.log` 记录独占写入拒绝覆盖。
