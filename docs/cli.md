# SpiceGuard CLI 完整参考手册（`spice-guard`）

> 对应版本：`eprj3-spice-guard v0.1.0` ｜ 源码真源：`src/cli.ts`、`src/llm/cli.ts`、`src/core/diagnostic.ts`、`src/spice/types.ts`、`src/spice/solver-pool.ts`  
> 运行环境要求：Node.js `>= 20.0.0`（支持 Windows / Linux / macOS，纯离线内置 WASM `ngspice` 求解器，无桌面 EDA 也可完整运行 `doctor` / `sim` / `validate` / `spec` / `explain` / `analyze` / `fault` / `compare` 及 `fix` 只读预览）。

---

## 1. 调用方式与全局选项

安装后可直接调用 `spice-guard`，或在源码仓库 `npm run build` 后通过 `node dist/cli.js`（开发态 `npx tsx src/cli.ts`）调用：

```text
spice-guard --help | -h        # 显示全部 9 个子命令用法，退出码 0
spice-guard --version | -v     # 输出 package.json 版本号（0.1.0），退出码 0
spice-guard <unknown>          # 未知子命令，打印用法并退出 1
```

### 1.1 并发度默认策略（CLI vs SDK）

- **CLI 默认并发**：`analyze`、`fault`、`fix` 在未传入 `--concurrency <n>` 时，默认采用 `getDefaultCliConcurrency() = min(4, max(1, os.availableParallelism() - 1))`（例如 16 核机器默认并发为 `4`，单核/双核容器默认并发为 `1`）。
- **显式覆盖**：传入 `--concurrency <n>`（正整数 `>= 1`）始终优先覆盖默认值；低内存环境或严格排障时可显式传入 `--concurrency 1`。
- **SDK 默认并发**：编程调用 `analyzeProject`、`runFaultInjection`、`proposeFixes`、`fixProject` 时，未传 `concurrency` 仍默认保持 **`1`**，确保向后兼容与低资源 CI 稳定性。
- **会话级网表缓存**：`analyze` 与 `fault` 内部共享 `SolverPool`（默认开启只读受限 LRU 缓存：`256` 条 / `16 MiB` `Float64Array` 紧凑缓冲），仅缓存同一分析会话内成功且有限的求解结果，绝不缓存报错、超时、取消或含 `NaN`/空向量的异常结果。

### 1.2 全局退出码约定（`0 / 1 / 2 / 3`）

| 退出码 | 通用语义 | 适用场景 |
|---|---|---|
| `0` | **成功 / 达标 / 无盲区 / 实测匹配** | `doctor`/`sim`/`validate`/`spec`/`explain` 正常完成；`analyze` 全部规格达标且完整；`fault` 0 逃逸盲区；`fix` 只读预览可行或副本写回复验通过；`compare` 结论为 `pass` 或 `pass-with-uncertainty` |
| `1` | **工程越限 / 盲区 / 失配 / 通用失败** | `analyze` 存在规格越限且分析完整；`fault` 检出逃逸盲区（`blindspot`）；`fix` 无可行修正解或写回复验未达标；`compare` 结论为 `drift-warning` / `mismatch` / `unmatched`；`doctor` 自检失败；`sim` 非网表类运行失败；未知子命令 |
| `2` | **输入/规格/预检/护栏拒绝（0 求解）** | 参数缺失或非法、文件无法读取或格式损坏、`validate` 预检失败（如缺地 `MISSING_GROUND`、未建模器件 `UNMODELED_COMPONENT`、损坏 `DOCHEAD`）、`sim` 网表校验失败（`INVALID_NETLIST`）、`spec`/`explain` 缺参或目标文件已存在（`EEXIST`）、`fix` 写入路径/漂移/对账护栏拦截、`compare` 输入非有效 JSON/CSV |
| `3` | **执行不完整 / 外部桥接或严格在线失败** | `analyze` / `fault` 发生预算耗尽、边界未收敛、求解超时/取消或未知样本（`completeness = incomplete`）；`fix` 发生 EDA 桥接/超时/持久化等待失败；`spec` / `explain` 启用 `--strict-online` 但在线调用降级失败 |

