# SpiceGuard 硬件实测对标与验收规范（Hardware Validation Spec）

> **真实性声明（严禁编造实测数据）**
> 本文档定义 SpiceGuard 仿真结果（`result.json`）与实验室硬件实测数据之间的**物理测量接口、仪器配置规范、标准输入模板与误差归因流程**。文档中所有 JSON / CSV 模板中的数值均明确标注为**仿真标称参考占位（非实验室实测读数）**；文档不包含任何虚构的实验室测试结果。

---

## 1. 硬件对标工作流与数据接口

SpiceGuard 通过 `spice-guard compare` 将离线仿真结果（含标称值、多工况 Corners、Monte Carlo 分布、波形包络与灵敏度归因）与物理样板实测数据对齐，自动输出误差统计、包络包含率及工程校准建议。

### 1.1 标准操作流程

1. **生成仿真基线包**：
   ```bash
   spice-guard analyze <project.eprj3> --spec <sim-spec.json> --out out/sim-baseline
   ```
   产物 `out/sim-baseline/result.json` 包含标称指标（`nominal.limits`）、最坏工况包络（`corners.metrics`）、蒙特卡洛分布（`monteCarlo.metrics`）、波形包络（`waveforms`）及器件模型与灵敏度元数据。
2. **实验室按本规范完成样板测量**：记录环境温度（`ambientTempC`）、仪器型号与不确定度（`uncertainty`）、采样稳态窗口，并整理为标准 JSON 或两列波形 CSV。
3. **执行实测与仿真对标**：
   ```bash
   # 指标 JSON 对标
   spice-guard compare out/sim-baseline/result.json --measured bench-metrics.json --out out/compare-metrics

   # 示波器 / 扫频仪波形 CSV 对标
   spice-guard compare out/sim-baseline/result.json --measured scope-capture.csv --probe "v(V_RAMP)" --out out/compare-waveform
   ```
   `--out <dir>` 将写出结构化 `compare-result.json` 与中文工程复核摘要 `compare-summary.md`。

### 1.2 标准输入格式规范

| 输入格式 | 适用场景 | 关键字段 / 注释头 |
|---|---|---|
| **Measured Metrics JSON** (`.json`) | 万用表稳态读数、示波器周期/占空比/峰峰值测量、网络分析仪 `-3 dB` 截止频率 | `schemaVersion: 1`, `instrument`, `ambientTempC`, `measuredAt`, `notes`, `measurements[]`（含 `limitId` 或 `probe`+`metric`、`value`、`unit`、`uncertainty`、`note`） |
| **Two-Column Waveform CSV** (`.csv`) | 示波器导出时域波形（`time, voltage`）、扫频仪/FRA 导出 Bode 幅频曲线（`freq_hz, gain_db`） | 支持 `# probe:`、`# analysis:`（`tran`/`ac`/`dc`）、`# xUnit:`、`# yUnit:`、`# uncertainty:`、`# instrument:`、`# ambientTempC:` 注释头，自动识别表头行并自动换算标准 SI 前缀（`ms`/`s`、`mV`/`V`、`mA`/`A`、`kHz`/`Hz`） |

### 1.3 判定等级与 CLI 退出码

设某指标仿真容差包络为 $[S_{\min}, S_{\max}]$（取自 `nominal`、`corners.metrics`、`monteCarlo.metrics` 与 `jointAnalysis` 的并集区间），叠加仪器不确定度 $u \ge 0$ 后形成有效容差带 $[S_{\min} - u,\, S_{\max} + u]$：

