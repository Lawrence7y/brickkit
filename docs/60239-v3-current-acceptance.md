# 60239 v3 历史阶段快照：旧87件诊断

> 当前版本已达91/91件、BOM完整，显式开启全部结构/装配审计后0错误、0警告。请使用[最新查看器](../out/continuation-20261112/60239-v3.viewer.html)、[当前报告](../out/continuation-20261112/model-report.json)及[后续推进记录](60239-continuation-20261112.md)。下文保留旧阶段的87件诊断、当时的缺件和失败，不作为当前状态；实拍与印刷外观验收仍独立待完成。
>
> 第3、26、39、40步的修正及109项历史回归见[用户反馈修正记录](60239-feedback-fixes.md)。

本记录替代首轮停在49件风挡的当前状态描述。历史模型和首轮记录保留；这里明确区分已放入、物理校验、完整清单与最终视觉验收。

## 已建立的具体原因

1. 旧前14步只有24件并缺一个轮拱，却能通过结构和旧trace检查。零错误说明已放入部分满足当时检查项，不能证明说明书清单和语义正确。v3的25件前缀增加了独立清单、上下安装关系、轴与轮拱方向反例门禁。
2. 27263的官方网格具有半格水平原点，旧原点[0,1,0]与真实[-0.5,1,0.5]不一致。L形零件的缺角和三格底孔也被旧整矩形近似填平，导致合法互锁报冲突，或在空缺处登记虚假接口。
3. 风挡57783和仪表台85984需要真实壳体/斜面以及正确朝向；全包络盒不足以判断该接合。已加入官方面片测量盒和“仪表台反向确实碰撞”的独立反例。
4. 54200、85984、93273、29119、29120的原始目录Y原点与官方底面基准不一致。原有渲染/导出共享锚点层已经补偿这五件；本次正式目录与测量工具统一口径。旧目录错误本身不证明当时渲染实际抬高两片。
5. 构建器允许几何推导的小数位置，但保存后的验证器仍按普通整数根坐标检查独立路锥。新增接地声明由验证器重新读取全部真实轮胎圆柱、复核平面和底座实体最低面；伪造高度、伪造扣合与真实穿模仍失败。

## 旧阶段结果与门禁

| 检查 | 实测状态 |
|---|---|
| 前14步 | 25件，落位失败0，结构错误0，警告0，独立前缀门禁通过 |
| 车体至45步 | 83件；车体完整性与严格装配/视觉验收分开记录 |
| 全套诊断至51步 | 已放入87/91件：83件车体+4件路锥；基础错误0、装配路径警告2，缺4件人仔，失败模块请求1 |
| 相关回归 | 57/57通过；包括七个接地反伪造端到端用例和历史h原点补偿反例 |
| 五件正式测量盒复算 | 与正式目录逐项相同；57783/85984/27263/29119/29120分别254/30/24/52/52盒 |
| 六向渲染 | 正、背、左右、顶、底已生成，全部官方LDraw，fallback=0 |
| 整套最终结论 | 未通过；主报告ok保持false，整套诊断命令退出码1 |

[完整诊断报告](../out/delegated-60239-20261111-1540/acceptance/v3-all-diagnostic-report.json) 与 [诊断交互查看器](../out/delegated-60239-20261111-1540/acceptance/v3-all-diagnostic.viewer.html) 是该旧阶段的历史审阅入口。当前产物使用本页顶部的新链接；旧查看器仍保留其诊断标记。

## 六向复核已解决的轮毂问题

左右轮毂原先被自动选成同一朝向，一侧展示内面。现已通过明确外侧姿态和实际接口重新求解，两侧渲染均展示辐条外面，车体仍为83件、基础错误0、装配路径警告2。修复前模型和侧视图保留。

[一侧外表面](../out/delegated-60239-20261111-1540/acceptance/car83-front.png)、[另一侧外表面](../out/delegated-60239-20261111-1540/acceptance/car83-back.png)、[前端](../out/delegated-60239-20261111-1540/acceptance/car83-left.png)、[后端](../out/delegated-60239-20261111-1540/acceptance/car83-right.png)、[顶面](../out/delegated-60239-20261111-1540/acceptance/car83-top.png)、[底面](../out/delegated-60239-20261111-1540/acceptance/car83-bottom.png)。文件名沿用相机az命名；车辆车头为世界-x。

