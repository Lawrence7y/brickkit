# 2026-11-12 第二轮：机甲接缝候选与前景分割

本轮继续使用用户指定的 `magpie-anthropic/work/cn:deepseek-v4.1-flash` 子代理，主代理复核并完成集成。交付是独立结构候选、可追溯的外部掩膜通道与分割实验结论；没有把实验掩膜升级为可信真值，也没有新的实拍 diff 签收。

## 已交付的结构候选

[候选模型](../out/optimization-round2-20261112/seam-candidate/mecha.seam-candidate.brick.json)把足部内部两块同色 1×4 砖换为一块 2×4 砖，用实际凸点扣合跨过 z=1 接缝。新砖通过 builder / snapPart 落位，其余 **86 件原样保留**，整个模型 **88→87 件**，外包络保持一致。

主代理用原始 reference 照片清单重新执行 seam / motion 审计，结果 **0 error / 0 warning**，原来的 `seam-disconnected` 与 `vertical-through-seam` 两条警告均消失。证据见[独立复核结果](../out/optimization-round2-20261112/lead-seam-validation.json)。跨缝扣合不是盒体相贴：新砖分别与两侧底板形成 4+4 对扣合、与两侧踝部形成 2+2 对；两侧底板的局部路径从不可达变为两跳。

[生成脚本](../scripts/gen-mecha-seam-candidate.mjs)、[可交互候选查看器](../out/optimization-round2-20261112/seam-candidate/mecha.seam-candidate.viewer.html)、[纯几何前后图](../out/optimization-round2-20261112/seam-candidate/foot-seam-geometry.png)、[完整接缝审查](../out/optimization-round2-20261112/seam-candidate/REPORT.md)均已保留。查看器已导出但未在真实浏览器中验收。

**候选不等于实物 BOM 已确认。** 照片遮挡了这处内部搭法，无法证明实物就是一块 2×4。新件仍为 `uncertain`，原模型与原观察清单没有覆盖；[观察清单提案](../out/optimization-round2-20261112/seam-candidate/mecha.seam.observations.proposal.json)另存并明确撤回原内部并排砖假设。`convert-diagnose` 的更严格盒体口径仍有残余缝段（z=1 的 y4..9 等），完整结果没有隐藏，不能据静态审计就声称物理拼搭已签收。

## 已集成的掩膜读取与验收约束

[外部掩膜读取模块](../src/core/external-photo-mask.js)使用已有 sharp，无新增生产依赖。清单可显式提供 `foregroundMask`：原始照片 SHA-256、PNG 字节 SHA-256、方法和视觉审查状态同时记录；任一绑定错误、透明/非二值/非 PNG、空或满图、比例拉伸均拒绝，不回退为旧掩膜。纵横比只容许同一缩放比例的整数取整误差，不容许固定 1% 的形变。

对账、独立标定、诊断/标定、掩膜探针与分层工具统一转发同一份掩膜。外部掩膜每次重验字节，绕过原照片缓存；报告指纹记录声明和实际使用的掩膜，绝对路径对外按原规则摘要化。会话摘要和阶段输入同时纳入掩膜声明与实际磁盘字节，改文件、删文件、换声明或改审查状态都会让旧证据失效。

未审查的掩膜可用于图像诊断，`degraded:true`、`maskConfidence:null`；正式 `diff` 在浏览器启动之前拒绝。新掩膜不会凭点命中率自动被标为审查通过。详见[数据契约](数据格式.md)及[照片清单 schema](../schema/photoset.schema.json)。

## 分割实验：保留实体有所改善，仍不采纳

原图独立标注来自另一个子代理，覆盖 3 个机位，共 **62 个前景点、54 个背景点、12 个边界点**。点集只说明具体位置是否判对，不能当作轮廓 IoU。三张都有翼尖贴边或裁切，不能据其补出画面外的零件。

先尝试 NumPy 随机游走；它保留了更多实体，但轮廓膨胀成团，未采纳。原型报告声称“本机 cv2 不可用”只适用于其检查的捆绑 Python，主代理另行核实系统 Python 实际已有 OpenCV/scipy。随后使用现有 OpenCV，未安装新依赖或训练本地视觉模型。

GrabCut 跟进子代理留下了可运行代码与试验，结束时没有最终交付报告。主代理接管：根据原图修正侧视图明显的背景条带种子，加入第三张已有种子草稿，固定算法参数与 2D 引导，再运行独立点集。没有读取 3D 模型/渲染来生成掩膜。所有试验、种子和配置均另存，未改原照片清单。

