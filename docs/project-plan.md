# SpiceGuard 开发规划与目录结构

**首个可用版本要回答一个问题**　给定一份嘉立创 EDA 专业版原理图，元件公差、温度漂移和负载变化会不会导致输出越限？用户应能从报告中找到对应位号、临界工况、可独立复跑的 SPICE 网表与标准系列参数修正方案。

**交付范围（双层案例推进）**

| 阶段 | 用户可以做什么 | 完成标志 |
|---|---|---|
| W1 基础求解核（✅ 已完成 `2026-12-18`） | 用 `doctor` 自检，用 `sim` 或 TypeScript 接口在独立 `worker_threads` 中安全执行手写网表（含参考地 `0` / 外部指令拦截、硬超时强杀与 `AbortSignal` 取消） | 黄金校准（5）、网表安全（10）与 WASM Worker 求解器（7）共 22 项测试全部通过；Node 20/24 构建链与 `.github/workflows/ci.yml` 已落盘 |
| W2 `.eprj3` 静态解析 + Case 3 拦截（✅ 已完成 `2026-12-18`） | 用 `validate` CLI 或 `validateProject` SDK 静态解析 `.eprj3`（`CircuitIR`）、校验 `SimSpec` v1 Schema、完成工程级参考地/缺模型预检与电阻 `tc1`/MLCC 温漂编译，并安全拦截 Case 3 三类异常工程 | 保持 RC 低通与分压器解析解精度不回退；Case 3 三类错误输入精确定位且退出码 `2`、求解器调用 `0` 次、零伪造波形 |
| W3 离线批量分析与修正推荐引擎（✅ 已完成 `2026-12-18`） | 用 `analyze` CLI 或 `analyzeProject`/`proposeFixes` SDK 执行全角扫描（含预算保护）、固定种子确定性蒙特卡洛（Yield/P95/`Cpk`）、二分边界搜索（`<= 1%`）、OAT/Spearman 灵敏度归因与 Top-1 回放确认、E24/E96 只读 `ChangeSet` 推荐，并导出 `--out` 复现包 | 全量自动化测试 100/100 通过（0 失败，0 跳过）；`schemas/result.v1.schema.json` 校验通过，黄金分压器/RC 与 I04 并发确定性闭环验证完成 |
| W4 / PR 4A 宏模型升级与正式案例闭环（✅ 已完成 `2026-12-19`） | 外置 `assets/models/` 真实物理宏模型（`SG_NE555`/`SG_TL431`/`SG_OPAMP_*` 等），新增 `AnalyzeProjectOptions.componentValueOverrides`，落地与[立项申报书](../../立项申报书.md)一致的 Case 1（555 呼吸灯）与 Case 2（二阶有源滤波+TL431 基准）自包含 `.eprj3` 工程并跑通修正前后全角与 200 次蒙特卡洛复验 | **全量自动化测试 111/111 通过（0 失败，0 跳过）**；两份正式 `.esch2` 均通过 `lceda-pro format validate`（0 Error），三组修正的默认角与固定种子 200 次 MC 均通过。独立批次见第六节 |
| W5 / PR 4B EDA 写回与 HTML 报告（✅ 已完成 `2026-12-19`） | 完成 `src/cli-bridge/`（`lceda-pro` 双向网表对账与隔离副本安全写回复验）、`src/app/fix.ts`（`fix` CLI / SDK 与无客户端降级）及 `src/render/` + `assets/report/`（零外网单文件 HTML 交互波形/直方图/龙卷风图工作台） | **全量自动化测试 128/128 通过（0 失败，0 跳过）**；完成 `U07`/`E02` 及 Windows 实机 `lceda-pro 4.1.128` `E01` 闭环验证与脱敏留证（`docs/evidence/`），T1–T5 100% 达标；无客户端环境仍可离线跑通全部仿真与 HTML 报告 |
| W6 / PR 5 多模型扩展（离线交付完成） | `spec` 从中英文需求生成规格，`explain` 解读已有结果，支持 8 家厂商和自定义兼容接口 | [L01 离线记录](evidence/t6-llm-matrix.md) 已归档。在线实测与社区反馈待补 |

**开发边界**　只从本仓库的 [包清单](../package.json)、[类型检查配置](../tsconfig.json)、[构建配置](../tsup.config.ts) 与 [求解器接口](../src/spice/types.ts) 起步。`tests/fixtures/` 存放 RC 低通与分压器黄金校准基准，`examples/` 存放正式对外三大自包含案例（Case 1 `01-555-breathing/`、Case 2 `02-active-filter-ref/`、Case 3 `03-invalid-guards/` 均已自包含入库），克隆本仓库无需额外外部目录。第一版只读原理图，写回操作仅在用户确认后作用于隔离副本。

截至 `2026-12-21`，Phase 1、Phase 2（多维联合极限边界引擎与交互工作台）、Phase 3（多目标 Pareto 自动优化引擎与交互式方案权衡工作台）、Phase 4（主动故障注入 FMEA、12 类器件模型与 4 陌生工程基准及原生 `ngspice` 适配器）与 **Phase 5（共享 `SolverPool` 并发缓存、npm 包瘦身与 E03 烟雾门禁、中文一页纸 HTML 决策工作台、10 基准扩展与 `compare` 实测对标及产品化文档）**均已完成本地交付。集成基线 `8a5c6d2` 上 `npm test` 通过 **280/280**（42 个测试文件，Phase 5 新增 4 文件 / 23 项，失败和跳过均为 0），`npm run verify:e03` 中文+空格干净安装通过（`37.63 s`），10 基准 `--wasm-only` **10/10（18/18 指标）**通过。文档与留证详见 [CLI 手册](cli.md)、[分层验证指南](testing.md)、[硬件实测对标规范](hardware-validation.md)、[Phase 5 性能与 E03 证据](evidence/phase5-performance-e03.md)、[变更日志](../CHANGELOG.md)、[E01 实机记录](evidence/e01-eda-local-verification.md)、[L01 离线基线](evidence/t6-llm-matrix.md) 与 [Phase 4 陌生工程基准证据](evidence/phase4-stranger-benchmark.md)。主 CI 4/4 与 `regression.yml` Ubuntu 原生 `ngspice` 10/10 远端触发待用户授权推送；真实厂商实测、实验室样板实测与封版待后续阶段完成。

## 一、目标目录结构

沿用单个 npm 包。命令行和 SDK 共用同一套分析逻辑，测试与示例单独存放。按里程碑随实现创建文件，无需提前提交空目录。

```text
eprj3-spice-guard/
├── .github/
│   └── workflows/
│       ├── ci.yml                  # PR 与 main 分支类型检查、构建、测试、检包与 E03 烟雾门禁（Actions @v6）
│       └── regression.yml          # 手动/每周定时：Ubuntu 安装原生 ngspice 并执行 10 基准 WASM vs 原生交叉校准（Actions @v6）
├── src/
│   ├── index.ts                    # SDK 的公开函数与类型
│   ├── cli.ts                      # bin 入口：9 个子命令（含 fault / compare、默认并发与退出码）
│   ├── app/                        # validate.ts、analyze.ts、joint-runner.ts、pareto-runner.ts、fault-runner.ts、analysis-status.ts、fix-evaluator.ts、fix.ts
│   ├── core/                       # circuit-ir.ts、sim-spec.ts、joint-analysis.ts、pareto.ts、fault-injection.ts、result.ts、diagnostic.ts
│   ├── parser/                     # manifest.ts、records.ts、topology.ts、units.ts
│   ├── spice/
│   │   ├── types.ts                # SpiceSolver、实数与复数结果、错误码
│   │   ├── netlist.ts              # 网表规范化、地/指令注入安全校验与变量检索
│   │   ├── wasm-solver.ts          # eecircuit-engine 适配与串行执行
│   │   ├── worker.ts               # 独立 worker_threads 求解器（支持超时强制中止与隔离 fetch）
│   │   ├── solver-pool.ts          # 共享并发求解池、Float64Array 受限 LRU 网表缓存与 CLI 默认并发（Phase 5 已落地）
│   │   ├── native-solver.ts        # 原生 ngspice 独立交叉校准适配器（Phase 4 已落地）
│   │   ├── models.ts               # 12 类外置型号、引脚顺序、温漂参数（tc1/MLCC 曲线）与宏模型清单
│   │   ├── validate.ts             # 可仿真性与参考地/安全检查
│   │   └── compile.ts              # 网表生成、温漂展开与回溯索引
│   ├── analysis/                   # sampling.ts、metrics.ts、boundary.ts、sensitivity.ts、joint-*.ts、fault-injection.ts、measurement-compare.ts
│   ├── fixer/                      # series.ts、rank.ts、patch.ts、bom.ts、cost-model.ts、pareto.ts
│   ├── cli-bridge/                 # lceda.ts、compare.ts、writeback.ts
│   ├── render/                     # report.ts、decision-summary.ts、charts.ts、joint-charts.ts、pareto-charts.ts、fault-charts.ts、bundle.ts
│   └── llm/                        # providers/、intent.ts、translate.ts、fallback.ts、explain.ts（T6）
├── assets/
│   ├── models/                     # 12 类外置宏模型（NE555/TL431/OPAMP/二极管/BJT/NMOS/PMOS/ZENER/LDO_3PIN）与 manifest.json
│   └── report/                     # HTML 模板、内联样式与交互脚本
├── schemas/                        # sim-spec.v1.schema.json、result.v1.schema.json、fault-injection.v1.schema.json
├── tests/
│   ├── unit/                       # 纯函数，按 src 子目录对应组织
│   ├── integration/                # 编译器、真实 WASM、Worker、FMEA、陌生工程与桥接契约
│   ├── e2e/                        # CLI、SDK、报告与示例工程
│   ├── eda/                        # 仅在本地受控 Windows 实机运行的副本写回测试
│   ├── fixtures/                   # rc-lowpass、divider-load 黄金解析解校准基线与异常片段
│   ├── golden/                     # 人工复核的引脚集合、解析解与容差
│   └── helpers/                    # 临时工作区、波形比较器、可控假桥接器
├── examples/                       # 三大立项验收案例 + Phase 4 陌生工程基准
│   ├── 01-555-breathing/           # Case 1：555 呼吸灯真实工程瞬态与温漂/容差良率闭环
│   ├── 02-active-filter-ref/       # Case 2：二阶有源滤波与稳压基准 AC/负载边界搜寻闭环
│   ├── 03-invalid-guards/          # Case 3：缺模型 IC / 缺参考地 / 损坏 DOCHEAD 安全拦截
│   └── 04-stranger-bench/          # Phase 4：4 个全新陌生工程基准（跨页 LDO+运放 / NMOS+Zener 分离地 / 8 脚 LM358 / 未建模 MCU 拒绝）
├── scripts/                        # prepare-assets.mjs、run-tests.mjs、verify-pack-e03.mjs、verify-eda-local.mjs、verify-llm-matrix.mjs、verify-native-ngspice.mjs
├── docs/
│   ├── project-plan.md             # 范围、架构、验收与七阶段冲奖路线图
│   ├── cli.md                      # 全部 9 个 CLI 子命令、并发策略、44 个诊断码、5 个求解器错误码与示例（Phase 5 已落地）
│   ├── testing.md                  # 分层验证体系、容差、I04/缓存回归、E03 与可复现命令（Phase 5 已落地）
│   ├── hardware-validation.md      # Case 1 / Case 2 硬件实测对标规范与 JSON/CSV 模板（Phase 5 已落地）
│   └── evidence/                   # E01 实机写回、T6 离线基线、Phase 4 陌生工程基准、Phase 5 性能与 E03 实测证据
├── package.json                    # 包入口、脚本、依赖与 Node 范围
├── package-lock.json               # npm 锁定的依赖树
├── tsconfig.json                   # 源码与测试的严格类型检查
├── tsup.config.ts                  # ESM 双入口、共享分块、SDK 声明
├── eslint.config.mjs               # TypeScript 静态检查
├── .prettierrc.json                # 格式约定
├── .gitignore
├── README.md
├── CHANGELOG.md
├── LICENSE                         # 本项目 MIT 许可
├── dist/                           # 生成的 JS、声明、映射与运行资源
└── out/                            # 每次运行的诊断、网表和报告
```