## 未过项

- 第41步两件白色L形板仍报insertion-blocked。当前静态姿态合法，不等于严格顺序下已有合法装入路径。尚未证明倾斜装入或临时移动风挡的路径，不隐藏警告。
- 人仔完整链仍无关闭车顶后的合法承重候选，缺失四个人仔零件。14.34片是相对人仔根的链偏移，10.5片是世界车顶下界；二者参考系不同，不宜直接以大小比较断言装不进去。
- 帽11303登记的antistud为[0.5,0,0.5]，官方中央管轴候选为[1,0.99,1]；差值[-0.5,-0.99,-0.5]已存独立证据。仍需核验该接口功能、真实帽壳嵌套与局部车顶净空，未把这条差异直接当作整条人仔链的唯一原因。
- 通用细柱测量对3626b人仔头漏掉30/1280个表面样本；已改为显式报错，未将该不完整代理进入正式目录。采样覆盖率也不等于全部实体体积的数学证明。
- 前翼子板白色弧件与蓝色L板仍有露点、轮廓方面的视觉疑点。下一步需直接对账29119/29120原件的底孔与手性，以及透明件色号；既有BOM的颜色和位置假设也需独立核验。
- 六向图已完成几何观察，但没有适合校准的用户实拍照片集，尚未获得diff数值门禁证明。贴纸、印刷图案与最终外观一致性也未验收。

## 证据与源码

- [接地声明实现](../src/core/ground-support.js)、[接地格式说明](ground-support.md)、[七个反例](../test/ground-support.test.mjs)。
- [测量复算](../out/delegated-60239-20261111-1540/acceptance/measurement-revalidation.json)、[帽接口证据](../out/delegated-60239-20261111-1540/acceptance/cap-receptor-audit.json)。
- [前缀验收器](../tools/60239-manual-v3-acceptance.mjs)、[目录几何反例](../test/60239-catalog-geometry.test.mjs)、[锚点兼容回归](../test/ldraw-anchor-fidelity.test.mjs)。
- [正式原目录备份](../out/delegated-60239-20261111-1540/acceptance/catalog-parts.before-v3-measurement.json)、[核心接地修改前文本快照](../out/delegated-60239-20261111-1540/acceptance/core.before-ground-support.js)、[旧查看器字节备份](../out/delegated-60239-20261111-1540/acceptance/viewer.before-ground-support.html)。

[本轮57项测试日志](../out/delegated-60239-20261111-1540/acceptance/round1-tests.tap) 和 [当前保护文件哈希与备份清单](../out/delegated-60239-20261111-1540/acceptance/preservation-current.json) 已保存。初始保护报告只保留了布尔结论，因此当前哈希记录不伪称拥有缺失的初始摘要。

## 委派验收边界

Pi请求参数为magpie/work/cn:deepseek-v4.1-flash。缩小到坐姿接口语义的静态审查已完成：坐姿只旋转腿、保持髋基准，根可由接触求解整体平移，因此原始链偏移并非净高。主代理用实际候选和官方几何另行核验。广任务曾超时；最新接地静态审查在3秒后被运行环境中止、返回空文本，未作为通过证据。Pi实际provider/model身份字段仍未回报，请求参数不替代执行身份证明。

## 复现

```powershell
node --test test/ground-support.test.mjs test/60239-catalog-geometry.test.mjs test/60239-manual-v3.test.mjs test/p16a-chassis-wheels.test.mjs test/engine-c3-as05-serialization.test.mjs test/core.test.mjs test/ldraw-anchor-fidelity.test.mjs
node scripts/gen-60239-manual-v3.mjs --through-step 51 --out out/delegated-60239-20261111-1540/acceptance/v3-all-diagnostic.brick.json --report-out out/delegated-60239-20261111-1540/acceptance/v3-all-diagnostic-report.json
```

本页记录时目标仍为active。人仔真实配合、第41步通道和完整91件清单现已在[后续推进记录](60239-continuation-20261112.md)中完成；实拍、贴花和最终实物外观验收仍另列。工作区修改未提交、未推送Git。
