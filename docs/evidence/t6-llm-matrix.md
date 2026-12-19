# L01 · T6 多模型转译与解读矩阵

运行于 2026-12-19T12:30:30.552Z，SpiceGuard 0.1.0，Node.js v24.21.0。
命令为 `node scripts/verify-llm-matrix.mjs --offline-only --write-evidence`。构建摘要、固定意图、逐项命中与诊断见 [JSON 记录](t6-llm-matrix.json)。

每行检查 6 条中英文需求，并解读 3 份按示例原规格运行的全角、200 次 MC、边界与修正建议结果。
双校验要求通过 SimSpec 结构检查及工程预检。解读要求报告完整且引用与本地结果一致。
线上降级不计入厂商通过数。skipped 表示未请求该端点，模型栏仅列预设。

| 厂商 | 模型 | 状态 | 耗时 ms | 重试 | 双校验 | 语义全中 | 解读核对 | 原因或未通过项 |
|---|---|---|---:|---:|---:|---:|---:|---|
| offline-fallback | offline | pass | 13 | 0 | 6/6 | 6/6 | 3/3 | — |
| deepseek | deepseek-chat | skipped | — | — | — | — | — | OFFLINE |
| dashscope | qwen-plus | skipped | — | — | — | — | — | OFFLINE |
| zhipu | glm-4-flash | skipped | — | — | — | — | — | OFFLINE |
| volcengine | doubao-seed-1-6-250615 | skipped | — | — | — | — | — | OFFLINE |
| moonshot | moonshot-v1-8k | skipped | — | — | — | — | — | OFFLINE |
| minimax | MiniMax-M2 | skipped | — | — | — | — | — | OFFLINE |
| gemini | gemini-2.5-flash | skipped | — | — | — | — | — | OFFLINE |
| openai | gpt-4o-mini | skipped | — | — | — | — | — | OFFLINE |
| openai-compatible | qwen2.5 | skipped | — | — | — | — | — | OFFLINE |

## Case 3 本地拦截

损坏记录在解析阶段拦截，其余异常工程再用双语意图检查。

- 01-missing-model-ic · UNMODELED_COMPONENT · 退出码 2 · 求解 0 次 · pass
- 02-missing-gnd · MISSING_GROUND · 退出码 2 · 求解 0 次 · pass
- 03-corrupted-dochead · CORRUPTED_DOCHEAD · 退出码 2 · 求解 0 次 · pass
