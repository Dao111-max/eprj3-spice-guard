# Changelog

本变更日志基于仓库真实提交历史（`git log --date=short`，`2026-12-18` → `2026-12-21`）整理，完整记录 W1–W6 与 Phase 1–5 的工程里程碑、真实缺陷修复与自动化测试基线演进（`22 → 280` 项）。

---

## [0.1.0] - 2026-12-21 · Phase 5（性能、瘦身与 E03、中文决策工作台、10 基准与实测对标、产品化文档）

- **性能优化与共享并发求解池（Part A，`145b794`）**：
  - 新增统一 `src/spice/solver-pool.ts`（`SolverPool`、`computeNetlistCacheKey`、`getDefaultCliConcurrency`），消除 `analyze.ts` 与 `fault-runner.ts` 的重复私有池。
  - 引入会话级只读 `Float64Array` 紧凑受限 LRU 网表缓存（默认 `256` 条 / `16 MiB`），在 1000 MC 瞬态场景下将峰值 RSS 相对朴素 JS 数组缓存压降 `-38.9%`（`849.5 MiB → 519.4 MiB`），`555 mc50` `heapUsed` 压降 `-95.5%`（`177 MiB → 8 MiB`）。
  - CLI `analyze`/`fault`/`fix` 默认并发升级为 `min(4, max(1, cpus - 1))`（显式 `--concurrency` 优先，SDK 默认保持 `1`）；实测 Case 1 200 MC+Joint+Pareto 由 `118.25 s` 提速至 `44.64 s`（`2.65×`），Case 1 1000 MC 由 `73.26 s` 提速至 `19.16 s`（`3.82×`），Case 2 AC 1000 MC 由 `17.02 s` 提速至 `4.59 s`（`3.71×`）。
  - 在 `RunManifest`（`schemas/result.v1.schema.json`）新增可选可观测字段 `cacheHits`、`cacheMisses`、`phaseTimingsMs`，新增 `tests/unit/solver-pool.test.ts`（10 项测试）。
- **npm 分发瘦身、E03 干净安装烟雾门禁与 CI Node 24 升级（Part B，`5dc7c87`、`840307f`）**：
  - 通过 `package.json` `files` 白名单剔除发布包中的 `dist/*.map` 与重复的 `dist/assets/**`、`dist/schemas/**`：打包文件数由 `48` 降至 **`26`**（`-45.8%`），集成 `8a5c6d2` 下压缩包体积由 `1,037,687 B` 降至 **`429,722 B`（`-58.6%`）**，解压体积由 `5,418,820 B` 降至 **`2,023,327 B`（`-62.7%`）**。
  - 新增 `scripts/verify-pack-e03.mjs`（`npm run verify:e03`），在仓库外含中文与空格的独立目录中干净安装 tarball，端到端验证 CLI、外部 ESM SDK、`dist/worker.js`、12 类模型、2 份报告资源、3 份 Schema、真实仿真与零外网 HTML。
  - 将 `.github/workflows/ci.yml` 与 `regression.yml` 升级至 `actions/checkout@v6`、`actions/setup-node@v6`、`actions/upload-artifact@v6`（原生 Node 24 运行时），并在 `ci.yml` 四矩阵中集成 `npm run verify:e03`。
- **离线 HTML 中文工程决策总览卡与打印优化（Part C，`0bd8868`）**：
  - 新增 `src/render/decision-summary.ts`：在离线单文件 HTML 顶部增加 4 卡片**一页纸工程决策总览卡**（总体判定、最坏工况与灵敏度根因、推荐方案与 BOM 变更、FMEA 规格盲区审计）及一键离线复制 Markdown 决策摘要（支持 `navigator.clipboard` → `execCommand` → 离线文本框回退）。
  - 全工作台导航、章节标题、KPI、图表与空态统一为工程中文表达，修复 `#joint` 硬编码 `5.` 序号，升级 `@media print` 省墨排版与分页控制，并经无头 Edge 实图/PDF 核查修复 4 项视觉排版细节；新增 `tests/unit/decision-summary.test.ts`（5 项测试）。
