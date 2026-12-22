# SpiceGuard 分层验证体系与实测指南（Testing & Verification）

> 对应基线：集成提交 `8a5c6d2`（Phase 5 Part A+B+C+D 已合入，`2026-12-21`）  
> 本机全量自动化回归：`npm test` **42 个测试文件 / 280 项自动化测试全部通过**（`pass 280, fail 0, skipped 0, cancelled 0`，耗时 `164.63 s`，Node `v24.21.0`）。

---

## 1. 分层验证架构总览

SpiceGuard 采用自底向上的 8 层验证金字塔，所有本地测试均基于内置 `node:test` + `node:assert/strict` + `tsx`，不依赖外网，也不修改原始示例工程：

| 验证层级 | 编号 / 目录或脚本 | 文件 / 项数（`8a5c6d2`） | 核心验收职责 | 触发时机 |
|---|---|---:|---|---|
| **基础求解与黄金解析解** | `tests/{golden-calibration,netlist,wasm-spice}.test.ts` | 3 文件 / 22 项 | I01 RC 瞬态、I02 RC 交流、分压器、电阻 `tc1`/二极管温漂、参考地 `0` 与指令注入拦截、WASM Worker 隔离/超时强杀/`AbortSignal`/I03 串行防污染 | 每次 PR / `npm test` |
| **单元测试（Unit）** | `tests/unit/*.test.ts`（覆盖 U01–U07、FMEA、Pareto、联合边界、HTML/决策卡、`SolverPool`、实测对标） | 20 文件 / 180 项 | 纯函数契约、`.eprj3` 拓扑与旋转+镜像坐标变换、单位与预检、抽样/良率/`Cpk`/边界/灵敏度、E24/E96 与 Pareto 前沿、离线 HTML XSS/`node:vm` FakeDOM、`SolverPool` 6 大缓存回归、实测 JSON/CSV 对标 | 每次 PR / `npm test` |
| **集成测试（Integration）** | `tests/integration/*.test.ts`（覆盖 I04、宏模型、Phase 1–5 真实 WASM 闭环） | 14 文件 / 52 项 | 真实 WASM 求解下的 I04 并发确定性、12 类宏模型物理特性、Case 1/2 多维联合与 Pareto 优化、555/TL431 FMEA、4 陌生工程基准、10 基准 WASM-only 校验、`compare` CLI 端到端 | 每次 PR / `npm test` |
| **端到端测试（E2E / E02）** | `tests/e2e/*.test.ts` | 5 文件 / 26 项 | CLI `validate`/`analyze`/`fix`/`spec`/`explain` 退出码与产物包、Case 1/2 200 MC 闭环、Case 3 三类异常 0 求解拦截、E02 离线 HTML 零外网/XSS 防御/内嵌 `.cir` 独立复算 | 每次 PR / `npm test` |
| **本地受控实机（E01）** | `scripts/verify-eda-local.mjs` → `docs/evidence/e01-eda-local-verification.*` | 受控实机脚本 | 本机 `lceda-pro 4.1.128` Protel2 双向网表 0 差异对账、隔离副本写回、`format validate` 0 Error、原件 SHA-256 零变动与同种子 200 MC 复验 | 本地人工触发 / 封版前 |
| **干净安装烟雾门禁（E03）** | `scripts/verify-pack-e03.mjs`（`npm run verify:e03`） | 独立烟雾脚本 | `npm pack` 至临时目录，在仓库外**含中文与空格**的隔离目录干净安装 tarball，全链路校验 CLI + 外部 ESM SDK + 12 模型 + 2 报告资源 + 3 Schema + 真实仿真 + 离线 HTML | 每次 PR / CI 矩阵 4/4 |
| **多模型离线矩阵（L01）** | `scripts/verify-llm-matrix.mjs` → `docs/evidence/t6-llm-matrix.*` | 离线基线脚本 | 6 条中英文 `spec` 转译 + 3 次真实 200 MC `explain` + 3 类 Case 3 拦截；未授权厂商显式标记 `skipped` | 每次 PR 离线回归 / 授权后 `--online` |
| **10 基准原生 `ngspice` 交叉校准** | `scripts/verify-native-ngspice.mjs` + `.github/workflows/regression.yml` | 10 基准 / 18 指标 | 对比 WASM `ngspice` 与 Ubuntu 原生 `ngspice` 的点对点波形误差与工程指标一致性；无原生二进制时提供 `--wasm-only` 诚实预检模式 | 本地 `--wasm-only`；远端每周/手动 `regression.yml` |

