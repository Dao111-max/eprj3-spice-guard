# Phase 4 · 陌生工程基准验证与本地 `lceda-pro` 对账证据

- **执行时间 (UTC)**：`2026-12-21T07:05:00Z`
- **环境**：Node.js `v24.21.0`（`win32/x64`），`eecircuit-engine`（ngspice WASM）
- **本地 EDA 客户端**：`lceda-pro` `4.1.128.eafc08c8`（`connected=true`, `versionMatch=true`, `mode=HALF_OFFLINE`）
- **总结果**：**4/4 工程 `parse` PASS、5/5 `.esch2` `format validate` 0 Error / 0 Warning、4/4 本地 `lceda-pro` Protel2 对账 0 差异、3/3 可仿真工程完成全链路仿真与 `--auto` FMEA 故障注入审计（含 6/6 预检护栏 0 求解拦截与真实规格盲区检出）、1/1 含未建模 MCU 工程 100% 诚实拒绝（`analyze` 与 `fault` 均 `exitCode=2`, `solverCalls=0`）**

## 1. 新增 4 类内置器件宏模型实测校准（WASM ngspice）

| 模型 ID | SPICE 子电路 | 文件 | 覆盖典型料号 | WASM 实测物理校准结论 |
|---|---|---|---|---|
| `NMOS` | `SG_NMOS_GENERIC` (`D G S`) | `assets/models/sg-nmos-generic.subckt` | `2N7002`, `AO3400`, `SI2302`, `BSS138` | `Vgs=0.5 V` 关断 `Vd=5.000 V`；`Vgs=5 V` 导通 `Vd=3.81 mV`（`Rds(on)≈76 mΩ`）；体二极管 `S→D` 压降 `0.687 V` |
| `PMOS` | `SG_PMOS_GENERIC` (`D G S`) | `assets/models/sg-pmos-generic.subckt` | `AO3401`, `SI2301`, `BSS84` | `Vsg=0 V` 关断 `Vd=5 µV`；`Vsg=5 V` 高边导通 `Vd=4.995 V`（`Rds(on)≈103 mΩ`） |
| `ZENER` | `SG_ZENER_5V1` (`A K`) | `assets/models/sg-zener-5v1.subckt` | `BZT52C5V1`, `1N4733`, `ZENER_5V1`, `MMSZ5231`, `BZX84C5V1` | 正向导通 `Vf=0.721 V`；反向稳压 `-20°C=5.033 V` / `25°C=5.102 V` / `85°C=5.191 V`（`25→85°C` 实测正温漂 `+89.3 mV`） |
| `LDO_3PIN` | `SG_LDO_3V3` (`IN GND OUT`) | `assets/models/sg-ldo-3v3.subckt` | `AMS1117-3.3`, `XC6206P332`, `ME6211C33`, `LDO_3V3` | `Vin=5 V` 稳压 `3.297 V`（`85°C` `3.281 V`，`Iq≈4 mA`，`Iin=37.3 mA` KCL 守恒）；`Vin=3.6 V` 真实压差跌落至 `2.594 V`；非 3.3 V 变体（如 `AMS1117-5.0`）保持未建模防误配 |

## 2. 陌生工程全链路验证总表

| 陌生工程 | 解析（页/器件/网） | `format validate` | 本地 `lceda-pro` Protel2 对账 | 模型覆盖率 | 仿真/分析结论 | FMEA 故障覆盖率（`spice-guard fault --auto`） |
|---|---|---|---|---|---|---|
| **1. `01-multisheet-ldo-opamp`**（跨页 LDO + 镜像运放） | PASS (`2 / 11 / 6`, 0 悬空) | **PASS**（`P1`/`P2` 均 `0 err, 0 warn`） | **PASS**（`11/6`, `0` 差异, 含旋转+镜像器件） | `11/11` (100%) | **PASS** (`exitCode=0`, `80` 次求解)：`VDD_3V3=3.297 V`, `VOUT_AMP=2.198 V`, 角点 `6/6`, MC `40/40`, 边界搜索精确定位 LDO 掉压阈值 `supplyScale ∈ [0.8406, 0.8438]`（`Vin ≈ 4.21 V`） | **`62.5%`**（`5` 检出 / `3` 逃逸 / `2` 预检拦截 / `0` 求解错误，共 `10` 项，`9` 次求解，`exitCode=1`）：检出 `R_F`/`R_G` 开短路、2× 漂移与 `V_IN_5V` 欠压；如实暴露 `R_PWR_LOAD` 重载、`V_IN_5V` 过压与 `R_OUT_LOAD` 开路 3 项规格盲区 |
| **2. `02-mosfet-zener-mixed-gnd`**（NMOS + 稳压管 + 分离地） | PASS (`1 / 9 / 7`, 0 悬空) | **PASS**（`0 err, 0 warn`） | **PASS**（`9/7`, `0` 差异, `AGND`/`DGND` 保持物理独立，地别名=`无`） | `9/9` (100%) | **PASS** (`exitCode=0`, `63` 次求解)：NMOS 关断 `12.000 V` / 导通 `9.16 mV`；Zener 稳压 `5.093 V`；0 Ω 星形跨接 `AGND` 压降 `6.9 µV`；角点 `6/6`, MC `40/40` | **`50.0%`**（`5` 检出 / `5` 逃逸 / `2` 预检拦截 / `0` 求解错误，共 `12` 项，`11` 次求解，`exitCode=1`）：检出 `R_ZLIM`/`R_GATE` 开路、`C_CLAMP` 短路与 `V_BUS` 欠/过压；如实暴露缺电流/纹波/开关斜率探针导致的 5 项盲区 |
| **3. `03-dual-opamp-8pin`**（8 脚 LM358 滤波+缓冲） | PASS (`1 / 9 / 8`, 0 悬空) | **PASS**（`0 err, 0 warn`） | **PASS**（`9/8`, `0` 差异） | `9/9` (100%) | **真实失效检出 + Pareto 修复** (`exitCode=1`, `556` 次求解)：标称 `fc=1066.2 Hz` / `+6.01 dB` 通过；角点 `6/12`、MC `32/40` 检出高温 X7R 漂移；联合最坏工况收敛于 `1292.3 Hz`（安全半径 `α=0.293`）；Pareto 寻得 `9` 个可行解，推荐零成本 E24 方案 `R1: 14.3kΩ → 18 kΩ`（全角点通过，最坏余量 `+0.496`, `ΔBOM=$0`） | **`60.0%`**（`6` 检出 / `4` 逃逸 / `2` 预检拦截 / `0` 求解错误，共 `12` 项，`11` 次求解，`exitCode=1`）：**6/6** 信号滤波与缓冲反馈开/短路（`R1`/`R2`/`C2`/`R_FB1`/`R_FB2`）全部检出；如实暴露纯 `.ac` 小信号规格无法覆盖 `V_CC` 欠/过压与 `R_OUT` 重载等 4 项盲区 |
| **4. `04-unmodeled-mcu-reject`**（LDO + 未建模 STM32） | PASS (`1 / 12 / 9`, 0 悬空) | **PASS**（`0 err, 0 warn`） | **PASS**（`12/9`, `0` 差异） | `11/12` (`U2` 未建模) | **100% 诚实拒绝** (`exitCode=2`, `solverCalls=0`)：准确报 `UNMODELED_COMPONENT`（`ref=U2`, `STM32F103C8T6`），输出完整 8 脚实连网络与可填写 `.subckt STM32F103C8T6` 模板 | **预检拒绝**（`status=invalid`, `exitCode=2`, `solverCalls=0`, `0` 故障执行，`UNMODELED_COMPONENT`；全程只读） |

