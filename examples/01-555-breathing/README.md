# Case 1：555 呼吸灯真实工程极限边界与良率修复

本目录对应[开发规划](../../docs/project-plan.md)第 4.2 节 **Case 1**，封装一份自包含的嘉立创 EDA 专业版真实 `.eprj3` 工程（Type-C 锂电池供电 CMOS `TLC555CD` 呼吸灯电路），用于端到端验证 SpiceGuard 的瞬态求解、`-20 °C ~ 85 °C` 温漂与器件容差蒙特卡洛（200 样本）、临界温度二分搜寻、OAT/Spearman 灵敏度根因归因，以及 E24 标准阻值推荐与复验闭环。

## 目录结构

```text
examples/01-555-breathing/
├── project/
│   ├── typec-555-breathing-led.eprj3      # 自包含工程清单（保留原始原理图结构）
│   └── sch/Schematic1/
│       ├── Schematic1.ecfg                # 原理图规则与配置
│       └── P1.esch2                       # 原始 1 页原理图源码（format validate 0 Error）
├── spec/
│   └── sim-spec.json                      # 电池供电、温漂、18 角、200 次 MC、热边界与 E24 修正规格
├── reference/
│   └── expected-metrics.json              # 实测基线与修正后全指标对照参考
└── README.md
```

## 工程拓扑与仿真规格说明

- **核心电路（25 器件 / 19 网络，全部由真实 `.esch2` 解析）**：
  - `U2`（`TLC555CD`，`SG_NE555` 宏模型）：50% 占空比 CMOS 555 自激振荡结构，`OUT_555` 经定时电阻 `R6`（标称 `47 kΩ ±1%`，`±100 ppm/°C`）对定时电容 `C5`（`47 µF ±20%`，三星 `CL21A476MQYNNNE` **X5R** MLCC）充放电，`DISCH`（Pin 7）显式 NC，`CONT`（Pin 5）经 `C4`（`10 nF` X7R）去耦。
  - `Q1`/`Q2`（`S8050` NPN 射极跟随缓冲 + 恒流驱动，`R7=10 kΩ`、`R8=4.7 kΩ`、`R9=100 Ω`、`R10=22 Ω`）驱动呼吸灯 `LED3`（`NCD0805R1`），在 `V_RAMP`（`1/3 ~ 2/3 VDD_SW`）三角波下产生平滑呼吸电流。
  - **工况替代（`spec/sim-spec.json`）**：
    - `U1`（`TP4056-42-ESOP8`）：设为 `open`（锂电池放电工作模式，USB-C 充电芯片断开不工作）；
    - `SW1`（4 脚拨动开关 `MSK12C02`）：通过 `pinMap: {"1":"1", "2":"2"}` 闭合 1–2 脚（`VBAT -> VDD_SW`，避免短接 4 脚屏蔽地）；
    - `V_BAT`：`3.7 V` 单节锂电池电源，覆盖 `supplyScale = [0.92, 1.0, 1.135]`（`3.404 V ~ 4.200 V`）；
    - `uic: true`、`.tran 0.01 20 uic`：从 `0 V` 真实起振并避开已断电 USB-C 支路孤立直流岛，在 `[4.0 s, 20.0 s]` 稳态窗口内稳定测量周期、占空比与 `V_RAMP` 峰峰值。
- **验收指标（`limits`）**：
  - `breathing-period`：`v(OUT_555)` 稳态周期 `2.70 s ~ 5.50 s`（贴近自然缓呼吸节律）；
  - `breathing-duty`：`v(OUT_555)` 占空比 `0.45 ~ 0.55`；
  - `ramp-peak-to-peak`：`v(V_RAMP)` 峰峰值 `1.00 V ~ 1.60 V`。
  - `led3-peak` 与 `led3-modulation` 直接测量 4–20 s 的 `i(LED3)`，峰值和峰峰值分别至少 5 mA。把 `R10` 覆盖为 1 GΩ 时，峰值仅约 2.46 nA，两项均越限，分析退出码为 1。

## 复现命令

先在仓库根目录完成构建（`npm run build`），或使用 `npx tsx src/cli.ts` 直接运行源码。

### 1. 校验 `.esch2` 文件格式（`lceda-pro`）

```powershell
& 'lceda-pro' format validate --file 'examples/01-555-breathing/project/sch/Schematic1/P1.esch2' | Out-String
```

实测结果（`JLCEDA Pro 4.1.128.eafc08c8`）：`ok: true`、`value.ok: true`、`value.summary.error = 0`（`warning: 1` 为缺省画布提示 `COMPANION_MISSING`，`info: 1`，`records: 3197`）。

### 2. 离线预检与网表编译校验（零求解器调用）

```powershell
node dist/cli.js validate examples/01-555-breathing/project/typec-555-breathing-led.eprj3 --spec examples/01-555-breathing/spec/sim-spec.json
```

预期结果：退出码 `0`，`sheets=1, components=25, nets=19, errors=0, warnings=0, missingModels=0, solverCalls=0`。

