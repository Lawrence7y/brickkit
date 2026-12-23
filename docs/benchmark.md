# 端到端延迟与成本压测

> **范围与诚信声明**
> - **已实测（本地）**：计划 A 修复后的本地 MCP 工具链压测（90 测量样本 + 3 warmup，并发 1/5/10，0 模型 API 调用）。
> - **已实测（线上冒烟）**：上游模型 `DeepSeek-V4.1-Flash-1214`（经本机模型路由）短档、并发 1、`n=3` 流式请求，3/3 成功，Token 来自接口真实 `usage`。
> - **仍待实测填充**：线上 medium/long、并发 5/10 与更大样本量的正式压测（不用小样本冒充完整矩阵）。

## 本地确定性工具链实测（计划 A 修复后重跑）

> **实测性质说明**：本表测量 BrickKit 进程内 MCP 工具链（handleMessage → schema 校验 → 工具 handler），未调用大模型 API，因此 TTFT 与 Token 记 N/A、模型 API 成本为 0。它**不能**替代线上 LLM 推理压测。下方线上表格包含本次 3 条冒烟实测结果，其余未实测档位/并发保留“待实测填充”。

### 测试环境与价格元信息

| 项目 | 值 |
| --- | --- |
| 运行日期 | 2026-12-23T12:36:15.336Z |
| 模型 / 版本 | `deterministic MCP tools (no LLM)` |
| 协议 | MCP tools/call in-process handleMessage |
| 运行环境 | Node v22.22.2 · Windows_NT 10.0.26300 x64 · 16 逻辑核 |
| 缓存状态 | 进程内目录索引预热（warmup 后）；系统文件缓存为 warm |
| 思考模式 (thinking) | provider-default |
| API 缓存 Token 汇总 | N/A（非模型链路或接口未返回缓存 Token 字段） |
| 并发 / 抽样参数 | concurrency=[1, 5, 10] · 每 (profile, 并发) 计划样本=10 · warmup=1 |
| 预算与保护 | maxRequests=200, maxCost=null (USD), timeout=60000ms, retries=0 |
| 单价（每百万 Token） | 输入 未配置 / 输出 未配置 USD |
| 价格来源与日期 | 未配置单价（本地工具链模型 API 成本为 0；线上未配置时成本为 null） · N/A |
| Token 口径 | 接口返回 usage → api_usage；缺失 usage 时按 CJK≈1.5字/token、其余≈4字节/token 估算 → estimated；本地非模型链路记 n/a |
| 预算截停情况 | started=90, succeeded=90, failed=0, capped=0, stoppedByMaxRequests=false, stoppedByCost=false |

### 本地工具链实测表

| 档位 | 并发 | 成功/已发起 | TTFT P50 / P95 (ms) | E2E P50 (ms) | E2E P95 (ms) | E2E P99 (ms) | 错误率 | 超时率 | 吞吐 (req/s) | 平均输入/输出 Token | Token 来源 | 单次成本 | 每千次成本 |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |
| short | 1 | 10/10 | N/A | 7.86 | 11.32 | 12.87 | 0.00% | 0.00% | 118.82 | N/A | n/a | 0（无模型 API） | 0 |
| short | 5 | 10/10 | N/A | 21.04 | 36.45 | 37.01 | 0.00% | 0.00% | 137.27 | N/A | n/a | 0（无模型 API） | 0 |
| short | 10 | 10/10 | N/A | 41.46 | 70.18 | 72.76 | 0.00% | 0.00% | 136.13 | N/A | n/a | 0（无模型 API） | 0 |
| medium | 1 | 10/10 | N/A | 21.30 | 27.65 | 31.04 | 0.00% | 0.00% | 44.78 | N/A | n/a | 0（无模型 API） | 0 |
| medium | 5 | 10/10 | N/A | 60.05 | 101.26 | 101.36 | 0.00% | 0.00% | 49.37 | N/A | n/a | 0（无模型 API） | 0 |
| medium | 10 | 10/10 | N/A | 115.03 | 195.95 | 203.32 | 0.00% | 0.00% | 48.73 | N/A | n/a | 0（无模型 API） | 0 |
| long | 1 | 10/10 | N/A | 32.24 | 39.54 | 40.34 | 0.00% | 0.00% | 29.41 | N/A | n/a | 0（无模型 API） | 0 |
| long | 5 | 10/10 | N/A | 88.94 | 148.78 | 149.38 | 0.00% | 0.00% | 33.61 | N/A | n/a | 0（无模型 API） | 0 |
| long | 10 | 10/10 | N/A | 169.94 | 290.43 | 302.32 | 0.00% | 0.00% | 32.75 | N/A | n/a | 0（无模型 API） | 0 |

- 分位数算法：成功请求延迟升序后的线性插值（`index=(n-1)*p`）；超时/失败样本不混入成功延迟分位数，只反映在错误率与超时率。
- 吞吐口径：每个 `(profile, 并发)` 独立压测，吞吐为该单元格墙钟时间内完成的**成功请求数 / 秒**；小样本（n<50）时 P99 接近最大值，正式报告建议提高 `--requests`。
## 本地实测解读