- **10 基准原生 `ngspice` 扩展与硬件实测对标闭环（Part D，`8a5c6d2`）**：
  - 将 `scripts/verify-native-ngspice.mjs` 从 7 基准扩展至 **10 基准**（补充 3 个可仿真陌生工程，共 18 项工程指标），并新增诚实的 `--wasm-only` 预检模式（本机验证 **10/10 基准、18/18 指标通过**）。
  - 新增 `src/analysis/measurement-compare.ts`、`spice-guard compare` 子命令与 `docs/hardware-validation.md` 硬件实测对标规范，支持实测指标 JSON 与两列波形 CSV（线性/对数频率插值、SI 换算、RMSE/包络包含率、中文校准建议）；新增 `tests/unit/measurement-compare.test.ts`（5 项）与 `tests/integration/compare-cli.test.ts`（3 项）。
- **开源产品化文档与证据整合（Part E）**：
  - 新增 [docs/cli.md](docs/cli.md)（9 子命令、44 诊断码、5 求解器错误码）、[docs/testing.md](docs/testing.md)（分层验证、容差、性能与 E03 证据）、[CHANGELOG.md](CHANGELOG.md)，补全 [docs/evidence/phase5-performance-e03.md](docs/evidence/phase5-performance-e03.md) 第 2 节，并更新 [README.md](README.md)（含 30 秒快速上手）与 [docs/project-plan.md](docs/project-plan.md)。
  - **集成测试基线**：`42` 个测试文件 / **`280/280` 项通过**（0 失败，0 跳过；待用户授权推送后触发远端 CI 4/4 与 `regression.yml` Ubuntu 原生 `ngspice` 10/10 校准）。

---

## [0.1.0-phase4] - 2026-12-21 · Phase 4（主动故障注入 FMEA、12 类宏模型与陌生工程基准、原生 `ngspice`）

- **真实缺陷修复（`e7e82b0`）**：
  - 修复 `src/parser/topology.ts` 中 `transformLocalPoint` 在旋转+镜像同时存在时的变换顺序错误（按 `lceda-pro` `SCH_SourcePin.getGeometry` 实测修正为先逆时针旋转、后水平镜像）。
  - 修复 `src/fixer/pareto.ts` 在 `allowedDielectricsByRef` 包含当前介质时 `capSpecsByTier` 稀疏数组空洞问题。
- **4 类新增内置 SPICE 宏模型（`298a41b`）**：新增 `NMOS`（`SG_NMOS_GENERIC`）、`PMOS`（`SG_PMOS_GENERIC`）、`ZENER`（`SG_ZENER_5V1`，5.1 V 击穿 + 正温漂）与 `LDO_3PIN`（`SG_LDO_3V3`，压差跌落与 KCL 守恒，显式拒配非 3.3 V 变体），外置宏模型资产增至 **12 类**。
- **原生 `ngspice` 独立交叉校准（`1bf7ffc`）**：新增 `NativeNgspiceSolver`（二进制 `.raw` 解析 + `compareSimulationResults`）、`doctor --json` 非致命 `nativeNgspice` 探测、`scripts/verify-native-ngspice.mjs` 与 `.github/workflows/regression.yml`。
- **主动故障注入 FMEA 与规格盲区自证（`7d7d764`）**：新增 `spice-guard fault` CLI、`runFaultInjection` SDK、`schemas/fault-injection.v1.schema.json` 与离线 `#fmea` 报告；Case 1 `R10` 开路在旧规格下逃逸（`blindspot`）、补齐 `led3-*` 限值后检出率达 `100%`。
- **4 个陌生 `.eprj3` 工程基准与实机证据（`1c9d36f`）**：新增 `examples/04-stranger-bench/`（跨页 LDO+运放、NMOS+Zener 分离地、8 脚 LM358、未建模 STM32 诚实拒绝），本机 `lceda-pro 4.1.128` 实测 `format validate` 5/5 0 Error、Protel2 双向对账 4/4 零差异；测试基线增至 `38` 文件 / **`257/257` 通过**。

---

## [0.1.0-phase3] - 2026-12-20 · Phase 3（多目标 Pareto 自动优化与方案权衡工作台）

- **契约与离线成本模型（`7041461`、`c356aa2`）**：新增 `src/core/pareto.ts`、`src/fixer/cost-model.ts`（`offline-reference-estimate-v1`，透明参考估算、支持 `costOverrides`、物理介质守卫禁止 47 µF MLCC 误升 C0G）与 `src/fixer/pareto.ts` 严格非支配前沿求解器。
- **应用编排与交互权衡工作台（`fb8909d`、`434d8a7`、`3277475`）**：新增 `src/app/pareto-runner.ts`、`src/render/pareto-charts.ts`、`analyze`/`fix` 的 `--pareto` / `--objective` / `--pareto-budget` 选项及确定性中文权衡解读；TL431 自动诊断仅改阻值 `±1%` `0/6` 越限并产出 4 套 `192/192` 全角通过前沿方案；测试基线增至 `34` 文件 / **`236/236` 通过**。