> **测试并发策略**：`scripts/run-tests.mjs` 自动递归发现 `tests/**/*.test.ts`（按 POSIX 路径确定性排序），默认传入 `--test-concurrency=Math.min(4, Math.max(1, os.availableParallelism()))`；支持传入单个文件路径或显式 `--test-concurrency=1` 定向调试。

---

## 2. 数值比较准则与黄金容差基准

### 2.1 通用判定公式与网格对齐
- 跨网格波形比较先在双方有效重叠区间内插值（`.tran`/`.dc` 使用线性插值，`.ac` 在 $\log_{10}(f)$ 频率轴上对齐）。
- 无专用阈值的物理指标采用混合容差判定：
  $$|v_{\text{test}} - v_{\text{ref}}| \le \text{atol} + \text{rtol} \cdot |v_{\text{ref}}|$$
- 硬件实测对标（`spice-guard compare`）进一步将仿真标称、Corners、Monte Carlo 与 Joint Worst-Case 并集构成仿真包络 $[S_{\min}, S_{\max}]$，叠加仪器不确定度 $u \ge 0$ 后形成有效容差带 $[S_{\min}-u,\, S_{\max}+u]$，区分 `match` / `within-uncertainty` / `drift-warning` / `mismatch` / `unmatched`。

### 2.2 核心解析解与 10 基准交叉校准容差

| 基准 ID | 分析类型 | 参考来源 / 覆盖器件 | 波形容差（`atol` / `rtol`） | 工程指标容差（`atol` / `rtol`） |
|---|---|---|---|---|
| `golden-rc-tran` (I01) | `.tran` | 解析解 $5(1-e^{-t/1\text{ms}})$（1 ms ≈ `3.1606 V`, 5 ms ≈ `4.9663 V`，I01 门限 `≤ 0.02 V`） | `5e-3` / `1e-2` | — |
| `golden-rc-ac` (I02) | `.ac` | 解析解 $f_c = 1\text{ kHz}$（幅值 `0.7071 ± 0.01`，相位 `-45° ± 1°`） | `1e-4` / `1e-3` | — |
| `golden-divider-dc` / `-op` | `.dc` / `.op` | 解析分压与电流（`1 kΩ / 1.2 kΩ`，边界 `666.67 Ω`） | `1e-6` / `1e-5` | — |
| `case1-555-breathing` | `.tran` | `SG_NE555` + `S8050` + `LED` + X5R 降额（5 指标） | `1e-3` / `1e-2` | `1e-3` / `2e-2` |
| `case2-active-filter-ac` | `.ac` | `SG_OPAMP_5PIN` Sallen-Key（2 指标） | `1e-4` / `1e-3` | `1e-2` / `1e-2` |
| `case2-tl431-tran` | `.tran` | `SG_TL431` 负载阶跃（3 指标） | `2e-3` / `1e-2` | `2e-3` / `1e-2` |
| `stranger-01-multisheet-ldo-opamp` | `.op` | 2 页 `SG_LDO_3V3` + 旋转镜像 `SG_OPAMP_5PIN`（2 指标） | `1e-4` / `1e-3` | `1e-4` / `1e-3` |
| `stranger-02-mosfet-zener-mixed-gnd` | `.tran` | `SG_NMOS_GENERIC` + `SG_ZENER_5V1` + 分离 `AGND`/`DGND`（4 指标） | `5e-3` / `1e-2` | `2e-3` / `1e-2` |
| `stranger-03-dual-opamp-8pin` | `.ac` | 8 脚 `SG_OPAMP_DUAL_8PIN` 滤波+缓冲（2 指标） | `1e-4` / `1e-3` | `1e-2` / `1e-2` |

