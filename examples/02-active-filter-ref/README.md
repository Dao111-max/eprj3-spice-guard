# Case 2：二阶有源低通滤波 + TL431 精密基准稳压闭环验证

本目录对应[开发规划](../../docs/project-plan.md)第 4.2 节 **Case 2**，提供一份自包含、经嘉立创 EDA 专业版 `lceda-pro format validate` 零错误零警告校验通过的 `.eprj3` 工程，在同一张原理图上集成 **Stage 1（二阶 Sallen-Key 有源低通滤波器）** 与 **Stage 2（TL431 5.00 V 精密并联基准与脉冲负载级）**，并共享该工程运行两份独立 `SimSpec`（频域 `.ac` 与瞬态负载阶跃 `.tran`），完整演示温漂、容差蒙特卡洛（200 样本）、临界负载与热边界二分搜寻、灵敏度根因归因，以及 E96 1% 阻值推荐与闭环复验。

## 目录结构

```text
examples/02-active-filter-ref/
├── project/
│   ├── active-filter-ref.eprj3         # 自包含工程清单（双级电路共轨 GND/VCC）
│   └── sch/Schematic1/
│       ├── Schematic1.ecfg             # 原理图配置
│       └── P1.esch2                    # 1 页原理图源码（format validate 0 Error / 0 Warning）
├── spec/
│   ├── ac-filter.sim-spec.json         # Stage 1：.ac 频响、X7R 温漂、12 角、200 MC、热边界与 E96 修正
│   └── tran-ref-load.sim-spec.json     # Stage 2：.tran 负载阶跃、12 角、200 MC、负载/热边界与 E96 修正
├── reference/
│   └── expected-metrics.json           # 两套规格基线与修正后全指标实测对照参考
└── README.md
```

## 工程拓扑与仿真规格说明（11 器件 / 8 网络 / 0 悬空引脚）

两级电路共享单电源 `VCC = 9.0 V` 与 `GND` 参考地，节点清晰隔离：

- **Stage 1 — 二阶单位增益 Sallen-Key 有源低通滤波器（`VIN_FLT -> FLT_MID -> FLT_INP -> VOUT_FLT`）**：
  - `U1`（5 脚 `LM358`，`SG_OPAMP_5PIN` 1 MHz GBW 轨钳位宏模型，单电源 `VCC=9 V, VEE=GND`）；
  - 滤波电阻 `R1 = 14.3 kΩ`（±1%, ±100 ppm/°C）、`R2 = 6.81 kΩ`（±1%, ±100 ppm/°C）；
  - 滤波电容 `C1 = 22 nF`（±10%, **X7R** MLCC）、`C2 = 10 nF`（±10%, **X7R** MLCC）。
  - AC 激励 `V_IN_FLT` 设 `dcOffset = 4.5 V`（中点共模偏置 `VCC/2`，确保小信号工作点严格处于运放线性区）与 `magnitude = 1`；验收窗为 `-3 dB` 截止频率 `750 Hz ~ 1130 Hz` 及 `50 Hz` 通带增益 `±0.5 dB`。
- **Stage 2 — TL431 5.00 V 精密并联基准与负载阶跃级（`VCC -> VOUT_REF -> VREF_FB -> GND`）**：
  - `U2`（`TL431`，`SG_TL431` 宏模型，`25 °C` 标称 `Vref ≈ 2.4959 V`，`-100 ppm/°C` 温漂，单向阴极分流防倒灌）；
  - 偏置电阻 `R_BIAS = 220 Ω`（±1%）、上反馈电阻 `R_TOP = 9.76 kΩ`（±1%, ±100 ppm/°C）、下基准电阻 `R_BOT = 10 kΩ`（±0.5%, ±50 ppm/°C 薄膜）、标称负载 `R_LOAD = 1 kΩ`（±1%）及退耦电容 `C_REF = 100 nF`（X7R）；
  - `.tran` 施加 `0 -> 4 mA` 脉冲吸流负载阶跃 `I_LOAD_STEP`（`0.8 ms ~ 1.8 ms`），`V_IN_FLT` 保持 `4.5 V` 直流偏置；验收窗为稳态均值 `4.940 V ~ 5.065 V`、负载阶跃瞬态谷值/峰值 `4.930 V ~ 5.070 V`。

## 复现命令

先在仓库根目录完成构建（`npm run build`），或使用 `npx tsx src/cli.ts` 直接运行源码。

