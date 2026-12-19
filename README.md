# SpiceGuard 电路极限仿真助手（`eprj3-spice-guard`）

#嘉立创EDA AI生态热身赛

> **面向嘉立创 EDA 专业版 `.eprj3` 工程的电路极限边界搜寻、蒙特卡洛良率分析与 CLI 参数修正闭环工具。**  
> 参赛赛道：**工具生态赛道（插件 / CLI / SDK / 脚本）** ｜ 对标官方选题：**AI 辅助电路仿真** ｜ 报名状态：**已完成官网项目报名（`2026-12-18`）**  
> `v0.1.0`（W1–W4 / PR 4A 已于 `2026-12-19` 完成，全量自动化测试 **111/111 通过**）：
> - **W1 基线**：独立 `worker_threads` 隔离的 WASM SPICE 求解核（`doctor` / `sim`，支持硬超时强杀与 `AbortSignal` 取消且主线程 `fetch` 零污染）、`netlist.ts` 参考地 `0` 与外部指令注入校验、Node 20/24 兼容构建链（`tsup@8` + `typescript@5.x`）、GitHub Actions 跨平台 CI，以及 RC 低通/分压器/温漂黄金解析解校准基线；
> - **W2 静态解析与预检**：`.eprj3` 静态解析器（`CircuitIR`）、`SimSpec` v1 Schema、工程级预检与 Case 3 异常安全拦截（`validate` CLI，退出码 `2`、求解器调用 `0` 次）以及电阻 `tc1`/MLCC 温漂编译器；
> - **W3 离线批量分析引擎**：Corner 笛卡尔扫描与预算保护、固定种子确定性蒙特卡洛（`uniform` / `gaussian`）及 Yield/P95/`Cpk` 统计、粗扫+二分临界边界搜寻（`<= 1%`）、OAT + Spearman 灵敏度归因与 Top-1 回放确认、E24/E96 标准系列只读 `ChangeSet` 修正推荐、`analyzeProject` / `proposeFixes` SDK、`analyze` CLI（`0/1/2/3` 退出码与 `--out` 可复现产物包）及 `schemas/result.v1.schema.json`；
> - **W4 / PR 4A 宏模型升级与正式案例闭环（`2026-12-19`）**：外置 `assets/models/`（`SG_NE555` 非电容迟滞开关锁存器、`SG_TL431` 单向钳位基准、`SG_OPAMP_5PIN` / `SG_OPAMP_DUAL_8PIN` 1 MHz GBW 轨到轨饱和运放与二极管/BJT 模型）及 `scripts/prepare-assets.mjs` 打包复制；新增 `AnalyzeProjectOptions.componentValueOverrides`（只读参数覆盖复验）；落地 **Case 1（555 呼吸灯）** 与 **Case 2（二阶有源滤波 + TL431 稳压基准）** 自包含 `.eprj3` 工程（`lceda-pro format validate` 均 **0 Error**），实测全角与 200 次蒙特卡洛修正前后闭环恢复 100% 达标（`Cpk > 1.0`）。
> 后续 W5（PR 4B）–W6 将落地 `lceda-pro` 副本写回与单文件 HTML 报告及多模型转译，详见 [开发规划与目录结构](docs/project-plan.md)。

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
# 仓库初始化、类型检查、打包与测试命令（当前 111/111 通过）
npm install
npm run typecheck
npm run build
npm test
npm run check