---

## 2. 全部 9 个子命令详解

### 2.1 `doctor` — 环境与求解器健康自检

```text
spice-guard doctor [--json]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `--json` | 输出结构化 JSON（含 `nodeVersion`、`spiceEngine`、`selfTest`、`eda`、`nativeNgspice`） | 人类可读文本 |

- **行为**：在独立 `worker_threads` 中运行 5 V / 1 kΩ / 1 µF RC 阶跃瞬态自检（校验 `v(out)@5ms ∈ [4.85, 5.05] V`），并附带**非致命**的可选 `lceda-pro` 客户端探测（`eda`）与可选原生 `ngspice` 二进制探测（`nativeNgspice`，支持 `NGSPICE_BIN` / `PATH`）。
- **退出码**：`0` 自检通过（未安装 `lceda-pro` 或原生 `ngspice` 不影响退出码）；`1` WASM 自检失败。

---

### 2.2 `sim` — 单份 SPICE 网表独立求解

```text
spice-guard sim <netlist-path> [--json] [--timeout <ms>]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<netlist-path>` | 必填，待求解的标准 SPICE 网表（`.cir` / `.sp`） | — |
| `--json` | 输出完整 `SpiceSimulationResult`（含全量采样点数组） | 输出变量摘要 JSON（首末/极值） |
| `--timeout <ms>` | 单次求解超时阈值（有限正数，毫秒），超时后强杀 Worker | 引擎默认超时 |

- **安全拦截**：默认阻止 `.include` / `.inc` / `.lib` 外部文件指令与 `.control` 控制块，并强制校验参考地节点 `0`。
- **退出码**：`0` 成功；`2` 网表校验失败（`INVALID_NETLIST`）；`1` 参数错误、文件不可读或其他求解错误。

---

### 2.3 `validate` — `.eprj3` 静态解析与工程预检

```text
spice-guard validate <eprj3> [--spec <json>] [--json]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<eprj3>` | 必填，`.eprj3` 清单文件路径或包含唯一 `.eprj3` 清单的工程目录 | — |
| `--spec <json>` | 可选，同时校验 `SimSpec` v1 Schema、工程语义交叉引用并执行网表试编译 | 仅解析工程并做静态预检 |
| `--json` | 输出 `ValidationReport` v1 JSON | 人类可读诊断摘要与缺模型 `.subckt` 模板 |

- **零求解保证**：无论通过或拦截，`solverCalls` 恒为 `0`；对未建模器件输出可直接补全的 `.subckt` 引脚模板。
- **退出码**：`0` 预检通过；`2` 参数错误、工程损坏、缺地、缺模型或规格不合法。

---

### 2.4 `spec` — 从自然语言生成只读 `SimSpec`

```text
spice-guard spec <eprj3> --prompt <text> [--provider <id|auto|offline>] [--model <name>] [--base-url <url>] [--strict-online] [--out <sim-spec.json>] [--json]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<eprj3>` | 必填，目标工程路径 | — |
| `--prompt <text>` | 必填，中英文仿真验收需求描述（需明确指标、阈值及单位） | — |
| `--provider <id\|auto\|offline>` | 模型厂商：`offline`（默认）、`auto`、`deepseek`、`dashscope`/`qwen`、`zhipu`/`glm`、`volcengine`/`doubao`、`moonshot`/`kimi`、`minimax`、`gemini`/`google`、`openai`、`openai-compatible`/`ollama` | `offline` |
| `--model <name>` | 覆盖厂商默认模型名或接入点（亦支持对应 `*_MODEL` 环境变量） | 厂商预设 |
| `--base-url <url>` | 覆盖自定义兼容接口地址（仅限可信 HTTPS 或本机回环地址） | 厂商预设 |
| `--strict-online` | 在线模式降级为 `offline-fallback` 时返回退出码 `3` 且不写文件 | 关闭（允许自动降级） |
| `--out <sim-spec.json>` | 将通过双校验的 `SimSpec` 写入**新文件**（`wx` 独占创建，目标已存在时拒绝覆盖并返回 `2`） | 输出至 stdout |
| `--json` | 输出包含 `spec`、`mode`、`provider`、`attempts`、`assumptions`、`missingParameters`、`validationDiagnostics` 的 JSON | 文本摘要 + JSON 规格 |

- **退出码**：`0` 生成通过 Schema + 预检 + 网表试编译的规格（`solverCalls = 0`）；`2` 缺参、工程非法、预检拦截或 `--out` 已存在；`3` 启用 `--strict-online` 且在线调用降级。

---

### 2.5 `explain` — 仿真结果中文工程解读

```text
spice-guard explain <result.json> [--provider <id|auto|offline>] [--model <name>] [--base-url <url>] [--strict-online] [--out <file.md>] [--json]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<result.json>` | 必填，`analyze` 产出的有效 `AnalysisResult` v1 JSON 文件 | — |
| `--provider` / `--model` / `--base-url` / `--strict-online` | 同 `spec`；默认全程离线确定性解读，在线模式仅传递指标摘要并逐字段核验事实引用 | `offline` |
| `--out <file.md>` | 将 Markdown 解读报告写入**新文件**（`wx` 独占创建，避免覆盖已有文件） | 输出至 stdout |
| `--json` | 输出结构化 `ExplanationResult` JSON | 输出 Markdown 文本 |

- **退出码**：`0` 成功；`2` 输入非有效 `AnalysisResult` v1 或 `--out` 文件已存在；`3` `--strict-online` 降级失败。

---

### 2.6 `analyze` — 批量 Corner / Monte Carlo / 边界 / 联合最坏 / Pareto 分析

```text
spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--html <file>] [--json]
  [--mc-samples <n>] [--joint] [--no-joint] [--joint-budget <n>]
  [--propose-fixes] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes|max-yield>] [--pareto-budget <n>]
  [--concurrency <n>] [--timeout <ms>] [--explain] [--provider <id|auto|offline>]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<eprj3>` | 必填，`.eprj3` 文件或目录 | — |
| `--spec <json>` | 规格文件路径（若工程无默认关联规格则必填） | — |
| `--out <dir>` | 导出完整可复现产物包：`spec.json`、`samples.json`、`manifest.json`、`result.json`、`report.html`、`netlists/*.cir` | 不落盘 |
| `--html <file>` | 单独写出零外网单文件交互 HTML 报告（含一页纸工程决策总览卡） | 仅随 `--out` 生成 |
| `--json` | 输出 `AnalysisResult` v1 JSON（配合 `--explain` 时附加 `explanation` 字段） | 人类可读分阶段摘要 |
| `--mc-samples <n>` | 覆盖 `SimSpec.monteCarlo.samples` 抽样次数（正整数 `>= 1`） | 按 `SimSpec` |
| `--joint` / `--no-joint` | 显式开启或关闭多维联合极限边界引擎（不可同时指定） | 按 `SimSpec.jointAnalysis` |
| `--joint-budget <n>` | 覆盖联合最坏搜索最大仿真预算（正整数 `>= 1`；不可与 `--no-joint` 同用，且需 `--joint` 或规格内已启用 `jointAnalysis`） | 按引擎/规格默认 |
| `--propose-fixes` | 开启只读 E24/E96 单目标参数修正推荐 | 按 `SimSpec.fix` |
| `--pareto` | 开启多目标 Pareto 自动优化（同步优化标称值与精度/介质/`tc1`） | 按 `SimSpec.fix.pareto` |
| `--objective <name>` | 指定 Pareto 偏好目标：`balanced`、`min-cost`、`max-margin`、`min-changes`（源码同时接受 `max-yield`） | `balanced` |
| `--pareto-budget <n>` | 覆盖 Pareto 候选最大评估预算（正整数 `>= 1`） | 按引擎/规格默认 |
| `--concurrency <n>` | 并行 WASM Worker 数量（正整数 `>= 1`） | `min(4, max(1, cpus - 1))` |
| `--timeout <ms>` | 单次求解超时（毫秒，有限正数） | 引擎默认 |
| `--explain` | 在分析完成后附加中文工程解读（不改变 `exitCode` 与 `result.json`） | 关闭 |
| `--provider <id\|auto\|offline>` | 配合 `--explain` 指定解读模型厂商（单独传 `--provider` 不会启用解读） | `offline` |

- **退出码**：`0` 规格达标且完整；`1` 规格越限且完整；`2` 参数、工程或规格预检拒绝；`3` 执行不完整（预算耗尽、边界未收敛、求解错误/超时/取消或存在未知样本）。

---

### 2.7 `fault` — 主动故障注入与规格盲区审计（FMEA）

```text
spice-guard fault <eprj3> --spec <json> [--auto] [--no-auto] [--max-faults <n>]
  [--out <dir>] [--html <file>] [--concurrency <n>] [--timeout <ms>] [--json]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<eprj3>` / `--spec <json>` | 必填工程路径与验收规格路径 | — |
| `--auto` / `--no-auto` | 自动生成拓扑故障用例（开路/短路/容差漂移/供电跌落/负载异常 + 0 求解预检变异），两者不可同用 | 默认开启自动故障生成 |
| `--max-faults <n>` | 限制执行的故障总数上限（正整数 `>= 1`） | 按引擎/规格默认 |
| `--out <dir>` | 导出 `fault-report.json` 与独立离线单文件 `fault-report.html` | 不落盘 |
| `--html <file>` | 单独写出离线单文件 FMEA 交互报告 | 仅随 `--out` 生成 |
| `--concurrency <n>` | 并行 WASM Worker 数量（正整数 `>= 1`） | `min(4, max(1, cpus - 1))` |
| `--timeout <ms>` | 单次求解超时（毫秒） | 引擎默认 |
| `--json` | 输出 `FaultInjectionReport` v1 JSON（`readOnlyGuaranteed: true`） | 人类可读 FMEA 摘要 |

- **只读保证**：全程在内存副本上执行故障变异，绝不修改磁盘原始 `.eprj3` / `.esch2` 文件。
- **退出码**：`0` 所有故障均被检出或预检拦截（无盲区）；`1` 存在逃逸盲区（`status = "blindspot"`）；`2` 原始工程或规格预检拒绝（`solverCalls = 0`）；`3` 求解器错误或执行未完成。

---

### 2.8 `fix` — 参数修正预览与 `lceda-pro` 隔离副本安全写回复验

```text
spice-guard fix <eprj3> --spec <json> [--out-project <copy>] [--confirm|--yes] [--verify]
  [--out <dir>] [--html <file>] [--json] [--mc-samples <n>]
  [--pareto] [--objective <balanced|min-cost|max-margin|min-changes|max-yield>] [--pareto-budget <n>]
  [--concurrency <n>] [--strict-part-match] [--skip-reconcile] [--headless] [--timeout <ms>]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<eprj3>` / `--spec <json>` | 工程路径与规格路径 | — |
| `--out-project <copy>` | 隔离副本目标目录（严禁为原目录、原目录子目录、已有路径或指回原件的符号链接/Junction） | 省略时为只读预览 |
| `--confirm` / `--yes` | 显式确认执行写回（必须同时提供 `--out-project <copy>` 才会启动写回） | `false`（默认只读预览） |
| `--verify` | 写回后强制重新从磁盘解析副本并用相同规格与种子复跑全角/MC 对账 | 写回模式建议开启 |
| `--out <dir>` / `--html <file>` / `--json` | 导出修正前后对比产物包、离线 HTML 对比工作台或 JSON | — |
| `--mc-samples <n>` / `--pareto` / `--objective` / `--pareto-budget <n>` | 与 `analyze` 语义一致；复验阶段自动关闭 Pareto 仅校验写入后的固定参数 | 同 `analyze` |
| `--concurrency <n>` / `--timeout <ms>` | 并发 Worker 数（默认 `min(4, max(1, cpus - 1))`）与求解超时 | 同 `analyze` |
| `--strict-part-match` | 遇到固定料号与目标阻容值冲突（`FIXED_PART_VALUE_CONFLICT`）时阻断写回 | 保留原料号并告警提示人工换料 |
| `--skip-reconcile` | 跳过写前 `lceda-pro` Protel2/Ngspice 网表双向对账（仅限排障） | 执行网表对账 |
| `--headless` | 透传无头模式给 `lceda-pro` CLI 桥接器 | `false` |

- **离线降级**：未检测到可用 `lceda-pro` 客户端时，自动安全降级为只读预览模式（`degraded: true`），绝不破坏原件。
- **退出码**：`0` 只读预览可行或副本写回复验通过；`1` 无可行解或复验未达标；`2` 参数、路径护栏、原件漂移或对账拦截；`3` EDA 桥接失败、持久化超时或分析不完整。

---

### 2.9 `compare` — 实验室硬件实测与仿真结果对标

```text
spice-guard compare <result.json> --measured <json|csv> [--probe <name>] [--out <dir>] [--json]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<result.json>` | 必填，`analyze` 产出的 `AnalysisResult` v1 JSON 文件 | — |
| `--measured <json\|csv>` | 必填，实测指标 JSON（`.json`）或示波器/扫频仪两列波形 CSV（`.csv`/`.tsv`，无扩展名时按首字符 `{` 自动识别） | — |
| `--probe <name>` | 可选，波形 CSV 对标时显式指定目标仿真探针名（如 `v(V_RAMP)`） | 读取 CSV `# probe:` 注释头或自动匹配 |
| `--out <dir>` | 写出结构化 `compare-result.json` 与中文工程复核摘要 `compare-summary.md` | 不落盘 |
| `--json` | 输出 `MeasurementCompareResult` v1 JSON（含 `summary`、`metrics`、`waveform`、`calibrationHints`） | 人类可读对标摘要与校准建议 |

- **退出码**：`0` 结论为 `pass`（全部 `match`）或 `pass-with-uncertainty`（落入叠加仪器不确定度的有效容差带）；`1` 结论为 `drift-warning`、`mismatch` 或 `unmatched`；`2` 命令行参数、JSON/CSV 格式或输出写入错误。

---

## 3. PowerShell 与 Bash 实用命令示例

> 以下示例以源码仓库构建后的 `node dist/cli.js` 为例；若通过 npm 全局或局部安装，可直接替换为 `spice-guard` / `npx spice-guard`。

### 3.1 Windows PowerShell 示例

```powershell
# 1) 环境与求解器自检（含可选 lceda-pro 与原生 ngspice 探测）
node dist/cli.js doctor --json

# 2) 单份 SPICE 网表独立求解
node dist/cli.js sim tests/fixtures/rc-lowpass/tran-step.cir --timeout 15000

# 3) 静态预检正常工程与异常工程（Case 3 必退出 2 且 solverCalls=0）
node dist/cli.js validate examples/01-555-breathing/project --spec examples/01-555-breathing/spec/sim-spec.json
node dist/cli.js validate examples/03-invalid-guards/01-missing-model-ic --spec examples/03-invalid-guards/01-missing-model-ic/spec/sim-spec.json --json

# 4) 自然语言离线转译 SimSpec（--out 独占新建文件）
node dist/cli.js spec examples/01-555-breathing/project --prompt "555 呼吸灯瞬态，周期 2.7~5.5 秒，-20℃~85℃，C5 ±20%，蒙特卡洛 200 次，E24 修复" --out out/timer-spec.json --json

# 5) 完整离线分析：200 MC + 多维联合最坏搜索 + Pareto 多目标优化 + 中文决策 HTML 工作台
node dist/cli.js analyze examples/01-555-breathing/project `
  --spec examples/01-555-breathing/spec/sim-spec.json `
  --joint --pareto --objective balanced `
  --out out/case1-full --html out/case1-full/report.html

# 6) 离线解读已有结果（输出新 Markdown 文件）
node dist/cli.js explain out/case1-full/result.json --out out/case1-full/explain.md

# 7) 主动故障注入 FMEA（全程只读，检出规格盲区）
node dist/cli.js fault examples/01-555-breathing/project `
  --spec examples/01-555-breathing/spec/sim-spec.json `
  --auto --out out/case1-fmea --html out/case1-fmea/fault-report.html

# 8) 安全写回隔离副本（省略 --confirm 则仅只读预览；须指定新副本路径与 --confirm 才经 lceda-pro 写回）
node dist/cli.js fix examples/01-555-breathing/project --spec examples/01-555-breathing/spec/sim-spec.json --pareto --objective balanced
node dist/cli.js fix examples/01-555-breathing/project --spec examples/01-555-breathing/spec/sim-spec.json `
  --out-project out/case1-copy --confirm --verify --out out/case1-fix-verify

# 9) 实验室实测指标 JSON 或示波器 CSV 对标（数据格式详见 docs/hardware-validation.md）
node dist/cli.js compare out/case1-full/result.json --measured bench-metrics.json --out out/case1-compare
node dist/cli.js compare out/case1-full/result.json --measured scope-vramp.csv --probe "v(V_RAMP)" --out out/case1-wave-compare --json
```

### 3.2 Linux / macOS Bash 示例

```bash
# 1) 健康自检 & 静态预检
node dist/cli.js doctor --json
node dist/cli.js validate examples/02-active-filter-ref/project \
  --spec examples/02-active-filter-ref/spec/ac-filter.sim-spec.json

# 2) 全链路分析（默认并发 min(4, max(1, cpus - 1))，可用 --concurrency 覆盖）
node dist/cli.js analyze examples/02-active-filter-ref/project \
  --spec examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json \
  --joint --pareto --objective min-cost --concurrency 2 \
  --out out/tl431-full --html out/tl431-full/report.html

# 3) FMEA 盲区审计与只读修正预览
node dist/cli.js fault examples/02-active-filter-ref/project \
  --spec examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json \
  --auto --out out/tl431-fmea
node dist/cli.js fix examples/02-active-filter-ref/project \
  --spec examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json --pareto --json

# 4) 离线解读与硬件实测对标
node dist/cli.js explain out/tl431-full/result.json --out out/tl431-full/explain.md
node dist/cli.js compare out/tl431-full/result.json \
  --measured bench-tl431.json --out out/tl431-compare --json
```

---

## 4. 全部 44 个诊断码（`DIAGNOSTIC_CODES`）与 11 个阶段

每条结构化诊断对象（`Diagnostic`）包含稳定字段：`code`、`severity`（`error` / `warning` / `info`）、`stage`、`message`，以及按需附带的 `suggestion`、`location`（`file` / `line` / `column`）、`ref`、`net`、`caseId`、`details`。

**全部 11 个诊断阶段（`DIAGNOSTIC_STAGES`）**：`manifest`、`parse`、`spec`、`preflight`、`compile`、`solve`、`analysis`、`fix`、`reconcile`、`writeback`、`report`。

### 4.1 清单与静态解析（Manifest / Parse，9 项）

| 诊断码 | 说明与典型处理 |
|---|---|
| `MANIFEST_NOT_FOUND` | 指定路径或目录下未找到 `.eprj3` 工程清单 |
| `AMBIGUOUS_MANIFEST` | 目录内存在多个 `.eprj3` 清单，请显式传入具体 `.eprj3` 文件路径 |
| `INVALID_MANIFEST` | 清单 JSON 语法损坏、缺少必需字段或 CLI 参数用法非法 |
| `MISSING_SCHEMATIC_FILE` | 清单引用的 `.esch2` / `.ecfg` 图页文件缺失 |
| `CORRUPTED_DOCHEAD` | 原理图 `.esch2` 记录流头部 `DOCHEAD` 损坏或截断（附精确相对路径与行号） |
| `MALFORMED_RECORD` | 原理图 JSON 记录行解析失败或字段结构非法 |
| `INVALID_UNIT_VALUE` | 元件数值含无法解析的物理单位或非法后缀 |
| `AMBIGUOUS_UNIT_VALUE` | EDA / SPICE 单位表达存在歧义（例如 `M` 毫 vs 兆），需显式规范写法 |
| `DUPLICATE_DESIGNATOR` | 同一工程内出现重复位号，需先消除位号冲突 |

### 4.2 验收规格校验（Spec，5 项）

| 诊断码 | 说明与典型处理 |
|---|---|
| `INVALID_SPEC_SCHEMA` | `SimSpec` 未通过 `schemas/sim-spec.v1.schema.json` 结构校验或 CLI 选项组合非法 |
| `INVALID_SPEC_SEMANTICS` | 规格语义冲突（如不兼容的分析类型、分布参数或修复配置） |
| `INVALID_ANALYSIS_WINDOW` | 仿真时间窗、步长或频率扫描区间非正数或起止倒置 |
| `INVALID_LIMIT_BOUNDS` | 指标限值上下界倒置（`min > max`）或缺少有效约束 |
| `UNKNOWN_SPEC_REFERENCE` | 规格引用的器件位号、网络名或探针在当前 `CircuitIR` 中不存在 |

### 4.3 预检与 SPICE 编译（Preflight / Spice，7 项）

| 诊断码 | 说明与典型处理 |
|---|---|
| `MISSING_GROUND` | 原理图或规格未连通到有效参考地（`GND` / 节点 `0`），并列出受影响的孤立网络 |
| `UNMODELED_COMPONENT` | 检测到未内置宏模型且未提供自定义模型的器件，自动附带引脚 `.subckt` 模板 |
| `MODEL_PIN_MISMATCH` | 器件引脚编号/数量与匹配 SPICE 宏模型端口定义不一致 |
| `MISSING_POWER_CONNECTION` | 有源器件供电引脚悬空或未接入有效电源网络 |
| `FLOATING_NODE` | 检测到无直流回流通路的真浮空电气节点（区分显式 `NC` 标记） |
| `UNSAFE_SPICE_DIRECTIVE` | 网表或模型注入含默认禁止的 `.include`/`.inc`/`.lib`/`.control` 指令 |
| `INVALID_NETLIST` | 编译后的 SPICE 网表语法不完整或未通过顶层结构安全校验 |

### 4.4 批量分析、求解与修正（Analysis / Solve / Fix，12 项）

| 诊断码 | 说明与典型处理 |
|---|---|
| `BUDGET_EXCEEDED` | 全角组合数或扫描任务超出预设仿真预算上限（导致 `incomplete` / 退出码 `3`） |
| `BOUNDARY_BUDGET_EXHAUSTED` | 单维二分临界边界搜索耗尽评估预算仍未收窄至目标精度 |
| `BOUNDARY_NOT_CONVERGED` | 边界区间未收敛、发生异常震荡或无法定位有效穿越区间 |
| `BOUNDARY_EVALUATION_FAILED` | 临界边界搜索过程中某评估点求解或指标提取失败 |
| `JOINT_BUDGET_EXHAUSTED` | 多维联合最坏工况搜索或安全半径 `α*` 耗尽评估预算 |
| `JOINT_EVALUATION_FAILED` | 多维联合搜索、2D 热力图或条件边界切片执行失败 |
| `UNKNOWN_SAMPLE` | Corner 或蒙特卡洛批次中存在未能判定的未知样本（严禁标为 `PASS`） |
| `SOLVER_ERROR` | SPICE 求解器返回收敛失败、空向量或非有限数值错误 |
| `SOLVER_TIMEOUT` | 单次求解超过 `--timeout` 上限，Worker 已被强杀并重建 |
| `ANALYSIS_CANCELLED` | 任务被 `AbortSignal` 取消或 `SolverPool.dispose()` 中止 |
| `METRIC_EXTRACTION_FAILED` | 仿真波形中缺少目标探针、窗口数据不足或无法提取周期/截止频率等指标 |
| `NO_FEASIBLE_FIX` | 在允许修改的器件与 E24/E96/Pareto 约束范围内未找到全部达标方案 |

### 4.5 EDA 桥接、对账与副本写回（EDA Bridge / Reconcile / Writeback，10 项）

| 诊断码 | 说明与典型处理 |
|---|---|
| `EDA_CLIENT_UNAVAILABLE` | 未检测到可用 `lceda-pro` 客户端或版本低于支持要求，写回自动降级为只读预览 |
| `EDA_BRIDGE_ERROR` | 调用 `lceda-pro` CLI 或 Source API 返回非零退出或通信异常 |
| `NETLIST_EXPORT_FAILED` | 导出 Protel2 / JLCEDA / Ngspice 派生网表失败 |
| `NETLIST_MISMATCH` | 静态解析拓扑与 `lceda-pro` 导出物理网表存在网络/引脚集合差异，阻断写回 |
| `UNSAFE_WRITE_TARGET` | `--out-project` 指向原工程目录、其子目录、已存在目录或回指原件的符号链接/Junction |
| `INPUT_DRIFT_DETECTED` | 写回前复核源文件 SHA-256 或原阻容值发生漂移，阻断写回 |
| `FIXED_PART_VALUE_CONFLICT` | 待改器件绑定了固定厂商料号（LCSC/MPN），输出 `bomActionRequired` 与采购目标（`--strict-part-match` 时阻断） |
| `PERSIST_WAIT_FAILED` | `waitForPersistReady` 或 `waitForAllDocsConsistent` 持久化屏障等待超时或失败 |
| `FORMAT_VALIDATE_FAILED` | 写回后 `.esch2` 未通过 `lceda-pro format validate` 0 Error 门禁 |
| `WRITEBACK_VERIFY_FAILED` | 写回副本独立磁盘重解析检查或原件哈希不变校验失败 |

### 4.6 通用异常（General，1 项）

| 诊断码 | 说明与典型处理 |
|---|---|
| `INTERNAL_ERROR` | 未预期的内部运行时异常（携带错误上下文供定位） |

---

## 5. 全部 5 个底层求解器错误码（`SpiceSolverErrorCode`）

底层 `WasmSpiceSolver`、`NativeNgspiceSolver` 与 `SolverPool` 抛出 `SpiceSimulationError` 时固定使用以下 5 个错误码（定义于 `src/spice/types.ts`）：

| 错误码 | 触发条件 | 恢复与退出码行为 |
|---|---|---|
| `INVALID_NETLIST` | 网表为空、缺少 `.end`、缺少参考地节点 `0`，或包含未授权的 `.include`/`.inc`/`.lib`/`.control` 指令 | 求解器调用前拦截（0 次 WASM 执行）；`sim` 返回退出码 `2` |
| `INIT_TIMEOUT` | WASM Worker 启动或原生 `ngspice` 初始化超过超时阈值 | 自动终止并清理异常 Worker；不入缓存 |
| `RUN_TIMEOUT` | 单次 SPICE 仿真超过 `timeoutMs` | 立即调用 `worker.terminate()` 强杀卡死线程并释放池槽位，后续任务自动重建健康实例；不入缓存 |
| `CANCELLED` | 外部 `AbortSignal` 触发取消，或 `SolverPool.dispose()` 终止排队/在途任务 | 仅拒绝被取消调用方（并发去重时不影响同 Key 其他活跃调用方）；不入缓存 |
| `SOLVER_ERROR` | ngspice 语法报错、矩阵奇异/不收敛、Worker 意外崩溃或原始输出流损坏 | 记录完整 stderr/errors 并释放槽位，确保不残留脏状态或脏波形；不入缓存 |