## 3. 人工 `SimSpec` 介入与诚实边界记录

- **人工介入范围**：4 个陌生工程均需由工程师（或 LLM 意图辅助）在 `spec/sim-spec.json` 中显式声明外部激励源（`V_IN_5V` / `V_BUS` / `V_CTRL` / `V_CC` / `V_IN`）、参考地名称（Project 2 明确指定 `"ground": "DGND"` 且不设 `AGND` 别名）与验收限值；所有器件阻容值、封装、容差、温漂（`tc1` / `X7R` / `X5R`）与跨页拓扑均从 `.eprj3`/`.esch2` 自动静态解析。
- **EDA 对账局限性说明**：标准非仿真模式 PCB 原理图在 `lceda-pro` 中不会导出 Ngspice 仿真网表（`ngspiceExported=false`），本次实机对账以 Protel2 普通网表双向精确引脚等价类比对为准（4/4 工程 0 差异）。所有 CLI 临时会话均在 `finally` 中以 `--destroy true` 关闭，未干扰用户会话。
- **FMEA 盲区审计诚实结论**：3 个可仿真陌生工程在默认最小 `SimSpec` 下跑 `spice-guard fault --auto` 均以 `status="blindspot"` (`exitCode=1`) 收尾，合计自动注入 `34` 项故障（`16` 检出 / `12` 逃逸 / `6` 预检拦截 / `0` 求解错误，全程原件只读）：所有 `6/6` 预检变异（删参考地与注入未建模 IC）均在 `0` 求解调用下精准拦截，而 `12` 项逃逸故障全部对应真实的验收规格覆盖盲区（例如纯电压限值未覆电流/功耗、纯 `.ac` 小信号未覆供电轨欠压与输出摆幅），印证了 FMEA 引擎可作为 `SimSpec` 完整性审计工具定位漏检风险，而非粉饰 100% 通过率。

## 4. 陌生工程实战暴露并修复的 2 个真实代码缺陷

1. **旋转+镜像组合变换顺序缺陷（`src/parser/topology.ts` · `transformLocalPoint`）**：
   - **发现过程**：Project 1 对 `C2`（`rotation=90, isMirror=true`）执行本地 `lceda-pro 4.1.128` Protel2 对账时，捕获 `C2` 引脚 1/2 对调差异；通过真机 `SCH_SourcePin.getGeometry` 实测非对称 3 脚器件（`rot=90/270 + isMirror=true`）证实：嘉立创 EDA 专业版采用**先逆时针旋转、后水平镜像**，而原静态解析器实现了先镜像后旋转（仅在 `0°/180°` 下巧合一致）。
   - **修复与验证**：修正 `transformLocalPoint` 为先旋转后镜像并同步更新单元测试 `U02`，复跑 4 个陌生工程 Protel2 对账全部归零差异。
2. **Pareto 介质升级候选稀疏数组空洞崩溃（`src/fixer/pareto.ts` · `generateUpgradeAndMultiChangeCandidateSpecs`）**：
   - **发现过程**：Project 3 配置 `allowedDielectricsByRef: { C1: ["X7R", "C0G"] }` 时，因 `uIdx=0`（`X7R`）与器件当前介质一致被跳过，导致 `capSpecsByTier[0]` 留空，迭代时抛出 `TypeError: tier is not iterable`。
   - **修复与验证**：在 `capSpecsByTier` 遍历处增加 `if (!tier) continue;` 守卫，复跑 `fixer-pareto.test.ts`（7/7）与 Project 3 Pareto 优化（24 候选 / 9 可行解）全部通过。
