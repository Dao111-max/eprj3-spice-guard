# SpiceGuard 电路极限仿真助手（`eprj3-spice-guard`）

#嘉立创EDA AI生态热身赛

> **面向嘉立创 EDA 专业版 `.eprj3` 工程的电路极限边界搜寻、蒙特卡洛良率分析与 CLI 参数修正闭环工具。**  
> 参赛赛道：**工具生态赛道（插件 / CLI / SDK / 脚本）** ｜ 对标官方选题：**AI 辅助电路仿真** ｜ 报名状态：**已完成官网项目报名（`2026-12-18`）**  
> `v0.1.0` · `2026-12-22` · **Phase 5 性能加速、分发包瘦身与 E03 干净安装、中文决策工作台、10 基准原生 `ngspice` 校准与硬件实测对标闭环完成**：`npm test` **280/280 通过**（42 个测试文件，0 失败 / 0 跳过）、主 CI `#51036017430`（Ubuntu/Windows × Node 20/24 含 `verify:e03`）**4/4 全绿且 0 弃用告警**、原生 `ngspice-45.2` 交叉校准 `#51036020330` **10/10（18/18 指标、最大相对误差 `1.329e-11`）全绿**。  
> 核心文档索引：[CLI 完整手册](docs/cli.md) ｜ [分层验证与测试指南](docs/testing.md) ｜ [硬件实测对标规范](docs/hardware-validation.md) ｜ [Phase 5 性能与 E03 实测证据](docs/evidence/phase5-performance-e03.md) ｜ [10/10 原生 ngspice 校准证据](docs/evidence/native-ngspice-cross-calibration.md) ｜ [变更日志](CHANGELOG.md) ｜ [开发规划与七阶段路线图](docs/project-plan.md) ｜ [Windows 实机 E01 留证](docs/evidence/e01-eda-local-verification.md) ｜ [Phase 4 陌生工程证据](docs/evidence/phase4-stranger-benchmark.md)
> - **W1 基线**：独立 `worker_threads` 隔离的 WASM SPICE 求解核（`doctor` / `sim`，支持硬超时强杀与 `AbortSignal` 取消且主线程 `fetch` 零污染）、`netlist.ts` 参考地 `0` 与外部指令注入校验、Node 20/24 兼容构建链（`tsup@8` + `typescript@5.x`）、GitHub Actions 跨平台 CI，以及 RC 低通/分压器/温漂黄金解析解校准基线；
> - **W2 静态解析与预检**：`.eprj3` 静态解析器（`CircuitIR`）、`SimSpec` v1 Schema、工程级预检与 Case 3 异常安全拦截（`validate` CLI，退出码 `2`、求解器调用 `0` 次）以及电阻 `tc1`/MLCC 温漂编译器；
> - **W3 离线批量分析引擎**：Corner 笛卡尔扫描与预算保护、固定种子确定性蒙特卡洛（`uniform` / `gaussian`）及 Yield/P95/`Cpk` 统计、粗扫+二分临界边界搜寻（`<= 1%`）、OAT + Spearman 灵敏度归因与 Top-1 回放确认、E24/E96 标准系列只读 `ChangeSet` 修正推荐、`analyzeProject` / `proposeFixes` SDK、`analyze` CLI（`0/1/2/3` 退出码与 `--out` 可复现产物包）及 `schemas/result.v1.schema.json`；
> - **W4 / PR 4A 宏模型升级与正式案例闭环（`2026-12-19`）**：外置 `assets/models/`（`SG_NE555` 非电容迟滞开关锁存器、`SG_TL431` 单向钳位基准、`SG_OPAMP_5PIN` / `SG_OPAMP_DUAL_8PIN` 1 MHz GBW 轨到轨饱和运放与二极管/BJT 模型）及 `scripts/prepare-assets.mjs` 打包复制；新增 `AnalyzeProjectOptions.componentValueOverrides`（只读参数覆盖复验）；落地 **Case 1（555 呼吸灯）** 与 **Case 2（二阶有源滤波 + TL431 稳压基准）** 自包含 `.eprj3` 工程（`lceda-pro format validate` 均 **0 Error**），修正后默认角与固定种子 200 次蒙特卡洛均通过，扩展角和多种子结果见下表；
> - **W5 / PR 4B `lceda-pro` 副本安全写回与离线单文件 HTML 报告（`2026-12-19`）**：新增 `src/cli-bridge/`（`LcedaCliBridge`、`probeEdaClient`、Protel2/JLCEDA/Ngspice 双向网表对账、隔离副本路径/符号链接/Junction/原件 SHA-256 护栏、安全 `properties` 更新与固定料号 `FIXED_PART_VALUE_CONFLICT` 告警、`waitForPersistReady` + `waitForAllDocsConsistent` + `format validate` 0 Error + 独立磁盘重解析）、`src/app/fix.ts`（`reconcileProjectNetlists` / `applyToCopy` / `fixProject` 与无客户端只读预览降级）以及 `src/render/` + `assets/report/`（零外网单文件 HTML 交互波形包络/蒙特卡洛直方图/灵敏度龙卷风图/ChangeSet/`.cir` 工作台与严格 XSS 转义）；新增 `spice-guard fix` CLI、`analyze --html`、`doctor --json` 可选 `eda` 探测，并通过 `U07`/`E02` 及实机 `E01` 留证（见 [docs/evidence/e01-eda-local-verification.md](docs/evidence/e01-eda-local-verification.md)）。
> - **W6 / PR 5** 已接入 `spec`、`explain` 和 `analyze --explain`。默认全程离线。八家厂商的真实调用均待补测，进度见 [L01 矩阵](docs/evidence/t6-llm-matrix.md)。
> - **Phase 2 多维联合极限边界引擎（`2026-12-20`）**：新增 `SimSpec.jointAnalysis` / `AnalysisResult.jointAnalysis` 契约与 `src/analysis/joint-*.ts`、`src/app/joint-runner.ts`、`src/render/joint-charts.ts`；支持自适应灵敏度引导多维最坏工况搜索、标称-最坏射线二分安全半径 `α*`、2D 裕量/失效热力图（支持 `nominal` / `worst-tolerance` 背景）与多条件临界边界曲线，以及 `analyze --joint` / `--no-joint` / `--joint-budget <n>` CLI 选项与零外网离线 HTML 第 5 节“多维极限边界与安全工作区”交互图表。
> - **Phase 3 多目标 Pareto 自动优化引擎与交互式方案权衡工作台（`2026-12-20`）**：新增 `SimSpec.fix.pareto` / `FixProposal.pareto` 契约（`src/core/pareto.ts`）、透明离线参考成本模型（`src/fixer/cost-model.ts`，`offline-reference-estimate-v1`，非实时电商报价，支持 `costOverrides` 自定义覆盖）、多目标非支配 Pareto 求解与物理介质守卫（`src/fixer/pareto.ts`、`src/app/pareto-runner.ts`）、交互式 Pareto 散点图与方案 A/B/C 权衡联动工作台（`src/render/pareto-charts.ts`、`assets/report/workbench.js`）、确定性中文权衡解读（`src/llm/fallback.ts`）以及 `analyze` / `fix` 的 `--pareto`、`--objective <balanced|min-cost|max-margin|min-changes>`、`--pareto-budget <n>` CLI 参数（未传 `--pareto` 100% 兼容）。
> - **Phase 4 主动故障注入 FMEA、陌生工程基准与原生 `ngspice` 交叉校准（`2026-12-21`）**：① **FMEA 故障注入与规格盲区自证**：新增 `spice-guard fault` CLI、`runFaultInjection` / `generateAutoFaultCases` / `renderFaultHtmlSection` / `renderFaultStandaloneHtml` SDK 与 `schemas/fault-injection.v1.schema.json`，旗舰自证 Case 1 `R10` 开路在旧规格下逃逸（`blindspot`）而在补齐 `led3-*` 限值的新规格下 100% 检出；② **4 类新器件模型 + 4 陌生 `.eprj3` 工程基准**：新增 `NMOS`/`PMOS`/`ZENER`/`LDO_3PIN`（外置模型增至 **12 类**）与 `examples/04-stranger-bench/` 4 个陌生工程，`lceda-pro 4.1.128` 实机 `format validate` 5/5 **0 Error**、Protel2 对账 **4/4 零差异**，并实战暴露修复 `transformLocalPoint`（旋转+镜像顺序）与 `pareto.ts`（稀疏数组空洞）2 个真实缺陷；③ **原生 `ngspice` 独立交叉校准**：新增 `NativeNgspiceSolver`（支持 `NGSPICE_BIN`/`PATH`）、`doctor --json` 非致命 `nativeNgspice` 探测、`scripts/verify-native-ngspice.mjs` 与 `.github/workflows/regression.yml`。
> - **Phase 5 性能优化、包瘦身与 E03、中文决策工作台、硬件对标与开源文档（`2026-12-21`）**：① **共享 `SolverPool` + 受限 LRU 缓存 + CLI 默认并发**：统一并发池与 `Float64Array` 紧凑缓存（`256` 条 / `16 MiB`），CLI 默认并发 `min(4, max(1, cpus - 1))` 实现真实 WASM **2.65×–3.82×** 加速（555 1000 MC `73.3 s → 19.2 s`）；② **npm 包瘦身与 E03 烟雾门禁**：打包文件 `48 → 26`（集成 `8a5c6d2` 压缩 `-58.6%` / 解压 `-62.7%`），落地 `npm run verify:e03` 中文+空格干净安装校验并将 GitHub Actions 升级至 `@v6` Node 24 运行时；③ **中文 HTML 决策总览卡**：离线报告顶部新增 4 卡片**一页纸工程决策总览卡**与离线一键复制 Markdown 摘要，全中文工程标题与打印优化经无头 Edge 实图/PDF 核查通过；④ **10 基准交叉校准扩展与 `compare` 实测对标**：`verify-native-ngspice.mjs` 扩至 10 基准（本机 `--wasm-only` **10/10、18/18 指标通过**），新增 `spice-guard compare`（JSON/CSV 实测对标）与[硬件实测对标规范](docs/hardware-validation.md)；⑤ **产品化文档闭环**：新增 [docs/cli.md](docs/cli.md)、[docs/testing.md](docs/testing.md) 与 [CHANGELOG.md](CHANGELOG.md)。

