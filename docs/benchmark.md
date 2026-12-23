# 端到端延迟与成本压测

> **范围与诚信声明**
> - **已实测**：本地确定性 MCP 工具链压测（90 个测量样本，另有 3 个 warmup 样本；并发 1 / 5 / 10；零模型 API 调用、模型 API 成本 0）以及压测脚本的本机模拟 SSE 自测。
> - **待实测填充**：线上收费大模型的短/中/长流式推理压测。本轮未获确认、未发起线上收费模型请求，因此下方线上表格没有填任何估算延迟或估算成本数字；脚本已就绪并通过本机 SSE 自测。
> - 一键复跑本地实测：`npm run bench`（等价于 `node eval/bench.mjs --mode local`，默认 `--requests 10 --concurrency 1,5,10`）。
> - 本地压测的逐请求 JSON 与独立 Markdown 保存在本机忽略目录 `out/bench/local-mcp-baseline.json` / `.md`（`out/` 已在 `.gitignore` 中，不入库）。

## 本地工具链实测环境

> **实测性质说明**：本表测量 BrickKit 进程内 MCP 工具链（handleMessage → schema 校验 → 工具 handler），未调用大模型 API，因此 TTFT 与 Token 记 N/A、模型 API 成本为 0。它**不能**替代线上 LLM 推理压测。下方线上 LLM 表格因未获付费调用确认而保留“待实测填充”。

### 元信息表

| 项目 | 值 |
| --- | --- |
| 运行日期 | 2026-12-23T11:56:42.891Z |
| 模型 / 版本 | `deterministic MCP tools (no LLM)` |
| 协议 | MCP tools/call in-process handleMessage |
| 运行环境 | Node v22.22.2 · Windows_NT 10.0.26300 x64 · 16 逻辑核 |
| 缓存状态 | 进程内目录索引预热（warmup 后）；系统文件缓存为 warm |
| 并发 / 抽样参数 | concurrency=[1, 5, 10] · 每 (profile, 并发) 计划样本=10 · warmup=1 |
| 预算与保护 | maxRequests=200, maxCost=null (USD), timeout=60000ms, retries=0 |
| 单价（每百万 Token） | 本地非模型链路不适用（模型 API 成本恒为 0） |
| 价格来源与日期 | 未配置单价（本地工具链模型 API 成本为 0） · N/A |
| Token / 成本口径（线上规则） | 接口返回 usage → api_usage；缺失 usage 时按 CJK≈1.5字/token、其余≈4字节/token 估算 → estimated；本地非模型链路记 n/a |
| 预算截停情况 | started=90, succeeded=90, failed=0, capped=0, stoppedByMaxRequests=false, stoppedByCost=false |

### 本地工具链实测表

| 档位 | 并发 | 成功/已发起 | TTFT P50 / P95 (ms) | E2E P50 (ms) | E2E P95 (ms) | E2E P99 (ms) | 错误率 | 超时率 | 吞吐 (req/s) | 平均输入/输出 Token | Token 来源 | 单次成本 | 每千次成本 |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |
| short | 1 | 10/10 | N/A | 7.71 | 11.26 | 12.86 | 0.00% | 0.00% | 121.69 | N/A | n/a | 0（无模型 API） | 0 |
| short | 5 | 10/10 | N/A | 20.80 | 35.18 | 35.83 | 0.00% | 0.00% | 142.30 | N/A | n/a | 0（无模型 API） | 0 |
| short | 10 | 10/10 | N/A | 41.01 | 70.10 | 73.15 | 0.00% | 0.00% | 135.22 | N/A | n/a | 0（无模型 API） | 0 |
| medium | 1 | 10/10 | N/A | 20.73 | 26.56 | 29.12 | 0.00% | 0.00% | 45.65 | N/A | n/a | 0（无模型 API） | 0 |
| medium | 5 | 10/10 | N/A | 59.42 | 100.32 | 101.04 | 0.00% | 0.00% | 49.87 | N/A | n/a | 0（无模型 API） | 0 |
| medium | 10 | 10/10 | N/A | 111.09 | 190.98 | 198.06 | 0.00% | 0.00% | 50.03 | N/A | n/a | 0（无模型 API） | 0 |
| long | 1 | 10/10 | N/A | 32.23 | 39.54 | 40.01 | 0.00% | 0.00% | 29.84 | N/A | n/a | 0（无模型 API） | 0 |
| long | 5 | 10/10 | N/A | 88.14 | 146.62 | 148.73 | 0.00% | 0.00% | 34.16 | N/A | n/a | 0（无模型 API） | 0 |
| long | 10 | 10/10 | N/A | 162.72 | 279.10 | 289.92 | 0.00% | 0.00% | 34.17 | N/A | n/a | 0（无模型 API） | 0 |