| 档位 | E2E P50：并发 1 → 10 | 成功吞吐：并发 1 → 10 |
| --- | --- | --- |
| short | 7.86 → 41.46 ms（5.27×） | 118.82 → 136.13 req/s（+14.6%） |
| medium | 21.3 → 115.03 ms（5.40×） | 44.78 → 48.73 req/s（+8.8%） |
| long | 32.24 → 169.94 ms（5.27×） | 29.41 → 32.75 req/s（+11.3%） |

单进程同步 CPU 校验在事件循环上排队，提高客户端并发主要放大延迟而非线性放大吞吐。`n=10` 适合冒烟定位，正式 SLO 建议 `--requests 50+`。本地“成本 0”指模型 API 费用为 0，Token 记 `N/A`。

---


## 线上 LLM 流式压测：最小冒烟实测（short × 并发 1 × n=3）

### 测试环境与计费口径

| 项目 | 值 |
| --- | --- |
| 运行时间 | 2026-12-23T12:35:18.365Z（UTC） |
| 上游模型版本 | `DeepSeek-V4.1-Flash-1214`（经本机模型路由转发；内部路由标识与回环端口不在本文公开） |
| 协议与参数 | OpenAI-compatible SSE `stream=true`（含 `stream_options.include_usage`），`max_tokens=128`，temperature 0 |
| 运行环境 | Node v22.22.2 · Windows_NT 10.0.26300 x64 · 16 逻辑核 |
| 思考模式 / 缓存状态 | thinking=`disabled`；网关未在 usage 中返回缓存 Token 明细（记为 `null`），缓存命中状态为 `unknown` |
| 并发 / 样本 / warmup | concurrency=`[1]` · profile=`short` · n=`3` · warmup=`0` |
| 预算保护 | `--max-requests 3`、`--max-cost 0.05` USD、`--retries 0`、`--timeout-ms 90000`；实际发起 **3 次物理 HTTP 请求，0 次重试** |
| 价格参数（参考折算） | 输入 $0.30 / 输出 $1.20 每百万 Token（USD，上游 deepseek-flash 峰值 cache-miss 刊例价） |
| 价格来源与日期 | `https://api-docs.deepseek.com/quick_start/pricing` · `2026-12-23` |
| **计费性质（重要）** | 本次经本机积分/订阅型模型路由完成，**不按官方美元 Token 单价扣现金**。下表成本是按上游官方峰值刊例价与真实 `api_usage` Token 折算的**参考等效成本（非本路由实际扣款）**。 |

### 线上实测表

| 档位 | 并发 | 成功/已发起 | TTFT P50 / P95 (ms) | E2E P50 (ms) | E2E P95 (ms) | E2E P99 (ms) | 错误率 | 超时率 | 吞吐 (req/s) | 平均输入/输出 Token | Token 来源 | 参考单次成本（非实扣） | 参考每千次成本 |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |
| short | 1 | 3/3 | 1221.72 / 1345.36 | 1586.17 | 1711.68 | 1722.84 | 0.00% | 0.00% | 0.617 | 164 / 13 | api_usage | $0.0000648 | $0.0648 |

- 逐条样本：E2E `1586.171 / 1725.63 / 1544.116` ms，TTFT `1221.725 / 1359.097 / 1177.866` ms；串行墙钟 `4860.15 ms`，吞吐 `0.617 req/s`。
- 参考成本验算：`(164/1e6)×0.30 + (13/1e6)×1.20 = $0.0000648` / 次，每千次 `$0.0648`。上游闲时或缓存命中参考价更低。`n=3` 仅验证链路与量级，不作正式 SLO。

## 线上压测矩阵剩余项（待实测填充）

| 档位 | 并发 | 样本量 | TTFT P50 / P95 | E2E P50 / P95 / P99 | 错误率 / 超时率 | 吞吐 | 状态 |
| --- | ---: | ---: | --- | --- | --- | --- | --- |
| medium | 1 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| long | 1 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| short | 5 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| medium | 5 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| long | 5 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| short | 10 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| medium | 10 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |
| long | 10 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |

```bash
# 先 dry-run 检查计划（0 网络调用）
npm run bench -- --mode live --dry-run --concurrency 1 --requests 3 --max-requests 3

# 正式补跑：Key 只通过 --api-key-env 指定的环境变量读取，单价与来源请填官网当日值
node eval/bench.mjs --mode live --profile short --concurrency 1 --requests 3 --max-requests 3 \
  --max-cost 0.05 --max-tokens 128 --retries 0 --thinking disabled \
  --endpoint "$EVAL_LLM_ENDPOINT" --model "$EVAL_LLM_MODEL" --api-key-env "$EVAL_LLM_API_KEY_ENV" \
  --input-price-per-mtok <官网输入价> --output-price-per-mtok <官网输出价> \
  --price-source "<官网价格页URL>" --price-date "<YYYY-MM-DD>" \
  --json out/bench/live-smoke.json --md out/bench/live-smoke.md
```

## 压测脚本正确性自测（本机模拟 SSE，非业务指标）

最新一次自测返回：TTFT P50 = `30.91 ms`，E2E P50 / P95 / P99 = `46.41 / 64.59 / 66.76 ms`；挂起流超时 `1`、429 重试恢复 `1`；`api_usage` 成本断言 `0.000144`；`dry-run` 0 HTTP 请求与低 `--max-cost` 发请求前截停均 PASS。
