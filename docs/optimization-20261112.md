# 2026-11-12 照片还原优化记录

本轮由主代理与 4 个用户指定路由 `magpie-anthropic/work/cn:deepseek-v4.1-flash` 子代理共同推进。改动已完成主代理审查与相关回归；当前交付是工具链修复，不是新的实物复原签收。

## 本轮改动

1. **全局滚转必须有多视图共识。** 原流程直接采用加权众数，即使 9 张侧视中有 6 张不一致，也可能把直立渲染整体转为横卧。现在至少需要 2 张有效非退化侧视，且候选角获得至少 2/3 票数认同才采纳；否则全局滚转归 0。侧视显式标注仍逐张优先，顶底视保持独立校准。新增 `rollDiagnostics` 解释候选、票数与被排除的照片。实现见[对账入口](../src/core/diff.js)与[滚转共识](../src/core/roll-consensus.js)。
2. **报告绑定真实输入。** 新增 `provenance`：完整模型与照片清单哈希、实际读取的照片字节、实际传入的内存目录、真正嵌入渲染的烘焙几何、渲染参数、相应模式权重和代码指纹。不能用磁盘默认目录代替注入的冻结目录。实现见[报告指纹](../src/core/diff-provenance.js)。
3. **观察清单使用完整结构门禁，并拒绝旧模型报告。** 除综合低分外，轮廓、外围位置和手性失配均纳入观察与定案核对。新报告模型指纹不匹配时返回 `obs-diff-model-mismatch`，不把旧失配归因于当前模型。旧报告继续兼容，明确标记 `legacy-unbound`。低分提示同时要求核查掩膜与机位，不直接断言零件身份错误。实现见[观察清单校验](../src/core/observations.js)。
4. **真实命令测试改为文件描述符捕获。** 资产编译、裸 Git 哈希与基准 CLI 检查仍执行原命令和全部断言，避开本机沙箱禁止的进程管道；保留输出目录隔离、默认索引不变和 verify 零问题断言。资产编译的超时仍为原来的 180000ms，增加明确的失败分类。历史日志只留下 `status=null`，不能证明当时确切因超时而终止；已纠正子代理早期过度确定的归因。
5. **冻结依赖完整性。** 新增指纹与滚转模块成为必需的基准代码绑定，删除任一绑定会被拒绝。只刷新代码绑定与冻结元数据，模型、照片、目录、生成器、负样本、评分公式、门槛和验收锚均保持不变。

[数据格式](数据格式.md)同步说明新字段；[首页](../README.md)与[此前 60239 进展](60239-continuation-20261112.md)已纠正过时的签收或测试全绿表述。

## 最终验证

| 项目 | 结果 | 证据 |
|---|---|---|
| 7 个相关测试文件的组合回归 | **131/131，通过；0 fail、0 skipped** | [完整 TAP](../out/optimization-20261112/lead-accepted-tests.tap) |
| 冻结输入与门槛边界 | **29/29 绑定一致，12 条门槛边界通过** | [最终基准日志](../out/optimization-20261112/benchmark-accepted.log) |
| 正例结构、负例结构与审计旗标隔离 | 全通过；本次只选 `hash,validate,negatives-validate` | [基准机器报告](../out/optimization-20261112/accepted-benchmark/lantern-gt.v1-20261112T071234Z/summary.json) |
| 机甲照片原始字节 | **17/17 SHA-256 与照片清单一致** | [输入核验](../out/optimization-20261112/input-audit.json) |
| 本轮受保护输入 | 模型、照片清单、观察清单、验收锚与本轮初始指纹一致；manifest 仅 `code` / `frozen` 改变 | [核验日志](../out/optimization-20261112/input-audit.log)、[冻结记录](../out/optimization-20261112/benchmark-accepted-freeze.log) |
| 机甲 BOM 单独核对 | 21/21，0 error、0 warning | [机器结果](../out/optimization-20261112/mecha-bom-only.json) |
| 机甲完整结构审计 | 0 error，2 warning：`seam-disconnected`、`vertical-through-seam` 各 1 条 | [结构结果](../out/optimization-20261112/mecha-validation-baseline.json) |

组合回归命令（为避免测试运行器自身的受限进程管道，使用 Node 的无进程隔离模式；没有过滤或跳过用例）：

```powershell
node --experimental-test-isolation=none --test test/assets-compile-output.test.mjs test/diff-provenance.test.mjs test/roll-consensus.test.mjs test/diff.test.mjs test/observations.test.mjs test/observations-diff-binding.test.mjs test/photo-benchmark.test.mjs
```

这不是全仓约 1235 项测试的重新验收。更早的组合尝试中，基准测试有两项因 `spawn EPERM` 失败；改为文件描述符捕获后，同一真实 Git / CLI 命令及原断言已在最终 131 项运行中通过。

## 实拍分割调查：已定位，尚未修复

机甲当前掩膜在正面照片中把白板、深灰主体和黄色机翼大量删除，并把背景键盘保留。逐像素对账确认，主体框外环带的颜色基准混入白色手柄、深灰键盘与桌面黄纹，覆盖了模型自身颜色。17 张照片里有 13 张掩膜退化；原报告实际参与打分的 11 张中有 8 张退化，另有部分未标退化的掩膜也不正确。

[实拍与二值掩膜](../out/optimization-20261112/mecha-investigation/panel-ref_1792833393279.png)提供直接证据。三种启发式候选均未达到可信质量：其中一种虽能减少 `degraded` 数量，却把背景选成前景、模型变成洞，未采用。完整实验与限制见[调查报告](../out/optimization-20261112/mecha-investigation/REPORT.md)。

因此，旧低分不能单独证明某颗零件身份错误，也不能证明模型无结构问题；当前接缝警告来自独立结构审计，仍需修复。调查报告中“模型本身没有问题”的中途判断不作为主代理结论。原照片、机位、模型与观察清单没有为凑分而修改。

## 浏览器验收限制

本轮**没有新的真实渲染 diff 分数**。默认 Chrome 启动在本机 Windows 沙箱返回 `spawn EPERM`；对原命令的扩权重试请求在工具等待窗口内超时，没有实际执行。为了避免捕获进程管道，另以本机 CDP 端口启动 Chrome，能连接 WebSocket，但初始化超时；单进程复查同样失败。两次诊断已结束，检查未发现本轮自建 Chrome 进程残留。

证据：[默认启动失败](../out/optimization-20261112/mecha-baseline-diff.log)、[CDP 诊断](../out/optimization-20261112/cdp-smoke.log)、[单进程诊断](../out/optimization-20261112/cdp-single-process-smoke.log)。CDP 适配仅保存在本轮输出目录，未改生产渲染启动逻辑，也未替换当前 Web GUI。

灯笼既有 `0.9263` 分数仍是此前 4 张已知照片的真实回归结果，不冒称为本轮滚转修复后的实测，也不等于独立新照片或实物复拼验收。下一项模型质量工作应先建立可信的前景分割，再用独立视角量化机甲四臂与核心比例，并修复现有接缝。

改动保留在工作区，未提交、未推送、未发布。