### 1. 校验 `.esch2` 文件格式（`lceda-pro`）

```powershell
& 'lceda-pro' format validate --file 'examples/02-active-filter-ref/project/sch/Schematic1/P1.esch2' | Out-String
```

实测结果（`JLCEDA Pro 4.1.128.eafc08c8`）：`ok: true`、`value.ok: true`、`summary: { error: 0, warning: 0, info: 1 }`（`records: 316`，`bytes: 96303`）。

### 2. 离线预检与网表编译校验（两套规格均 0 求解器调用）

```powershell
node dist/cli.js validate examples/02-active-filter-ref/project/active-filter-ref.eprj3 --spec examples/02-active-filter-ref/spec/ac-filter.sim-spec.json
node dist/cli.js validate examples/02-active-filter-ref/project/active-filter-ref.eprj3 --spec examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json
```

预期结果：退出码均为 `0`，`sheets=1, components=11, nets=8, unconnectedPins=0, errors=0, warnings=0, missingModels=0, solverCalls=0`。

### 3. 基线分析与 E96 1% 修正推荐

```powershell
node dist/cli.js analyze examples/02-active-filter-ref/project/active-filter-ref.eprj3 --spec examples/02-active-filter-ref/spec/ac-filter.sim-spec.json --propose-fixes --concurrency 4 --out out/case2-ac-baseline
node dist/cli.js analyze examples/02-active-filter-ref/project/active-filter-ref.eprj3 --spec examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json --propose-fixes --concurrency 4 --out out/case2-tran-baseline
```

预期结果：两套基线均返回退出码 `1`，分别只读推荐 E96 修正 **`R1: 14.3kΩ -> 17.4 kΩ`** 与 **`R_TOP: 9.76kΩ -> 10 kΩ`**。

### 4. 应用 E96 推荐值的闭环复验（SDK `componentValueOverrides`）

```powershell
node --input-type=module -e "import { analyzeProject } from './dist/index.js'; for (const [spec, ov] of [['examples/02-active-filter-ref/spec/ac-filter.sim-spec.json', { R1: 17400 }], ['examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json', { R_TOP: 10000 }]]) { const r = await analyzeProject('examples/02-active-filter-ref/project/active-filter-ref.eprj3', { specPath: spec, componentValueOverrides: ov, concurrency: 4 }); console.log(spec, JSON.stringify({ status: r.status, exitCode: r.exitCode, corners: r.corners?.yield, mc: r.monteCarlo?.yield, cpk: r.monteCarlo?.metrics[0]?.cpk.value, boundaries: r.boundarySearches.map(b => ({ id: b.id, status: b.status, interval: b.intervals[0] })) })); }"
```

## 实测数据对照（`eecircuit-engine@1.9.0` WASM）

### Stage 1：`ac-filter.sim-spec.json`（二阶 Sallen-Key 滤波 `.ac`）

| 指标项 | 基线（`R1 = 14.3 kΩ`） | E96 推荐修正（`R1 = 17.4 kΩ`） | 结论 |
|---|---|---|---|
| **总状态 / 退出码** | `fail` / `1` | **`pass` / `0`** | 闭环达标 |
| **标称截止频率 / 通带增益（`25 °C`）** | `1065.70 Hz` / `-0.0026 dB` | **`926.63 Hz`** / `-0.0049 dB` | 居中落入 `[750, 1130] Hz` |
| **12 全角通过率** | `6 / 12`（`50.0%`，最差 `corner-0011` `85 °C, C2=9 nF` 达 `1277.95 Hz`） | **`12 / 12`（`100%`）**（`836.15 ~ 1115.91 Hz`，默认角） | 全角域零越限 |
| **200 次 MC 良率（`seed=20261219`）** | `161 / 200`（`80.5%`，`39` 越限，`Cpk = 0.3638`） | **`200 / 200`（`100%`）**（`821.43 ~ 1036.60 Hz`，**`Cpk = 1.0308`**） | 良率 `+19.5%`，`Cpk 2.83×` |
| **临界高温边界（`-20 ~ 85 °C`）** | 收敛至 **`[73.84375, 74.5] °C`**（宽 `0.65625 °C`，`0.625% ≤ 1%`，`15` 次） | **`always-pass`**（`11` 次评估，全温区无越限） | 彻底消除 X7R 高温漂移失效 |
| **灵敏度归因（`filter-cutoff-hz`）** | **#1 `C2`**（`ρ = -0.9962`，综合 `0.9981`，回放确认 `-52.22 Hz`）、**#2 `R1`**（主控滤波电阻，OAT `727.89`）、**#3 `R2`**（OAT `337.72`）；Stage 2 全为 `0` | 滤波 RC 支路清晰锁定 | 精准识别主控电阻 `R1` |
| **端到端耗时（`concurrency=4`）** | `4.8 s`（`1016` 次 WASM，含 64 组 E96 搜索） | `2.0 s`（`244` 次 WASM） | CI 轻量可复现 |