---

## 30 秒快速上手

纯离线内置 WASM `ngspice`，无需桌面 EDA 客户端即可体验全部核心分析、FMEA 与实测对标链路（Node.js `>= 20.0.0`）：

```powershell
# 1. 安装依赖并构建
npm install
npm run build

# 2. 环境自检（WASM 求解器 + 可选 lceda-pro / 原生 ngspice 探测）
node dist/cli.js doctor --json

# 3. 对 Case 1（555 呼吸灯）一键跑通多维联合边界 + Pareto 优化 + 中文决策 HTML 工作台
node dist/cli.js analyze examples/01-555-breathing/project `
  --spec examples/01-555-breathing/spec/sim-spec.json `
  --joint --pareto --out out/quickstart-555 --html out/quickstart-555/report.html

# 4. 对同一工程执行只读主动故障注入（FMEA 规格盲区审计）
node dist/cli.js fault examples/01-555-breathing/project `
  --spec examples/01-555-breathing/spec/sim-spec.json --auto --out out/quickstart-fmea

# 5. 将实验室实测 JSON / 示波器 CSV 与仿真结果对标（模板与测点规范见 docs/hardware-validation.md）
node dist/cli.js compare out/quickstart-555/result.json --measured <bench-metrics.json|scope.csv> --out out/quickstart-compare
```

> 完整 9 个子命令参数、并发策略、退出码 `0/1/2/3`、全部 44 个诊断码及 Linux/macOS Bash 示例见 [CLI 完整手册（docs/cli.md）](docs/cli.md)。

---

## 一、 解决什么工程痛点

在硬件设计中，原理图与 PCB 通过 DRC 只代表“连通与间距合规”，并不保证批量打样和极端工况下性能稳定：

1. **普通立创 `.eprj3` 工程不能直接仿真**：实际工程器件普遍缺少现成 SPICE 模型与容差/温漂配置，人工改网表门槛高；
2. **手工调参极易漏判临界拐点**：阻容 ±1%~±20% 容差、温度变化（`-20℃ ~ 85℃`）和负载跳变叠加时，电路往往只在某一组偏置角失效；
3. **改完参数无法闭环回工程复验**：算出的新阻容值往往靠人工重新敲回原理图，缺少“自动算修正值 → 写回 `.eprj3` 副本 → `format validate` + 复跑全角仿真”的安全闭环。

**`SpiceGuard` 核心流水线**：`.eprj3` 静态解析 + `lceda-pro` 网表对账 → 模型与参考点校验 → 真实 SPICE 求解（`.tran` / `.ac` / `.step` / Monte Carlo）→ 二分搜索临界失效边界 + OAT/Spearman 灵敏度根因归因 → 按 E24/E96 标称值写回工程副本并复验对比。

---

## 二、开发环境与命令

- **源码开发与构建**：构建工具链（`tsup@^8.5.1` + `typescript@^5.9.3`）已于 `2026-12-18` 完成 Node 20/24 兼容对齐，直接支持 Node.js `>= 20.0.0`（本机验证环境为 `v24.21.0`，CI 矩阵覆盖 Ubuntu/Windows × Node `20` / `24`）。
- **EDA 联动（可选增强）**：嘉立创 EDA 专业版 `lceda-pro` CLI（已在本机验证 `4.1.128.eafc08c8`）；纯离线仿真核可在无桌面客户端环境下独立运行 `.cir` 求解与自动化测试。

```powershell
# 仓库初始化、类型检查、打包与测试命令
npm install
npm run typecheck
npm run build
npm test
npm run check
npm run verify:e03