---

## [0.1.0-phase2] - 2026-12-20 · Phase 2（多维联合极限边界与安全工作区引擎）

- **联合引擎与工作台（`365cf39`、`0487b85`、`08d885d`、`2bbf183`、`bdad9ee`）**：新增 `src/core/joint-analysis.ts`、`src/analysis/joint-*.ts`、`src/app/joint-runner.ts`、`src/render/joint-charts.ts` 及 `analyze --joint` / `--no-joint` / `--joint-budget`。
- **实测突破**：自动发现 TL431 192 联合角隐蔽失效（`47/192` 次求解，`4.09×` 加速，`α* = 0.9492`），突破 555 全板 `294,912` 组合空间（`67/80` 次求解，`4,401.67×` 加速），并输出 2D 裕量热力图与多供电临界负载曲线；测试基线增至 `32` 文件 / **`215/215` 通过**。

---

## [0.1.0-phase1] - 2026-12-20 · Phase 1（8 项可靠性缺陷修复与多种子独立统计）

- **8 项可靠性与反例修复（`12d5ab3`..`dd8dc84`）**：
  1. `12d5ab3`：候选评估与覆盖复验重新以候选值居中展开容差极值轴，保留非候选轴；
  2. `e33b7e8`：555 瞬态分析补齐 `LED3` 驱动峰值与峰峰调制电流指标；
  3. `858eddf`：解耦 `specStatus` 与 `completeness`/`incompleteReasons`，预算耗尽/未收敛/未知样本强制退出 `3`；
  4. `5b9bc9e`：禁止默认折叠独立物理地网（如 `AGND`/`DGND`），要求显式参考地别名；
  5. `015e521`：修复 LLM 供电范围转译，保留端点并阻止未映射约束静默丢失；
  6. `e47af61` & `7f67c61`：定位 TL431 `R_TOP ±1%` 在 192 角下 16 角失效、收紧至 `±0.5%` 达 `192/192` 通过，并将 `bomTarget` 采购规格贯穿写回与复验；
  7. `59faf4b` & `7fa0d14`：修复 Case 2 PCB/BOM 器件导出完整性并强制 E01 双工程 Protel2 对账，刷新三份脱敏 HTML 报告；
  8. `dd8dc84`：补齐多种子独立抽样统计（`seed 1/2/3` 各 200 次及 555 独立 600 样本 `Cpk = 0.9700`）；测试基线增至 **`187/187` 通过**。

---

## [0.1.0-w6] - 2026-12-19 · W6 / PR 5（多模型 `SimSpec` 转译、结果解读与 L01 离线矩阵）

- **多模型与确定性降级（`26924d2`..`69307b0`）**：新增 `src/llm/`（8 家官方厂商 + 自定义 OpenAI 兼容适配、离线双语规则转译、双校验与脱敏单次重试、证据核验式中文结果解读）、`spice-guard spec` / `explain` / `analyze --explain` 及 `scripts/verify-llm-matrix.mjs` 离线基线（`docs/evidence/t6-llm-matrix.*`）；测试基线增至 **`158/158` 通过**。

---

## [0.1.0-w5] - 2026-12-19 · W5 / PR 4B（`lceda-pro` 副本安全写回、离线 HTML 工作台与 E01 实机闭环）

- **EDA 桥接与离线报告（`49b6ae1`..`c2b8527`）**：新增 `src/cli-bridge/`（Protel2/Ngspice 双向网表对账、隔离副本路径/符号链接/Junction/原件 SHA-256 护栏、`get`+`update` 属性安全写回与持久化屏障）、`src/app/fix.ts`（`spice-guard fix` 与无客户端只读预览降级）、`src/render/` + `assets/report/`（零外网单文件交互 HTML 与严格 XSS 防御），完成 Windows 实机 `lceda-pro 4.1.128` `E01` 闭环验证（`docs/evidence/e01-eda-local-verification.*`）；测试基线增至 **`128/128` 通过**。

---

## [0.1.0-w4] - 2026-12-19 · W4 / PR 4A（物理宏模型外置与 Case 1/2 正式案例闭环）