### Stage 2：`tran-ref-load.sim-spec.json`（TL431 5.00 V 基准 `.tran` 负载阶跃）

| 指标项 | 基线（`R_TOP = 9.76 kΩ`） | E96 推荐修正（`R_TOP = 10 kΩ`） | 结论 |
|---|---|---|---|
| **总状态 / 退出码** | `fail` / `1` | **`pass` / `0`** | 闭环达标 |
| **标称输出均值 / 谷值 / 峰值（`25 °C`）** | `4.9518 / 4.9513 / 4.9521 V` | **`5.0121 / 5.0116 / 5.0125 V`** | 精准居中 `5.00 V` 窗 |
| **12 全角通过率** | `8 / 12`（`66.7%`，最差 `corner-0009` `85 °C, 0.92×, 680 Ω` 均值 `4.9282 V`） | **`12 / 12`（`100%`）**（均值 `4.9883 ~ 5.0301 V`，仅覆盖温度、供电和负载） | 全温/供压/负载零越限 |
| **200 次 MC 良率（`seed=20261219`）** | `155 / 200`（`77.5%`，`45` 越限，`Cpk = 0.2572`） | **`200 / 200`（`100%`）**（均值 `4.9753 ~ 5.0464 V`，**`Cpk = 1.0594`**） | 良率 `+22.5%`，`Cpk 4.12×` |
| **临界负载边界（`R_LOAD ∈ [200, 1000] Ω`）** | 收敛至 **`[345, 350] Ω`**（宽 `5 Ω`，`0.625% ≤ 1%`，`15` 次，TL431 真实失锁掉压拐点） | **`[345, 350] Ω`**（明确标定物理偏置最小安全负载下限） | 精准刻画最小安全负载 |
| **临界高温边界（`-20 ~ 85 °C`）** | 收敛至 **`[56.125, 56.78125] °C`**（宽 `0.65625 °C`，`0.625% ≤ 1%`，`15` 次） | **`always-pass`**（`11` 次评估，全温区无越限） | 彻底消除高温欠压越限 |
| **灵敏度归因（全 3 项指标）** | **#1 `R_TOP`**（`VOUT_REF/VREF_FB`，`ρ = +0.9071`，OAT `2.4528`，综合 `0.9535`，回放确认 `+0.1226 V`）、**#2 `R_BOT`**（综合 `0.6694`） | Top-1 稳定锁定 `R_TOP` | 精准归因至反馈分压上臂 |
| **端到端耗时（`concurrency=4`）** | `6.6 s`（`540` 次 WASM，含 23 组 E96 搜索） | `4.7 s`（`260` 次 WASM） | CI 轻量可复现 |

### 扩展角、独立抽样和实机对账

[TL431 联合容差回归](../../tests/integration/tl431-tolerance.test.ts) 给 12 个默认角叠加 R_TOP、R_BOT、R_BIAS、C_REF 的 16 种端点组合。10 kΩ 的 R_TOP 保留 ±1% 时仅 **176/192** 通过。在 −20 °C、9.72 V、2 kΩ 下，稳态均值达到 5.06805 V，超出 5.065 V 上限约 3.05 mV。只将 R_TOP 收紧到 ±0.5% 才达到 **192/192**。BOM 推荐精度由规格给出，仍需人工选料。

[多种子复测](../../tests/integration/multi-seed-capability.test.ts) 用种子 1、2、3 各抽取 200 次，两套修正均为 600/600。截止频率 Cpk 从固定种子 20261219 的 1.0308 变为独立批次的 1.0140–1.0801，合并为 1.0368。稳态均值 Cpk 从 1.0594 变为 1.0131–1.1837，合并为 1.0764。

[实机 E01](../../docs/evidence/e01-eda-local-verification.md) 用 Protel2 对账 11 个器件、8 个网络，差异为 0。原理图中 11 个标准器件都设为加入 BOM、转换到 PCB，组件使用 16 位十六进制 ID，避免编辑器丢失位号。