# CLI 全部 9 个子命令（详见 docs/cli.md；analyze/fault/fix 默认并发 min(4, max(1, cpus - 1))，可用 --concurrency 覆盖）：
# 1. 探测本机 SPICE WASM 求解器、可选 lceda-pro 客户端与原生 ngspice（nativeNgspice）状态（无桌面端或无原生 ngspice 仍退出 0）
#    spice-guard doctor [--json]
# 2. 直接运行标准 SPICE 网表（.cir / .sp）
#    spice-guard sim <netlist.cir> [--json] [--timeout <ms>]
# 3. 静态解析 .eprj3 工程、预检参考地/缺模型/规格与 Case 3 异常拦截（0 求解）
#    spice-guard validate <eprj3> [--spec <json>] [--json]
# 4. 自然语言离线/可选在线生成 SimSpec 与结果解读（见下方“用自然语言生成规格和解读结果”）
#    spice-guard spec <eprj3> --prompt <text> [--provider <id|auto|offline>] [--out <sim-spec.json>] [--json]
#    spice-guard explain <result.json> [--provider <id|auto|offline>] [--out <file.md>] [--json]
# 5. 离线批量分析（Corner、蒙特卡洛、二分边界、多维联合搜索/热力图/条件边界曲线、灵敏度、只读 E24/E96 与多目标 Pareto 修正推荐、--out 复现包及中文决策卡 HTML 报告）
#    spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--joint] [--no-joint] [--joint-budget <n>] [--propose-fixes] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--timeout <ms>] [--explain] [--provider <id|auto|offline>]
# 6. 主动故障注入与 SimSpec 功能盲区审计（FMEA：开路/短路/漂移/供电/负载故障 + 0 求解预检变异，全程只读）
#    spice-guard fault <eprj3> --spec <json> [--auto] [--no-auto] [--max-faults <n>] [--out <dir>] [--html <file>] [--concurrency <n>] [--timeout <ms>] [--json]
#    退出码：0 全部检出或预检拦截（无盲区） | 1 存在逃逸盲区（blindspot） | 2 工程或规格预检拒绝（0 求解） | 3 求解器异常或执行未完成
# 7. 安全写回隔离副本并复验对比（默认只读预览输出 ChangeSet；支持 --pareto 多目标方案选择；需同时指定 --out-project 与 --confirm/--yes 才经 lceda-pro 写回并强校验复验；无客户端自动降级只读预览）
#    spice-guard fix <eprj3> --spec <json> [--out-project <copy>] [--confirm|--yes] [--verify] [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--strict-part-match] [--skip-reconcile] [--headless] [--timeout <ms>]
#    退出码：0 预览成功或复验通过 | 1 无可行解或复验未达标 | 2 输入/路径/漂移/对账护栏拦截 | 3 EDA 桥接/超时/未完成
# 8. 实验室硬件实测指标 JSON / 示波器 CSV 与仿真结果对标（Phase 5 新增，详见 docs/hardware-validation.md）
#    spice-guard compare <result.json> --measured <json|csv> [--probe <name>] [--out <dir>] [--json]
#    退出码：0 匹配或落入有效不确定度带 | 1 漂移告警/失配/未对齐 | 2 参数或输入格式无效
#
# SDK 核心公开函数（import { ... } from "eprj3-spice-guard"）：
#   SolverPool / computeNetlistCacheKey / getDefaultCliConcurrency / validateProject / analyzeProject / proposeFixes / computeParetoFrontier / estimateBomDeltaCost / runParetoOptimization / runFaultInjection / generateAutoFaultCases / renderFaultHtmlSection / renderFaultStandaloneHtml / compareWithMeasurements / parseMeasuredMetricsJson / parseMeasuredWaveformCsv / formatMeasurementCompareMarkdown / NativeNgspiceSolver / probeNativeNgspice / compareSimulationResults / reconcileProjectNetlists / applyToCopy / fixProject / renderHtmlReport / writeHtmlReport / buildExecutiveDecisionSummary / probeEdaClient
#
# 本地受控 Windows 实机 E01 闭环验证（需本机安装 lceda-pro >= 4.1.118；原 examples/ 全程只读）：
#   node scripts/verify-eda-local.mjs --mc-samples 200 --write-evidence
# 10 基准原生 ngspice 交叉校准（无原生二进制时可用 --wasm-only 验证 10/10 WASM 与 18/18 指标；传 --require-native 强制校验双求解器）：
#   node scripts/verify-native-ngspice.mjs [--wasm-only | --require-native] [--out-json out/native-cross-cal.json] [--out-md out/native-cross-cal.md]
```

---

### 用自然语言生成规格和解读结果

在仓库根目录完成 `npm run build` 后，可以用下面的 PowerShell 命令生成并核对规格。`spec` 和 `explain` 的 `--out` 只新建文件。再次运行请换一个输出文件名。

```powershell
$project = "examples/01-555-breathing/project"
node dist/cli.js spec $project --prompt "555 呼吸灯瞬态，周期 2.7~5.5 秒，-20℃~85℃，C5 ±20%，蒙特卡洛 200 次，搜索温度边界，E24 修复" --out timer.json --json
node dist/cli.js validate $project --spec timer.json --json
node dist/cli.js analyze $project --spec timer.json --propose-fixes --out out/timer --explain
node dist/cli.js explain out/timer/result.json --out timer.md --json