---

## 3. I04 并发确定性与 `SolverPool` 缓存 6 类回归覆盖

Phase 5 Part A 引入共享 `SolverPool` 与会话级 `Float64Array` 受限 LRU 缓存（默认 `256` 条 / `16 MiB`），在 `tests/integration/analyze-golden.test.ts` 与 `tests/unit/solver-pool.test.ts`（10 项测试）中强制锁定以下 **6 类回归不变量**：

1. **缓存 Key 规范化与安全隔离**：跨阶段仅首行 SPICE 标题不同时命中缓存；首行以 `.` 指令开头（如 `.param`/`.tran`）或单行网表片段绝不误剥离；`allowControl` / `allowExternalDirectives` 任一变化均产生不同 Key；不同 `SolverPool` 实例严格会话隔离，`enableCache: false` 完整旁路。
2. **错误 / 超时 / 取消 / 异常结果绝不入缓存**：`SOLVER_ERROR`、`RUN_TIMEOUT`、`CANCELLED`、含 `NaN` 或空向量（`numPoints = 0`）的结果一律不写入缓存并确保归还并发槽位。
3. **并发在途去重与单调用方取消隔离**：多调用方并发提交相同规范化网表时合并为 1 次底层求解；仅取消其中一个调用方的 `AbortSignal` 仅拒绝该调用方，其余在途调用方照常完成并写入缓存。
4. **受限 LRU 淘汰与内存防膨胀**：严格执行 `maxCacheEntries` 与 `maxCacheBytes` 预算淘汰；超过单条预算的超大仿真结果安全跳过缓存而不驱逐已有热条目。
5. **返回结果可变性隔离与 `dispose()` 清理**：实数/复数缓存命中每次物化独立克隆，调用方篡改返回数组不影响缓存内部；`dispose()` 立即以 `CANCELLED` 拒绝所有排队与在途调用方并清空缓冲。
6. **I04 真实 WASM 并发确定性与 Case 独立归因**：在 `concurrency = 1 / 2 / 4` 与 `enableCache = true / false` 下，MC 样本 ID、器件参数与测量值逐位一致；缓存命中后 `nominal` 与 `corner-0001` 仍保留各自独立 Case ID、波形包络记录与 `METRIC_EXTRACTION_FAILED` 归因诊断；校验 CLI 默认并发 `getDefaultCliConcurrency()` 生效且显式 `--concurrency` 优先覆盖。

---

## 4. Phase 5 Part A · 性能与受限 LRU 内存实测对比

以下数据摘自同口径独立外部基准测试（`2026-12-21`，Node `v24.21.0`，`win32/x64`，16 CPUs → CLI 默认并发 `c = 4`，`seed = 20261219`；完整分阶段 `phaseTimingsMs` 与堆内存分析见 [docs/evidence/phase5-performance-e03.md](evidence/phase5-performance-e03.md) 第 1 节）：