| 判定状态 | 含义 | CLI 退出码 |
|---|---|---|
| `match` | 实测指标落入仿真容差包络 $[S_{\min}, S_{\max}]$（或波形纯包络包含率 $\ge 95\%$） | `0` |
| `within-uncertainty` | 略超出纯仿真包络，但落在叠加仪器不确定度后的有效带 $[S_{\min}-u,\, S_{\max}+u]$ 内 | `0` |
| `drift-warning` | 超出有效容差带但处于轻微漂移告警区内，需复核元件偏压/温漂或探头负载 | `1` |
| `mismatch` | 明显超出仿真容差带与仪器不确定度，存在模型失配、焊装错误或器件规格偏差 | `1` |
| `unmatched` | `limitId` / `probe` 无法对齐、量纲不匹配或 CSV 与仿真 X 轴无重叠区间 | `1` |
| 参数或文件无效 | 命令行参数缺失、JSON/CSV 语法错误或 `result.json` 非有效 v1 结构 | `2` |

---

## 2. Case 1 硬件实测规范：Type-C 锂电 555 呼吸灯

- **对应工程**：`examples/01-555-breathing/project/typec-555-breathing-led.eprj3`
- **对应规格**：`examples/01-555-breathing/spec/sim-spec.json`
- **核心器件**：`U2` TLC555CD、`R6`（基准板 `47 kΩ ±1%` 0603，修正板 `62 kΩ ±1%` 0603）、`C5` `47 µF ±20%` X5R MLCC（`CL21A476MQYNNNE`）、`C4` `10 nF ±10%`、`Q1`/`Q2` S8050、`LED3` `NCD0805R1`、`R10` `22 Ω` 采样/限流电阻、`SW1` `MSK12C02`。

### 2.1 上电配置与边界条件

1. **断开 Type-C 口（`J1` 悬空）**：确保 `U1`（TP4056）处于空载待机状态，与仿真中 `U1: open` 条件一致。
2. **电池接口供电（`J2`）**：接入可调直流稳压电源至 `J2`（Pin 1 = `VBAT`，Pin 2 = `GND`），限流设为 `100 mA`：
   - 标称工况：`VBAT = 3.70 V`（$25\,^\circ\text{C}$ 室温静置 ≥ 5 min）；
   - 欠压/满电边界核验：`3.404 V`（`0.92×`）与 `4.200 V`（`1.135×`）。
3. **电源开关状态**：将 `SW1`（MSK12C02）拨至 ON（Pin 1–2 导通，连通 `VBAT` → `VDD_SW`）。

### 2.2 测点定义与仪器量程设置

| 仿真探针 / Limit ID | PCB 物理测点 | 推荐仪器与量程 | 探头与耦合设置 | 关键注意事项 |
|---|---|---|---|---|
| `v(VBAT)` / `v(VDD_SW)` | `J2` Pin 1 / `SW1` Pin 1 | 4½ 位以上 DMM，10 V DC 档 | 红黑表笔开尔文或短线直测 | 核对 `SW1` 导通压降应 $< 20\text{ mV}$ |
| `v(OUT_555)` (`breathing-period`, `breathing-duty`) | `U2` Pin 3 或 `R6` Pin 1 | 示波器 CH1，`1 V/div`，时基 `1 s/div`（或 `2 s/div`） | **10× 无源探头**，DC 耦合，20 MHz 带宽限制 | 上升沿触发 `~1.85 V`；单屏采集 $\ge 15\text{ s}$ |
| `v(V_RAMP)` (`ramp-peak-to-peak`) | `U2` Pin 2/6 或 `C5` Pin 2 | 示波器 CH2，`500 mV/div`，DC 偏置 ~1.8 V | **必须使用 10× 探头**（$\ge 10\text{ M}\Omega$ / $\le 15\text{ pF}$） | 严禁 1× 探头（1 MΩ 并联会影响 `R6=47k/62k` RC 充放电斜率） |
| `i(LED3)` (`led3-peak`, `led3-modulation`) | `R10`（`22 Ω`）两端 `VDD_SW` 与 `LED3_A` | 示波器差分探头，或 CH3(`VDD_SW`) - CH4(`LED3_A`) MATH 通道 | 10× 探头同型号配对，DC 耦合，20 MHz 限带 | 焊接前/断电先用四线制测准 `R10` 实测阻值 $R_{10,\text{meas}}$，按 $i(\text{LED3}) = \frac{V_{\text{VDD\_SW}} - V_{\text{LED3\_A}}}{R_{10,\text{meas}}}$ 换算 |