[固定配置](../out/optimization-round2-20261112/grabcut/lead-config-lock.json)先于独立评估写入。排除距训练种子小于 0.03 的归一化距离的点，对旧、新掩膜采用同一组剩余点。结果如下（**采样点命中，不是 IoU；同批照片也不是新照片泛化测试**）：

| 机位 | 旧前景→GrabCut 前景 | 旧背景→GrabCut 背景 | 判定 |
|---|---|---|---|
| 正面 | 1/22 → 20/22 | 16/16 → 16/16 | 仍漏掉左胸白板，头部附近有背景残留；未采纳 |
| 左侧 | 7/17 → 13/17 | 13/18 → 18/18 | 仍漏灰色头部、蓝件等；未采纳 |
| 背面 | 0/16 → 13/16 | 16/16 → 8/16 | 键盘与桌面严重进入前景；否决 |

[旧掩膜同点对照](../out/optimization-round2-20261112/lead-baseline-matched.json)、[GrabCut 独立评估](../out/optimization-round2-20261112/lead-grabcut-independent.json)、[原图标注证据](../out/optimization-round2-20261112/segmentation-acceptance/REPORT.md)、[三张未审查掩膜清单](../out/optimization-round2-20261112/grabcut/photos.proposal.json)可复核。原型的同作者调参结果、无主体框的探索基线，与本表的“原清单主体框”基线不同，未混用数字。

[正面可视化](../out/optimization-round2-20261112/grabcut/final/panel-ref_1792833393279.png)、[侧面可视化](../out/optimization-round2-20261112/grabcut/final/panel-ref_1792833393249.png)、[背面失败例](../out/optimization-round2-20261112/grabcut/final/panel-ref_1792833393211.png)保留了结果的局限：较高的点命中率仍会漏掉整块部件或吞入背景，不能取代完整轮廓审查。这些掩膜统一保留 `reviewed:false`，没有进入正式对比或替换默认分割。该方法需每张约 16–22 个点、粗区域/翼形引导，1024px 工作高每张 GrabCut 约 4.8–9.7s，也不是无人工引导的自动复原。

## 验证与环境限制

- [最终相关回归](../out/optimization-round2-20261112/lead-final-regression.tap)：**316/316、0 fail、0 skipped**，覆盖 16 个文件，包含真实 Git/CLI、脚手架、模型、掩膜与会话验收检查；不是全仓回归。
- Windows 沙箱限制子进程捕获管道，测试使用无进程隔离模式和[仅验收用的文件描述符适配](../out/optimization-round2-20261112/file-stdio-preload.mjs)。命令、参数与断言不改，真正的子进程执行；异步适配只核查最终输出，不验证实时 stdout 时序。不加捕获适配的最新掩膜与绑定专项亦为 27/27 通过；早期失败日志保留。
- [真实 CLI 提前拒绝](../out/optimization-round2-20261112/cli-mask-fixture/summary.json)：未审查、错图掩膜在 diff / calibrate / convert-diagnose 返回输入错误 2，探针可正常读未审查掩膜并显示 `conf=n/a`；没有先启动 Chrome 再掩盖输入错误。
- [冻结基准](../out/optimization-round2-20261112/benchmark-final.log)：**30/30 绑定、12 条门槛边界、正例结构、负例结构及审计旗标隔离全通过**。只执行 hash / validate / negatives-validate，不含新渲染。输入类、权重与验收锚不改，只更新代码绑定/冻结元数据，新增外部掩膜模块成为必需绑定。
- [原始输入复核](../out/optimization-round2-20261112/inputs-final.log)：原模型、照片清单、观察清单、验收锚保持原样，17 张照片 SHA-256 全部匹配。
- [候选正交渲染](../out/optimization-round2-20261112/render-front.log)仍在 Chrome 启动时报 `spawn EPERM`；对原命令的一次权限重试等待超时，没有启动有效渲染。因此本轮没有新六视图、真实 diff 分数或视觉签收；旧灯笼 0.9263 分数不作为本轮结果。

主代理还纠正了接缝子代理关于“无隔离组合测试静默漏跑”的误判：其 TAP 实际含 builder 38 项 + core 13 项，合计 51 项；原始 TAP 第 39–51 项明确来自 core。没有把原误判写成环境结论。

## 当前能力边界

已得到可通过静态结构审计的机甲候选，以及接入可信外部掩膜的严格工具链。自动分割没有达到可采纳质量，原模型的外观比例和实物零件身份也没有因此得到新签收。下一阶段应针对整块部件保留、真实孔洞和背景侵入建立更细的空间引导或完整轮廓标注，再做六视图与独立照片验证。

全部改动留在本地工作区，未提交、推送或发布；本轮产物索引见[输出目录说明](../out/optimization-round2-20261112/README.md)。
