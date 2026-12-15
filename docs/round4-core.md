# 第四轮相邻步骤的 SNOT 重铺

## 外墙改造后的同层板重铺

```sh
node tools/repair-snot-seam.mjs out/orca-round4/outer/model.brick.json --plate-layer
node tools/repair-snot-seam.mjs out/orca-round4/outer/model.brick.json --plate-layer --out out/orca-round4/combined/new.brick.json
node cli/brickkit.mjs validate out/orca-round4/combined/model.brick.json --photos out/orca-round2/repair/input-copy/six.photos.json --seam-audit --motion-audit
node --test test/general-seam.test.mjs test/seam-core-parity.test.mjs test/phase30-snot-seam*.test.mjs
```

`plateLayer:true` 或 `--plate-layer` 独立启用普通板同层精确覆盖，与跨步骤模式互斥。由审计接触对筛选同层、同步、同模块的连片普通板，最多 64 格，重铺件数不增加。每格六个邻面须有可靠的满格实体遮挡才允许异色覆盖。所有实际配对按外部件、端口位置、类型和方向逐一比对。每条消失的缝必须有板跨过原接触区域，且在该横向范围内扣住两侧不同下承件。额外的运动校验复用 `verifyMotion`。原默认模式不变。

本轮组合结果以 `out/orca-round4/combined/model.brick.json` 和 `report.json` 为准。`trial-*` 是先前不完整尝试。`bridge.brick.json`、`verified.brick.json` 与最终默认预算重放字节相同，前者用于六面 diff 和独立双审计，后者用于六向渲染。输入 127 件 SHA-256 `5c2785a3754c854c8ae6f8fe8205a6495e0530920d6ae6bf34d1e8697845a944`，复核不变。输出 124 件 SHA-256 `66a79b6c6a0c14887fe9e1d88b874c8034e44325aae3266477b1c5f807ff632e`。

8,249 个节点，27 个完整评估，预算未截断。第 3 步 y=11 的七板换为两块 3021 和两块 3023。4×4 单板无法保持两处外露角格颜色。选用的错缝组合全部 16 格颜色不变，32 个外扣不变，外圈瓷砖与其它零件、活动组声明逐项一致。x=-1 由 r18-tie-1 与 r24 承托，x=1 由 r24 与 r20-tie-1 承托，z=1 由 r24 与 r22-tie-1 承托。三条内缝全部消失，外缝与 z=-1 均未复现。

`validate.json` 为单连通、零错误、零警告，合页兼容零问题。`report.json` 中四组双支点均共轴，各固定叶避开同组另一固定叶仍有到地路径。40 个单组和 10 个同步姿态通过，未证明连续行程。`review.png` 顶部为六向外墙输入与组合输出并排，下方为组合及外墙实拍对账。未见新增轮廓或色块差异，翼角和腿部原有实拍差异仍在。`six/report.json` 六面均分从 0.8609411265 变为 0.8609410326，最低底面 0.8219418238，单面门禁通过。仅有六面照片，未提供完整环拍或 observations。六套 37 项通过，见 `tests.log`。

## 复现

```sh
node tools/repair-snot-seam.mjs out/orca-round3/seam/combined/model.brick.json --cross-step --max-group 4 --max-nodes 6000000 --max-evaluations 1200
node tools/repair-snot-seam.mjs out/orca-round3/seam/combined/model.brick.json --cross-step --max-group 5 --max-nodes 27000000 --max-evaluations 5000
node tools/repair-snot-seam.mjs out/orca-round4/core/example.brick.json --cross-step --max-group 3
node --test test/general-seam.test.mjs test/seam-core-parity.test.mjs test/phase30-snot-seam.test.mjs test/phase30-snot-seam-multi.test.mjs test/phase30-snot-seam-cross.test.mjs
```

`proposeSnotSeamRepairs` 的 `crossStep:true` 对应 CLI `--cross-step`，默认关闭。开启后默认最多四个原件，可用 `--max-group` 设置 2 至 5。只选恰好覆盖两个连续步骤的面邻接体，仍限制同色、同模块、直立、目录单盒、80 格片以内，最多多铺三件。无整数步号、证据字段、声明引用或显式锁的保护沿用原有保守策略。`--lock` 可多次指定。默认只读，有候选时 `--out` 才以独占方式新建文件。

以真实接触带为入口，跨件须在原接触面的横向及高度重叠区内真正横跨，且两侧都要有实际扣合。重铺前后逐格保持实体占用，侧凸点按位置、方向与外部受孔计算使用情况。考虑到空闲凸点仍可能外露，已用和闲置都保留，不改变颜色，也不声称能从照片证明内部不可见。枚举后重新核对每个外接端口和配对对象。新件按所覆盖原体素的最迟步骤确定下界，沿实扣的下方父件自底向上传递，拒绝超出原步骤窗口、留空原步骤或让外部受件早于支撑的方案。非地面替换件仍需两个下方扣点，单格件需一个。沿用原有缝区间、支撑、连通、seam/motion 和合页门禁。

## 实测

本轮证据在 `out/orca-round4/core/`。107 件输入 SHA-256 为 `81336a01d559d4292905ad943ec8652027caf8a491f7e51c1700da8cb06fc826`。重跑 `diff`、`convert-diagnose` 和双审计 `validate`，确认单连通、无错误、仅七条通缝，六面 0.86818224，最低 0.835675，结构门禁通过。未提供 observations，未做清单交叉核验。第 3、4 步各 24 个侧凸点均有实际受孔，第 5 步有 4 个闲置侧凸点。`four.json` 中 1,745,343 个节点，20 个完整候选均改变外扣，未截断。

`five.json` 搜索了 17,377,010 个节点，400 个完整候选，未触及预算。下表按原接触对分别计数，同一局部件集可能由不同接触对进入。

| 目标平面 | 三、四、五件组 | 起始跨接 | 阻塞 |
|---|---|---:|---|
| x=-1 | 25、344、2610 | 8824 | 5901 无法覆盖，2923 损失已有跨接 |
| x=1 | 24、325、2487 | 8760 | 5847 无法覆盖，2913 损失已有跨接 |
| z=1 | 19、237、1655 | 8158 | 完整候选 276 改变外部扣合、104 新增或延长通缝、20 支撑不足 |

本次未得到额外改善，保留上轮 107 件模型。输入哈希复核一致，z=-1 未复现，三条目标内缝仍为 y=10..17。未生成新候选，因此没有新模型的 50 姿态及六向渲染，原组合证据在 `out/orca-round3/seam/combined/summary.json` 和 `out/orca-round3/seam/multi/views.png`。搜索仅覆盖上述邻接、尺寸、同色和步骤限制，不能据此推断全局无解。可以把外缝改造后的模型作为新的位置参数重新运行，搜索将重算接触对和外扣。若有新候选，仍需按新基线复核四组支点到地面、50 姿态和六视图，不能沿用上轮证明。

`example.mjs` 用 builder 生成错开一步的双柱，生成文件只在全新路径写入。直接用上面的第三条命令可重复只读运行。通用正例将两颗相邻 32952 合成 22885，待两侧底座都已安装后在第 4 步扣上，原 15 片竖缝消失，零错误。CLI 重放一致且已验证拒绝覆盖。五套 34 项通过，见 `tests.log`。96 件和 104 件输入的原默认报告重放逐字一致。