### 2.3 稳态采样判据（与 `sim-spec.json` 对齐）

- **跳过上电首周期**：TLC555 上电瞬间 `C5` 从 `0 V` 充电至 $\frac{2}{3} V_{DD}$，首个周期天然长于稳态周期（$\frac{1}{3} V_{DD} \leftrightarrow \frac{2}{3} V_{DD}$）。测量必须在**上电稳定 $\ge 4.0\text{ s}$** 之后开始，严格对应 `sim-spec.json` 的 `windowStartS: 4.0`、`windowEndS: 20.0`。
- **多周期平均**：连续截取 `3 ~ 5` 个完整稳态周期计算 `period`、`duty-cycle`、`V_RAMP` 峰峰值与 `i(LED3)` 峰值/调制幅值；记录仪器标称不确定度（示例：周期 `±0.02 s`，占空比 `±0.005`，电压峰峰值 `±0.03 V`，分流电流 `±0.0005 A`）。

### 2.4 Case 1 标准 JSON / CSV 模板

> 以下模板中的数值仅为 `examples/01-555-breathing/reference/expected-metrics.json` 中的**仿真标称参考占位**（基准板 `R6=47 kΩ`；若测修正板 `R6=62 kΩ`，标称周期期望约为 `4.06 s`），实测时请全部替换为实验室真实读数，并移除 `"syntheticFixture": true`。

```json
{
  "schemaVersion": 1,
  "syntheticFixture": true,
  "instrument": "<填写示波器与万用表型号，如 Rigol MSO5074 + Fluke 87V>",
  "ambientTempC": 25.0,
  "measuredAt": "<YYYY-MM-DDTHH:MM:SS+08:00>",
  "notes": "模板占位文件（非实测数据）— Case 1 基准板 R6=47kΩ, VBAT=3.70V, 稳态窗口 t>=4s",
  "measurements": [
    {
      "limitId": "breathing-period",
      "probe": "v(OUT_555)",
      "metric": "period",
      "value": 3.075,
      "unit": "s",
      "uncertainty": 0.02,
      "note": "占位参考：基准仿真标称 3.075 s（修正板 R6=62kΩ 标称 4.060 s），请替换为 3~5 周期实测均值"
    },
    {
      "limitId": "breathing-duty",
      "probe": "v(OUT_555)",
      "metric": "duty-cycle",
      "value": 0.515,
      "unit": "ratio",
      "uncertainty": 0.005,
      "note": "占位参考：仿真标称 0.5154"
    },
    {
      "limitId": "ramp-peak-to-peak",
      "probe": "v(V_RAMP)",
      "metric": "peak-to-peak",
      "value": 1.23,
      "unit": "V",
      "uncertainty": 0.03,
      "note": "占位参考：仿真标称 1.230 V"
    },
    {
      "limitId": "led3-peak",
      "probe": "i(LED3)",
      "metric": "max",
      "value": 0.012,
      "unit": "A",
      "uncertainty": 0.0005,
      "note": "占位参考：通过 R10=22Ω 分流压差折算，规格下限 >= 0.005 A"
    },
    {
      "limitId": "led3-modulation",
      "probe": "i(LED3)",
      "metric": "peak-to-peak",
      "value": 0.011,
      "unit": "A",
      "uncertainty": 0.0005,
      "note": "占位参考：LED3 呼吸电流峰峰值，规格下限 >= 0.005 A"
    }
  ]
}
```

**两列波形 CSV 模板（`v(V_RAMP)` 时域捕获示例格式）**：