# CLI 子命令（本地构建后亦可通过 node dist/cli.js <subcommand> 直接调用）：
# 1. 探测本机 SPICE WASM 求解器与运行环境（W1 已可用）
#    spice-guard doctor [--json]
# 2. 直接运行标准 SPICE 网表（.cir / .sp，W1 已可用）
#    spice-guard sim <netlist.cir> [--json] [--timeout <ms>]
# 3. 静态解析 .eprj3 工程、预检参考地/缺模型/规格与 Case 3 异常拦截（W2 已可用）
#    spice-guard validate <eprj3> [--spec <json>] [--json]
# 4. 离线批量分析（Corner、蒙特卡洛、二分边界、灵敏度、只读 E24/E96 修正推荐与 --out 复现包，W3 已可用）
#    spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--json] [--mc-samples <n>] [--propose-fixes] [--concurrency <n>] [--timeout <ms>]
# 5. 规划中（W5 lceda-pro 写回）：将推荐 E24/E96 参数写回工程副本并跑 format validate + 复验对比
#    spice-guard fix <eprj3_dir> --spec <sim_spec.json> --out-project out/fixed_copy --verify
```

---

## 三、 目标验收表（P0 85% + P1 15%）

| 编号 | 级别 | 权重 | 验收目标 | 当前状态 | 规划测试覆盖 |
|---|---|---|---|---|---|
| **T1** | P0 | 20% | `.eprj3` 拓扑解析、网表对账与模型/浮空节点拦截 | 🚧 进行中（W2/W4 已完成离线 `.eprj3` 解析、工程预检、Case 1/2/3 `validate` 与 `lceda-pro format validate` 0 Error；`lceda-pro` 网表对账待 W5 / PR 4B） | Case 1 / Case 2 / Case 3 |
| **T2** | P0 | 20% | 真实 SPICE `.tran` / `.ac` / ≥200 次蒙特卡洛良率与 `Cpk` 统计 | ✅ 已达成（`2026-12-19`：Case 1 `.tran`、Case 2 `.ac` & `.tran` 均完成全角 + 200 次蒙特卡洛实测，0 unknown，修正后均 100% 达标且 `Cpk > 1.0`） | Case 1 / Case 2 |
| **T3** | P0 | 20% | 临界温度/负载/容差边界二分搜寻与器件级灵敏度根因归因 | ✅ 已达成（`2026-12-19`：Case 1/2 温度与负载临界边界均收敛至 `0.625% <= 1%`；灵敏度 Top-1/Top-2 锁定定时/滤波/反馈器件且 Top-1 回放 100% 确认） | Case 1 / Case 2 |
| **T4** | P0 | 15% | E24/E96 修正写回 `lceda-pro` 副本、`format validate` 0 Error 与复验对比 | 🚧 进行中（W3/W4 已完成 Case 1 E24 `R6=62kΩ`、Case 2 E96 `R1=17.4kΩ`/`R_TOP=10kΩ` 推荐与 `componentValueOverrides` 全角+200 MC 复验 100% PASS；`lceda-pro` 副本写回待 W5 / PR 4B） | Case 1 / Case 2 |
| **T5** | P0 | 10% | 离线单文件 HTML 交互波形/龙卷风图工作台与可复现 `.cir` 包导出 | 🚧 进行中（W3 已完成 `--out` 可复现包导出，含 `.cir`/`spec.json`/`samples.json`/`manifest.json`/`result.json`；单文件 HTML 报告待 W5 / PR 4B） | Case 1 / Case 2 |
| **T6** | P1 | 15% | 多模型 `SimSpec` 转译/根因解读（目标 8 家厂商）与无 Key 确定性降级 | 🚧 规划中（W6） | Case 1 ~ Case 3 |

### 正式案例实测汇总（W4 / PR 4A，`2026-12-19`，WASM `eecircuit-engine@1.9.0`）

| 案例与规格 | `format validate` | 修正前（Corners / 200 MC / `Cpk`） | 临界边界（`<= 1%`） | 灵敏度 Top-1 / Top-2（回放确认） | 推荐修正（只读） | 修正后（Corners / 200 MC / `Cpk`） |
|---|---|---|---|---|---|---|
| **Case 1 · 555 呼吸灯**（`.tran`） | 0 Error（1 warn） | `9/18` (50.0%) / `170/200` (85.0%) / `0.3823` | 温度 `[77.78, 78.44] ℃` (`0.625%`) | `#1 C5` (`+0.9978`), `#2 R6`（✅） | E24 `R6: 47kΩ → 62kΩ` | **`18/18` (100%) / `200/200` (100%) / `1.0169`** |
| **Case 2 · 有源滤波**（`.ac`） | 0 Error（0 warn） | `6/12` (50.0%) / `161/200` (80.5%) / `0.3638` | 温度 `[73.84, 74.50] ℃` (`0.625%`) | `#1 C2` (`-0.9962`), `#2 R1`（✅） | E96 `R1: 14.3kΩ → 17.4kΩ` | **`12/12` (100%) / `200/200` (100%) / `1.0308`** |
| **Case 2 · TL431 基准**（`.tran`） | 0 Error（0 warn） | `8/12` (66.7%) / `155/200` (77.5%) / `0.2572` | 负载 `[345, 350] Ω`；温度 `[56.13, 56.78] ℃` (`0.625%`) | `#1 R_TOP` (`+0.9071`), `#2 R_BOT`（✅） | E96 `R_TOP: 9.76kΩ → 10kΩ` | **`12/12` (100%) / `200/200` (100%) / `1.0594`** |