### 构建与包边界（含已知隐患排查记录）

- **Node 20/24 构建兼容（W1 已完成，`2026-12-18`）**：此前锁定的 `tsup@9.0.0` + `typescript@6.0.3` 存在 Node 20 LTS 兼容隐患。现已固定为 `tsup@^8.5.1`（`target: "node20"`）与 `typescript@^5.9.3`，与 `package.json` 的 `engines.node >= 20.0.0` 完全对齐，并通过 `.github/workflows/ci.yml` 在 Ubuntu/Windows × Node 20/24 矩阵持续验证。
- **编码规范**：保留 `type: module`、`ES2022`、`ESNext/Bundler`、`strict` 与 `noUncheckedIndexedAccess`。`tsc --noEmit` 检查源码、测试和构建配置。文件用小写短横线命名，类型用 PascalCase，函数用 camelCase，相对导入沿用 `.js` 后缀。
- **打包边界**：`tsup` 将 `src/cli.ts` 打包为 `bin.spice-guard` 指向的 `dist/cli.js`，将 `src/index.ts` 打包为 `dist/index.js` 与 `dist/index.d.ts`，并将 `src/spice/worker.ts` 打包为独立线程入口 `dist/worker.js`。保留共享分块，且导入 SDK 不解析命令行、不启动 Worker。`eecircuit-engine` 作为运行时依赖固定版本，后续模型与报告资源在构建后复制到 `dist/assets/`、`dist/schemas/`，按 `import.meta.url` 定位。
- **分发白名单（Phase 5 Part B 已收紧并经 E03 实测）**：`package.json` `files` 固定为 `["dist/*.js", "dist/*.d.ts", "assets/", "schemas/"]`（自动包含 `package.json`、`README.md`、`LICENSE`），剔除分发包内的 `.map` 与重复 `dist/assets/**`、`dist/schemas/**`（`48 → 26` 文件，集成 `8a5c6d2` 压缩 `-58.6%` / 解压 `-62.7%`）；`node_modules/`、`dist/`、`out/`、`tmp/` 不入库。

## 二、核心模块与数据契约

```text
CLI / SDK → app → 解析工程 → CircuitIR ─┐
                  读取规格 → SimSpec ───┴→ 预检 → 工况表 → 编译 .cir → WASM
                                                ↑                    ↓
                                          搜索下一工况 ← 波形测量与判定
                                                       ↓
                           JSON / HTML / 复现包 ← 汇总结果 → 修正建议
                                                              ↓ 经确认
                                       重新解析并复验 ← EDA 写入新副本
```

`core/` 只定义领域数据与验证规则。`app/` 注入求解器和 EDA 适配器，负责取消、进度和文件读写。`analysis/` 与 `fixer/` 只处理数据或调用注入的评估函数，不依赖具体引擎。`cli.ts` 负责展示和退出，SDK 向调用方返回结构化结果。

### 2.1 模块职责

1. **`src/parser/` — `.eprj3` 静态解析与拓扑重建**
   - 接受 `.eprj3` 清单文件或包含唯一清单的目录。清单按 JSON 读取，另读 `sch/` 下的 `.ecfg` 配置与 `.esch2` 记录流。多个清单时要求指定文件，不能靠目录名猜测。
   - 按 `DOCHEAD` 分段，区分图页实例、符号、器件库和封装。关联组件、属性和符号引脚，应用旋转与镜像，按导线组、线段端点及网络标签合并连通关系。区分显式未连接、普通交叉与真正浮空。
   - 输出只读 `CircuitIR`，含器件、引脚、网络、原始值与 SI 数值、容差来源、工程及图页标识、图元 ID、`Unique ID`、文件和行号。位号用于展示，写回前重新核实目标身份。
2. **`src/spice/` — SPICE 网表编译器与真实求解器驱动**
   - 将 `CircuitIR` + `SimSpec`（激励源、容差分布、温度扫描范围、验收指标窗口）编译为标准 ngspice `.cir` 网表。
   - **真实温漂物理模型（审查补充）**：避免仅写 `.temp` 对理想电阻电容空转出直线。经实测 `eecircuit-engine@1.9.0` 原生支持 `.op`、`.temp`、`tc1=` 温漂及半导体结温模型，编译器对电阻优先提取工程温度系数或赋予标准 `tc1`（±100~±400 ppm/℃），对 MLCC 电容按标称介质（C0G/X7R/X5R）在对应温度点展开容值降额，二极管/运放/555 等有源器件交由 ngspice `.temp` 物理模型联立求解。
   - **安全与合法性硬化（W1–W2 已于 `2026-12-18` 完成）**：`src/spice/netlist.ts` 的 `validateNetlist` 已实现顶层电路元件参考地节点 `0` 精确校验（按器件前缀解析电气引脚并排除注释、参数及子电路内部误判），并默认拦截 `.include` / `.inc` / `.lib` 外部文件指令与 `.control` 交互控制块（仅当调用方显式启用 `allowExternalDirectives` / `allowControl` 时放行），对应 10 项单元测试已全部通过（`tests/netlist.test.ts`）；W2 的 `src/spice/validate.ts` 与 `src/spice/compile.ts` 已补齐工程级参考地/浮空节点预检、缺模型器件 `.subckt` 模板输出及电阻 `tc1`/MLCC 温漂编译。
3. **`src/analysis/` — 极限边界二分搜寻、蒙特卡洛与灵敏度归因**
   - 分开组织标称点、全角组合、随机采样和边界搜索。每个工况有稳定 ID、实际参数及判据。先在 TypeScript 中展开参数扫描，避免依赖特定后端对 `.step` 的支持。
   - 提取稳态周期、截止频率、纹波与最低电压等指标，按规格判定是否越限。输出边界区间、器件及网络灵敏度、样本统计和失败原因。
4. **`src/fixer/` & `src/cli-bridge/` — E24/E96 参数优化与 `lceda-pro` 闭环写回**
   - 在允许变更的器件及范围内枚举相邻 E24/E96 标称值，先筛达标方案，再按改动件数、相对改变量和最差裕量排序。容差、温漂与料号独立记录，不从标称值系列推断精度。无可行解时保留失败工况。
   - 生成含原值、候选值、目标标识和输入摘要的 `ChangeSet`。由桥接层负责网表对账、确认后写回和重新读取，具体步骤见第三节。
5. **`src/render/` — 单文件离线 HTML 交互波形与诊断报告**
   - 读取版本化 `AnalysisResult`，生成多角波形包络、指标直方图、灵敏度龙卷风图和修正前后对比。转义所有工程文本，内联图形与脚本。仅展示时降采样，指标从原始波形提取。
6. **`src/llm/` — 多模型 `SimSpec` 转译与确定性降级层（P1）**
   - `intent.ts` 按拓扑与带单位的目标窗口建立本地约束。`fallback.ts` 返回确定性结果及缺项建议。`translate.ts` 仅提交筛选后的需求、规格约束及位号、类别、标称值、网络连接。缺参或预检拦截时不请求模型。模型 JSON 经 `validateSimSpec`、`preflightValidate`、网表试编译和目标一致性核对，原理图容差在本地补齐并复检。非法响应携脱敏诊断重试一次，网络错误直接降级。
   - `explain.ts` 只发送已有结果的指标摘要。模型按优先级选择中文工程建议，完整引用须与本地逐字段一致。结论、良率、过程能力、边界、灵敏度位号与修正值由本地结果渲染。冲突时保留告警并改用离线解读。模型无权调用求解或写回接口。

---

### 2.2 从规格到求解结果

`SimSpec` 先过 JSON Schema，再做工程语义校验。检查网络与器件存在、单位一致、时间窗和步长为正、阈值有序、种子与分布完整。显式覆盖值需记录来源，未指定的容差不得默认为零。以下为拟议的 RC 测试规格，假设输入工程已经包含阶跃源、`R1`、`C1` 与 `out`。

```json
{
  "schemaVersion": 1,
  "ground": "GND",
  "analysis": { "kind": "tran", "stepS": 0.00001, "stopS": 0.005 },
  "corners": { "temperatureC": [0, 25, 70] },
  "monteCarlo": {
    "seed": 20261218,
    "samples": 200,
    "temperatureC": 25,
    "vary": [
      { "ref": "R1", "distribution": "uniform", "relativeHalfWidth": 0.01 },
      { "ref": "C1", "distribution": "uniform", "relativeHalfWidth": 0.10 }
    ]
  },
  "limits": [
    { "probe": "v(out)", "atS": 0.005, "minV": 4.85, "maxV": 5.05 }
  ]
}
```

1. **接口**　沿用 `SpiceSolver.init(timeoutMs?)`、`run(netlist, options?)`、`isReady()`、`getInitInfo()` 与 `dispose()`。每次 `run` 仅提交一个分析任务，返回 `Promise<SpiceSimulationResult>`。`.tran` 读取时间轴与实数列，`.ac` 读取频率和复数列，保留实部、虚部、单位与探针名。
2. **执行与 Worker 隔离（已提前于 `2026-12-18` 完成）**　`eecircuit-engine` 求解实例与 `file://` 本地 WASM 加载垫片已迁入独立 `worker_threads` 工作线程（`src/spice/worker.ts`，打包为 `dist/worker.js`），由 `src/spice/wasm-solver.ts` 统一维护串行队列、生命周期与 `dispose()`，实现主线程 `globalThis.fetch` 零污染并移除 `cli.ts` 保活定时器；发生超时或 `AbortSignal` 取消时立即调用 `worker.terminate()` 强杀卡死实例并自动重建恢复（见 `tests/wasm-spice.test.ts` 7/7 通过）。
3. **失败与恢复**　已定义并覆盖 `INVALID_NETLIST`、`INIT_TIMEOUT`、`RUN_TIMEOUT`、`CANCELLED` 与 `SOLVER_ERROR`（超时与 `AbortSignal` 取消强杀恢复已在 `WasmSpiceSolver` 层落地；W3 已在 `src/app/analyze.ts` 统一透传 `AbortSignal`、并发求解池回收与批量工况诊断），空向量、长度不匹配、非有限值、缺探针或不收敛均记录工况及诊断。原生 ngspice 只作显式选择或对照，WASM 失败单独报告。
4. **复现**　按 `out/<run-id>/` 分开保存 `spec.json`、`samples.json`、`manifest.json`、`result.json`、`report.html` 和 `netlists/`。清单记录输入哈希、版本、模型来源及摘要、种子、样本 ID 和耗时。保留标称、最差及失败点的 `.cir` 与原始数据，其他工况可按样本表再生成。受限模型只记录本地配置说明与摘要。