```csv
# syntheticFixture: true
# probe: v(V_RAMP)
# analysis: tran
# xUnit: s
# yUnit: V
# uncertainty: 0.03
# instrument: <示波器型号，10x 探头，DC 耦合，20 MHz 限带>
# ambientTempC: 25
# notes: 模板格式示例（非实测波形）— 导出时请与稳态触发相位对齐
time_s,v(V_RAMP)
4.000,1.240
4.500,1.610
5.000,1.980
5.500,2.350
```

### 2.5 Case 1 误差归因排查清单

1. **呼吸周期明显偏短（如比仿真标称低 15%~35%）**：优先排查 **`C5`（47 µF X5R 0805 `CL21A476MQYNNNE`）的直流偏压降容效应**。该电容在 `1.2 V ~ 2.5 V` 偏置电压下有效容值常显著低于 0 V LCR 标称值，叠加 ±20% 出厂容差与 85 °C 高温负漂会导致 `breathing-period` 跌破 `2.7 s` 下限。
2. **周期与占空比同步偏移**：核查 `U2`（TLC555CD）`CONT_555`（Pin 5）实测电压是否准确等于 $\frac{2}{3} V_{DD}$、芯片输出高低电平压降，以及 `C4`（10 nF）是否存在漏电。
3. **`V_RAMP` 峰峰值偏低或斜率畸变**：检查是否误用了 1× 示波器探头（1 MΩ 对 `R6=47 kΩ/62 kΩ` 分压加载），或 `Q1`（S8050）基极偏置电流偏大（低 $h_{FE}$ 批次）。
4. **`i(LED3)` 峰值/调制幅值偏差**：复核 `LED3`（NCD0805R1）实测正向压降 $V_f$（不同批次常有 ±0.15~0.25 V 差异）、`Q1`/`Q2`（S8050）两级 $V_{BE}$ 温漂、`R9`（100 Ω）与 `R10`（22 Ω）实际焊装阻值。

---

## 3. Case 2 硬件实测规范：Sallen-Key 有源滤波器 + TL431 基准源

- **对应工程**：`examples/02-active-filter-ref/project/active-filter-ref.eprj3`
- **对应规格**：
  - Stage 1（AC 滤波）：`examples/02-active-filter-ref/spec/ac-filter.sim-spec.json`
  - Stage 2（TL431 基准与阶跃负载）：`examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json`
- **核心器件**：
  - Stage 1：`U1` LM358、`R1`（基准板 `14.3 kΩ ±1%`，修正板 `17.4 kΩ ±1%`）、`R2` `6.81 kΩ ±1%`、`C1` `22 nF ±10%` X7R、`C2` `10 nF ±10%` X7R；
  - Stage 2：`U2` TL431I、`R_BIAS` `220 Ω ±1%` 0805、`R_TOP`（基准板 `9.76 kΩ ±1%`，修正板 `10.0 kΩ ±0.5%`）、`R_BOT` `10.0 kΩ ±0.5%`、`R_LOAD` `1 kΩ ±1%`、`C_REF` `100 nF ±10%` X7R。

### 3.1 供电与公共基准

- 直流稳压电源接 `VCC = 9.00 V`、`GND` 共地，限流 `50 mA`。
- 边界工况核验：Stage 1 覆盖 `VCC ±10%`（`8.10 V ~ 9.90 V`）；Stage 2 覆盖 `VCC ±8%`（`8.28 V ~ 9.72 V`）。

### 3.2 Stage 1：二阶 Sallen-Key 低通滤波器 AC Bode 扫频规范

1. **测点连接**：
   - 激励注入：`VIN_FLT`（对 `GND`）；
   - 响应观测：`VOUT_FLT`（`U1` 输出端），必要时用 10× 探头辅助诊断 `FLT_MID` 与 `FLT_INP`（注意 `FLT_INP` 为高阻节点，仅作排查，正式 Bode 扫频时不要挂探头在 `FLT_INP` 上以免引入寄生电容拉低 $f_c$）。