$filter = "examples/02-active-filter-ref/project"
node dist/cli.js spec $filter --prompt "Sallen-Key AC filter, cutoff 750 to 1130 Hz, C2 ±10%, E96 fix" --json
node dist/cli.js spec $filter --prompt "TL431 基准，负载阶跃 0~4 mA，输出 4.93~5.07 V，负载边界 200~1000 Ω，E96 修复" --json
```

- `spec <eprj3> --prompt <需求>` 支持 555、Sallen-Key、TL431、RC 低通和电阻分压。请明确主指标、上下限或单侧阈值及单位。示例电源、开关状态、激励等假设见 `assumptions`，缺项见 `missingParameters`。多指标联合验收请核对并补充 `limits`，正式用例的完整规格保存在 `examples/*/spec/`。
- `spec` 退出 `0` 表示生成了通过结构校验、工程预检和网表试编译的规格。输入损坏、缺参、预检拦截或输出路径无效返回 `2`。`--out` 写入独立的 SimSpec，`--json` 在终端打印含 `spec`、诊断、模式、请求次数及降级原因的对象。
- `explain <result.json>` 从实际结果提取状态、通过数、有效良率、Cpk、灵敏度排名、边界和可行修正建议。`--out` 写 Markdown。`analyze --explain --json` 在终端对象增加 `explanation`，保留仿真退出码及原始 `result.json`。单独指定 `--provider` 不会开启分析解读。
- SDK 可用 `deterministicTranslateIntent(ir, prompt)`、`deterministicExplainResult(result, fixResult?)`，或异步调用 `translateIntentToSimSpec(ir, prompt, options)`、`explainAnalysisResult(result, { ...options, fixResult })`。`listLlmProviders()` 列出预设，`createLlmProvider(options)` 支持注入 `fetchImpl`、`timeoutMs`、`signal` 和测试环境 `env`。

### 可选在线模式

`spec` 和 `explain` 接受 `--provider <id|auto|offline>`、`--model <name>`、`--base-url <url>`、`--strict-online`。即使已配置密钥，省略厂商仍使用 `offline`。显式选择 `auto` 时按表格顺序选第一家有密钥的官方厂商。密钥由环境注入，勿写入源码、命令参数或证据。用同前缀的 `*_MODEL`（例如 `ARK_MODEL`）或 `--model` 指定账户可用的模型或接入点。

| 厂商 | ID 和别名 | 密钥环境变量 | 协议 |
|---|---|---|---|
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | OpenAI 兼容 |
| 阿里云百炼 / 通义千问 | `dashscope`、`qwen` | `DASHSCOPE_API_KEY` | OpenAI 兼容 |
| 智谱 AI | `zhipu`、`glm` | `ZHIPU_API_KEY` | OpenAI 兼容 |
| 火山方舟 | `volcengine`、`doubao` | `ARK_API_KEY` | OpenAI 兼容 |
| 月之暗面 | `moonshot`、`kimi` | `MOONSHOT_API_KEY` | OpenAI 兼容 |
| MiniMax | `minimax` | `MINIMAX_API_KEY` | OpenAI 兼容 |
| Google Gemini | `gemini`、`google` | `GEMINI_API_KEY` | 原生 generateContent |
| OpenAI | `openai` | `OPENAI_API_KEY` | OpenAI 兼容 |
| 自定义 Ollama / vLLM | `openai-compatible`、`ollama` | `OPENAI_COMPATIBLE_API_KEY` | OpenAI 兼容 |

自定义端点默认使用 `http://127.0.0.1:11434/v1`，仍需单独配置对应密钥。其他服务请用 `--base-url` 指向可信的 HTTPS 地址或本机回环地址。官方厂商的密钥只发往预设同源地址，禁止重定向。

转译仅发送位号、器件类型、标称值、连接网络和经过筛选的需求及规格约束。原理图自带容差只在本地补入并复检。模型输出非法时只带脱敏诊断重试一次。解读仅发送指标摘要，由模型按优先级选择中文排查建议，程序逐项核对全部引用，再从原始结果填入事实。模型不能调用求解、修正或写回接口。

缺 Key、超时、请求失败或结果不可信时自动返回 `offline-fallback`。指定 `--strict-online` 后，在线失败返回 `3` 且不写文件。离线缺参或工程错误仍返回 `2`。

```powershell
node scripts/verify-llm-matrix.mjs --offline-only --write-evidence
# 仅在获准使用各厂商账户并接受调用费用后执行下一条
node scripts/verify-llm-matrix.mjs --online --write-evidence
```

矩阵为每个已配置的端点运行六条中英文转译和三次真实结果解读。`--write-evidence` 更新 [JSON 明细](docs/evidence/t6-llm-matrix.json) 和 [Markdown 摘要](docs/evidence/t6-llm-matrix.md)。未请求的端点标记 `skipped`，线上降级单列为 `fallback`，不计入厂商通过数。当前八家厂商和自定义端点均待实测，模型名仅为配置预设。

## 三、 目标验收表（P0 85% + P1 15%）

| 编号 | 级别 | 权重 | 验收目标 | 当前状态 | 规划测试覆盖 |
|---|---|---|---|---|---|
| **T1** | P0 | 20% | `.eprj3` 拓扑解析、网表对账与模型/浮空节点拦截 | Protel2 双向对账均为 0 差异。Case 1 为 25 器件/19 网络，Case 2 为 11 器件/8 网络。两工程均无可用的原生 Ngspice 网表，导出标为 SKIPPED | Case 1 / Case 2 / Case 3 |
| **T2** | P0 | 20% | 真实 SPICE `.tran` / `.ac` / ≥200 次蒙特卡洛良率与 `Cpk` 统计 | 三组修正的默认角和固定种子 MC 均通过。555 独立抽样的周期 Cpk 可低于 1，TL431 需单独核验联合容差 | Case 1 / Case 2 |
| **T3** | P0 | 20% | 临界温度/负载/容差边界二分搜寻与器件级灵敏度根因归因 | ✅ 已达成（`2026-12-19`：Case 1/2 温度与负载临界边界均收敛至 `0.625% <= 1%`；灵敏度 Top-1/Top-2 锁定定时/滤波/反馈器件且 Top-1 回放 100% 确认） | Case 1 / Case 2 |
| **T4** | P0 | 15% | E24/E96 副本写回、格式校验与复验 | E01 三组副本均通过写回前对账、格式校验、重解析与同种子复验，原件 SHA-256 不变。固定料号冲突会列出目标采购规格，BOM 仍需人工替换 | Case 1 / Case 2 |
| **T5** | P0 | 10% | 离线单文件 HTML 交互波形/龙卷风图工作台与可复现 `.cir` 包导出 | ✅ 已达成（`2026-12-19`：`--out` 自动生成 `report.html`、`analyze/fix --html` 输出零外网单文件交互工作台，含 `.tran`/`.ac` 包络、直方图叠加、龙卷风图、ChangeSet、`.cir` 复制/下载与严格 XSS 转义；`E02` 3/3 通过且内嵌 `.cir` 可独立在 WASM 复跑） | Case 1 / Case 2 |
| **T6** | P1 | 15% | 多模型 `SimSpec` 转译/根因解读（目标 8 家厂商）与无 Key 确定性降级 | 离线基线和模拟协议测试已落地，8 家真实厂商待补测 | Case 1 ~ Case 3 |

### 默认角与固定种子复验（2026-12-20，seed 20261219，WASM `eecircuit-engine@1.9.0` + `lceda-pro 4.1.128`）

| 案例与规格 | `format validate`（副本写回后） | 修正前（Corners / 200 MC / `Cpk`） | 临界边界（`<= 1%`） | 灵敏度 Top-1 / Top-2（回放确认） | 实机副本写回修正 | 副本磁盘重解析复验（Corners / 200 MC / `Cpk`） |
|---|---|---|---|---|---|---|
| **Case 1 · 555 呼吸灯**（`.tran`） | 0 Error（1 warn） | `9/18` (50.0%) / `170/200` (85.0%) / `0.3823` | 温度 `[77.78, 78.44] ℃` (`0.625%`) | `#1 C5` (`+0.9978`), `#2 R6`（✅） | E24 `R6: 47kΩ → 62 kΩ`（25 器件网表对账 0 差异） | **`18/18` (100%) / `200/200` (100%) / `1.0169`** |
| **Case 2 · 有源滤波**（`.ac`） | 0 Error（0 warn） | `6/12` (50.0%) / `161/200` (80.5%) / `0.3638` | 温度 `[73.84, 74.50] ℃` (`0.625%`) | `#1 C2` (`-0.9962`), `#2 R1`（✅） | E96 `R1: 14.3kΩ → 17.4 kΩ` | **`12/12` (100%) / `200/200` (100%) / `1.0308`** |
| **Case 2 · TL431 基准**（`.tran`） | 0 Error（0 warn） | `8/12` (66.7%) / `155/200` (77.5%) / `0.2572` | 负载 `[345, 350] Ω`；温度 `[56.13, 56.78] ℃` (`0.625%`) | `#1 R_TOP` (`+0.9071`), `#2 R_BOT`（✅） | E96 `R_TOP: 9.76kΩ → 10 kΩ` | **`12/12` (100%) / `200/200` (100%) / `1.0594`** |

### 修正后的独立抽样与联合容差

| 指标 | 固定种子 20261219，200 次 Cpk | 种子 1、2、3 各 200 次的 Cpk 范围 | 合并通过数 | 合并原始样本的 Cpk |
|---|---:|---:|---:|---:|
| 555 周期 | 1.0169 | 0.9401–1.0158 | 600/600 | 0.9724 |
| 滤波截止频率 | 1.0308 | 1.0140–1.0801 | 600/600 | 1.0368 |
| TL431 稳态均值 | 1.0594 | 1.0131–1.1837 | 600/600 | 1.0764 |

[独立统计回归](tests/integration/multi-seed-capability.test.ts) 另用种子 20261220 对 555 一次抽取 600 个样本，**600/600** 通过，周期 **Cpk = 0.9700**。原审查记录为约 0.99，未给出种子，无法精确复现。有限样本全部通过并不保证 Cpk 大于 1。

- [555](examples/01-555-breathing/README.md) 要求 LED3 峰值驱动和峰峰调制都达到 5 mA。R6 = 62 kΩ 的五器件扩展角通过 **288/288**，把 R10 改为 1 GΩ 会同时触发两项越限。
- [TL431](examples/02-active-filter-ref/README.md) 的 12 个默认角没有叠加四器件容差。R_TOP = 10 kΩ、±1% 仅通过 **176/192**，改用 ±0.5% 后通过 **192/192**。推荐精度需要在 BOM 中落实。
- `specStatus` 表示规格结论，`completeness` 与 `incompleteReasons` 表示分析是否完成及原因。预算耗尽、区间未收敛、求解失败、取消或未知样本都会令分析返回 `incomplete` 和退出码 3。

### Phase 2 多维联合极限边界与加速实测（2026-12-20，真实 WASM `eecircuit-engine@1.9.0`）

| 实测场景 | 组合空间 / 配置 | 实际求解次数与加速比 | 关键实测结论 |
|---|---|---|---|
| **TL431 隐蔽联合失效发现**（`R_TOP=10 kΩ ±1%`） | `3T × 2V × 2L × 2^4` = **192 角**（默认 12 环境角全通过） | **47 / 192 次**（**`4.09×`**） | 自动定位 `-20 °C, 9.72 V (1.08×), R_LOAD=2 kΩ, R_TOP=+1%, R_BOT=-0.5%`，`vref-steady-avg = 5.06805 V > 5.065 V`（裕量 `-3.05 mV`），安全半径 **`α* = 0.9492`**（宽 `0.0078 ≤ 1%`）；收紧 `R_TOP` 至 `±0.5%` 后 **40 次** 复验全箱 `PASS`（`α* = 1`） |
| **TL431 多供电临界负载曲线**（`25 °C`，全部 3 项限值） | `supplyScale = [0.92, 1.00, 1.08]` × `R_LOAD ∈ [200, 1000] Ω`（`rtol=0.002`） | 3 切片全部收敛（`~1.0 s`） | `8.28 V → [448.44, 450.00] Ω`、`9.00 V → [345.31, 346.88] Ω`、`9.72 V → [281.25, 282.81] Ω`（严格落入物理临界区间，最严约束为 `8.28 V`） |
| **TL431 二维裕量/状态热力图** | `supplyScale × R_LOAD`（`5×5` 标称背景）+ `T × supplyScale`（`3×3` 最坏容差背景，`R_LOAD=2 kΩ`） | `25 + 9` 格点（`0 unknown`） | 标称 `5×5` 通过 `19/25`、越限 `6/25`（最差裕量 `-1.0170 V`）；最坏容差 `3×3` 通过 `6/9`、越限 `3/9`（最差格点 `-20 °C, 1.08×`） |
| **555 呼吸灯组合爆炸突破**（全部 5 项限值） | `3T × 3V × 2^15`（全板 15 无源器件）= **`294,912` 角** | **67 / 80 次**（**`4,401.67×`**） | 精准锁定主导定时支路 Top-2 器件 **`C5` 与 `R6`**（`topK=[supplyScale, C5, temperatureC, R6]`），定位最差周期 `2.070 s`（裕量 `-0.630 s`）及安全半径 **`α* = 0.4336`** |

- CLI 使用：`spice-guard analyze <eprj3> --spec <json> --joint [--joint-budget <n>] [--html report.html]` 可自动推导联合搜索/热力图/条件边界并输出离线单文件 HTML 第 5 节“**多维极限边界与安全工作区**”（零外网 URL、严格 XSS 转义、支持热力图裕量/状态视图切换与悬停读数）；使用 `--no-joint` 可跳过规格中的 `jointAnalysis`。

### Phase 3 多目标 Pareto 自动优化与方案权衡实测（2026-12-20，真实 WASM `eecircuit-engine@1.9.0`）

> **成本基准透明声明**：下表所有 BOM 增量成本与相对成本指数均由离线参考估算模型（`offline-reference-estimate-v1`，非实时电商报价，支持通过 `fix.pareto.costOverrides` 自定义覆盖单价）计算，仅用于方案相对权衡；推荐精度/介质/`tc1` 显式写入 `ChangeSetEntry.bomTarget`，严禁从 E24/E96 推断精度或伪造 LCSC/MPN 料号。

| 实测案例 | 仅改阻值诊断与护栏核验 | Pareto 前沿方案（真实 WASM） | 改动件数 | 估算 BOM 增量（相对成本） | 最差裕量 / `α*` |
|---|---|---|---:|---:|---:|
| **Case 2 · TL431 基准**（`eval=16, frontier=4, unk=0`；**4/4 前沿方案通过独立 192 全联合角复验 192/192 PASS**，原件 SHA-256 零变动） | 仅改阻值维持 `±1%` **0/6 通过**（最佳 `R_TOP=10 kΩ` 裕量 `-3.053 mV`，`α*=0.949`），证实必须升级精度 | **方案 A** `[balanced, min-cost, min-changes]`：`R_TOP: 9.76kΩ → 10 kΩ (±0.5%, 50ppm)` | 1 | `+$0.0095` (`1.33×`) | `+3.856 mV` / `α*=1` |
| | | **方案 B**：`R_TOP: 10 kΩ (±1%) + R_BOT: 10 kΩ (±0.1%, 25ppm)` | 2 | `+$0.0300` (`2.03×`) | `+9.952 mV` / `α*=1` |
| | | **方案 C**：`R_TOP: 9.76kΩ → 10 kΩ (±0.1%, 25ppm)` | 1 | `+$0.0395` (`2.35×`) | `+11.143 mV` / `α*=1` |
| | | **方案 D** `[max-margin, max-yield]`：`R_TOP: 10 kΩ (±0.5%, 50ppm) + R_BOT: 10 kΩ (±0.1%, 25ppm)` | 2 | `+$0.0395` (`2.35×`) | `+16.826 mV` / `α*=1` |
| **Case 2 · Sallen-Key 有源滤波**（`eval=20, feas=6, frontier=4, dom=2, unk=0`） | 对比“仅改低价电阻” vs “升级 `C2` C0G 介质”清晰呈现成本-裕量前沿 | **方案 A** `[min-cost, min-changes]`：`R1: 14.3kΩ → 18.2 kΩ (±1%, 100ppm)` | 1 | `+$0.0000` (`1.00×`) | `+38.86 Hz` / `α*=1` |
| | | **方案 B** `[balanced]`：`R1: 14.3kΩ → 18.2 kΩ (±0.5%, 50ppm)` | 1 | `+$0.0095` (`1.37×`) | `+40.61 Hz` / `α*=1` |
| | | **方案 C** `[max-margin, max-yield]`：`R1: 18.2 kΩ (±1%) + C2: 10nF X7R±10% → C0G±5%` | 2 | `+$0.0254` (`1.99×`) | `+65.16 Hz` / `α*=1` |
| | | **方案 D**：`R1: 14.3kΩ → 18.2 kΩ (±0.1%, 25ppm)` | 1 | `+$0.0395` (`2.54×`) | `+42.65 Hz` / `α*=1` |
| **Case 1 · 555 呼吸灯**（`lockedRefs=["R7","R8","C4"]`, `eval=14, feas=6, frontier=2, dom=4, unk=1`） | `R7`/`R8`/`C4` 零触碰，`C5`（47 µF C0805）受物理介质守卫零生成不现实 `C0G`，1 个未收敛候选严格拒收，原件 SHA-256 零变动 | **方案 A** `[min-cost, min-changes]`：`R6: 47kΩ → 68 kΩ (±1%, 100ppm)` | 1 | `+$0.0000` (`1.00×`) | `+0.090 s` / `α*=1` |
| | | **方案 B** `[balanced, max-margin, max-yield]`：`R6: 47kΩ → 68 kΩ (±0.5%, 50ppm)` | 1 | `+$0.0095` (`1.21×`) | `+0.110 s` / `α*=1` |

- CLI 与工作台使用：`spice-guard analyze <eprj3> --spec <json> --pareto [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--html report.html]`（及 `spice-guard fix ... --pareto --objective <...>`；目标另支持 `max-yield`）输出零外网离线 HTML Pareto 交互权衡工作台（散点图悬停/点击与方案 A/B/C 权衡表联动切换 `ChangeSet` 与 BOM 采购规格预览）；未传 `--pareto` 且规格未启用时 100% 兼容原有单目标输出与 5/6 节报告布局。

### Phase 4 主动故障注入 FMEA、陌生工程基准与原生 `ngspice` 交叉校准（2026-12-21）

- **旗舰 FMEA 自证（Case 1 555 呼吸灯 & Case 2 TL431，真实 WASM）**：对 Case 1 注入 7 项关键支路故障（`R10`/`LED3`/`R9`/`R8`/`R6` 开路、`C5` 短路 + 删参考地预检变异），在缺少 `led3-*` 限值的**旧规格**下 `R10`、`LED3`、`R9`、`R8` 4 项驱动支路开路全部逃逸（`status="blindspot"`, `exitCode=1`, `2` 检出 / `4` 逃逸 / `1` 预检拦截，`blindspotWarnings` 精准指向 `R10` 并建议补充 `SimSpec.limits`）；在补齐 `led3-peak` 与 `led3-modulation` 的**新规格**下检出率升至 **`100%`**（`6/6` 电学故障检出 + `1/1` 预检拦截，`R10` 开路同时触发 `led3-peak` 与 `led3-modulation`，原件 SHA-256 零变动）。Case 2 TL431 同步验证 `R_TOP`/`R_BOT` 开路与漂移、重载与欠压 `5/5` 全检出 + `2/2` 预检变异（删地 / 注入未建模 IC）在 `0` 求解下拦截。
- **4 类新增内置器件宏模型（总计 12 类外置模型资产）**：新增 `NMOS`（`SG_NMOS_GENERIC`，覆盖 `2N7002`/`AO3400`/`SI2302`/`BSS138`）、`PMOS`（`SG_PMOS_GENERIC`，覆盖 `AO3401`/`SI2301`/`BSS84`）、`ZENER`（`SG_ZENER_5V1`，5.1 V 真实击穿与实测 `+89.3 mV` 正温漂，优先于通用二极管匹配）与 `LDO_3PIN`（`SG_LDO_3V3`，覆盖 `AMS1117-3.3`/`XC6206P332`/`ME6211C33`，真实稳压、KCL 守恒与压差跌落，且显式拒配 `AMS1117-5.0` 等非 3.3 V 变体）。
- **4 个陌生 `.eprj3` 工程全链路实测（`examples/04-stranger-bench/`，本地 `lceda-pro 4.1.128` 实机对账，完整证据见 [phase4-stranger-benchmark.md](docs/evidence/phase4-stranger-benchmark.md)）**：

| 陌生工程 | `format validate` | `lceda-pro` Protel2 对账 | 模型覆盖 | 仿真与分析结论 | `spice-guard fault --auto` 实测 |
|---|---|---|---|---|---|
| **1. `01-multisheet-ldo-opamp`**（跨页 LDO + 旋转镜像运放） | **PASS**（2 页均 `0 err`） | **PASS**（`11/6`, `0` 差异） | `11/11` (100%) | **PASS**（`80` 次求解）：`VDD_3V3=3.297 V`, `VOUT=2.198 V`, 角点 `6/6`, MC `40/40`, 边界精准定位 LDO 掉压 `Vin ≈ 4.21 V` | `62.5%`（`5` 检出 / `3` 逃逸 / `2` 预检拦截，`exitCode=1`），如实暴露缺输入过压与负载电流限值 3 项盲区 |
| **2. `02-mosfet-zener-mixed-gnd`**（NMOS + 稳压管 + 独立 `AGND`/`DGND`） | **PASS**（`0 err`） | **PASS**（`9/7`, `0` 差异，0 地别名） | `9/9` (100%) | **PASS**（`63` 次求解）：NMOS 关断 `12.0 V`/导通 `9.16 mV`, Zener 稳压 `5.093 V`, 0 Ω 星形跨接压降 `6.9 µV` | `50.0%`（`5` 检出 / `5` 逃逸 / `2` 预检拦截，`exitCode=1`），如实暴露缺电流/开关斜率/纹波探针 5 项盲区 |
| **3. `03-dual-opamp-8pin`**（8 脚 LM358 滤波 + 缓冲） | **PASS**（`0 err`） | **PASS**（`9/8`, `0` 差异） | `9/9` (100%) | **失效检出 + Pareto 修复**（`556` 次求解）：角点 `6/12`, 联合最坏 `1292.3 Hz` (`α=0.293`), Pareto 推荐 `R1: 14.3kΩ → 18 kΩ`（`ΔBOM=$0`, 全角通过） | `60.0%`（`6` 检出 / `4` 逃逸 / `2` 预检拦截，`exitCode=1`）：6/6 信号支路开短路全检出，如实暴露纯 `.ac` 无法覆供电/摆幅 |
| **4. `04-unmodeled-mcu-reject`**（LDO + 未建模 `STM32F103C8T6`） | **PASS**（`0 err`） | **PASS**（`12/9`, `0` 差异） | `11/12` (`U2` 缺) | **100% 诚实拒绝**（`exitCode=2`, `solverCalls=0`）：报 `UNMODELED_COMPONENT` 并给出 8 脚 `.subckt` 模板 | **预检拒绝**（`exitCode=2`, `solverCalls=0`, `UNMODELED_COMPONENT`，原件只读） |

- **陌生工程实战暴露并修复 2 项真实缺陷**：① 通过 Project 1 真机 `SCH_SourcePin.getGeometry` 与 Protel2 对账发现 `src/parser/topology.ts`（`transformLocalPoint`）在旋转+镜像组合下变换顺序颠倒，修正为“先逆时针旋转、后水平镜像”后 4/4 工程对账归零差异；② 修复 `src/fixer/pareto.ts` 在 `allowedDielectricsByRef` 包含当前介质时 `capSpecsByTier` 稀疏空洞导致的迭代崩溃。
- **原生 `ngspice` 独立交叉校准**：新增 `NativeNgspiceSolver`（通过 `NGSPICE_BIN` / `PATH` 发现，支持原始二进制 `.raw` 解析与跨后端波形比对 `compareSimulationResults`）、`doctor --json` 非致命 `nativeNgspice` 探测字段、`scripts/verify-native-ngspice.mjs` 交叉校准基准脚本，以及每周定时/手动触发安装 `apt ngspice` 的 `.github/workflows/regression.yml`。

### Phase 5 性能加速、分发瘦身、中文决策工作台与硬件实测对标（`2026-12-21`，集成基线 `8a5c6d2`）

| 能力维度 | 核心实测指标与验证结果 | 详细文档与证据 |
|---|---|---|
| **并发池与受限 LRU 缓存**（Part A） | `SolverPool`（`256` 条 / `16 MiB` `Float64Array` 紧凑缓存）+ CLI 默认并发 `c=4`：555 200 MC+Joint+Pareto `118.25 s → 44.64 s`（**`2.65×`**）；555 1000 MC `73.26 s → 19.16 s`（**`3.82×`**）；Case 2 AC 1000 MC `17.02 s → 4.59 s`（**`3.71×`**）；555 1000 MC 峰值 RSS 较朴素 JS 缓存压降 `-38.9%` | [phase5-performance-e03.md](docs/evidence/phase5-performance-e03.md) |
| **npm 瘦身与 E03 烟雾门禁**（Part B） | `package.json` `files` 白名单剔除 `.map` 与重复 `dist/assets`/`dist/schemas`：**`48 → 26` 文件**（`-45.8%`），集成 `8a5c6d2` 压缩 `1,037,687 B → 429,722 B`（**`-58.6%`**）、解压 `5,418,820 B → 2,023,327 B`（**`-62.7%`**）；`npm run verify:e03` 中文+空格隔离干净安装 **`37.63 s` 通过**；Actions 升级至 `@v6`（Node 24） | [phase5-performance-e03.md](docs/evidence/phase5-performance-e03.md) · [testing.md](docs/testing.md) |
| **中文 HTML 决策工作台**（Part C） | 顶部新增 4 卡片**一页纸工程决策总览卡**与离线一键复制 Markdown 摘要；全中文工程标题/KPI/图表与省墨 `@media print` 排版；无头 Edge 实图及 13 页 PDF 核查 0 Console/CSP 错误，0 `http(s)://` 外链，严格 XSS 转义 | `src/render/decision-summary.ts` · `tests/unit/decision-summary.test.ts` |
| **10 基准校准与 `compare` 对标**（Part D） | `verify-native-ngspice.mjs` 扩至 **10 基准 / 18 工程指标**：远端 Ubuntu `ngspice-45.2`（Run `#51036020330`）**10/10、18/18 通过**（最大相对误差 `1.329e-11`）；新增 `spice-guard compare`（JSON/CSV 实测对标 + 中文校准建议）与[硬件实测对标规范](docs/hardware-validation.md)（零编造实验室读数） | [native-ngspice-cross-calibration.md](docs/evidence/native-ngspice-cross-calibration.md) · [hardware-validation.md](docs/hardware-validation.md) · [cli.md](docs/cli.md) |
| **开源产品化文档与全量回归**（Part E） | `npm test` **42 个测试文件 / 280/280 项通过**（0 失败，0 跳过）；主 CI `#51036017430`（4 矩阵含 `verify:e03`）**4/4 全绿**且 0 弃用告警，10/10 原生 `ngspice` 证据已归档入仓 | [cli.md](docs/cli.md) · [testing.md](docs/testing.md) · [CHANGELOG.md](CHANGELOG.md) |

---

## 四、仓库目录结构

主要目录见下方。另见[目标目录树](docs/project-plan.md#一目标目录结构)、[测试与验收案例](docs/project-plan.md#42-双层工程测试与正式验收案例)和 [CI/CD 策略](docs/project-plan.md#五cicd-与实机验证策略热身赛轻量精简版)。

```text
eprj3-spice-guard/
├── .github/
│   └── workflows/
│       ├── ci.yml                       # Ubuntu/Windows × Node 20/24 持续集成工作流（Actions @v6 + npm run verify:e03）
│       └── regression.yml               # 手动/每周定时：Ubuntu 安装原生 ngspice 并执行 10 基准 WASM vs 原生交叉校准
├── assets/
│   ├── models/                          # 外置 12 类 SPICE 宏模型资产（NE555/TL431/OPAMP/二极管/BJT/NMOS/PMOS/ZENER/LDO_3PIN + manifest）
│   └── report/                          # 离线单文件 HTML 报告内联样式与交互工作台脚本（零外网依赖）
├── schemas/
│   ├── sim-spec.v1.schema.json          # SimSpec v1 JSON Schema
│   ├── result.v1.schema.json            # AnalysisResult v1 JSON Schema（含波形、复现网表、可选 cacheHits/phaseTimingsMs/faultInjection 与诊断码）
│   └── fault-injection.v1.schema.json   # FaultInjectionReport v1 JSON Schema（Phase 4）
├── scripts/
│   ├── prepare-assets.mjs               # 构建后复制 assets/ 与 schemas/ 至 dist/ 并校验完整性与零外网
│   ├── run-tests.mjs                    # 跨平台自动化测试发现与执行脚本
│   ├── verify-pack-e03.mjs              # E03 独立中文+空格隔离目录干净安装烟雾门禁脚本（Phase 5）
│   ├── verify-eda-local.mjs             # E01 本地受控 Windows 实机 lceda-pro 闭环验证与脱敏留证脚本
│   ├── verify-llm-matrix.mjs            # L01 默认离线，显式 --online 实测
│   └── verify-native-ngspice.mjs        # 10 基准 WASM ngspice vs 原生 ngspice 交叉校准脚本（含 --wasm-only，Phase 4+5）
├── src/
│   ├── cli.ts                           # 9 个子命令：doctor / sim / validate / spec / explain / analyze / fault / fix / compare
│   ├── llm/                             # 厂商协议、离线规则、转译校验与结果解读
│   ├── index.ts                         # SDK 公开入口（SolverPool/validate/analyze/proposeFixes/fault/fix/compare/render/native-solver 等）
│   ├── core/                            # CircuitIR、SimSpec（含 joint-analysis.ts / pareto.ts / fault-injection.ts）、Result 与 44 个诊断码契约
│   ├── parser/                          # .eprj3 清单、DOCHEAD 记录流、拓扑重建与 EDA/SPICE 单位解析
│   ├── spice/                           # 网表安全校验、12 类宏模型加载、温漂编译、预检、WASM Worker、solver-pool.ts 与 native-solver.ts
│   ├── analysis/                        # Corner/MC 抽样、Yield/P95/Cpk、二分边界、灵敏度、多维联合（joint-*.ts）、fault-injection.ts 与 measurement-compare.ts
│   ├── fixer/                           # E24/E96 标准系列表、离线参考成本模型（cost-model.ts）、Pareto 求解（pareto.ts）与只读 ChangeSet 构建
│   ├── cli-bridge/                      # lceda-pro CLI 适配器、双向网表对账与隔离副本安全写回
│   ├── render/                          # 离线 HTML 工作台、decision-summary.ts、charts.ts、joint-charts.ts、pareto-charts.ts 与 fault-charts.ts
│   └── app/                             # validate.ts、analyze.ts、joint-runner.ts、pareto-runner.ts、fault-runner.ts、analysis-status.ts、fix-evaluator.ts 与 fix.ts
├── examples/
│   ├── 01-555-breathing/                # Case 1：555 呼吸灯自包含 .eprj3 工程、SimSpec 与参考指标
│   ├── 02-active-filter-ref/            # Case 2：二阶有源滤波 + TL431 稳压基准自包含 .eprj3 工程与双 SimSpec
│   ├── 03-invalid-guards/               # Case 3：缺模型 IC / 缺参考地 / 损坏 DOCHEAD 异常样本
│   └── 04-stranger-bench/               # Phase 4：4 个全新陌生 .eprj3 工程基准（跨页 LDO+运放 / NMOS+Zener 分离地 / 8 脚 LM358 / 未建模 MCU 诚实拒绝）
├── tests/                               # 共 42 个测试文件 / 280 项自动化测试
│   ├── fixtures/                        # rc-lowpass / divider-load 黄金解析解校准网表
│   ├── helpers/                         # golden-projects.ts（内存中黄金工程构造辅助）
│   ├── unit/                            # 单元测试 20 个文件 / 180 项（含 solver-pool 10、decision-summary 5、measurement-compare 5、fault-injection 6、native-solver 7、render 17 等）
│   ├── integration/                     # 集成测试 14 个文件 / 52 项（含 compare-cli 3、stranger-projects 5、fault-injection 2、pareto-optimization 5、joint-multidim 5 等）
│   ├── e2e/                             # 端到端测试 5 个文件 / 26 项（含 report-html 6、llm-cli 7 等）
│   ├── golden-calibration.test.ts       # RC/分压器黄金校准与电阻/二极管温漂测试（5/5）
│   ├── netlist.test.ts                  # 网表结构、参考地 0 与指令注入拦截测试（10/10）
│   └── wasm-spice.test.ts               # WASM Worker 求解、并发隔离与超时/取消恢复测试（7/7）
├── docs/
│   ├── cli.md                           # 全部 9 个 CLI 子命令、并发策略、退出码、44 诊断码与 5 求解器错误码手册
│   ├── testing.md                       # 分层验证体系、容差、I04/缓存回归、E03 与可复现命令指南
│   ├── hardware-validation.md           # Case 1 / Case 2 硬件实测对标规范、仪器配置与 JSON/CSV 模板（零伪造读数）
│   ├── evidence/                        # E01 实机证据与三份 HTML 报告、L01 矩阵、Phase 4 陌生工程基准、Phase 5 性能与 E03 证据
│   └── project-plan.md                  # 架构契约、验收案例、CI/CD 与七阶段冲奖路线图
├── package.json                         # ESM、CLI、SDK、Node >=20、files 分发白名单与 npm 脚本
├── package-lock.json                    # 依赖版本锁文件
├── tsconfig.json                        # TypeScript 5.x 严格检查
├── tsup.config.ts                       # CLI、SDK 与 Worker 三入口打包配置（tsup 8）
├── CHANGELOG.md                         # W1–W6 与 Phase 1–5 完整工程变更日志
├── README.md
└── LICENSE
```

> 开源协议：[MIT License](LICENSE)