- **外置宏模型与正式案例（`958bf2e`..`0cadcd8`）**：外置 `assets/models/`（`SG_NE555` 非电容迟滞锁存、`SG_TL431` 单向钳位、`SG_OPAMP_5PIN`/`DUAL_8PIN` 1 MHz GBW 轨到轨运放及二极管/BJT 模型）与 `scripts/prepare-assets.mjs`；新增 `componentValueOverrides`；落地自包含 Case 1（`01-555-breathing`）与 Case 2（`02-active-filter-ref`，`.ac` + `.tran` 双规格，`lceda-pro format validate` 均 0 Error）；修复 Node 20 CI 冷启动预热抖动（`0cadcd8`）；测试基线增至 **`111/111` 通过**。

---

## [0.1.0-w1-w3] - 2026-12-18 · W1–W3（WASM 求解核、`.eprj3` 静态解析与批量分析引擎）

- **W3 离线批量分析与 E24/E96 推荐（`954691b`..`04013f3`）**：实现 Corner 笛卡尔扫描、固定种子蒙特卡洛（Yield/P95/`Cpk`）、二分临界边界搜索、OAT/Spearman 灵敏度归因与 Top-1 回放、E24/E96 只读 `ChangeSet` 推荐、`analyzeProject`/`proposeFixes` SDK、`spice-guard analyze` 与 `schemas/result.v1.schema.json`；测试基线增至 **`100/100` 通过**。
- **W2 `.eprj3` 静态解析与 Case 3 拦截（`36d2304`）**：实现 `CircuitIR`、`SimSpec` v1 Schema、`.esch2`/`.ecfg` 拓扑重建、工程级预检与温漂编译器、Case 3 三类异常 0 求解拦截与 `spice-guard validate`。
- **W1 WASM 线程隔离求解核与 CI（`c777cd0`..`60a89cf`）**：初始化工程脚手架、配置 `tsup@8` + `typescript@5.9`（Node 20/24 兼容）、实现 `worker_threads` 隔离 `WasmSpiceSolver`（硬超时强杀、`AbortSignal` 取消、主线程 `fetch` 零污染）、`netlist.ts` 参考地 `0` 与外部指令拦截、`doctor`/`sim` CLI、黄金 RC/分压器/温漂校准及 `.github/workflows/ci.yml`；首批测试 **`22/22` 通过**。

---

## 自动化测试基线演进汇总

| 里程碑 | 日期 | 测试文件数 | 自动化测试通过数 | 标志性新增验证 |
|---|---|---:|---:|---|
| W1 基础求解核 | `2026-12-18` | 3 | `22 / 22` | 黄金 RC/分压器/温漂、网表安全、WASM Worker 恢复 |
| W2 + W3 静态解析与批量分析 | `2026-12-18` | 15 | `100 / 100` | U01–U07、I04 并发确定性、Case 3 三类拦截 |
| W4 / PR 4A 宏模型与 Case 1/2 | `2026-12-19` | 17 | `111 / 111` | 外置物理宏模型、Case 1/2 200 MC 修正闭环 |
| W5 / PR 4B 写回与离线 HTML | `2026-12-19` | 20 | `128 / 128` | U07 写回护栏、E02 离线 HTML/XSS + 本地实机 E01 |
| W6 / PR 5 多模型离线矩阵 | `2026-12-19` | 25 | `158 / 158` | 8 厂商模拟协议、双语转译、证据核验解读、L01 离线 |
| Phase 1 可靠性加固 | `2026-12-20` | 30 | `187 / 187` | 8 项缺陷反例回归、TL431 192 角与多种子独立统计 |
| Phase 2 多维联合边界 | `2026-12-20` | 32 | `215 / 215` | 自适应联合最坏工况、安全半径 `α*`、2D 热力图与条件边界 |
| Phase 3 Pareto 多目标优化 | `2026-12-20` | 34 | `236 / 236` | 离线成本模型、非支配前沿、物理介质守卫与权衡工作台 |
| Phase 4 FMEA / 陌生工程 / 原生校准 | `2026-12-21` | 38 | `257 / 257` | 故障注入盲区自证、12 类模型 + 4 陌生工程、`NativeNgspiceSolver` |
| **Phase 5 性能 / 瘦身 / 决策卡 / 对标 / 文档** | **`2026-12-21`** | **42** | **`280 / 280`** | `SolverPool` 6 类缓存回归、E03 中文+空格干净安装、中文决策卡、10 基准 WASM-only、`compare` CLI |