### 3. 基线分析（18 全角 + 200 次 MC + 临界温度二分 + 灵敏度归因 + E24 修正推荐）

```powershell
node dist/cli.js analyze examples/01-555-breathing/project/typec-555-breathing-led.eprj3 --spec examples/01-555-breathing/spec/sim-spec.json --propose-fixes --concurrency 4 --out out/case1-baseline
```

预期结果：退出码 `1`（基线 `R6 = 47 kΩ` 在低温/高温及低容差角越限），自动推荐 E24 修正 `R6: 47kΩ -> 62 kΩ`（只读预览，原工程零修改）。

### 4. 应用推荐值 `R6 = 62 kΩ` 的闭环复验（SDK `componentValueOverrides`）

```powershell
node --input-type=module -e "import { analyzeProject } from './dist/index.js'; const r = await analyzeProject('examples/01-555-breathing/project/typec-555-breathing-led.eprj3', { specPath: 'examples/01-555-breathing/spec/sim-spec.json', componentValueOverrides: { R6: 62000 }, concurrency: 4 }); console.log(JSON.stringify({ status: r.status, exitCode: r.exitCode, corners: r.corners?.yield, mc: r.monteCarlo?.yield, cpk: r.monteCarlo?.metrics[0]?.cpk.value, boundary: r.boundarySearches[0]?.status }, null, 2));"
```

## 实测数据对照（`eecircuit-engine@1.9.0` WASM）

| 指标项 | 基线方案（`R6 = 47 kΩ`） | E24 推荐修正（`R6 = 62 kΩ`） | 结论 |
|---|---|---|---|
| **总状态 / 退出码** | `fail` / `1` | **`pass` / `0`** | 闭环修复达标 |
| **标称周期（`25 °C, 3.7 V`）** | `3.075 s`（占空比 `51.54%`，`V_RAMP` `1.230 V`） | **`4.060 s`**（占空比 `51.97%`，`V_RAMP` `1.231 V`） | 居中落入目标窗 |
| **18 极限全角通过率** | `9 / 18`（`50.0%`，最差 `corner-0013`：`85 °C, 3.40 V, C5=37.6 µF` 周期仅 `2.090 s`，越限 `-0.610 s`） | **`18 / 18`（`100%`）**（周期 `2.760 s ~ 4.885 s`，仅计温度、供电和 C5 极值） | 全角域零越限 |
| **200 次蒙特卡洛良率（`seed=20261219`）** | `170 / 200`（`85.0%`，`30` 越限，`0` 未知） | **`200 / 200`（`100%`，`0` 越限，`0` 未知）** | 良率提升 `+15.0%` |
| **MC 周期分布（`min / P05 / P50 / P95 / max`）** | `2.450 / 2.540 / 3.090 / 3.650 / 3.730 s` | **`3.230 / 3.365 / 4.080 / 4.810 / 4.920 s`** | 全样本远高于 `2.70 s` |
| **过程能力指标 `Cpk`（周期）** | `0.3823` | **`1.0169`** | `Cpk` 提升 `2.66×` |
| **临界高温边界搜寻（`-20 °C ~ 85 °C`）** | 收敛至 **`[77.78125, 78.4375] °C`**（宽度 `0.65625 °C`，相对宽度 `0.625% ≤ 1%`，`15` 次评估） | **`always-pass`**（全温区无失效拐点，`11` 次评估） | 彻底消除高温越限 |
| **灵敏度根因排序（`breathing-period`）** | **#1 `C5`**（`GND/V_RAMP`，`ρ = +0.9978`，综合分 `0.9949`，回放确认 `+0.165 s`）、**#2 `R6`**（`OUT_555/V_RAMP`，OAT `3.125`，综合分 `0.5652`） | 定时 RC 支路稳定主导 | 精准定位定时 RC 支路 |
| **端到端耗时（`concurrency=4`）** | `10.5 s`（`483` 次 WASM 求解，含 12 组 E24 搜索） | `5.8 s`（`263` 次 WASM 求解） | CI 轻量可复现 |

### 扩展角与独立抽样

[候选回归](../../tests/integration/fix-extrema.test.ts) 在 3 个温度、3 档供电与 R6/C5/C4/R7/R8 各两个端点上搜索。R6 选中 62 kΩ 后，±1% 端点变为 61.38 和 62.62 kΩ，**288/288** 通过。[实机写回复验](../../docs/evidence/e01-eda-local-verification.md) 只修改副本，采购时需核对原绑定料号 C25819。

固定种子 20261219 的 200 次周期 Cpk 为 1.0169。[独立复测](../../tests/integration/multi-seed-capability.test.ts) 中，种子 1、2、3 各 200 次的 Cpk 为 0.9401–1.0158，合并样本 600/600，Cpk 为 0.9724。另用种子 20261220 单次抽取 600 个样本，600/600 通过，Cpk 为 0.9700。原审查记录约 0.99，未给出种子，无法精确复现。样本全通过仍可能出现 Cpk 小于 1。