### 2.3 数值判定规则

| 任务 | 实现与停止条件 | 可审查的输出 |
|---|---|---|
| 全角与抽样 | 先列出温度、电源、负载和元件极值的笛卡尔积及任务数。超预算时停止并提示缩小范围。蒙特卡洛另用固定算法、种子和稳定的器件排序预生成样本表 | 全角覆盖数、最差工况与随机样本统计分列。记录抽样算法版本，改变并发度不得改变样本 |
| 良率与分位值 | 同时满足全部指标才计通过。分别列出计划数 N、通过数 P、越限数 F 和未知数 U，要求 `N = P + F + U`。有效样本良率为 `P/(P+F)`，有效数为零时不计算 | 有未知时给出全体样本通过率上下界 `[P/N, (P+U)/N]`，禁止判为全通过。P95 对有效指标升序取第 `ceil(0.95n)` 项 |
| 过程能力 | 对同分布、双侧有界、近似正态且可合理假定稳定的指标，用样本标准差 s 估算 `Cpk = min(USL−均值, 均值−LSL)/(3s)` | 仿真估计注明假设。样本不足、s 为零、数据缺失或假设不成立时标记不可用并说明原因 |
| 边界搜索 | 对单一参数先粗扫，在通过与越限相邻且局部单调的区间二分。终止条件为区间宽度不超过初始扫描跨度的 1%，或达到预算 | 输出最后通过点、越限点和宽度。多次翻转分段报告，未夹住边界、求解失败或耗尽预算单独标明，禁止外推 |
| 规格与完整性 | `specStatus` 记录已知规格结论，`completeness` 和 `incompleteReasons` 记录分析覆盖情况 | 预算耗尽、任何区间未收敛、求解失败、取消或未知样本都会使总状态为 `incomplete`、`ok=false`、退出码 3 |
| 灵敏度 | 对各器件做等比例正负扰动（OAT），并用相同样本计算参数与指标的 Spearman 秩相关，重复值取平均秩 | 输出位号、网络、方向和排序。常量列标为不可计算，排名冲突或并列时列出候选。对首位器件单独回放确认影响 |

## 三、CLI、SDK 与 EDA 副本复验

| 命令 | 作用 | 核心退出码 |
|---|---|---|
| `spice-guard doctor [--json]` | **已实现（W1+W5+Phase 4）**：运行 RC 自检并附非致命的可选 `eda` 客户端探测（`lceda-pro` 版本、连接态与模式）及 `nativeNgspice` 原生 `ngspice` 探测 | `0` 自检通过，`1` 失败 |
| `spice-guard sim <file.cir> [--json] [--timeout <ms>]` | **已实现（W1）**：运行单份网表，输出摘要或完整波形 | `0` 成功，`2` 网表结构错误，`1` 其他失败 |
| `spice-guard validate <eprj3> [--spec <json>] [--json]` | **已实现（W2）**：静态解析工程并预检清单、拓扑、模型、参考地与规格，拦截 Case 3 异常（求解调用 0 次） | `0` 通过，`2` 输入异常 |
| `spice-guard spec <eprj3> --prompt <需求> [--provider <id>] [--model <name>] [--base-url <url>] [--out <sim-spec.json>] [--json] [--strict-online]` | 生成只读规格，缺项见 `missingParameters`，默认激励见 `assumptions` | `0` 合法，`2` 参数、工程或预检失败，`3` 严格在线失败 |
| `spice-guard explain <result.json> [--provider <id>] [--model <name>] [--base-url <url>] [--out <file.md>] [--json] [--strict-online]` | 读取分析结果，导出中文解读 | `0` 成功，`2` 输入输出错误，`3` 严格在线失败 |
| `spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--joint] [--no-joint] [--joint-budget <n>] [--propose-fixes] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--timeout <ms>] [--explain] [--provider <id>]` | **已实现（W3+W5+Phase 2/3）**：执行全角、蒙特卡洛、二分边界、多维联合极限搜索与灵敏度分析，可选输出只读 E24/E96 与多目标 Pareto 修正推荐，导出 `--out` 复现包（自动含 `report.html`）或独立 `--html` 离线单文件交互报告 | `0` 达标，`1` 越限，`2` 输入异常，`3` 执行不完整 |
| `spice-guard fault <eprj3> --spec <json> [--auto] [--no-auto] [--max-faults <n>] [--out <dir>] [--html <file>] [--concurrency <n>] [--timeout <ms>] [--json]` | **已实现（Phase 4）**：执行主动故障注入（开路/短路/漂移/供电/负载 + 0 求解预检变异），审计 `SimSpec` 功能盲区，输出 `fault-report.json` / 离线单文件 `fault-report.html`（全程只读） | `0` 全部检出或预检拦截，`1` 存在逃逸盲区（`blindspot`），`2` 工程/规格预检拒绝（`0` 求解），`3` 求解器异常或未完成 |
| `spice-guard fix <eprj3> --spec <json> [--out-project <copy>] [--confirm] [--verify] [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--strict-part-match] [--skip-reconcile] [--headless] [--timeout <ms>]` | **已实现（W5+Phase 3+5）**：默认只读预览 `ChangeSet`（支持 `--pareto` 多目标方案选择，CLI 默认并发 `min(4, max(1, cpus - 1))`）；仅当同时指定新副本 `--out-project <copy>` 与 `--confirm`/`--yes` 时经 `lceda-pro` 写回隔离副本并强制 `format validate` + 磁盘重解析 + 同种子全角/MC 复验（复验显式关闭 Pareto）；无客户端自动降级只读预览 | `0` 预览成功或复验通过，`1` 无可行解或复验未达标，`2` 输入/路径/漂移/对账护栏拦截，`3` EDA 桥接/超时/执行失败 |
| `spice-guard compare <result.json> --measured <json\|csv> [--probe <name>] [--out <dir>] [--json]` | **已实现（Phase 5）**：将 `AnalysisResult` v1 与实验室实测指标 JSON 或两列波形 CSV 对标，计算误差/包络包含率并输出中文校准建议与 `compare-result.json`/`compare-summary.md`（详见 [cli.md](cli.md) 与 [hardware-validation.md](hardware-validation.md)） | `0` 匹配或落入有效不确定度带，`1` 漂移告警/失配/未对齐，`2` 参数或输入格式无效 |

SDK 通过 `src/index.ts` 保留低层求解接口，并导出 `validateProject`（W2）、`analyzeProject` 与 `proposeFixes`（W3）、`reconcileProjectNetlists` / `applyToCopy` / `fixProject` / `probeEdaClient` 与 `renderHtmlReport` / `writeHtmlReport`（W5）、`runJointAnalysisStage`（Phase 2）、`computeParetoFrontier` / `estimateBomDeltaCost` / `runParetoOptimization`（Phase 3）、`runFaultInjection` / `generateAutoFaultCases` / `evaluateFaultOutcome` / `summarizeFaultInjectionReport` / `renderFaultHtmlSection` / `renderFaultStandaloneHtml` 与 `NativeNgspiceSolver` / `createNativeNgspiceSolver` / `probeNativeNgspice` / `parseNgspiceRawFile` / `compareSimulationResults`（Phase 4），以及 `SolverPool` / `computeNetlistCacheKey` / `getDefaultCliConcurrency` / `buildExecutiveDecisionSummary` / `compareWithMeasurements` / `parseMeasuredMetricsJson` / `parseMeasuredWaveformCsv` / `formatMeasurementCompareMarkdown`（Phase 5）。高层返回值包括状态、指标、波形、诊断和产物位置。每条诊断提供稳定错误码、阶段、原因和建议，按可用性附相对路径、行号、位号、节点与工况 ID。

W6 SDK 另导出 `listLlmProviders`、`createLlmProvider`、`translateIntentToSimSpec`、`explainAnalysisResult`、`deterministicTranslateIntent` 和 `deterministicExplainResult`。`analyze` 仅在 `--explain` 时增加解读，不改变求解结果、退出码和复现包。

### T6 厂商与环境变量

