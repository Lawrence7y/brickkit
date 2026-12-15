# 第四轮外墙跨接

`out/orca-round4/outer/model.brick.json` 为结构改善候选。原 107 件增至 127 件，四条外墙通缝消除，零错误，单连通。仍有三条内部通缝，尚未满足成品验收要求。

| 接缝平面 | 输入高度（片） | 候选高度（片） |
|---|---:|---:|
| x = −2、+2 | 各 10，y 7–17 | 均不再检出 |
| z = −2、+2 | 各 15，y 7–22 | 均不再检出 |
| x = −1、+1，z = +1 | 各 7，y 10–17 | 各 7，y 10–17 |

## 两类跨接

程序按 `touchingSeamPairs`、`verticalThroughSeams` 和实扣端口识别接缝底部的 5 片高侧凸点砖、外板、端盖和上层承座。目录按类型、尺寸和朝向检索。仅允许明确选择 `--allow-exterior` 时改变外围。任何一组不能证明两侧扣合时，整组拒绝。没有改变审计规则。

- **横向底座**。将底板从 4×4 延长至 4×6，外侧两列分别扣到左右脚架连接板和上面的横跨砖。每个 2×2 横跨砖上有四个凸点扣入整块 2×2 拉板。拉板内排承托上层墙，外排以平板收口。原来的宽侧板重新扣在上排侧凸点砖、水平厚托条和外罩上，外罩两端仍各有两个扣点。原侧板整体抬高一个凸点间距，法向偏移由托条和外罩厚度决定。直接只放大底板会产生两处凸点穿模，已排除此方案。
- **纵向端盖**。同样以横跨砖与拉板重建底部，原长侧板保留中段有效扣合。顶端新增 2×2 转接板，先扣进原侧凸点墙，其向上两颗侧凸点与内侧墙顶凸点共同扣入加长的 2×6 顶板。顶板外排上方再装收口平板。转接板沿用承座步骤，先于顶板安装，原上饰板编号用于后装的收口件。仅把顶盖伸长而无外排向上扣点时拒绝。

每个原 ID 的步骤与颜色保留，局部件型、位置与暴露面积改变。`final.json` 中 `proof` 逐边列出两侧实扣坐标，`boundary` 核对未改邻件的原扣点 68 个全部保留，新增 4 个。修改 22 个原件，新增 20 件。搜索优先联合处理，再尝试同向和单面，最多取前 8 个匹配墙段，默认 12 次评估，上限 32。此方案面向具备对应端盖和侧装几何的墙体，未做任意拓扑的穷举。

## 复现

```sh
m=out/orca-round3/seam/combined/model.brick.json
d=out/orca-round4/outer
p=out/orca-round2/repair/input-copy
node tools/repair-outer-bridge.mjs "$m"
node tools/repair-outer-bridge.mjs "$m" --allow-exterior --max-evaluations 12 --out "$d/new.brick.json"
node cli/brickkit.mjs validate "$d/model.brick.json" --photos "$p/six.photos.json" --seam-audit --motion-audit
node cli/brickkit.mjs diff "$d/model.brick.json" --photos "$p/six.photos.json" --dir "$p/photos" --out-dir "$d/recheck"
node --test test/general-{planner,planner-cli,hinge-compatibility,hinge-repair,seam}.test.mjs test/phase30-*.test.mjs test/seam-core-parity.test.mjs
```

默认只读。可重复 `--lock id,id` 传入手工或证据锁。禁止移动被声明引用或带额外语义的零件。`--out` 使用 `wx` 独占创建，已有文件报错。退出码 0 表示诊断完成或找到改善，1 表示显式搜索未找到改善，2 表示命令或文件错误。独立重放逐字节一致。

- 输入 SHA-256 `81336a01d559d4292905ad943ec8652027caf8a491f7e51c1700da8cb06fc826`
- 输出 SHA-256 `5c2785a3754c854c8ae6f8fe8205a6495e0530920d6ae6bf34d1e8697845a944`

## 复核与限制

`validate.json` 中只剩三条原内缝。`final.json` 记录合页兼容性零错误零警告、每翼两对独立共轴叶、各静叶排除同组另一静叶后的地面扣合路径、动叶到翼板的扣合。逐翼各 10 个姿态和同步 10 个姿态共 50 次完整检查，未新增故障。原始子组件没有声明完整行程。离散角度检查无法证明连续运动安全、任意异步角度组合或实物承重。

`photos.json` 有六个正交机位，缺少环拍，未发现 observations。`baseline-six/report.json` 与 `six/report.json` 均通过结构门禁，joint 从 0.86818 到 0.86094，最低单面 0.82194。`orthogonal.png` 汇总 900×1000 的前后左右、顶底六张渲染。`review.png` 对照实拍，四翼展开方向保持，侧墙较厚，正面新增可见蓝色块，底面与翼尖仍有偏差。保留原罩在最外侧的另一装法外扩更多，`cover-six/report.json` 得分 0.85045，故未选用。未用照片推断运动范围或承载能力。

`tests.log` 共 101 项通过。独立墙体验证覆盖镜像、平移换名、无转接接口的假桥、实扣障碍、手工锁、证据引用、步骤倒置和预算。四翼回归由原始夹具经通用修复器生成输入，不依赖输出目录。