2. **激励幅值与直流偏置（防 LM358 压摆率失真）**：
   - **直流偏置**：`DC Offset = 4.50 V`（$V_{CC}/2$，确保 LM358 输入/输出处于线性安全工作区，远离 `0 V` 与 `VCC - 1.5 V` 饱和区）。
   - **AC 激励幅值**：严格控制在 **`100 mVpp ~ 500 mVpp`**（推荐 `200 mVpp`，约 `70.7 mVrms`）。
   - **严禁直接施加 `1 Vpk` 或更大高频正弦**：LM358 典型压摆率仅 `0.3 ~ 0.5 V/µs`，在 `50 ~ 100 kHz` 大幅值输入下会出现三角波失真与虚假滚降，导致高频段幅频曲线偏离线性小信号 AC 仿真模型。
3. **扫频设置**：
   - 扫频范围：`10 Hz ~ 100 kHz`（对数扫频，每十倍频 $\ge 20$ 点，建议 `40` 点/十倍频）；
   - 关键定点：精确记录 `50 Hz` 通带增益（`filter-passband-gain`，规格 `0 dB ± 0.5 dB`）与相对通带下降 `3.01 dB` 处的 `-3 dB` 截止频率（`filter-cutoff-hz`，规格 `750 ~ 1130 Hz`；基准板仿真标称 `1065.7 Hz`，修正板 `R1=17.4 kΩ` 标称 `926.6 Hz`）；
   - 增益计算：$G(\text{dB}) = 20 \log_{10}\!\left(\frac{V_{\text{out,rms}}(f)}{V_{\text{in,rms}}(f)}\right)$，同步记录通道相位差（若仪器支持 FRA/Bode）。

### 3.3 Stage 2：TL431 5.00 V 基准源稳态与 `0 -> 4 mA` 负载阶跃规范

1. **稳态精度测试（静态 `R_LOAD = 1 kΩ`）**：
   - 使用 4½ 位及以上数字万用表（10 V DC 档，不确定度约 `±0.002 V`）测量 `VOUT_REF` 与 `VREF_FB`（理论约 `2.495 V`）；
   - 规格窗口：`vref-steady-avg` 为 `4.940 V ~ 5.065 V`（基准板 `R_TOP=9.76 kΩ` 标称 `4.9518 V`，修正板 `R_TOP=10.0 kΩ` 标称 `5.0121 V`）。
2. **`0 -> 4 mA` 脉冲阶跃负载测试（对应 `I_LOAD_STEP`）**：
   - 使用电子负载动态脉冲模式，或搭建低侧 NMOS + `1.25 kΩ` 电阻开关网络，在 `VOUT_REF` 对 `GND` 之间注入 `0 mA -> 4.0 mA` 脉冲电流（脉宽 `1.0 ms`、周期 `4.0 ms`、上升/下降沿 `~20 µs`）；
   - **示波器双模式观测**：
     - 绝对包络测量：DC 耦合 + 垂直偏置（Offset = `5.00 V`、`20 mV/div`、20 MHz 带宽限制、高分辨率/平均采集），在 `0.2 ms ~ 2.8 ms` 窗口内读取 `vref-loadstep-min`、`vref-loadstep-max` 与 `vref-steady-avg`（规格 `4.930 V ~ 5.070 V`）；
     - 瞬态跌落/过冲细节：AC 耦合 `10 mV/div`，使用接地弹簧缩短探头地线环路，消除开关边沿共模尖峰。
3. **可选临界负载边界验证（`R_LOAD` 最小失调阻值）**：
   - 仿真预测基准板失调临界负载区间位于 `[345, 350] Ω`。可在静态模式下用十进制电阻箱从 `1000 Ω` 逐步下调至 `350 Ω` 观测 `VOUT_REF` 跌出 `4.930 V` 的拐点（核对 `R_BIAS=220 Ω` 0805 功耗 $(9-5)^2 / 220 \approx 73\text{ mW}$，低于 `125 mW` 额定值）。