---

## 四、仓库目录结构

当前 W1–W4（PR 4A）进度（`2026-12-19`，**111/111 测试通过**）的主要目录与文件如下。完整的 [目标目录树](docs/project-plan.md#一目标目录结构)、[双层测试用例](docs/project-plan.md#42-双层工程测试与正式验收案例) 和 [CI/CD 精简策略](docs/project-plan.md#五cicd-与实机验证策略热身赛轻量精简版) 随 7 周排期逐步落地：

```text
eprj3-spice-guard/
├── .github/
│   └── workflows/
│       └── ci.yml                       # Ubuntu/Windows × Node 20/24 持续集成工作流
├── assets/
│   └── models/                          # 外置 SPICE 宏模型资产（SG_NE555/SG_TL431/SG_OPAMP/二极管/BJT + manifest）
├── schemas/
│   ├── sim-spec.v1.schema.json          # SimSpec v1 JSON Schema
│   └── result.v1.schema.json            # AnalysisResult v1 JSON Schema
├── scripts/
│   ├── prepare-assets.mjs               # 构建后复制 assets/ 与 schemas/ 至 dist/ 并校验完整性
│   └── run-tests.mjs                    # 跨平台自动化测试发现与执行脚本
├── src/
│   ├── cli.ts                           # doctor / sim / validate / analyze 命令入口与 0/1/2/3 退出码
│   ├── index.ts                         # SDK 公开入口（validateProject / analyzeProject / proposeFixes 等）
│   ├── core/                            # CircuitIR、SimSpec、AnalysisResult 与诊断码契约
│   ├── parser/                          # .eprj3 清单、DOCHEAD 记录流、拓扑重建与 EDA/SPICE 单位解析
│   ├── spice/                           # 网表安全校验、外置宏模型加载、温漂编译器、预检、WASM Worker 求解核
│   ├── analysis/                        # Corner/MC 抽样、Yield/P95/Cpk、二分边界搜索、OAT/Spearman 归因
│   ├── fixer/                           # E24/E96 标准系列表、候选排序与只读 ChangeSet 构建
│   └── app/                             # validate.ts 与 analyze.ts（含 componentValueOverrides 与 --out 复现包）
├── examples/
│   ├── 01-555-breathing/                # Case 1：555 呼吸灯自包含 .eprj3 工程、SimSpec 与参考指标
│   ├── 02-active-filter-ref/            # Case 2：二阶有源滤波 + TL431 稳压基准自包含 .eprj3 工程与双 SimSpec
│   └── 03-invalid-guards/               # Case 3：缺模型 IC / 缺参考地 / 损坏 DOCHEAD 异常样本
├── tests/
│   ├── fixtures/                        # rc-lowpass / divider-load 黄金解析解校准网表
│   ├── helpers/                         # golden-projects.ts（内存中黄金工程构造辅助）
│   ├── unit/                            # 单元测试 65 项（units/parser/spice/core/analysis/fixer）
│   ├── integration/                     # 集成测试 11 项（analyze-golden 5 + models-macro 6）
│   ├── e2e/                             # 端到端测试 13 项（validate-case3 5 + analyze-cli 4 + examples-case1-case2 4）
│   ├── golden-calibration.test.ts       # RC/分压器黄金校准与电阻/二极管温漂测试（5/5）
│   ├── netlist.test.ts                  # 网表结构、参考地 0 与指令注入拦截测试（10/10）
│   └── wasm-spice.test.ts               # WASM Worker 求解、并发隔离与超时/取消恢复测试（7/7）
├── docs/
│   └── project-plan.md                  # 架构契约、双层案例、CI/CD 与 7 周绝对日期排期
├── package.json                         # ESM、CLI、SDK、Node >=20 与 npm 脚本
├── package-lock.json                    # 依赖版本锁文件
├── tsconfig.json                        # TypeScript 5.x 严格检查
├── tsup.config.ts                       # CLI、SDK 与 Worker 三入口打包配置（tsup 8）
├── README.md
└── LICENSE
```

> 开源协议：[MIT License](LICENSE)
