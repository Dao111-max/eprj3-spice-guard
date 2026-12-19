# SpiceGuard 开发规划与目录结构

**首个可用版本要回答一个问题**　给定一份嘉立创 EDA 专业版原理图，元件公差、温度漂移和负载变化会不会导致输出越限？用户应能从报告中找到对应位号、临界工况、可独立复跑的 SPICE 网表与标准系列参数修正方案。

**交付范围（双层案例推进）**

| 阶段 | 用户可以做什么 | 完成标志 |
|---|---|---|
| W1 基础求解核（✅ 已完成 `2026-12-18`） | 用 `doctor` 自检，用 `sim` 或 TypeScript 接口在独立 `worker_threads` 中安全执行手写网表（含参考地 `0` / 外部指令拦截、硬超时强杀与 `AbortSignal` 取消） | 黄金校准（5）、网表安全（10）与 WASM Worker 求解器（7）共 22 项测试全部通过；Node 20/24 构建链与 `.github/workflows/ci.yml` 已落盘 |
| W2 `.eprj3` 静态解析 + Case 3 拦截（✅ 已完成 `2026-12-18`） | 用 `validate` CLI 或 `validateProject` SDK 静态解析 `.eprj3`（`CircuitIR`）、校验 `SimSpec` v1 Schema、完成工程级参考地/缺模型预检与电阻 `tc1`/MLCC 温漂编译，并安全拦截 Case 3 三类异常工程 | 保持 RC 低通与分压器解析解精度不回退；Case 3 三类错误输入精确定位且退出码 `2`、求解器调用 `0` 次、零伪造波形 |
| W3 离线批量分析与修正推荐引擎（✅ 已完成 `2026-12-18`） | 用 `analyze` CLI 或 `analyzeProject`/`proposeFixes` SDK 执行全角扫描（含预算保护）、固定种子确定性蒙特卡洛（Yield/P95/`Cpk`）、二分边界搜索（`<= 1%`）、OAT/Spearman 灵敏度归因与 Top-1 回放确认、E24/E96 只读 `ChangeSet` 推荐，并导出 `--out` 复现包 | 全量自动化测试 100/100 通过（0 失败，0 跳过）；`schemas/result.v1.schema.json` 校验通过，黄金分压器/RC 与 I04 并发确定性闭环验证完成 |
| W4 / PR 4A 宏模型升级与正式案例闭环（✅ 已完成 `2026-12-19`） | 外置 `assets/models/` 真实物理宏模型（`SG_NE555`/`SG_TL431`/`SG_OPAMP_*` 等），新增 `AnalyzeProjectOptions.componentValueOverrides`，落地与[立项申报书](../../立项申报书.md)一致的 Case 1（555 呼吸灯）与 Case 2（二阶有源滤波+TL431 基准）自包含 `.eprj3` 工程并跑通修正前后全角与 200 次蒙特卡洛复验 | **全量自动化测试 111/111 通过（0 失败，0 跳过）**；两份正式 `.esch2` 均通过 `lceda-pro format validate`（0 Error），修正前后实测均由越限恢复至 100% 达标且 `Cpk > 1.0` |
| W5 / PR 4B EDA 写回与 HTML 报告（✅ 已完成 `2026-12-19`） | 完成 `src/cli-bridge/`（`lceda-pro` 双向网表对账与隔离副本安全写回复验）、`src/app/fix.ts`（`fix` CLI / SDK 与无客户端降级）及 `src/render/` + `assets/report/`（零外网单文件 HTML 交互波形/直方图/龙卷风图工作台） | **全量自动化测试 128/128 通过（0 失败，0 跳过）**；完成 `U07`/`E02` 及 Windows 实机 `lceda-pro 4.1.128` `E01` 闭环验证与脱敏留证（`docs/evidence/`），T1–T5 100% 达标；无客户端环境仍可离线跑通全部仿真与 HTML 报告 |
| W6 / PR 5 多模型扩展（离线交付完成） | `spec` 从中英文需求生成规格，`explain` 解读已有结果，支持 8 家厂商和自定义兼容接口 | [L01 离线记录](evidence/t6-llm-matrix.md) 已归档。在线实测与社区反馈待补 |