默认 `offline`，显式 `auto` 按以下顺序选第一家配置密钥的官方厂商。真实厂商均待实测。可用同前缀的 `*_MODEL` 或 `--model` 覆盖模型名。详见 [CLI 示例与协议说明](../README.md#可选在线模式)。

| 厂商 ID | 密钥环境变量 | 当前记录 |
|---|---|---|
| `deepseek` | `DEEPSEEK_API_KEY` | skipped |
| `dashscope` / `qwen` | `DASHSCOPE_API_KEY` | skipped |
| `zhipu` / `glm` | `ZHIPU_API_KEY` | skipped |
| `volcengine` / `doubao` | `ARK_API_KEY` | skipped |
| `moonshot` / `kimi` | `MOONSHOT_API_KEY` | skipped |
| `minimax` | `MINIMAX_API_KEY` | skipped |
| `gemini` / `google` | `GEMINI_API_KEY` | skipped |
| `openai` | `OPENAI_API_KEY` | skipped |
| `openai-compatible` / `ollama`（自定义，须显式选择） | `OPENAI_COMPATIBLE_API_KEY` | skipped |

### 写回顺序与失败处理

以下接口依据本机 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` 与 `format validate --help` 规划。升级时重新查签名。没有桌面桥接或必要接口时仅导出建议。

1. **确认范围**　预览差异并取得确认。拒绝原路径、指回原件的链接、原工程内的子目录及已有目标。对源文件计算哈希，在指定位置新建隔离副本，核对会话指向副本。写前核对原值与输入摘要，发现漂移即停止。
2. **对账**　用 `SCH_ManufactureData.getNetlistFile` 导出普通网表。物理网络按名称和引脚集合比对，仅合并显式别名，记录实际应用的别名。Ngspice 仅把明确指定的参考地及别名映射到 `0`。E01 的普通网表必测，仿真网表不可用时单列 `SKIPPED` 与原因，使用 `--require-ngspice` 时缺失即失败。
3. **写业务值**　通过 `SCH_SourcePrimitiveComponent.get` 读取器件，剔除结构保留键、保留完整业务属性、修改目标值，再以 `update({ …, properties })` 整表提交。`updateAttribute` 只改显示和位置。固定料号冲突时输出 `FIXED_PART_VALUE_CONFLICT`、`bomActionRequired` 与 `bomTarget`，保留原料号并提示人工换料。`--strict-part-match` 会阻止冲突写回。
4. **等待并核验**　逐次检查 CLI 与 Source 的返回状态。读盘前等待 `SCH_SourceDocument.waitForPersistReady`，读取派生网表前在已激活的原理图中等待 `SCH_Document.waitForAllDocsConsistent`。对每份改动的完整 `.esch2` 运行 `lceda-pro format validate --file <page.esch2>`，要求顶层 `ok`、`value.ok` 均成功且 `value.summary.error = 0`，保存警告。
5. **独立复验**　重新从磁盘解析副本，检查仅发生获准的业务变更、网络连接一致、原件哈希未变。用相同规格和同一组随机偏差复跑全角与蒙特卡洛，逐项比较。任一步失败都标记副本未通过并保留诊断，超时后先查实际状态，禁止盲目重复写入。

---

## 四、测试用例与验收证据

### 4.1 自动化测试矩阵

沿用 `node:test`、`node:assert/strict` 和 `tsx`。集成基线 `8a5c6d2` 本机 **42 个测试文件共 280/280 项通过**（`tests/` 根目录 3 文件 22 项、`tests/unit/` 20 文件 180 项、`tests/integration/` 14 文件 52 项、`tests/e2e/` 5 文件 26 项；`npm test` 耗时 `164.63 s`），其中原基线 158 项、Phase 1 新增 29 项、Phase 2 新增 28 项、Phase 3 新增 21 项、Phase 4 新增 21 项、Phase 5 新增 23 项见第六节与 [docs/testing.md](testing.md)，自动化与单独留证共同覆盖 **U01–U07**、**I01–I04**、**E01（本地受控实机留证）**、**E02（离线单文件 HTML 与 XSS/复算）**、**E03（中文+空格隔离目录干净安装门禁）**、**12 类外置宏模型物理校验**、**Case 1 / Case 2 实机写回+200 MC 闭环**、**Phase 2 多维联合边界/热力图/条件曲线**、**Phase 3 多目标 Pareto 优化与交互权衡工作台**、**Phase 4 FMEA 故障注入/陌生工程基准/原生 `ngspice` 适配器**、**Phase 5 `SolverPool` 6 类缓存回归/决策总览卡/`compare` 实测对标** 与 **Case 3 异常安全拦截**：
- **W1 基线（22 项）**：[golden-calibration.test.ts](../tests/golden-calibration.test.ts)（5）、[netlist.test.ts](../tests/netlist.test.ts)（10）、[wasm-spice.test.ts](../tests/wasm-spice.test.ts)（7）；
- **W2/W3/W5 单元测试（79 项）**：[units.test.ts](../tests/unit/units.test.ts)（4）、[parser.test.ts](../tests/unit/parser.test.ts)（8）、[spice-validate-compile.test.ts](../tests/unit/spice-validate-compile.test.ts)（9）、[core-contracts.test.ts](../tests/unit/core-contracts.test.ts)（12）、[analysis-sampling-metrics.test.ts](../tests/unit/analysis-sampling-metrics.test.ts)（7）、[analysis-boundary-sensitivity.test.ts](../tests/unit/analysis-boundary-sensitivity.test.ts)（15）、[fixer.test.ts](../tests/unit/fixer.test.ts)（10）、[cli-bridge.test.ts](../tests/unit/cli-bridge.test.ts)（6，U07 路径/符号链接/Junction/网表对账/属性保留/等待屏障/降级）、[render.test.ts](../tests/unit/render.test.ts)（8，XSS/降采样/并发不变包络/直方图/龙卷风图/DOM 水合）；
- **集成与 E2E 测试（27 项）**：[analyze-golden.test.ts](../tests/integration/analyze-golden.test.ts)（5，含 I04 并发确定性与 `componentValueOverrides`）、[models-macro.test.ts](../tests/integration/models-macro.test.ts)（6，含 `SG_NE555`/`SG_TL431`/`SG_OPAMP_*`、预热冷启动防抖与隔离 `dist/` 资产加载）、[validate-case3.test.ts](../tests/e2e/validate-case3.test.ts)（5）、[analyze-cli.test.ts](../tests/e2e/analyze-cli.test.ts)（4）、[examples-case1-case2.test.ts](../tests/e2e/examples-case1-case2.test.ts)（4，含 Case 1/2 CLI `validate` 与 200 MC 修正前后闭环）、[report-html.test.ts](../tests/e2e/report-html.test.ts)（3，E02 离线 HTML 零外网、XSS 注入防御、`result.json` 对账与 `.cir` 独立 WASM 复算）；
- **本地受控实机留证（E01）**：[verify-eda-local.mjs](../scripts/verify-eda-local.mjs) + [e01-eda-local-verification.md](evidence/e01-eda-local-verification.md)（含 Case 1/2 实机 `lceda-pro 4.1.128` 写回、网表对账、`format validate` 0 Error 与三份离线对比 HTML 报告）。

- **PR 5 新增 30 项**。协议与超时见 [llm-providers](../tests/unit/llm-providers.test.ts)（5），离线规则见 [llm-intent](../tests/unit/llm-intent.test.ts)（7），双校验、重试、事实核验与矩阵计分见 [llm](../tests/unit/llm.test.ts)（10），命令行见 [llm-cli](../tests/e2e/llm-cli.test.ts)（7），另有 [E01 表格回归](../tests/unit/e01-evidence.test.ts)（1）。

E03 中文+空格隔离目录干净安装冒烟门禁已落地并通过（`npm run verify:e03`，`37.63 s`）；L01 的真实厂商调用待授权后执行。测试文件命名为 `<行为>.test.ts`。

| 编号与目标 | 层级与输入 | 通过条件 | 执行时机 |
|---|---|---|---|
| U01 · T1 | 单元，`4.7kΩ`、`100nF`、`47µF`、`1MΩ`、非法后缀 | 分别得到 4700 Ω、1e−7 F、4.7e−5 F、1e6 Ω。区分 EDA 与 SPICE 单位语法，歧义或非法输入给出位置 | PR |
| U02 · T1 | 单元，多文档、镜像器件、交叉线、同名网络、显式 NC、损坏文档头 | 图页器件无重复，逐网引脚集合与人工基准完全一致。错误包含相对路径和行号 | PR |
| U03 · T1 | 单元，模型引脚错序、无地、漏接电源、非法额外指令、错误时间窗 | 在启动求解器前拒绝，错误码可区分，求解调用次数为 0 | PR |
| I01 · T2 | WASM 瞬态，5 V 阶跃、1 kΩ 与 1 µF，时间常数 1 ms | 时间递增且波形有限。按 `5(1−exp(−t/1ms))` 对照，插值后 1 ms 约 3.1606 V、5 ms 约 4.9663 V，误差各 ≤ 0.02 V | PR |
| I02 · T2 | WASM 交流，1 V 小信号、1 kΩ 与 159.155 nF 低通 | 约 1 kHz 处幅值 0.7071 ± 0.01、相位 −45° ± 1°，校验频率轴、复数和单位 | PR |
| I03 · T2 | 同实例交错提交两组分压器，插入缺模型、超时和取消，再运行正常网表 | 两次分压为 5 V、7.5 V，恢复后 6 V，误差 ≤ 0.01 V。错误工况不残留上次波形，迟到结果不能覆盖下一次 | PR |
| U04 · T2 | 统计，3 个温度 × 2 个电源 × 2 个负载，另给 200 条判定记录 | 全角恰为 12 组。190 通过、8 越限、2 未知时，良率为 190/198，区间为 95%–96%。对 1…200 取 P95 得 190，零方差时 Cpk 不可用 | PR |
| I04 · T2 | 固定种子，两个正常工程各 ≥200 次真实求解，改变并发度重跑 | 每组样本参数按 ID 完全相同，记录总耗时和峰值内存。验收组要求 ≥200 个有效样本且未知数为 0。与原生后端对照，差异超出约定容差则留存网表 | 夜间、候选版 |
| U05 · T3 | 边界函数 `x−3` 在 [0,10] 内过零，另测多次翻转、恒达标及超时 | 单调例区间包含 3 且宽度 ≤ 0.1，其他例分别报告多个区间、未找到、未收敛 | PR |
| U06 · T3 | 已知响应 `y = 10x₁ + x₂`，两输入等幅正交变化，再加常量列及并列秩 | OAT 与秩相关均将 x₁ 排首位，能回溯测试位号与网络，常量列不产生伪排名 | PR |
| U07 · T4 | E24/E96 跨十倍程、候选等价、无解、属性覆盖和桥接超时 | 候选合法且排序稳定，未授权路径零写入。保留其他业务键，任一等待失败后不报告成功 | PR |
| E01 · T1/T4 | Windows 实机，对账两套工程，验证三组副本和三项写入护栏 | 普通网表均须 0 差异。Ngspice 未提供时明确标为 SKIPPED。三份副本写回前对账、持久化、格式校验、磁盘重解析、同种子复验均须通过，原件哈希不变 | 人工触发、候选版 |
| E02 · T5 | 断网打开单文件 HTML，切换曲线，输入含 HTML 标记的位号，重跑导出的 `.cir` | 零外部请求，标签显示为文本，图表统计与 JSON 一致，关键指标可复算 | 主分支、候选版 |
| E03 · T1/T2/T5 | 安装发布包，工作目录含空格和中文，分别调用 CLI 和 SDK | 命令入口、声明、共享分块和资源可用，JSON 可解析，结果一致，真实异常返回约定退出码 | PR、候选版 |
| L01 · T6 | 无密钥、非法 JSON、超时、同一意图的不同表述及真实厂商矩阵 | 本地规则可重复且不联网。在线结果须通过结构、单位及目标语义检查，逐厂商记录版本与失败项 | PR 离线 29 项，线上单独授权 |

**数值比较**　比较同一规格下的测量值。对不同采样网格，先在重叠有效区间插值，交流幅值在对数频率轴上对齐。无专用阈值的指标采用 `绝对误差 ≤ atol + rtol × 参考值绝对值`，按单位在 `tests/golden/` 预先登记容差。基准更新须附独立推导或对照来源，并评审差异。

### 4.2 双层工程测试与正式验收案例

保留微伏级精度可控的解析解校准集作为回归基线，同时将正式 `examples/` 与官网立项承诺的三项案例严格对齐：

#### 第一层 · 黄金解析解校准基线（`tests/fixtures/`）
- **`tests/fixtures/rc-lowpass/`**：`R1=1 kΩ`、`C1=1 µF`（`.tran` 阶跃 `τ = 1 ms`）与 `159.155 nF`（`.ac` 截止频率 `1 kHz`），用于回归锁定瞬态/交流求解器与蒙特卡洛分布误差（误差保持 ≤ 0.02 V / ±0.01）。
- **`tests/fixtures/divider-load/`**：5 V 电源经 `R1=1 kΩ ±1%` 与 `R2=620~1200 Ω` 可变负载分压（判据 `Vout ≥ 2 V`），对应临界负载 `666.67 Ω` 与 E24 推荐修正 `910 Ω`，用于回归锁定二分边界搜寻、灵敏度排序与标准值修正算法。

#### 第二层 · 正式立项三大验收案例（`examples/`，100% 对齐立项申报书）
每个目录均为独立可复现包（`README.md`、`project/`、`spec/`、`reference/`），生成物输出至 `out/` 且不破坏原始样本：

1. **Case 1 · 555 呼吸灯真实工程极限边界与良率修复（`examples/01-555-breathing/`）**：以工作区真实 `555-breathing-led-exercise` 工程的自包含副本为输入，配 NE555 宏模型与 Type-C 供电/呼吸周期窗口 `SimSpec`；跑通 `-20℃~85℃` 温漂 × 阻容容差 ≥200 次蒙特卡洛、二分定位临界温度/容差拐点、灵敏度锁定定时 RC 根因器件，并按 E24/E96 写回工程副本复验至周期良率 100%。
2. **Case 2 · 二阶有源滤波与稳压基准工程 AC/负载边界搜寻（`examples/02-active-filter-ref/`）**：在嘉立创 EDA 专业版实机绘制含运放二阶低通滤波与稳压基准分压网络的真实 `.eprj3` 工程；执行 `.ac` 频响 + `.tran` 负载阶跃 + 极限温漂二分搜索，通过灵敏度龙卷风图锁定 Top-1 电阻，写回 E96 标称值后各自的 12 个默认角均通过。TL431 的 192 角覆盖需要单独核验 R_TOP 精度。
3. **Case 3 · 异常工程与不可仿真边界安全拦截（`examples/03-invalid-guards/`）**：基于正常工程派生三份独立错误输入——① 含未建模专用 IC（输出位号、缺失模型与待填 `.subckt` 模板）；② 缺失 `GND` 参考网络（列出关联孤立网络）；③ 损坏 `DOCHEAD` 记录流（精确输出相对路径与行号）。三者均要求 `validate` / `analyze` 退出码 `2`、求解器调用 `0` 次、零伪造波形、零写回。

### 4.3 原型试算基线

本地环境为 Windows x64、Node.js `v24.21.0` 与 `eecircuit-engine@1.9.0`。以下数据来自现有测试和单网表 SDK 的独立试算，用于核定示例的测试预期。工程解析、批量调度、报表和 EDA 联动仍需各自验收。

| 试算 | 复现条件 | 观测结果 |
|---|---|---|
| 现有自动化测试（W1–W5 / PR 4B 基线，`2026-12-19`） | `npm run check`（`tsc --noEmit` + `tsup` + `prepare-assets.mjs` + `node scripts/run-tests.mjs`） | **128 项通过**（W1 基线 22 + 单元 79 + 集成 11 + E2E 16），0 失败，0 跳过（`50.8 s`） |
| E01 实机写回与对账（`2026-12-20`） | `node scripts/verify-eda-local.mjs --mc-samples 200 --write-evidence`（`lceda-pro 4.1.128.eafc08c8`） | 护栏 3/3。Protel2 的 Case 1 为 25 器件/19 网络，Case 2 为 11 器件/8 网络，均 0 差异。两套工程未提供原生仿真网表，Ngspice 导出均为 SKIPPED。三份副本格式错误为 0，555 有 1 条警告。原件哈希均未变，重解析后各 200/200 通过。见 [E01 分项记录](evidence/e01-eda-local-verification.md) |
| E02 离线 HTML 工作台与 XSS 回归（`2026-12-19`） | `node scripts/run-tests.mjs tests/unit/render.test.ts tests/e2e/report-html.test.ts` + Edge 无头渲染直检 | 11/11 通过；零 `http(s)://` 外链、严格 2 个 `<script>` 标签、XSS 注入纯文本转义、统计与 `result.json` 一致、HTML 内嵌 `.cir` 经 `WasmSpiceSolver` 独立复算一致 |
| Case 1 · 555 呼吸灯闭环（`2026-12-19`） | `examples/01-555-breathing/`（`lceda-pro format validate` 0 Error）；`R6=47kΩ` 基线 vs `componentValueOverrides: { R6: 62000 }` | 基线 Corners `9/18`、200 MC `170/200`（`Cpk=0.3823`）、边界 `[77.78125, 78.4375] ℃`（`0.625%`）、灵敏度 `#1 C5`/`#2 R6`；E24 `62 kΩ` 复验 Corners **`18/18`**、200 MC **`200/200`**（`Cpk=1.0169`）、热边界 `always-pass` |
| Case 2 · 有源滤波 `.ac`（`2026-12-19`） | `examples/02-active-filter-ref/` + `ac-filter.sim-spec.json`（`format validate` 0 Error）；`R1=14.3kΩ` 基线 vs `{ R1: 17400 }` | 基线 Corners `6/12`、200 MC `161/200`（`Cpk=0.3638`）、边界 `[73.84375, 74.5] ℃`（`0.625%`）、灵敏度 `#1 C2`/`#2 R1`；E96 `17.4 kΩ` 复验 Corners **`12/12`**、200 MC **`200/200`**（`Cpk=1.0308`）、热边界 `always-pass` |
| Case 2 · TL431 基准 `.tran`（`2026-12-19`） | `examples/02-active-filter-ref/` + `tran-ref-load.sim-spec.json`；`R_TOP=9.76kΩ` 基线 vs `{ R_TOP: 10000 }` | 基线 Corners `8/12`、200 MC `155/200`（`Cpk=0.2572`）、负载边界 `[345, 350] Ω`、热边界 `[56.125, 56.78125] ℃`、灵敏度 `#1 R_TOP`/`#2 R_BOT`；E96 `10 kΩ` 复验 Corners **`12/12`**、200 MC **`200/200`**（`Cpk=1.0594`） |
| I01 / I02 | `node --input-type=module` 从 `dist/index.js` 调用 `WasmSpiceSolver.run`，瞬态用 1 µs 上升沿、10 µs 步长和 25 ℃。交流用每十倍频 20 点 | 1 ms 为 3.159679 V，5 ms 为 4.966295 V。1 kHz 幅值 0.707107，相位 −45.00001° |
| RC 参数扰动 | 按第 2.2 节的种子和范围，在内存中生成 200 份网表，单实例串行求解，逐个比较 `5(1−exp(−0.005/(RC)))` | 200 份均有有效读数。5 ms 输出范围 4.946648–4.981196 V，最大绝对偏差约 22.6 µV |
| Case 2 分压器 | `node --input-type=module` 调用 SDK，按 `.dc V1 5 5 1` 求解初值两端点、7 个二分点和候选值的 4 个极限组合 | 共 13 次。初始输出为 1.913580 V 和 2.727273 V，边界落在 [665.3125, 669.84375] Ω。910 Ω 候选的四角最低输出为 2.014164 V |

本次试算的可复现抽样顺序为每轮先 R1 后 C1。以种子为初值，每取一个数更新 `s = (1664525 × s + 1013904223) mod 2³²`，令 `u = s/2³²`，按 `标称值 × (1 + (2u−1) × 相对半宽)` 生成参数。这是原型对照序列，正式统计实现还应保存样本表并评审抽样算法。

---

## 五、CI/CD 与实机验证策略（热身赛轻量精简版）

围绕“7 周单人冲刺、可复现与零维护负担”原则，精简掉重型 self-hosted Windows runner 与企业级审批流，保留核心自动化护栏与本地实机留证闭环：

| 流程文件 / 脚本 | 触发与运行环境 | 按顺序执行的任务 | 阻断条件与留证产物 |
|---|---|---|---|
| `.github/workflows/ci.yml`（Phase 5 已升级 `@v6` + E03，`2026-12-21`） | `pull_request` 与推送 `main`；Ubuntu & Windows × Node 20 / 24（Actions `@v6` Node 24 运行时） | 干净检出 → `npm ci` → `npm run typecheck` + `npm run build` + `npm test`（本地集成基线 **280/280**）→ `node dist/cli.js doctor --json` → `npm pack --dry-run` 检包 → `npm run verify:e03` 中文+空格干净安装门禁 | 任一必测平台失败、跳过 WASM 测试、打包泄露 `.map`/重复资源或 E03 失败则阻断合并（**远端 4/4 运行待用户授权推送触发**） |
| `.github/workflows/regression.yml`（Phase 5 已扩至 10 基准 + `@v6`，`2026-12-21`） | 手动触发（`workflow_dispatch`）或每周定时（`cron: "0 3 * * 0"`）；Ubuntu + Node 24 | `apt-get install ngspice` → `ngspice -v` → `npm ci` + `npm run build` → `node dist/cli.js doctor --json` → `node scripts/verify-native-ngspice.mjs --require-native --out-json out/native-cross-cal.json --out-md out/native-cross-cal.md` | 10 基准 WASM 与原生 `ngspice` 交叉校准越差或原生二进制不可用则标红并上传 `native-ngspice-cross-calibration` 工件（**本机已通过 `--wasm-only` 10/10 与 18/18 指标校验；远端原生 `ngspice` 运行待用户授权推送后触发**） |
| `scripts/verify-eda-local.mjs`（本地受控实机） | 人工在本机 Windows 运行（需已启动 `lceda-pro 4.1.128+`） | `doctor` + `mode query` → 导出网表对账 → 仅对隔离副本写回修正属性 → `waitForPersistReady` + `format validate` 0 Error → 复跑仿真并脱敏归档 | 检验结果、摘要对比与截图固定提交至 `docs/evidence/` 供评审复核 |

**CI 安全与开源规则**　PR 不加载厂商密钥。自动化协议测试只使用注入的 `fetch`。本地构建后运行 `node scripts/verify-llm-matrix.mjs --offline-only --write-evidence`，以相同构建、六条双语需求、三份真实 200 MC 分析和三类 Case 3 拦截建立基线。仅在获得授权后改用 `--online --write-evidence`，只请求已配置密钥的端点。证据记录构建摘要、命令、模型、耗时、重试、语义命中和引用核对，跳过与降级均不计为厂商通过。见 [JSON 明细](evidence/t6-llm-matrix.json)。

## 六、七阶段冲奖路线图

| 阶段 | 范围 | 验收目标 |
|---|---|---|
| 1 · 可靠性与正确性（✅ 已完成 `2026-12-20`） | 八项缺陷与反例，拆分候选评估和分析状态判定 | 187 项自动化测试及 E01 必测项通过 |
| 2 · 多维联合边界（✅ 已完成 `2026-12-20`） | 自适应多维最坏工况搜索、安全半径 `α*`、2D 裕量热力图、多条件临界边界曲线与离线 HTML 交互工作台 | 自动定位 TL431 低温/高压/轻载联合失效（47/192）并突破 555 294,912 组合空间（67/80，4,401.67×），215/215 自动化测试通过 |
| 3 · Pareto 优化（✅ 已完成 `2026-12-20`） | 离线参考成本模型、多目标非支配前沿优化（标称值 + 精度/介质/温漂）、交互式方案权衡工作台与确定性中文解读 | 自动诊断 TL431 仅改阻值 0/6 越限并产出 4 套 192/192 PASS 前沿方案（`±0.5%` vs `±0.1%`），Sallen-Key/555 均形成清晰权衡前沿，**236/236** 自动化测试通过 |
| 4 · 陌生工程、FMEA 故障注入与原生交叉校准（✅ 已完成 `2026-12-21`） | 主动故障注入 FMEA（`spice-guard fault`）、新增 `NMOS`/`PMOS`/`ZENER`/`LDO_3PIN`（12 类外置模型）与 4 陌生工程基准、`NativeNgspiceSolver` 独立交叉校准与 `regression.yml` | Case 1 `R10` 开路旧规格逃逸 vs 新规格 100% 检出；4/4 陌生工程 `format validate` 0 Error 与实机 Protel2 0 差异；暴露并修复 2 个真实代码缺陷；**257/257** 自动化测试通过 |
| 5 · 使用体验、性能、瘦身与实测对标（✅ 本地交付完成 `2026-12-21`；远端 CI / `regression.yml` 待授权推送） | 共享 `SolverPool` + `Float64Array` 受限 LRU 缓存 + CLI 默认并发、`package.json` 瘦身 + E03 烟雾门禁 + Actions `@v6`、离线 HTML 中文一页纸决策总览卡、10 基准原生校准扩展 + `compare` 实测对标规范、CLI/Testing/CHANGELOG 产品化文档 | 真实 WASM `2.65×–3.82×` 加速、分发包 `48→26` 文件（`-58.6%` 压缩 / `-62.7%` 解压）、E03 `37.63 s` 通过、10 基准 `--wasm-only` `10/10`（18/18 指标）、**280/280** 自动化测试通过 |
| 6 · 在线大模型 | 获授权后验证真实厂商，保留离线降级 | 单列在线成功率和离线恢复率 |
| 7 · 封版与演示（建议） | 冻结依赖，复查交付包和演示证据 | 干净环境复现示例与验收结果 |

### Phase 1 回归清单

| 缺陷 | 新增测试 | 反例与结果 |
|---|---:|---|
| 1 · [候选容差](../tests/integration/fix-extrema.test.ts) | 5 | 保留非候选轴，62 kΩ ±1% 使用 61.38、62.62 kΩ，555 五器件扩展角 288/288 |
| 2 · [分析完整性](../tests/integration/completeness.test.ts) | 5 | 预算耗尽、未收敛与未知样本禁止 PASS，保留已知越限 |
| 3 · [供电范围](../tests/integration/intent-supply.test.ts)与[约束守卫](../tests/unit/llm-intent.test.ts) | 3 | 6.5–9.72 V 保留端点和 9 V 标称值，6.5 V 实测约 4.564 V，明确判失败。未映射约束阻止输出 |
| 4 · [LED 电流](../tests/integration/led-drive.test.ts) | 2 | R10 为 1 GΩ 时 LED3 峰值约 2.46 nA，驱动和调制同时越限 |
| 5 · [地网隔离](../tests/unit/cli-bridge.test.ts) | 3 | 从 GND 拆出 AGND 时报告网络和引脚差异，禁止默认折叠参考地 |
| 6 · [E01](../tests/unit/e01-evidence.test.ts) | 3 | 11 个器件带 PCB/BOM 属性，组件 ID 与父引用同步规范化。缺失、空白、差异、跳过必测对账均阻止总 PASS |
| 7 · [TL431](../tests/integration/tl431-tolerance.test.ts)和 [BOM](../tests/integration/bom-target.test.ts) | 4 | 10 kΩ ±1% 通过 176/192，−20 °C、9.72 V、2 kΩ 下达到 5.06805 V，超过 5.065 V 约 3.05 mV。±0.5% 通过 192/192，采购要求随 ChangeSet 传递 |
| 8 · [独立抽样](../tests/integration/multi-seed-capability.test.ts) | 4 | 3 个额外种子分别复验三组规格，另做一次独立 600 样本试验 |

保留原 158 项。U07 的仿真节点 0 对账改为显式传入参考地，原先依赖的隐式合并会漏报断网。诊断码清单、CLI 及报告样本同步分析完整性契约，写回测试补查 BOM 信息，E01 表格校验同步分项列数。

### 多种子统计

| 修正后的指标 | 固定种子 20261219，200 次 Cpk | 种子 1、2、3 各 200 次的 Cpk 范围 | 合并 600 次 Cpk |
|---|---:|---:|---:|
| 555 周期 | 1.0169 | 0.9401–1.0158 | 0.9724 |
| 截止频率 | 1.0308 | 1.0140–1.0801 | 1.0368 |
| TL431 稳态均值 | 1.0594 | 1.0131–1.1837 | 1.0764 |

每项固定种子均为 200/200，三个独立批次合计均为 600/600。合并 Cpk 用原始样本重算。另以种子 20261220 对 555 一次抽取 600 个样本，600/600 通过，周期 Cpk 为 0.9700。原审查约 0.99 未注明种子，无法精确复现。抽样结果不能替代最差角验证。

### Phase 2 交付与实测基准（2026-12-20）

Phase 2 在保持原有 `SimSpec`/`AnalysisResult` 100% 向后兼容的基础上新增 `jointAnalysis` 引擎（`src/core/joint-analysis.ts`、`src/analysis/joint-*.ts`、`src/app/joint-runner.ts`、`src/render/joint-charts.ts`、`assets/report/workbench.js`），新增 **28 项自动化测试**（[analysis-joint.test.ts](../tests/unit/analysis-joint.test.ts) 14 项、[joint-multidim.test.ts](../tests/integration/joint-multidim.test.ts) 5 项、[render.test.ts](../tests/unit/render.test.ts) +5 项、[core-contracts.test.ts](../tests/unit/core-contracts.test.ts) +3 项、[report-html.test.ts](../tests/e2e/report-html.test.ts) +1 项），总基线提升至 **32 文件 / 215 项全部通过**。

| 实测案例 | 空间规模 / 扫描配置 | 实测求解次数与加速比 | 验证结果（真实 WASM） |
|---|---|---|---|
| **TL431 联合失效自动发现**（`R_TOP=10 kΩ ±1%`） | `3T × 2V × 2L × 2^4 = 192`（12 默认环境角全通过） | **47 / 192**（**`4.09×`**） | 定位 `-20 °C, 9.72 V, R_LOAD=2 kΩ, R_TOP=10.1 kΩ, R_BOT=9.95 kΩ`，`vref-steady-avg = 5.06805 V`（`-3.05 mV`），安全半径 **`α* = 0.9492`**（宽 `0.0078`）；收紧至 `±0.5%` 后 **40 次** 复验 `PASS`（`α* = 1`） |
| **TL431 多供电临界负载曲线**（全部 3 项限值，`25 °C`） | `supplyScale ∈ {0.92, 1.00, 1.08}` × `R_LOAD ∈ [200, 1000] Ω`（`rtol = 0.002`） | 3 切片全部收敛 | `8.28 V → [448.44, 450.00] Ω`、`9.00 V → [345.31, 346.88] Ω`、`9.72 V → [281.25, 282.81] Ω`（严格落入物理窗口） |
| **TL431 2D 裕量热力图** | `supplyScale × R_LOAD`（`5×5` 标称背景）+ `T × supplyScale`（`3×3` 最坏容差背景，`R_LOAD=2 kΩ`） | `25 + 9` 格点（`0 unknown`） | 标称 `19/25` 通过、`6/25` 越限（`-1.0170 V`）；最坏容差 `6/9` 通过、`3/9` 越限（最差 `-20 °C, 1.08×`） |
| **555 呼吸灯全板容差搜索**（全部 5 项限值） | `3T × 3V × 2^15 = 294,912` 组合空间 | **67 / 80**（**`4,401.67×`**） | 锁定 Top-2 器件 **`C5` & `R6`**（`topK=[supplyScale, C5, temperatureC, R6]`），定位 `breathing-period = 2.070 s`（`-0.630 s`），安全半径 **`α* = 0.4336`** |

### Phase 3 交付与实测基准（2026-12-20）

Phase 3 在保持原有 `SimSpec.fix`、`FixProposal` 与 `DIAGNOSTIC_CODES` 100% 向后兼容的基础上新增多目标 Pareto 优化与交互权衡工作台（`src/core/pareto.ts`、`src/fixer/cost-model.ts`、`src/fixer/pareto.ts`、`src/app/pareto-runner.ts`、`src/render/pareto-charts.ts`、`assets/report/workbench.js`、`src/llm/fallback.ts`、`src/cli.ts`、`src/index.ts`），新增 **21 项自动化测试**（[fixer-pareto.test.ts](../tests/unit/fixer-pareto.test.ts) 7 项、[pareto-optimization.test.ts](../tests/integration/pareto-optimization.test.ts) 5 项、[core-contracts.test.ts](../tests/unit/core-contracts.test.ts) +3 项、[render.test.ts](../tests/unit/render.test.ts) +3 项、[report-html.test.ts](../tests/e2e/report-html.test.ts) +2 项、[llm.test.ts](../tests/unit/llm.test.ts) +1 项），全量基线提升至 **34 文件 / 236 项全部通过**（`npm run check` 退出码 `0`）。

> 成本数字来自离线参考估算模型（`offline-reference-estimate-v1`，非实时电商报价，支持 `costOverrides` 覆盖）；精度/介质/`tc1` 显式写入 `bomTarget`，严禁从 E24/E96 推断精度或伪造料号；`unknown`/未收敛候选严格禁止进入 `frontier`。

| 实测案例 | 评估与诊断摘要 | Pareto 前沿方案（真实 WASM） | 改动件数 | 估算 BOM 增量（相对成本） | 最差裕量 / `α*` |
|---|---|---|---:|---:|---:|
| **TL431 基准**（`eval=16, frontier=4, unk=0`） | 仅改阻值维持 `±1%` **0/6 通过**（`-3.053 mV`, `α*=0.949`）；**4/4 方案独立 192 角复验 192/192 PASS**，原件 SHA-256 零变动 | **方案 A** `[balanced, min-cost, min-changes]`：`R_TOP=10 kΩ (±0.5%, 50ppm)` | 1 | `+$0.0095` (`1.33×`) | `+3.856 mV` / `α*=1` |
| | | **方案 B**：`R_TOP=10 kΩ (±1%) + R_BOT=10 kΩ (±0.1%, 25ppm)` | 2 | `+$0.0300` (`2.03×`) | `+9.952 mV` / `α*=1` |
| | | **方案 C**：`R_TOP=10 kΩ (±0.1%, 25ppm)` | 1 | `+$0.0395` (`2.35×`) | `+11.143 mV` / `α*=1` |
| | | **方案 D** `[max-margin, max-yield]`：`R_TOP=10 kΩ (±0.5%, 50ppm) + R_BOT=10 kΩ (±0.1%, 25ppm)` | 2 | `+$0.0395` (`2.35×`) | `+16.826 mV` / `α*=1` |
| **Sallen-Key 有源滤波**（`eval=20, feas=6, frontier=4, dom=2, unk=0`） | 仅改电阻 vs `C2` 介质升级 C0G 形成清晰成本-裕量前沿 | **方案 A** `[min-cost, min-changes]`：`R1=18.2 kΩ (±1%, 100ppm)` | 1 | `+$0.0000` (`1.00×`) | `+38.86 Hz` / `α*=1` |
| | | **方案 B** `[balanced]`：`R1=18.2 kΩ (±0.5%, 50ppm)` | 1 | `+$0.0095` (`1.37×`) | `+40.61 Hz` / `α*=1` |
| | | **方案 C** `[max-margin, max-yield]`：`R1=18.2 kΩ (±1%) + C2: 10nF X7R±10% → C0G±5%` | 2 | `+$0.0254` (`1.99×`) | `+65.16 Hz` / `α*=1` |
| | | **方案 D**：`R1=18.2 kΩ (±0.1%, 25ppm)` | 1 | `+$0.0395` (`2.54×`) | `+42.65 Hz` / `α*=1` |
| **555 呼吸灯**（`lockedRefs=["R7","R8","C4"]`, `eval=14, feas=6, frontier=2, dom=4, unk=1`） | 锁定器件零触碰，`C5`（47 µF C0805）物理介质守卫禁自动 C0G，1 个未收敛候选严格拒收，原件 SHA-256 零变动 | **方案 A** `[min-cost, min-changes]`：`R6=68 kΩ (±1%, 100ppm)` | 1 | `+$0.0000` (`1.00×`) | `+0.090 s` / `α*=1` |
| | | **方案 B** `[balanced, max-margin, max-yield]`：`R6=68 kΩ (±0.5%, 50ppm)` | 1 | `+$0.0095` (`1.21×`) | `+0.110 s` / `α*=1` |

### Phase 4 交付与实测基准（2026-12-21）

Phase 4 聚焦“抗造性与工程信任边界”，围绕三大并行方向落地并完成全量集成验证，新增 **4 个测试文件 / 21 项自动化测试**（[unit/fault-injection.test.ts](../tests/unit/fault-injection.test.ts) 6 项、[unit/native-solver.test.ts](../tests/unit/native-solver.test.ts) 7 项、[unit/render.test.ts](../tests/unit/render.test.ts) +1 项、[integration/fault-injection.test.ts](../tests/integration/fault-injection.test.ts) 2 项、[integration/stranger-projects.test.ts](../tests/integration/stranger-projects.test.ts) 5 项），全量基线提升至 **38 文件 / 257 项全部通过**（`npm run check` 退出码 `0`，耗时 `253.54 s` / 测试 `245.7 s`）。

1. **Part A · 主动故障注入 FMEA 与规格盲区审计**：
   - 新增 `src/core/fault-injection.ts`、`src/analysis/fault-injection.ts`、`src/app/fault-runner.ts`、`src/render/fault-charts.ts`、`schemas/fault-injection.v1.schema.json` 与 `spice-guard fault` CLI（同步嵌入 `renderHtmlReport` `#fmea` 章节并支持独立离线 `fault-report.html`）。
   - **旗舰自证（真实 WASM）**：Case 1 555 呼吸灯 7 项关键支路故障注入（`R10`/`LED3`/`R9`/`R8`/`R6` 开路、`C5` 短路 + 删地预检变异）在缺少 `led3-*` 限值的**旧规格**下 `R10` 等 4 项逃逸（`status="blindspot"`, `exitCode=1`, `2` 检出 / `4` 逃逸 / `1` 预检拦截）；在补齐 `led3-peak`/`led3-modulation` 的**新规格**下检出率达到 **`100%`**（`6/6` 电学故障检出 + `1/1` 预检拦截，`R10` 开路同时触发 `led3-peak` 与 `led3-modulation`，原件只读校验通过）。Case 2 TL431 实测 `5/5` 电学故障检出 + `2/2` 预检变异在 `0` 求解下拦截。
2. **Part B · 4 类新增器件宏模型 + 4 个陌生工程实机基准（完整证据见 [phase4-stranger-benchmark.md](evidence/phase4-stranger-benchmark.md) / [JSON](evidence/phase4-stranger-benchmark.json)）**：
   - 新增外置宏模型 `NMOS`（`SG_NMOS_GENERIC`）、`PMOS`（`SG_PMOS_GENERIC`）、`ZENER`（`SG_ZENER_5V1`，5.1 V 击穿 + 实测 `+89.3 mV` 正温漂）与 `LDO_3PIN`（`SG_LDO_3V3`，稳压 + KCL 守恒 + 真实压差跌落，拒配 `AMS1117-5.0`），外置模型资产增至 **12 类**。
   - 落地 `examples/04-stranger-bench/` 4 个陌生 `.eprj3` 工程，在本机 `lceda-pro 4.1.128` 完成实机检验：**5/5 `.esch2` `format validate` 0 Error / 0 Warning、4/4 Protel2 双向对账 0 差异**；实战暴露并修复 2 项真实缺陷——`src/parser/topology.ts`（`transformLocalPoint` 旋转+镜像组合顺序经 `SCH_SourcePin.getGeometry` 实证修正为先逆时针旋转后水平镜像）与 `src/fixer/pareto.ts`（`capSpecsByTier` 稀疏数组空洞守卫）。
3. **Part C · 原生 `ngspice` 独立交叉校准与回归工作流**：
   - 新增 `src/spice/native-solver.ts`（`NativeNgspiceSolver`、`probeNativeNgspice`、`parseNgspiceRawFile`、`compareSimulationResults`，支持 `NGSPICE_BIN`/`PATH`）、`doctor --json` 非致命 `nativeNgspice` 探测字段、`scripts/verify-native-ngspice.mjs` 交叉校准基准脚本，以及 `.github/workflows/regression.yml`（Ubuntu + Node 24 安装 `apt ngspice` 自动执行交叉校准并留存工件）。

| 陌生工程（`examples/04-stranger-bench/`） | 解析 / `format validate` / Protel2 对账 | 仿真分析结果（真实 WASM） | `spice-guard fault --auto` 实测覆盖与盲区结论 |
|---|---|---|---|
| **1. `01-multisheet-ldo-opamp`**（2 页 LDO + 旋转镜像运放） | `2 页 / 11 器件 / 6 网` · `0 err` · **`0 差异`** | **PASS**（`80` 求解）：`3.297 V` / `2.198 V`，角点 `6/6`，MC `40/40`，LDO 掉压边界 `Vin ≈ 4.21 V` | **`62.5%`**（`5` 检出 / `3` 逃逸 / `2` 预检拦截，`9` 求解，`exitCode=1`）：检出 `R_F`/`R_G`/`V_IN_5V` 欠压，暴露 3 项过压/电流规格盲区 |
| **2. `02-mosfet-zener-mixed-gnd`**（NMOS + 稳压管 + 分离 `AGND`/`DGND`） | `1 页 / 9 器件 / 7 网` · `0 err` · **`0 差异`**（0 地别名） | **PASS**（`63` 求解）：NMOS `12.0 V → 9.16 mV`，Zener `5.093 V`，星形跨接压降 `6.9 µV` | **`50.0%`**（`5` 检出 / `5` 逃逸 / `2` 预检拦截，`11` 求解，`exitCode=1`）：检出 `R_ZLIM`/`R_GATE`/`C_CLAMP` 短路与电源欠过压，暴露 5 项缺电流/纹波探针盲区 |
| **3. `03-dual-opamp-8pin`**（8 脚 LM358 滤波 + 缓冲） | `1 页 / 9 器件 / 8 网` · `0 err` · **`0 差异`** | **失效检出 + Pareto 修复**（`556` 求解）：角点 `6/12`，联合最坏 `1292.3 Hz` (`α=0.293`)，推荐 `R1: 14.3kΩ → 18 kΩ`（`ΔBOM=$0`，全角通过） | **`60.0%`**（`6` 检出 / `4` 逃逸 / `2` 预检拦截，`11` 求解，`exitCode=1`）：**6/6** 信号支路开短路全检出，暴露纯 `.ac` 无法覆电源/摆幅盲区 |
| **4. `04-unmodeled-mcu-reject`**（LDO + 未建模 `STM32F103C8T6`） | `1 页 / 12 器件 / 9 网` · `0 err` · **`0 差异`** | **100% 诚实拒绝**（`exitCode=2`, `solverCalls=0`）：`UNMODELED_COMPONENT` + 8 脚 `.subckt` 模板 | **预检拒绝**（`status="invalid"`, `exitCode=2`, `solverCalls=0`, `UNMODELED_COMPONENT`，全程只读） |

### Phase 5 交付与集成实测基准（`2026-12-21`）

Phase 5 围绕“性能、干净分发、中文决策体验、硬件实测对标与开源文档”五大子项完成本地全量集成（集成基线 `8a5c6d2`），新增 **4 个测试文件 / 23 项自动化测试**（[unit/solver-pool.test.ts](../tests/unit/solver-pool.test.ts) 10 项、[unit/decision-summary.test.ts](../tests/unit/decision-summary.test.ts) 5 项、[unit/measurement-compare.test.ts](../tests/unit/measurement-compare.test.ts) 5 项、[integration/compare-cli.test.ts](../tests/integration/compare-cli.test.ts) 3 项），全量基线提升至 **42 文件 / 280 项全部通过**（`npm test` 耗时 `164.63 s`，0 失败 / 0 跳过）。

1. **Part A · 共享 `SolverPool`、受限 LRU 缓存与 CLI 默认并发**（详证见 [phase5-performance-e03.md](evidence/phase5-performance-e03.md) 第 1 节）：
   - 新增 `src/spice/solver-pool.ts`（`256` 条 / `16 MiB` `Float64Array` 紧凑 LRU 缓存、在途去重、单调用方 `AbortSignal` 隔离、错误/超时/取消/NaN 不入缓存），CLI 默认并发 `min(4, max(1, cpus - 1))`（SDK 默认保持 `1`）。
   - 真实 WASM 实测（`c=4` vs 基线 `1c9d36f c=1`）：Case 1 200 MC+Joint+Pareto `118,250 ms → 44,640 ms`（**`2.65×`**）、Case 1 `fault --auto` `2,595 ms → 1,421 ms`（**`1.83×`**）、Case 1 1000 MC `73,255 ms → 19,156 ms`（**`3.82×`**）、Case 2 AC 1000 MC `17,018 ms → 4,588 ms`（**`3.71×`**）。
2. **Part B · 分发包瘦身、E03 中文+空格烟雾门禁与 Actions `@v6`**（详证见 [phase5-performance-e03.md](evidence/phase5-performance-e03.md) 第 2 节）：
   - `package.json` `files` 白名单剔除 `.map` 与重复 `dist/assets/**`、`dist/schemas/**`：分发文件 `48 → 26`（`-45.8%`），集成 `8a5c6d2` 压缩 `1,037,687 B → 429,722 B`（**`-58.6%`**）、解压 `5,418,820 B → 2,023,327 B`（**`-62.7%`**）。
   - 新增 `scripts/verify-pack-e03.mjs`（`npm run verify:e03`）并在集成树上 `37.63 s` 通过，`.github/workflows/ci.yml` 与 `regression.yml` 升级至 `@v6`（Node 24 运行时）。
3. **Part C · 中文 HTML 一页纸工程决策总览卡与打印优化**：
   - 新增 `src/render/decision-summary.ts` 4 卡片决策总览与离线一键复制 Markdown 摘要；全工作台统一工程中文标题/KPI/图表并优化 `@media print` 省墨分页，经无头 Edge 实图与 13 页 PDF 核查通过（0 外链、0 Console/CSP 报错、严格 XSS 转义）。
4. **Part D · 10 基准交叉校准扩展与硬件实测对标闭环**：
   - `scripts/verify-native-ngspice.mjs` 扩至 **10 基准 / 18 工程指标**，远端 `.github/workflows/regression.yml`（Run `#51036020330`，Ubuntu + `ngspice-45.2` + Node `v24.24.0`）实测 **10/10、18/18 全部 PASS**（跨后端最大相对误差 `1.329e-11`），脱敏报告归档至 [native-ngspice-cross-calibration.md](evidence/native-ngspice-cross-calibration.md) 与 [JSON](evidence/native-ngspice-cross-calibration.json)；新增 `src/analysis/measurement-compare.ts`、`spice-guard compare`（JSON/CSV 对标）与 [docs/hardware-validation.md](hardware-validation.md)（严禁编造实测读数）。
5. **Part E · 开源产品化文档与全量远端 CI 收口**：
   - 补齐 [docs/cli.md](cli.md)、[docs/testing.md](testing.md)、[CHANGELOG.md](../CHANGELOG.md) 与 [phase5-performance-e03.md](evidence/phase5-performance-e03.md) 第 2 节，同步更新 [README.md](../README.md) 与本规划文档。
   - **远端 CI 全绿核验（`2026-12-22`）**：主 CI `.github/workflows/ci.yml`（Run `#51036017430`，提交 `bafbf4d`，Ubuntu/Windows × Node 20/24 含 `npm run verify:e03` 与 Actions `@v6`）**4/4 全绿、0 项 Node 20 弃用告警**；`.github/workflows/regression.yml`（Run `#51036020330`）**10/10 全绿**。

### 原七周排期（留档）

> **关键时间节点**：`2026-12-18` 已完成热身赛官网项目报名；`2027-02-04` 为内部封版日（赶在 `2027-02-05` 除夕、`2027-02-06` 春节前完成验收冻结），`2027-02-12` 为官网作品提交硬截止。

| 周次与日期窗口 | 核心任务与实现顺序 | 本周可演示 / 验收产物 | 对应目标 |
|---|---|---|---|
| **W1 · `2026-12-18 ~ 12-24`（✅ 已完成 `2026-12-18`）** | 统一 Node 20/24 构建兼容方案（`tsup@8` + `typescript@5.x`）；提前落盘 `netlist.ts` 参考地 `0`/指令注入安全校验与 `worker.ts` `worker_threads` 线程隔离；搭建 `.github/workflows/ci.yml`；沉淀 `tests/fixtures/` 中 RC 低通与分压器黄金解析解及温漂测试（I01–I03 + 温漂 + 安全与恢复共 22/22） | `ci.yml` 跨平台四矩阵验证；CLI 与 SDK 在断网与独立线程下高精度跑通黄金基准（22/22 通过） | T2 基线 |
| **W2 · `2026-12-25 ~ 12-31`（✅ 已完成 `2026-12-18`）** | 固定 `CircuitIR`、`SimSpec` 与诊断码；完成 `.esch2`/`.ecfg` 静态解析、工程级模型/接地预检（U01–U03）、电阻 `tc1`/MLCC 温漂编译与 Case 3 异常拦截 | `validate` 精准识别拓扑并在求解前拦截 Case 3 三类异常（退出码 `2`、求解调用 `0` 次） | T1 + Case 3 |
| **W3 · `2027-01-01 ~ 01-07`（✅ 已完成 `2026-12-18`）** | 基于 W1 已落盘的 `worker_threads` 隔离求解器，在黄金基准打通 Corner、蒙特卡洛（I04）、二分边界搜寻（U05）、OAT/Spearman 归因（U06）与 E24/E96 推荐（U07），落盘 `analyze` CLI、`--out` 复现包与 `schemas/result.v1.schema.json` | 离线 `analyze` 跑通完整统计、边界区间、灵敏度回放与只读修正建议（全量 **100/100 通过**） | T2 / T3 |
| **W4 · `2027-01-08 ~ 01-14`（✅ 已完成 `2026-12-19`）** | 升级并外置 `assets/models/` 真实物理宏模型（`SG_NE555`/`SG_TL431`/`SG_OPAMP_*` 等）及 `prepare-assets.mjs`；新增 `componentValueOverrides`；落地 Case 1（`01-555-breathing/`）与 Case 2（`02-active-filter-ref/`，`.ac` + `.tran` 双规格）并通过 `lceda-pro format validate`（0 Error）与 E2E 闭环 | Case 1 与 Case 2 修正前后全角、固定种子 200 MC（Cpk 见第六节）、临界边界与灵敏度回放 100% 闭环（全量 **111/111 通过**） | Case 1 / Case 2 |
| **W5 · `2027-01-15 ~ 01-21`（✅ 已完成 `2026-12-19`，PR 4B）** | 实现 `src/cli-bridge/`（`lceda-pro` 双向网表对账与 `get`+`update` 副本安全写回，`U07` + 实机 `E01` 证据入 `docs/evidence/`）、`src/app/fix.ts`（`fix` CLI/SDK 与降级）与 `src/render/` + `assets/report/`（零外网单文件 HTML 交互波形/直方图/龙卷风图工作台，`E02`） | 完整演示“仿真越限 → 写回副本 → `format validate` 0 Error → 复验 100% 达标 + 单文件对比报告”闭环（全量 **128/128 通过**，T1–T5 达标） | T1 / T4 / T5 |
| **W6 · `2027-01-22 ~ 01-28`（PR 5 离线部分已交付）** | 已完成规格转译、根因解读、无 Key 降级、离线测试和矩阵脚本。后续在授权环境补测八家厂商并收集社区反馈 | `docs/evidence/` 已留存 L01 离线基线 | T6 + 社区 |
| **W7 · `2027-01-29 ~ 2027-02-04`** | 冻结发布提交、干净环境跑通包安装与全部案例（E03）、对照验收表逐项打勾、录制 **90 秒核心演示视频**并提前完成官网作品提交（严禁拖至 `02-12`） | README 与验收表 100% 证据闭环，官网提交回执确认 | 封版交付 |

### 风险控制与降级顺序

| 风险触发条件 | 处理方式 |
|---|---|
| 遇到复杂多页网络或未建模专用芯片 | 显式定位未覆盖器件/页号并输出 `.subckt` 补全模板，绝不猜测或静默跳过 |
| 实机 `lceda-pro` 会话超时或版本差异 | 写回前强制校验文件哈希并仅操作新副本；若桥接不可用则降级为输出参数修正清单（`ChangeSet`）并如实标明 |
| 特定模型厂商测试受限或输出非法 JSON | 非法转译重试一次，传输失败与不可信解读直接降级。未测厂商单列为 skipped |

### 下一批独立 PR 拆解（接续当前基线）

- [x] **PR 1（W1，已完成 `2026-12-18`）**：解决 Node 20/24 构建兼容（`tsup@^8.5.1` + `typescript@^5.9.3`），提前完成 `netlist.ts` 参考地 `0` 与外部指令/控制块注入安全校验及 `worker.ts` `worker_threads` 线程隔离，落盘 `.github/workflows/ci.yml` 与 `tests/fixtures/` 中 RC/分压器/温漂黄金校准测试（全量 22/22 通过）。
- [x] **PR 2（W2，已完成 `2026-12-18`）**：定义 `CircuitIR`、`SimSpec` 与诊断规范，完成 `.esch2`/`.ecfg` 静态解析、工程级接地与缺模型预检、温漂参数编译与 Case 3 三类异常拦截（`validate` CLI）。
- [x] **PR 3（W3，已完成 `2026-12-18`）**：基于独立 Worker 求解器落地批量分析引擎（Corner / 蒙特卡洛 / 二分边界 / OAT+Spearman 归因 / E24-E96 只读 `ChangeSet` 推荐）、`analyze` CLI（`--out` 复现包）与 `schemas/result.v1.schema.json`（全量 **100/100 通过**）。
- [x] **PR 4A（W4，已完成 `2026-12-19`）**：外置 `assets/models/` 物理宏模型库（`SG_NE555`/`SG_TL431`/`SG_OPAMP_*` 等）与 `scripts/prepare-assets.mjs`，新增 `AnalyzeProjectOptions.componentValueOverrides`，自包含落地 Case 1（`examples/01-555-breathing/`）与 Case 2（`examples/02-active-filter-ref/`，`.ac` + `.tran` 双规格，`lceda-pro format validate` 均 0 Error）并完成修正前后全角与 200 次蒙特卡洛自动化 E2E 闭环（全量 **111/111 通过**）。
- [x] **PR 4B（W5，已完成 `2026-12-19`）**：修复 Node 20 CI `models-macro.test.ts` 冷启动预热抖动；实现 `src/cli-bridge/`（`lceda-pro` 双向网表对账与隔离副本安全写回，`U07`）、`src/app/fix.ts`（`fix` CLI/SDK 与无客户端只读降级）与 `src/render/` + `assets/report/`（零外网单文件 HTML 交互波形/直方图/龙卷风图工作台，`E02`），完成 `lceda-pro 4.1.128` 本地实机 `E01` 闭环验证与脱敏归档（`docs/evidence/`，全量 **128/128 通过**）。
- [x] **PR 5（W6，离线交付）** 已实现多模型适配、双校验、确定性规则、根因解读、CLI 和 [L01 离线矩阵](evidence/t6-llm-matrix.md)。
- [ ] **T6 在线验收** 待授权后按同一版本、同一测试集补齐 8 家真实厂商记录，另行收集社区反馈。