- 分位数算法：成功请求延迟升序后的线性插值（`index=(n-1)*p`）；超时/失败样本不混入成功延迟分位数，只反映在错误率与超时率。
- 吞吐口径：每个 `(profile, 并发)` 独立压测，吞吐为该单元格墙钟时间内完成的**成功请求数 / 秒**；小样本（n<50）时 P99 接近最大值，正式报告建议提高 `--requests`。


## 本地实测结论与解读

1. **并发提升没有换来吞吐等比增长，反而显著推高 P50/P95 延迟**：

| 档位 | E2E P50：并发 1 → 10 | 成功吞吐：并发 1 → 10 |
| --- | --- | --- |
| short | 7.71 → 41.01 ms（5.32×） | 121.686 → 135.22 req/s（+11.1%） |
| medium | 20.73 → 111.09 ms（5.36×） | 45.648 → 50.028 req/s（+9.6%） |
| long | 32.23 → 162.72 ms（5.05×） | 29.843 → 34.166 req/s（+14.5%） |

   原因与测试边界一致：本轮压的是**进程内 MCP `handleMessage`**，目录加载与 `model_validate` 的几何/接缝/机构计算主要是 Node 单线程事件循环上的同步 CPU 工作；客户端并发数升高后，请求在同一个线程里排队。medium 档 P50 从 `20.73ms` 涨到 `111.09ms`（5.36×），吞吐只从 `45.65` 到 `50.03 req/s`（+9.6%）；long 档 P50 从 `32.23ms` 涨到 `162.72ms`（5.05×），吞吐 +14.5%。
   工程含义：如果要提升多客户端吞吐，优先考虑多进程/worker pool 分摊 CPU 型几何校验，或者把多个 MCP 请求放到多个服务实例，而不是单纯提高单进程客户端并发。本结论只针对进程内工具链，不代表线上 VLM 推理服务的并发扩展规律。

2. **样本量与尾延迟**：本轮每个 `(profile, 并发)` 为 `n=10` 的小样本，适合作为零成本冒烟与相对瓶颈定位；`n=10` 时 P99 接近最大值，不能当严格 SLO。正式定 SLO 建议加 `--requests 100` 或更高，并把结果写入新的报告文件（不要覆盖基线）。
3. **缓存与冷启动**：压测在共享 `createMcpServer` 实例上先跑了每档 1 次 warmup（未计入样本），目录索引已在内存中；表中数字不包含 `createMcpServer` 首次读入 4,714 件目录的冷启动成本。进程冷启动时延如需单列，应另跑冷启动专项。
4. **成本口径**：本地链路的“单次成本 0 / 每千次成本 0”严格指**模型 API 费用为 0**（未发起模型请求），不代表服务器电费或人力时间成本为 0；Token 列为 `N/A`（非 LLM 链路，不编造 token 数）。

## 压测脚本正确性自测（非业务延迟指标）

执行 `node eval/bench.mjs --self-test`，脚本在本机回环启动模拟 OpenAI SSE 服务（人为设置首内容延迟、429 和挂起流），本次真实自测返回：