### 3.4 Case 2 标准 JSON / CSV 模板

> 以下模板中的数值仅为 `examples/02-active-filter-ref/reference/expected-metrics.json` 中的**仿真标称参考占位**（非实验室实测读数），实测时请替换为真实测量结果并移除 `"syntheticFixture": true`。

**Stage 1（`ac-filter`）Measured Metrics JSON 模板**：

```json
{
  "schemaVersion": 1,
  "syntheticFixture": true,
  "instrument": "<填写 FRA/示波器 Bode 模块型号，激励 200 mVpp + 4.5 V DC offset>",
  "ambientTempC": 25.0,
  "measuredAt": "<YYYY-MM-DDTHH:MM:SS+08:00>",
  "notes": "模板占位文件（非实测数据）— Case 2 Stage 1 基准板 R1=14.3kΩ, VCC=9.00V",
  "measurements": [
    {
      "limitId": "filter-cutoff-hz",
      "probe": "v(VOUT_FLT)",
      "metric": "cutoff-hz",
      "value": 1065.7,
      "unit": "Hz",
      "uncertainty": 10.0,
      "note": "占位参考：基准仿真标称 1065.7 Hz（修正板 R1=17.4kΩ 标称 926.6 Hz）"
    },
    {
      "limitId": "filter-passband-gain",
      "probe": "v(VOUT_FLT)",
      "metric": "gain-db",
      "value": -0.003,
      "unit": "dB",
      "uncertainty": 0.05,
      "note": "占位参考：50 Hz 通带增益标称 -0.0026 dB"
    }
  ]
}
```

**Stage 1（`ac-filter`）Bode 幅频曲线 CSV 模板**：

```csv
# syntheticFixture: true
# probe: v(VOUT_FLT)
# analysis: ac
# xUnit: Hz
# yUnit: dB
# uncertainty: 0.15
# instrument: <扫频仪 / 示波器 FRA，激励 200 mVpp，DC 偏置 4.5 V>
# ambientTempC: 25
# notes: 模板格式示例（非实测数据）— 建议对数分布 20~40 点/十倍频
freq_hz,gain_db
50,0.00
200,-0.02
500,-0.22
1000,-2.52
1066,-3.01
2000,-11.50
10000,-39.00
```

**Stage 2（`tran-ref-load`）Measured Metrics JSON 模板**：

```json
{
  "schemaVersion": 1,
  "syntheticFixture": true,
  "instrument": "<填写 4.5 位 DMM + 示波器高分辨模式型号，阶跃 0->4 mA>",
  "ambientTempC": 25.0,
  "measuredAt": "<YYYY-MM-DDTHH:MM:SS+08:00>",
  "notes": "模板占位文件（非实测数据）— Case 2 Stage 2 基准板 R_TOP=9.76kΩ, VCC=9.00V",
  "measurements": [
    {
      "limitId": "vref-steady-avg",
      "probe": "v(VOUT_REF)",
      "metric": "avg",
      "value": 4.952,
      "unit": "V",
      "uncertainty": 0.003,
      "note": "占位参考：基准仿真标称 4.9518 V（修正板 R_TOP=10kΩ 标称 5.0121 V）"
    },
    {
      "limitId": "vref-loadstep-min",
      "probe": "v(VOUT_REF)",
      "metric": "min",
      "value": 4.951,
      "unit": "V",
      "uncertainty": 0.005,
      "note": "占位参考：0->4 mA 阶跃下冲最低点"
    },
    {
      "limitId": "vref-loadstep-max",
      "probe": "v(VOUT_REF)",
      "metric": "max",
      "value": 4.952,
      "unit": "V",
      "uncertainty": 0.005,
      "note": "占位参考：阶跃释放过冲最高点"
    }
  ]
}
```