| 基准工作负载 | 运行配置 | 墙钟耗时 (ms) | 相对基线加速 | `solverCalls` | 缓存命中 (`hits / misses`) | 峰值 RSS |
|---|---|---:|---:|---:|---:|---:|
| **B1A · Case 1 555**（`200 MC + --joint + --pareto`） | Baseline (`1c9d36f`, `c=1`, 无缓存) | `118,250` | `1.00×` | `1,705` | `n/a` | `476.7 MiB` |
| | After (`c=1`, LRU 缓存开) | `95,121` | `1.24×` (`-19.6%`) | `1,700` | `5 / 1,700` (`0.29%`) | `544.0 MiB` |
| | **After (`c=4` CLI 默认, LRU 缓存开)** | **`44,640`** | **`2.65×` (`-62.2%`)** | **`1,700`** | `5 / 1,700` (`0.29%`) | `1,391.0 MiB` |
| **B1B · Case 1 555**（`fault --auto`，12 故障） | Baseline (`1c9d36f`, `c=1`, 无缓存) | `2,595` | `1.00×` | `11` | `n/a` | `367.5 MiB` |
| | **After (`c=4` CLI 默认, LRU 缓存开)** | **`1,421`** | **`1.83×` (`-45.2%`)** | `11` | `0 / 11` (`0.00%`) | `721.9 MiB` |
| **B2A · Case 1 555**（`1000 MC`, `.tran 20s`） | Baseline (`1c9d36f`, `c=1`, 无缓存) | `73,255` | `1.00×` | `1,069` | `n/a` | `420.7 MiB` |
| | After (`c=1`, LRU 缓存开) | `62,014` | `1.18×` (`-15.3%`) | `1,064` | `5 / 1,064` (`0.47%`) | `519.4 MiB` |
| | **After (`c=4` CLI 默认, LRU 缓存开)** | **`19,156`** | **`3.82×` (`-73.9%`)** | **`1,064`** | `5 / 1,064` (`0.47%`) | `1,410.1 MiB` |
| **B2B · Case 2 AC 滤波**（`1000 MC`, `.ac`） | Baseline (`1c9d36f`, `c=1`, 无缓存) | `17,018` | `1.00×` | `1,048` | `n/a` | `363.0 MiB` |
| | **After (`c=4` CLI 默认, LRU 缓存开)** | **`4,588`** | **`3.71×` (`-73.0%`)** | **`1,046`** | `2 / 1,046` (`0.19%`) | `909.3 MiB` |

- **内存防膨胀收益**：采用无装箱 `Float64Array` 紧凑缓存（`256` 条 / `16 MiB`）替代早期朴素 JS 数组缓存后，`555 mc50 (c=1)` 的 `heapUsed` 由 `177 MiB` 降至 **`8 MiB`（`-95.5%`）**，`b2-555-1000 (c=1)` 峰值 RSS 由 `849.5 MiB` 降至 **`519.4 MiB`（`-38.9%`）**。

---

## 5. 集成版 npm 包瘦身与 E03 干净安装烟雾证据（`8a5c6d2`）

- **分发白名单瘦身**（详见 [docs/evidence/phase5-performance-e03.md](evidence/phase5-performance-e03.md) 第 2 节）：
  - `1c9d36f`（瘦身前）：`48` 文件 ｜ 压缩包 `1,037,687 B`（`1.04 MB`） ｜ 解压 `5,418,820 B`（`5.42 MB`）
  - `8a5c6d2`（Phase 5 A+B+C+D 集成）：**`26` 文件（`-45.8%`）** ｜ 压缩包 **`429,722 B`（`-58.6%`）** ｜ 解压 **`2,023,327 B`（`-62.7%`）**；0 个 `.map`、0 个重复 `dist/assets` 与 `dist/schemas`。
- **E03 隔离目录实测（`npm run verify:e03`，退出码 `0`，耗时 `37.63 s`）**：
  - 自动在仓库外创建含中文与空格的目录 `SpiceGuard E03 干净测试-...`，以 `prefer-offline` 干净安装 tarball 并自动清理（仓库根目录 0 `.tgz` 残留）；
  - 逐项验证已安装 CLI（`--version`、`doctor --json` `vOutAt5ms=4.966426 V`、`validate` Case 1 退出 `0` / Case 3 退出 `2` 且 `0` 求解、`analyze --joint --pareto --mc-samples 16 --html` `541` 次求解与 `481,450 B` 零外网 HTML、`fault --auto` `6` 故障 `5` 求解）及外部 ESM SDK（`dist/worker.js` `75` 点、12 模型 + `manifest.json`、2 报告资源、3 Schema、`analyzeProject` `68` 求解、`runFaultInjection`、`renderHtmlReport` `419,339 B` 0 外链）。

