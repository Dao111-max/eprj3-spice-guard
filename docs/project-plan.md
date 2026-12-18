# SpiceGuard 电路极限仿真助手 · 项目研发规划

> **启动基线**：`2026-12-18` ｜ **阶段**：`v0.1.0` 仓库骨架初始化  
> **运行基线（已在本机核实）**：Windows x64 / Node.js `v24.21.0` / `lceda-pro 4.1.128.eafc08c8`（`HALF_OFFLINE`）

---

## 一、 核心模块划分与数据契约

待官网立项后按以下模块化架构自底向上实现，保证纯离线内核与客户端闭环解耦：

1. **`src/parser/` — `.eprj3` 静态解析与拓扑重建**
   - 按 `DOCHEAD` 记录流解析 `.eprj3` 清单及全部 `.esch2` / `.ecfg`，提取器件位号、工程标称值（`10k` / `100nF` / `5.1k`）、封装、引脚网络映射与导线连接关系。
   - 输出统一只读拓扑 IR（`CircuitIR`），保留原始文档名与器件 `Unique ID` 以便写回定位。
2. **`src/spice/` — SPICE 网表编译器与真实求解器驱动**
   - 将 `CircuitIR` + `SimSpec`（激励源、容差分布、温度扫描范围、验收指标窗口）编译为标准 ngspice `.cir` 网表。
   - 内置常用无源器件（R/C/L）、通用二极管/LED、典型运放/555/基准芯片宏模型映射，以及缺失模型/无 `GND` 参考点/浮空节点的显式前置拦截器（并生成最小 `.subckt` 补全模板）。
   - 求解器适配器优先支持零安装 WASM 引擎（如 `eecircuit-engine`），同时兼容本机/CI 独立 `ngspice` 可执行文件。
3. **`src/analysis/` — 极限边界二分搜寻、蒙特卡洛与灵敏度归因**
   - **Corner & Monte Carlo**：批量运行多温度/电源/负载角组合与 N≥200 次随机容差抽样，计算达标良率与 `Cpk`。
   - **Boundary Search**：利用二分/自适应收敛算法精确搜索导致电路越限的临界温度、负载电流或阻容偏差边界（收敛精度 ≤ 1%）。
   - **Attribution**：通过单因素扰动（OAT）与 Spearman 秩相关计算器件贡献度排序，精准锁定 Top-1 根因器件与网络节点。
4. **`src/fixer/` & `src/cli-bridge/` — E24/E96 参数优化与 `lceda-pro` 闭环写回**
   - 仅在用户指定的工程副本上执行写回：`SCH_SourcePrimitiveComponent.updateAttribute` 更新推荐标称阻容值，严格等待 `waitForPersistReady` + `waitForAllDocsConsistent`，并运行 `lceda-pro format validate`（0 Error）与 `SCH_ManufactureData.getNetlistFile` / `getSimulationNetlistFile('Ngspice')` 对账复验。
5. **`src/render/` — 单文件离线 HTML 交互波形与诊断报告**
   - 零外网依赖生成多角波形包络图、蒙特卡洛指标直方图、灵敏度龙卷风图及“修复前后良率对比面板”。
6. **`src/llm/` — 多模型 `SimSpec` 转译与确定性降级层（P1）**
   - 可选接入 OpenAI-Compatible / Anthropic / Gemini / 本地 Ollama，仅负责自然语言需求转 `SimSpec` JSON 与工程解释，严禁模型编造任何仿真数值；无 Key 时 100% 确定性规则降级。

---

## 二、 CLI 命令接口契约（规划）

| 命令 | 作用 | 核心退出码 |
|---|---|---|
| `spice-guard doctor` | 探测本机 `lceda-pro` CLI 状态与 SPICE 求解器可用性 | `0` 就绪 / 非 `0` 缺依赖 |
| `spice-guard validate <eprj3>` | 静态解析并核验网表完整性、模型覆盖率与 `GND` 参考点 | `0` 可仿真 / `2` 缺失模型或结构异常 |
| `spice-guard analyze <eprj3> --spec <json> --html <out>` | 执行 `.tran`/`.ac`/Corner/蒙特卡洛/极限边界搜索与灵敏度归因 | `0` 达标 / `1` 存在越限风险 / `2` 输入不可仿真 |
| `spice-guard fix <eprj3> --spec <json> --out-project <copy>` | 计算 E24/E96 最小改动修复方案，在副本工程通过 CLI 写回并复验 | `0` 复验通过 / 非 `0` 写回或复验失败 |

---

## 三、 3 个硬核可运行测试案例制造清单

1. **Case 1（真实 `.eprj3` 工程调优闭环）**：基于工作区真实 `555-breathing-led-exercise` 工程，补充 NE555 宏模型与 Type-C 供电/呼吸周期目标 `SimSpec`，跑通 `-20℃~85℃` + 容差蒙特卡洛、边界定位、写回高精度定时阻容后良率提升至 100%。
2. **Case 2（AC/负载极限边界搜索案例）**：构建真实 `.eprj3` 二阶有源滤波 + 稳压基准分压工程（经 `lceda-pro` 实机 `format validate` 0 Error 验收），演示 `.ac` 截止频率/负载阶跃边界二分查找、Top-1 电阻灵敏度龙卷风图及 E96 1% 修正写回。
3. **Case 3（异常工程安全拦截案例）**：构造缺失 SPICE 模型 IC、缺少 `GND` 节点与损坏 `DOCHEAD` 三类异常工程子集，验收非零退出码、精确文件行号/位号定位与 `.subckt` 模板输出。

---

## 四、 里程碑排期（内部封版：`2027-02-04`）

| 阶段 | 日期窗口 | 关键验收交付 |
|---|---|---|
| M0 | `2026-12-18 ~ 12-20` | 完成官网立项、公开新仓连续 Commit 起步、完成 `eecircuit-engine` WASM 求解器 Node.js 实机验证 |
| M1 | `2026-12-21 ~ 12-31` | 交付 `.eprj3` 静态解析、SPICE 编译拦截与 Case 1（555 呼吸灯）离线仿真跑通 |
| M2 | `2027-01-01 ~ 01-12` | 交付二分边界搜索、Spearman 归因、E24/E96 写回 `lceda-pro` 闭环、HTML 波形报告与 Case 2/3 |
| M3 | `2027-01-13 ~ 01-24` | 多家大模型实测矩阵、零安装在线/CLI 体验发布与社区早期公测 |
| M4 | `2027-01-25 ~ 02-04` | 冻结代码、全量回归复跑、录制 90 秒演示视频并提前提交官网作品 |