**Stage 2（`tran-ref-load`）阶跃响应 CSV 模板**：

```csv
# syntheticFixture: true
# probe: v(VOUT_REF)
# analysis: tran
# xUnit: s
# yUnit: V
# uncertainty: 0.005
# instrument: <示波器 DC 偏置 5.0V，20 mV/div，20 MHz 限带，接地弹簧>
# ambientTempC: 25
# notes: 模板格式示例（非实测波形）— 触发对齐 0->4 mA 负载阶跃沿 (t=0.8ms)
time_s,v(VOUT_REF)
0.0002,4.9518
0.0008,4.9514
0.0012,4.9513
0.0020,4.9520
0.0028,4.9518
```

### 3.5 Case 2 误差归因排查清单

| 偏差现象 | 优先排查项（按物理权重排序） | 校准 / 验证动作 |
|---|---|---|
| Stage 1 `filter-cutoff-hz` 系统性偏高 | `C1`（22 nF X7R）、`C2`（10 nF X7R）在 `4.5 V` 直流偏置下有效降容 + ±10% 出厂容差 | 在 `4.5 V` DC 偏置下用 LCR 实测 `C1`/`C2` 有效容值；若需收紧温漂与偏压误差，参考 Pareto 方案升级为 C0G/NP0 |
| Stage 1 高频段（`> 10 kHz`）滚降比仿真更陡或失真 | AC 激励幅值过大触发 LM358 压摆率限制，或 LM358 实际 GBW 与宏模型存在差异 | 将输入幅值降至 `100 ~ 200 mVpp`，同步示波器确认 `VOUT_FLT` 为无削顶正弦波 |
| Stage 1 通带增益（50 Hz）偏离 `0 dB` 超过 `±0.1 dB` | `VIN_FLT` 与 `VOUT_FLT` 双通道探头衰减系数/校准未对齐，或信号源输出阻抗压降 | 短接两支探头到同一信号源校验通道平坦度，确保 `VIN_FLT` 测点紧贴 `R1` 输入端 |
| Stage 2 `vref-steady-avg` 整体偏高/偏低 `10 ~ 50 mV` | `U2`（TL431）$V_{\text{ref}}$ 初始分档精度（A 档 ±1% / B 档 ±0.5% / 普通档 ±2%）、$I_{\text{ref}} \approx 2\,\mu\text{A}$ 导致的 $I_{\text{ref}} \cdot R_{\text{TOP}} \approx 20\text{ mV}$ 抬升，以及 `R_TOP`/`R_BOT` 实测阻值比 | 用 DMM 直接测量 `VREF_FB` 确认器件真实 $V_{\text{ref}}$，并复测 `R_TOP` 与 `R_BOT` 实测阻值代入 $V_{\text{out}} = V_{\text{ref}}(1 + R_{\text{TOP}}/R_{\text{BOT}}) + I_{\text{ref}} R_{\text{TOP}}$ |
| Stage 2 阶跃瞬态尖峰显著大于仿真 | 电子负载连线电感过大、探头长鳄鱼夹地线引入振铃，或 `C_REF`（100 nF X7R）ESR/焊接位置远离 `U2` 引脚 | 改用本地 NMOS + `1.25 kΩ` 贴片负载就近切换，探头改用短接地弹簧直接贴靠 `C_REF` 两端测量 |

---

## 4. 实验室记录与复现归档建议

每次完成实测对标后，建议将以下文件成套归档到独立实验记录目录（不污染源码仓库）：

1. 仿真基线目录：`result.json`、`spec.json`、`manifest.json`；
2. 原始仪器采集文件：实测 JSON / CSV（含完整 `instrument`、`ambientTempC`、`measuredAt`、`uncertainty` 元数据）及示波器原始截屏；
3. 对标报告产物：`spice-guard compare ... --out <dir>` 生成的 `compare-result.json` 与 `compare-summary.md`。