---

## 6. 远端 CI、原生 `ngspice` 交叉校准与硬件实测状态（诚实边界）

| 验证项 | 本地验证状态（`2026-12-21`） | 远端 CI / 实验室验证状态（`2026-12-22`） |
|---|---|---|
| **主 CI 四矩阵**（`.github/workflows/ci.yml`） | 已升级至 `actions/checkout@v6` + `actions/setup-node@v6`（Node 24 运行时）并集成 `npm run verify:e03`；本机 `typecheck` + `build` + `280/280` 测试 + `doctor` + `pack` + `verify:e03` 全部退出 `0` | ✅ **已远端验证 4/4 全绿（0 弃用告警）**：Run `#51036017430`（`bafbf4d`），`windows-latest`/`ubuntu-latest` × Node `20`/`24` 全部通过含 `verify:e03` |
| **10 基准原生 `ngspice` 交叉校准**（`.github/workflows/regression.yml`） | 本机 Windows 无原生 `ngspice`；已通过 `node scripts/verify-native-ngspice.mjs --wasm-only` 验证全部 **10/10 WASM 基准、0 缺失变量、18/18 工程指标通过**（退出码 `0`） | ✅ **已远端验证 10/10 PASS**：Run `#51036020330`（Ubuntu + `ngspice-45.2` + Node `v24.24.0`，`25 s`），18/18 工程指标最大相对误差 `1.329e-11`，已归档至 [native-ngspice-cross-calibration.md](evidence/native-ngspice-cross-calibration.md) / [JSON](evidence/native-ngspice-cross-calibration.json) |
| **实验室硬件实测对标**（`spice-guard compare`） | 已交付对标引擎、CLI 与[硬件实测对标规范](hardware-validation.md)（测试仅使用显式标记 `syntheticFixture: true` 的合成夹具，零伪造硬件读数） | 待在实验室完成 Case 1 / Case 2 样板实测后，按规范导出 JSON / CSV 并运行 `spice-guard compare` 归档真实数据 |
| **L01 多模型真实厂商矩阵** | 离线基线与模拟协议回归通过（见 [t6-llm-matrix.md](evidence/t6-llm-matrix.md)） | 待授权 API Key 后执行 `node scripts/verify-llm-matrix.mjs --online --write-evidence` |

---

## 7. 一键可复现验证命令

### PowerShell（Windows）

```powershell
# 1. 类型检查 + 构建 + 全量 42 文件 / 280 项自动化测试
npm run check

# 2. 单文件定向回归示例（如 SolverPool 缓存与 I04 并发回归）
node scripts/run-tests.mjs tests/unit/solver-pool.test.ts tests/integration/analyze-golden.test.ts

# 3. 检包与 E03 中文+空格隔离目录干净安装烟雾门禁
npm pack --dry-run --json
npm run verify:e03

# 4. 本机求解器与可选工具链探测
node dist/cli.js doctor --json

# 5. 10 基准 WASM-only 编译与指标预检（有原生 ngspice 时去掉 --wasm-only 并加 --require-native）
node scripts/verify-native-ngspice.mjs --wasm-only

# 6. 本地受控 Windows 实机 E01 闭环验证（需启动 lceda-pro >= 4.1.118；不修改 examples/ 原件）
node scripts/verify-eda-local.mjs --mc-samples 200 --write-evidence

# 7. L01 离线多模型基线矩阵
node scripts/verify-llm-matrix.mjs --offline-only --write-evidence
```

### Bash（Linux / macOS）

```bash
npm run check
npm pack --dry-run --json
npm run verify:e03
node dist/cli.js doctor --json

# 若本机已安装原生 ngspice（如 Ubuntu apt-get install ngspice）
node scripts/verify-native-ngspice.mjs --require-native --out-json out/native-cross-cal.json --out-md out/native-cross-cal.md
```