- TTFT P50（模拟服务）`31.5 ms`，E2E P50 / P95 / P99 为 `48.03 / 69.33 / 70.57 ms`——证明 TTFT 不是拿响应头到达时间冒充，且 P50 ≤ P95 ≤ P99；
- 挂起流被识别为超时（`timeouts=1`），人为 429 在允许 1 次重试时成功恢复并记录 `attempts=2`（`retried=1`）；压测默认 `retries=0`，避免重试掩盖真实错误率；
- API `usage`（输入 120 / 输出 12）配合自测专用合成单价（输入 1 / 输出 2，仅用于公式断言，**不是任何厂商的真实价格**）算出单次 `0.000144`，`tokenSource = "api_usage"` 与 `estimated` 分开标注；
- `--dry-run` 确认 0 次 HTTP 请求；设置过低 `--max-cost` 时在实际发请求前即截停（`measuredStarted=0`）。注意：线上 live 模式下若不提供单价又想控制 `--max-cost`，脚本会主动报错提示补单价，防止“无单价却声称控住成本”。

## 线上 LLM 成本计算口径（实测后填表规则）

- 单价全部由命令行传入：输入单价 `P_in`、输出单价 `P_out`（单位：`currency` / 百万 Token），并强制要求 `--price-source` 与 `--price-date`。
- 单次成本：`Cost_1 = (input_tokens / 1e6) × P_in + (output_tokens / 1e6) × P_out`；每千次成本为 `Cost_1000 = 1000 × 单元格平均 Cost_1`。
- Token 来源优先级：接口 `usage`（OpenAI `prompt_tokens/completion_tokens` 或 `input_tokens/output_tokens`）→ 标 `api_usage`；响应缺少 usage 时按 CJK 字符 ÷1.5 + 其他 UTF-8 字节 ÷4 粗估 → 标 `estimated`（估算值不能用于精确财务结算）。
- 多模态图片压测：live 默认文本工具规划 prompt（短/中/长三档分别控制输出上限 `max_tokens = 128/256/512`）；若要测真实 VLM 看图链路，可加 `--image <本地图片路径>`，报告只记录图片 SHA256 与字节数，不写入 base64。图片 Token 计入厂商 usage 时按真实 `usage` 计费统计。

## 线上 LLM 端到端压测（待实测填充）

> 本节尚未执行收费模型调用，严禁填入估算数字。配置真实模型单价与官方价格链接后运行下方命令，再把生成的 `docs/benchmark.live.md` 合并到此节。

| 档位 | 并发 | 样本量 | TTFT P50 / P95 | E2E P50 / P95 / P99 | 错误率 / 超时率 | 吞吐 (req/s) | 输入/输出 Token（来源） | 单次 / 每千次成本 | 状态 |
| --- | ---: | ---: | --- | --- | --- | ---: | --- | --- | --- |
| short | 1 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| medium | 1 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| long | 1 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| short | 5 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| medium | 5 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| long | 5 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| short | 10 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| medium | 10 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| long | 10 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |

```bash
# 1) 先做 dry-run（0 次 API 调用，检查计划与上限）
npm run bench -- --mode live --dry-run --concurrency 1,5,10 --requests 10 --max-requests 90

# 2) 保守小样本实测（Key 只通过环境变量读取；单价、来源、日期请按厂商官网当日价格填写）
export EVAL_LLM_ENDPOINT="https://api.example.com/v1"   # 替换为真实 HTTPS endpoint
export EVAL_LLM_MODEL="your-model-name"
export EVAL_LLM_API_KEY_ENV="DEEPSEEK_API_KEY"
npm run bench:live -- --api-key-env "$EVAL_LLM_API_KEY_ENV" --concurrency 1 --requests 5 --max-requests 15 --max-cost 2 \
  --input-price-per-mtok <官网输入价> --output-price-per-mtok <官网输出价> \
  --price-source "<官网价格页URL>" --price-date "<YYYY-MM-DD>" \
  --json out/bench/live-c1.json --md docs/benchmark.live.md

# 3) 配额允许后跑 1/5/10 三档并发（先用 --max-cost 控制预算）
npm run bench:live -- --api-key-env "$EVAL_LLM_API_KEY_ENV" --concurrency 1,5,10 --requests 10 --max-requests 90 --max-cost 5 \
  --input-price-per-mtok <官网输入价> --output-price-per-mtok <官网输出价> \
  --price-source "<官网价格页URL>" --price-date "<YYYY-MM-DD>" \
  --json out/bench/live-all.json --md docs/benchmark.live.md
```