**开发边界**　只从本仓库的 [包清单](../package.json)、[类型检查配置](../tsconfig.json)、[构建配置](../tsup.config.ts) 与 [求解器接口](../src/spice/types.ts) 起步。`tests/fixtures/` 存放 RC 低通与分压器黄金校准基准，`examples/` 存放正式对外三大自包含案例（Case 1 `01-555-breathing/`、Case 2 `02-active-filter-ref/`、Case 3 `03-invalid-guards/` 均已自包含入库），克隆本仓库无需额外外部目录。第一版只读原理图，写回操作仅在用户确认后作用于隔离副本。

截至 `2026-12-19`，本机全量测试 **158/158 通过**，0 失败、0 跳过。W1–W5 和 W6 / PR 5 离线交付已完成，`E01` 实机记录与 `L01` 离线基线见 [evidence](evidence/)。T6 真实厂商实测、社区反馈与 W7 封版仍待完成。

## 一、目标目录结构

沿用单个 npm 包。命令行和 SDK 共用同一套分析逻辑，测试与示例单独存放。按里程碑随实现创建文件，无需提前提交空目录。

```text
eprj3-spice-guard/
├── .github/
│   └── workflows/
│       ├── ci.yml                  # PR 与 main 分支类型检查、构建、离线与 WASM 测试
│       └── regression.yml          # 可选：手动/定时 200 次蒙特卡洛与离线报告全量回归
├── src/
│   ├── index.ts                    # SDK 的公开函数与类型
│   ├── cli.ts                      # bin 入口、参数与退出码
│   ├── app/                        # validate.ts、analyze.ts、fix.ts 用例编排
│   ├── core/                       # circuit-ir.ts、sim-spec.ts、result.ts、diagnostic.ts
│   ├── parser/                     # manifest.ts、records.ts、topology.ts、units.ts
│   ├── spice/
│   │   ├── types.ts                # SpiceSolver、实数与复数结果、错误码
│   │   ├── netlist.ts              # 网表规范化、地/指令注入安全校验与变量检索
│   │   ├── wasm-solver.ts          # eecircuit-engine 适配与串行执行
│   │   ├── worker.ts               # 独立 worker_threads 求解器（支持超时强制中止与隔离 fetch）
│   │   ├── native-solver.ts        # 原生 ngspice 对照适配器（可选）
│   │   ├── models.ts               # 型号、引脚顺序、温漂参数（tc1/MLCC 曲线）与宏模型清单
│   │   ├── validate.ts             # 可仿真性与参考地/安全检查
│   │   └── compile.ts              # 网表生成、温漂展开与回溯索引
│   ├── analysis/                   # sampling.ts、metrics.ts、boundary.ts、sensitivity.ts
│   ├── fixer/                      # series.ts、rank.ts、patch.ts
│   ├── cli-bridge/                 # lceda.ts、compare.ts、writeback.ts
│   ├── render/                     # report.ts、charts.ts、bundle.ts
│   └── llm/                        # providers/、intent.ts、translate.ts、fallback.ts、explain.ts（T6）
├── assets/
│   ├── models/                     # NE555/通用运放/稳压基准宏模型、引脚表与 .subckt 资源
│   └── report/                     # HTML 模板、内联样式与交互脚本
├── schemas/                        # sim-spec.v1.schema.json、result.v1.schema.json
├── tests/
│   ├── unit/                       # 纯函数，按 src 子目录对应组织
│   ├── integration/                # 编译器、真实 WASM、Worker、原生对照与桥接契约
│   ├── e2e/                        # CLI、SDK、报告与示例工程
│   ├── eda/                        # 仅在本地受控 Windows 实机运行的副本写回测试
│   ├── fixtures/                   # rc-lowpass、divider-load 黄金解析解校准基线与异常片段
│   ├── golden/                     # 人工复核的引脚集合、解析解与容差
│   └── helpers/                    # 临时工作区、波形比较器、可控假桥接器
├── examples/                       # 与立项申报书严格对齐的三大自包含对外案例
│   ├── 01-555-breathing/           # Case 1：555 呼吸灯真实工程瞬态与温漂/容差良率闭环
│   ├── 02-active-filter-ref/       # Case 2：二阶有源滤波与稳压基准 AC/负载边界搜寻闭环
│   └── 03-invalid-guards/          # Case 3：缺模型 IC / 缺参考地 / 损坏 DOCHEAD 安全拦截
├── scripts/                        # prepare-assets.mjs、run-tests.mjs、verify-eda-local.mjs、verify-llm-matrix.mjs、check-pack.mjs
├── docs/
│   ├── project-plan.md             # 范围、架构、验收与 7 周排期
│   ├── architecture.md             # 模块依赖、数据流与技术选型记录
│   ├── cli.md                      # 命令、诊断码与示例
│   ├── testing.md                  # 基准来源、容差、实机复现
│   └── evidence/                   # Windows 实机写回与 T6 离线基线，后续补充真实厂商记录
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
- **分发白名单**：以 `dist/`、`assets/`、`schemas/`、`README.md`、`LICENSE` 为发布白名单；`node_modules/`、`dist/`、`out/`、`tmp/` 不入库。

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
| 灵敏度 | 对各器件做等比例正负扰动（OAT），并用相同样本计算参数与指标的 Spearman 秩相关，重复值取平均秩 | 输出位号、网络、方向和排序。常量列标为不可计算，排名冲突或并列时列出候选。对首位器件单独回放确认影响 |

## 三、CLI、SDK 与 EDA 副本复验

| 命令 | 作用 | 核心退出码 |
|---|---|---|
| `spice-guard doctor [--json]` | **已实现（W1+W5）**：运行 RC 自检并附非致命的可选 `eda` 客户端探测（`lceda-pro` 版本、连接态与模式） | `0` 自检通过，`1` 失败 |
| `spice-guard sim <file.cir> [--json] [--timeout <ms>]` | **已实现（W1）**：运行单份网表，输出摘要或完整波形 | `0` 成功，`2` 网表结构错误，`1` 其他失败 |
| `spice-guard validate <eprj3> [--spec <json>] [--json]` | **已实现（W2）**：静态解析工程并预检清单、拓扑、模型、参考地与规格，拦截 Case 3 异常（求解调用 0 次） | `0` 通过，`2` 输入异常 |
| `spice-guard spec <eprj3> --prompt <需求> [--provider <id>] [--model <name>] [--base-url <url>] [--out <sim-spec.json>] [--json] [--strict-online]` | 生成只读规格，缺项见 `missingParameters`，默认激励见 `assumptions` | `0` 合法，`2` 参数、工程或预检失败，`3` 严格在线失败 |
| `spice-guard explain <result.json> [--provider <id>] [--model <name>] [--base-url <url>] [--out <file.md>] [--json] [--strict-online]` | 读取分析结果，导出中文解读 | `0` 成功，`2` 输入输出错误，`3` 严格在线失败 |
| `spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--propose-fixes] [--concurrency <n>] [--timeout <ms>] [--explain] [--provider <id>]` | **已实现（W3+W5）**：执行全角、蒙特卡洛、二分边界与灵敏度分析，可选输出只读 E24/E96 修正推荐，导出 `--out` 复现包（自动含 `report.html`）或独立 `--html` 离线单文件交互报告 | `0` 达标，`1` 越限，`2` 输入异常，`3` 执行不完整 |
| `spice-guard fix <eprj3> --spec <json> [--out-project <copy>] [--confirm] [--verify] [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--concurrency <n>] [--strict-part-match] [--skip-reconcile] [--headless] [--timeout <ms>]` | **已实现（W5）**：默认只读预览 `ChangeSet`；仅当同时指定新副本 `--out-project <copy>` 与 `--confirm`/`--yes` 时经 `lceda-pro` 写回隔离副本并强制 `format validate` + 磁盘重解析 + 同种子全角/MC 复验；无客户端自动降级只读预览 | `0` 预览成功或复验通过，`1` 无可行解或复验未达标，`2` 输入/路径/漂移/对账护栏拦截，`3` EDA 桥接/超时/执行失败 |

SDK 通过 `src/index.ts` 保留低层求解接口，并导出 `validateProject`（W2）、`analyzeProject` 与 `proposeFixes`（W3）、`reconcileProjectNetlists` / `applyToCopy` / `fixProject` / `probeEdaClient` 与 `renderHtmlReport` / `writeHtmlReport`（W5）。高层返回值包括状态、指标、波形、诊断和产物位置。每条诊断提供稳定错误码、阶段、原因和建议，按可用性附相对路径、行号、位号、节点与工况 ID。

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
2. **对账**　用 `SCH_ManufactureData.getNetlistFile` 导出普通网表，并用 `getSimulationNetlistFile(undefined, ESCH_SimulationNetlistType.NGSPICE)` 请求仿真网表，第二个参数指定格式。按规范化后的器件引脚集合比较各网络，记录地别名和明确排除项。缺文件、空导出或未解释差异均阻止写回。
3. **写业务值**　通过 `SCH_SourcePrimitiveComponent.get` 读取器件，剔除结构保留键、保留完整业务属性、修改目标值，再以 `update({ …, properties })` 整表提交。`updateAttribute` 只改显示和位置。涉及换料或值与绑定料号冲突时停止自动写值，另行确认器件替换。
4. **等待并核验**　逐次检查 CLI 与 Source 的返回状态。读盘前等待 `SCH_SourceDocument.waitForPersistReady`，读取派生网表前在已激活的原理图中等待 `SCH_Document.waitForAllDocsConsistent`。对每份改动的完整 `.esch2` 运行 `lceda-pro format validate --file <page.esch2>`，要求顶层 `ok`、`value.ok` 均成功且 `value.summary.error = 0`，保存警告。
5. **独立复验**　重新从磁盘解析副本，检查仅发生获准的业务变更、网络连接一致、原件哈希未变。用相同规格和同一组随机偏差复跑全角与蒙特卡洛，逐项比较。任一步失败都标记副本未通过并保留诊断，超时后先查实际状态，禁止盲目重复写入。

---

## 四、测试用例与验收证据

### 4.1 自动化测试矩阵

沿用 `node:test`、`node:assert/strict` 和 `tsx`。截至 `2026-12-19`（W6 / PR 5 离线部分），本机 **158/158 项自动化测试**通过（0 失败，0 跳过，跨 23 个测试文件），自动化与单独留证共同覆盖 **U01–U07**、**I01–I04**、**E01（本地受控实机留证）**、**E02（离线单文件 HTML 与 XSS/复算）**、**宏模型物理校验**、**Case 1 / Case 2 实机写回+200 MC 闭环** 与 **Case 3 异常安全拦截**：
- **W1 基线（22 项）**：[golden-calibration.test.ts](../tests/golden-calibration.test.ts)（5）、[netlist.test.ts](../tests/netlist.test.ts)（10）、[wasm-spice.test.ts](../tests/wasm-spice.test.ts)（7）；
- **W2/W3/W5 单元测试（79 项）**：[units.test.ts](../tests/unit/units.test.ts)（4）、[parser.test.ts](../tests/unit/parser.test.ts)（8）、[spice-validate-compile.test.ts](../tests/unit/spice-validate-compile.test.ts)（9）、[core-contracts.test.ts](../tests/unit/core-contracts.test.ts)（12）、[analysis-sampling-metrics.test.ts](../tests/unit/analysis-sampling-metrics.test.ts)（7）、[analysis-boundary-sensitivity.test.ts](../tests/unit/analysis-boundary-sensitivity.test.ts)（15）、[fixer.test.ts](../tests/unit/fixer.test.ts)（10）、[cli-bridge.test.ts](../tests/unit/cli-bridge.test.ts)（6，U07 路径/符号链接/Junction/网表对账/属性保留/等待屏障/降级）、[render.test.ts](../tests/unit/render.test.ts)（8，XSS/降采样/并发不变包络/直方图/龙卷风图/DOM 水合）；
- **集成与 E2E 测试（27 项）**：[analyze-golden.test.ts](../tests/integration/analyze-golden.test.ts)（5，含 I04 并发确定性与 `componentValueOverrides`）、[models-macro.test.ts](../tests/integration/models-macro.test.ts)（6，含 `SG_NE555`/`SG_TL431`/`SG_OPAMP_*`、预热冷启动防抖与隔离 `dist/` 资产加载）、[validate-case3.test.ts](../tests/e2e/validate-case3.test.ts)（5）、[analyze-cli.test.ts](../tests/e2e/analyze-cli.test.ts)（4）、[examples-case1-case2.test.ts](../tests/e2e/examples-case1-case2.test.ts)（4，含 Case 1/2 CLI `validate` 与 200 MC 修正前后闭环）、[report-html.test.ts](../tests/e2e/report-html.test.ts)（3，E02 离线 HTML 零外网、XSS 注入防御、`result.json` 对账与 `.cir` 独立 WASM 复算）；
- **本地受控实机留证（E01）**：[verify-eda-local.mjs](../scripts/verify-eda-local.mjs) + [e01-eda-local-verification.md](evidence/e01-eda-local-verification.md)（含 Case 1/2 实机 `lceda-pro 4.1.128` 写回、网表对账、`format validate` 0 Error 与三份离线对比 HTML 报告）。

- **PR 5 新增 30 项**。协议与超时见 [llm-providers](../tests/unit/llm-providers.test.ts)（5），离线规则见 [llm-intent](../tests/unit/llm-intent.test.ts)（7），双校验、重试、事实核验与矩阵计分见 [llm](../tests/unit/llm.test.ts)（10），命令行见 [llm-cli](../tests/e2e/llm-cli.test.ts)（7），另有 [E01 表格回归](../tests/unit/e01-evidence.test.ts)（1）。

L01 的真实厂商调用与 E03 干净安装冒烟仍待执行。测试文件命名为 `<行为>.test.ts`。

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
| E01 · T1/T4 | Windows 实机，对账两个正常工程的新副本。对分压器测试拒绝和确认写回 | 普通及仿真网表在约定范围内逐网一致，原件哈希不变，修改项与确认清单一致，校验 0 Error，附前后复验记录 | 人工触发、候选版 |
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
2. **Case 2 · 二阶有源滤波与稳压基准工程 AC/负载边界搜寻（`examples/02-active-filter-ref/`）**：在嘉立创 EDA 专业版实机绘制含运放二阶低通滤波与稳压基准分压网络的真实 `.eprj3` 工程；执行 `.ac` 频响 + `.tran` 负载阶跃 + 极限温漂二分搜索，通过灵敏度龙卷风图锁定 Top-1 电阻，写回 E96 1% 修正后复验全角 PASS。
3. **Case 3 · 异常工程与不可仿真边界安全拦截（`examples/03-invalid-guards/`）**：基于正常工程派生三份独立错误输入——① 含未建模专用 IC（输出位号、缺失模型与待填 `.subckt` 模板）；② 缺失 `GND` 参考网络（列出关联孤立网络）；③ 损坏 `DOCHEAD` 记录流（精确输出相对路径与行号）。三者均要求 `validate` / `analyze` 退出码 `2`、求解器调用 `0` 次、零伪造波形、零写回。

### 4.3 原型试算基线

本地环境为 Windows x64、Node.js `v24.21.0` 与 `eecircuit-engine@1.9.0`。以下数据来自现有测试和单网表 SDK 的独立试算，用于核定示例的测试预期。工程解析、批量调度、报表和 EDA 联动仍需各自验收。

| 试算 | 复现条件 | 观测结果 |
|---|---|---|
| 现有自动化测试（W1–W5 / PR 4B 基线，`2026-12-19`） | `npm run check`（`tsc --noEmit` + `tsup` + `prepare-assets.mjs` + `node scripts/run-tests.mjs`） | **128 项通过**（W1 基线 22 + 单元 79 + 集成 11 + E2E 16），0 失败，0 跳过（`50.8 s`） |
| E01 实机写回与对账闭环（`2026-12-19`） | `node scripts/verify-eda-local.mjs --mc-samples 200 --write-evidence`（`lceda-pro 4.1.128.eafc08c8`，`HALF_OFFLINE`） | 3/3 路径与未确认拦截 PASS；Case 1 Protel2 双向对账 25 器件/19 网络 0 差异；Case 1 (`R6→62 kΩ`)、Case 2 AC (`R1→17.4 kΩ`)、Case 2 TL431 (`R_TOP→10 kΩ`) 副本 `format validate` 均 0 Error、原件 SHA-256 零变动、磁盘重解析+200 MC 复验 100% PASS（`Cpk` 分别 `0.3823→1.0169` / `0.3638→1.0308` / `0.2572→1.0594`）；证据归档 `docs/evidence/e01-*` |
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
| `.github/workflows/ci.yml`（W1 已落盘，`2026-12-18`） | `pull_request` 与推送 `main`；Ubuntu & Windows × Node 20 / 24 | 干净检出 → `npm ci` → `npm run typecheck` + `npm run build` + `npm test`（当前 158/158）→ `node dist/cli.js doctor --json` → `npm pack --dry-run` 检包 | 任一必测平台失败、跳过 WASM 测试或构建产物缺文件则阻断合并 |
| `.github/workflows/regression.yml`（可选） | 手动触发或每周定时；Ubuntu | 运行 ≥200 次蒙特卡洛回归、离线单文件 HTML 外网零请求检查（E02）及包安装冒烟（E03） | 数值超出容差或报告存在外部依赖请求则标红并保留失败 `.cir` |
| `scripts/verify-eda-local.mjs`（本地受控实机） | 人工在本机 Windows 运行（需已启动 `lceda-pro 4.1.128+`） | `doctor` + `mode query` → 导出网表对账 → 仅对隔离副本写回修正属性 → `waitForPersistReady` + `format validate` 0 Error → 复跑仿真并脱敏归档 | 检验结果、摘要对比与截图固定提交至 `docs/evidence/` 供评审复核 |

**CI 安全与开源规则**　PR 不加载厂商密钥。自动化协议测试只使用注入的 `fetch`。本地构建后运行 `node scripts/verify-llm-matrix.mjs --offline-only --write-evidence`，以相同构建、六条双语需求、三份真实 200 MC 分析和三类 Case 3 拦截建立基线。仅在获得授权后改用 `--online --write-evidence`，只请求已配置密钥的端点。证据记录构建摘要、命令、模型、耗时、重试、语义命中和引用核对，跳过与降级均不计为厂商通过。见 [JSON 明细](evidence/t6-llm-matrix.json)。

## 六、7 周绝对日期排期（`2026-12-18` 起步，`2027-02-04` 春节前封版）

> **关键时间节点**：`2026-12-18` 已完成热身赛官网项目报名；`2027-02-04` 为内部封版日（赶在 `2027-02-05` 除夕、`2027-02-06` 春节前完成验收冻结），`2027-02-12` 为官网作品提交硬截止。

| 周次与日期窗口 | 核心任务与实现顺序 | 本周可演示 / 验收产物 | 对应目标 |
|---|---|---|---|
| **W1 · `2026-12-18 ~ 12-24`（✅ 已完成 `2026-12-18`）** | 统一 Node 20/24 构建兼容方案（`tsup@8` + `typescript@5.x`）；提前落盘 `netlist.ts` 参考地 `0`/指令注入安全校验与 `worker.ts` `worker_threads` 线程隔离；搭建 `.github/workflows/ci.yml`；沉淀 `tests/fixtures/` 中 RC 低通与分压器黄金解析解及温漂测试（I01–I03 + 温漂 + 安全与恢复共 22/22） | `ci.yml` 跨平台四矩阵验证；CLI 与 SDK 在断网与独立线程下高精度跑通黄金基准（22/22 通过） | T2 基线 |
| **W2 · `2026-12-25 ~ 12-31`（✅ 已完成 `2026-12-18`）** | 固定 `CircuitIR`、`SimSpec` 与诊断码；完成 `.esch2`/`.ecfg` 静态解析、工程级模型/接地预检（U01–U03）、电阻 `tc1`/MLCC 温漂编译与 Case 3 异常拦截 | `validate` 精准识别拓扑并在求解前拦截 Case 3 三类异常（退出码 `2`、求解调用 `0` 次） | T1 + Case 3 |
| **W3 · `2027-01-01 ~ 01-07`（✅ 已完成 `2026-12-18`）** | 基于 W1 已落盘的 `worker_threads` 隔离求解器，在黄金基准打通 Corner、蒙特卡洛（I04）、二分边界搜寻（U05）、OAT/Spearman 归因（U06）与 E24/E96 推荐（U07），落盘 `analyze` CLI、`--out` 复现包与 `schemas/result.v1.schema.json` | 离线 `analyze` 跑通完整统计、边界区间、灵敏度回放与只读修正建议（全量 **100/100 通过**） | T2 / T3 |
| **W4 · `2027-01-08 ~ 01-14`（✅ 已完成 `2026-12-19`）** | 升级并外置 `assets/models/` 真实物理宏模型（`SG_NE555`/`SG_TL431`/`SG_OPAMP_*` 等）及 `prepare-assets.mjs`；新增 `componentValueOverrides`；落地 Case 1（`01-555-breathing/`）与 Case 2（`02-active-filter-ref/`，`.ac` + `.tran` 双规格）并通过 `lceda-pro format validate`（0 Error）与 E2E 闭环 | Case 1 与 Case 2 修正前后全角、200 MC（`Cpk > 1.0`）、临界边界与灵敏度回放 100% 闭环（全量 **111/111 通过**） | Case 1 / Case 2 |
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
