# Phase 5 · 性能优化（SolverPool / 受限 LRU 缓存 / CLI 智能默认并发）与 E03 干净安装实测证据

> **文档结构说明**：本文件第 1 节记录 **Phase 5 Part A**（共享 `SolverPool`、会话级只读受限 LRU 网表缓存与 CLI 默认并发）的真实 WASM 实测基准数据；第 2 节记录在集成提交 `8a5c6d2`（Part A+B+C+D 已合入）上实测的 **npm 包瘦身、`npm run verify:e03` 干净安装烟雾门禁与 Part D 10 基准 WASM 校验结果**。

---

## 1. Part A · Shared `SolverPool`、受限 LRU 缓存与 CLI 默认并发实测基准

### 1.1 测试环境与同口径声明

- **执行日期**：`2026-12-21`（UTC `2026-12-21T12:27Z–13:07Z`）
- **基线提交（Before）**：`1c9d36f`（`main`，优化前：`analyze.ts` 与 `fault-runner.ts` 各自维护私有池、无会话级缓存、CLI 默认并发 `1`）
- **优化分支（After）**：`phase5/part-a`（共享 `src/spice/solver-pool.ts`、`Float64Array` 紧凑受限 LRU 缓存默认 `256` 条 / `16 MiB`、CLI 默认并发 `getDefaultCliConcurrency() = min(4, max(1, availableParallelism - 1))`、SDK 默认并发保持 `1`）
- **运行环境**：Node.js `v24.21.0`（`win32/x64`，`os.availableParallelism() = 16`，因此本机 CLI 默认并发为 `4`），求解引擎 `eecircuit-engine`（ngspice WASM）
- **同口径约束**：所有 Before/After 测试均使用**同一份独立外部基准脚本**、**同一工程与 `SimSpec`**、**同一随机种子（`seed = 20261219`）**、**每项工作负载独立 Node 子进程**执行，采集真实墙钟耗时（`performance.now()`）、真实底层求解次数（`solverCalls === manifest.totalSolverCalls`）、缓存命中/未命中（`manifest.cacheHits` / `manifest.cacheMisses`）及进程峰值 RSS（`max(manifest.peakMemoryBytes, process.memoryUsage().rss)`）；零估算、零编造。

### 1.2 Before vs After 核心性能对比总表（真实 WASM 实测）

| 基准场景（工程 / 规格 / 种子） | 运行配置 | 墙钟耗时 (ms) | 相对基线加速 | 实际 `solverCalls` | `cacheHits` / `cacheMisses` | 缓存命中率 | 峰值 RSS (`MiB` / Bytes) |
|---|---|---:|---:|---:|---:|---:|---:|
| **B1A · Case 1 555 完整链路**<br>`examples/01-555-breathing`<br>`200 MC + --joint + --pareto` (`seed=20261219`) | Baseline (`1c9d36f`, `c=1`, 无缓存) | `118,250` | `1.00×` | `1,705` | `n/a` | `n/a` | `476.7 MiB` (`499,888,128 B`) |
| | After (`c=1`, 紧凑 LRU 缓存开) | `95,121` | `1.24×` (`-19.6%`) | `1,700` | `5 / 1,700` | `0.29%` | `544.0 MiB` (`570,470,400 B`) |
| | **After (`c=4` CLI 默认, 紧凑 LRU 缓存开)** | **`44,640`** | **`2.65×` (`-62.2%`)** | **`1,700`** | **`5 / 1,700`** | **`0.29%`** | `1,391.0 MiB` (`1,458,577,408 B`) |
| **B1B · Case 1 555 自动 FMEA**<br>`examples/01-555-breathing`<br>`fault --auto`（12 项故障：7 检出 / 2 逃逸 / 2 预检 / 1 求解异常） | Baseline (`1c9d36f`, `c=1`, 无缓存) | `2,595` | `1.00×` | `11` | `n/a` | `n/a` | `367.5 MiB` (`385,318,912 B`) |
| | After (`c=1`, 紧凑 LRU 缓存开) | `2,262` | `1.15×` (`-12.8%`) | `11` | `0 / 11` | `0.00%` | `385.5 MiB` (`404,176,896 B`) |
| | **After (`c=4` CLI 默认, 紧凑 LRU 缓存开)** | **`1,421`** | **`1.83×` (`-45.2%`)** | **`11`** | **`0 / 11`** | **`0.00%`** | `721.9 MiB` (`756,944,896 B`) |
| **B1 合计（`B1A + B1B`）** | Baseline (`1c9d36f`, `c=1`) | `120,845` | `1.00×` | `1,716` | — | — | — |
| | After (`c=1`, 紧凑 LRU 缓存开) | `97,383` | `1.24×` (`-19.4%`) | `1,711` | `5 / 1,711` | `0.29%` | — |
| | **After (`c=4` CLI 默认, 紧凑 LRU 缓存开)** | **`46,061`** | **`2.62×` (`-61.9%`)** | **`1,711`** | **`5 / 1,711`** | **`0.29%`** | — |
| **B2A · Case 1 555 大批量 1000 MC**<br>`examples/01-555-breathing`<br>`1000 MC` (`seed=20261219`, `.tran 20s`) | Baseline (`1c9d36f`, `c=1`, 无缓存) | `73,255` | `1.00×` | `1,069` | `n/a` | `n/a` | `420.7 MiB` (`441,090,048 B`) |
| | After (`c=1`, 紧凑 LRU 缓存开) | `62,014` | `1.18×` (`-15.3%`) | `1,064` | `5 / 1,064` | `0.47%` | `519.4 MiB` (`544,628,736 B`) |
| | **After (`c=4` CLI 默认, 紧凑 LRU 缓存开)** | **`19,156`** | **`3.82×` (`-73.9%`)** | **`1,064`** | **`5 / 1,064`** | **`0.47%`** | `1,410.1 MiB` (`1,478,647,808 B`) |
| **B2B · Case 2 有源滤波器 1000 MC**<br>`examples/02-active-filter-ref`<br>`ac-filter.sim-spec.json`, `1000 MC` (`seed=20261219`, `.ac`) | Baseline (`1c9d36f`, `c=1`, 无缓存) | `17,018` | `1.00×` | `1,048` | `n/a` | `n/a` | `363.0 MiB` (`380,665,856 B`) |
| | After (`c=1`, 紧凑 LRU 缓存开) | `14,318` | `1.19×` (`-15.9%`) | `1,046` | `2 / 1,046` | `0.19%` | `401.5 MiB` (`421,040,128 B`) |
| | **After (`c=4` CLI 默认, 紧凑 LRU 缓存开)** | **`4,588`** | **`3.71×` (`-73.0%`)** | **`1,046`** | **`2 / 1,046`** | **`0.19%`** | `909.3 MiB` (`953,503,744 B`) |

### 1.3 分阶段耗时画像（`manifest.phaseTimingsMs` 实测）

`RunManifest.phaseTimingsMs` 首次在标准结果清单中透明量化了各分析阶段耗时（毫秒）：

| 基准场景与并发 | `nominal` | `corners` | `monteCarlo` | `boundary` | `sensitivity` | `joint` | `pareto` | 合计墙钟 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| B1A (`555`, `c=1`) | `492.2` | `1,094.4` | `11,239.9` | `832.3` | `1,664.4` | `6,879.6` | `72,847.5` | `95,121` |
| B1A (`555`, `c=4`) | `491.9` | `722.5` | `3,343.1` | `845.6` | `555.3` | `4,119.5` | `34,473.6` | `44,640` |
| B2A (`555 1000 MC`, `c=1`) | `510.8` | `1,155.5` | `57,833.0` | `804.4` | `1,643.8` | — | — | `62,014` |
| B2A (`555 1000 MC`, `c=4`) | `500.0` | `714.2` | `16,483.4` | `816.0` | `554.3` | — | — | `19,156` |
| B2B (`AC 1000 MC`, `c=1`) | `647.4` | `374.2` | `12,832.5` | `186.3` | `222.1` | — | — | `14,318` |
| B2B (`AC 1000 MC`, `c=4`) | `405.2` | `537.1` | `3,342.2` | `169.4` | `75.8` | — | — | `4,588` |

### 1.4 关键工程发现与诚实归因

1. **为什么大批量 MC 与 Joint+Pareto 场景下缓存命中率约 `0.19%–0.47%`（绝对命中 `2–5` 次）？**
   - 蒙特卡洛 200/1000 样本为连续随机采样，每次生成的器件数值网表均互不相同，天然不会命中；
   - `joint-runner.ts` 已在阶段内自建以 `nominal + corners` 预热的 `sharedCache`，`pareto-runner.ts` 在 Joint 模式下已按温漂桶建立局部缓存；
   - `SolverPool` 会话级缓存诚实消除了跨阶段残留的重复求解（例如 Case 1 的 5 项限值 OAT → Top-1 复核精确命中 5 次，Case 2 AC 的 2 项限值精确命中 2 次；当 `nominal` 与 `corners`/边界/重复候选重叠或并发重复提交时同样直接命中并执行在途请求去重），且**绝不跨会话污染、绝不缓存失败/超时/取消/含 `NaN` 异常结果**。
2. **受限 LRU 内存控制实测演进（`Float64Array` 紧凑存储 vs 朴素 JS 数组缓存）**：
   - `examples/01-555-breathing` 单次瞬态求解输出 `38` 个变量 × `2,017` 个采样点 = `76,646` 个双精度浮点数（原始浮点仅 `613 KB`）。
   - 早期按朴素 JS `number[]` 装箱缓存（`32 MiB` 预算）实测发现：V8 `HeapNumber` 装箱与 GC 指针追踪导致 `555 mc50 (c=1)` 的 `heapUsed` 由 `13 MiB` 暴涨至 `177 MiB`、进程 RSS 由 `388 MiB` 飙升至 `580 MiB`，且 `b2-555-1000 (c=1)` 峰值 RSS 升至 `849.5 MiB`（`890,712,064 B`）。
   - 将内部缓存条目改造为无装箱 `Float64Array` 紧凑缓冲（实数直接存 `Float64Array`，复数存交错 `Float64Array`），将默认预算收紧为 `256` 条 / `16 MiB` LRU 淘汰，并对缓存未命中的发起调用方直接复用本次独立 `rawResult`、仅对命中/并发合流调用方按需物化新克隆后：
     - `555 mc50 (c=1)` `heapUsed` 由 **`177 MiB` 降至 `8 MiB`（-95.5%）**，RSS 由 `580 MiB` 降至 `445 MiB`；
     - `b2-555-1000 (c=1)` 峰值 RSS 由 **`849.5 MiB` 降至 `519.4 MiB`（-38.9%）**，1000 次瞬态仿真全程不出现无界内存膨胀；
     - `b1-analyze (c=4)` 峰值 RSS 由 **`1,768.3 MiB` 降至 `1,391.0 MiB`（-21.3%）**（主要占用为 4 个独立 ngspice WASM Worker 的线性内存）。
3. **CLI 默认并发与 SDK 并发边界**：
   - CLI `analyze` / `fault` / `fix` 在未传 `--concurrency` 时默认采用 `getDefaultCliConcurrency() = min(4, max(1, availableParallelism - 1))`，在本机获得 **2.62×–3.82×** 真实提速（1000 MC 瞬态由 `73.3 s` 缩至 `19.2 s`，1000 MC AC 由 `17.0 s` 缩至 `4.6 s`，555 200 MC+Joint+Pareto 由 `118.3 s` 缩至 `44.6 s`）；显式传入 `--concurrency <n>` 始终优先覆盖默认值。
   - SDK（`analyzeProject` / `runFaultInjection` / `proposeFixes` / `fixProject`）默认并发保持 `1`，向后兼容且避免在 2-vCPU CI 并发测试 runner 下引发 Worker 过载。
4. **数值确定性与契约完整性**：
   - `tests/unit/solver-pool.test.ts`（10/10）实测验证：缓存开/关数值完全一致、`I04` 并发 `1 / 2 / 4` 逐位一致、在途去重与单调用方 `AbortSignal` 隔离、失败/超时/取消/异常结果不入缓存且释放槽位、首行 `.` 指令与单行片段防误剥离、LRU 条目与字节预算淘汰、缓存命中后 Case ID / 指标 / 诊断归因 / 波形包络完全独立，以及 `dispose()` 队列等待者以 `CANCELLED` 干净拒绝。

---

## 2. 集成版 npm 包瘦身、E03 独立干净安装烟雾门禁与 10 基准 WASM 校验（`8a5c6d2` 实测）

### 2.1 `npm pack --dry-run` 分发包瘦身前后对比（真实实测）

- **执行日期**：`2026-12-21` ｜ **运行环境**：Node.js `v24.21.0`（`win32/x64`）
- **瘦身手段**：在 `package.json` 中收紧 `files` 白名单为 `["dist/*.js", "dist/*.d.ts", "assets/", "schemas/"]`（自动附带 `package.json`、`README.md`、`LICENSE`），保持源码构建 `tsup.config.ts` 的本地调试 sourcemap 与 `prepare-assets.mjs` 本地 `dist/` 资产复制不变，仅在 npm 分发 tarball 中剔除全部 4 个 `dist/*.map`、15 个重复 `dist/assets/**` 与 3 个重复 `dist/schemas/**`。

| 阶段 / 提交 | 文件数 | 压缩包体积 (`packedBytes`) | 相对 `1c9d36f` | 解压体积 (`unpackedBytes`) | 相对 `1c9d36f` | 打包内容摘要 |
|---|---:|---:|---:|---:|---:|---|
| **Baseline（Phase 4 瘦身前）** `1c9d36f` | `48` | `1,037,687 B` (`1.04 MB`) | `基线` | `5,418,820 B` (`5.42 MB`) | `基线` | 含 4 个 `dist/*.map`、15 个重复 `dist/assets/**`、3 个重复 `dist/schemas/**` |
| **Part B 独立瘦身验证** `840307f` | `26` | `398,482 B` (`398.5 kB`) | **`-61.6%`** | `1,887,277 B` (`1.89 MB`) | **`-65.2%`** | 仅保留 `dist/*.{js,d.ts}`、根目录 `assets/`、`schemas/`、`README.md`、`LICENSE`、`package.json` |
| **Phase 5 集成基线（A+B+C+D 合入）** `8a5c6d2` | **`26`** (`-45.8%`) | **`429,722 B`** (`429.7 kB`) | **`-58.6%`** | **`2,023,327 B`** (`2.02 MB`) | **`-62.7%`** | 合入 `SolverPool`、中文决策工作台与 `compare` 后仍保持 `26` 文件（0 `.map`、0 重复 `dist/assets` 与 `dist/schemas`） |

> 注：集成版 `8a5c6d2` 中 26 个入包文件逐项核对如下：`LICENSE`（`1,088 B`）、`README.md`（`37,689 B`）、`package.json`（`1,186 B`）、5 个编译入口与声明（`dist/cli.js`、`dist/index.js`、`dist/worker.js`、`dist/chunk-3HWSJMAJ.js`、`dist/index.d.ts`）、13 个模型资产（`assets/models/manifest.json` + 12 类宏模型）、2 个离线报告资产（`assets/report/styles.css`、`assets/report/workbench.js`）、3 个 JSON Schema（`sim-spec.v1`、`result.v1`、`fault-injection.v1`）。在 Part E 更新根目录 `README.md`（`37,689 B → 44,884 B`，`docs/*` 与 `CHANGELOG.md` 不入 npm 包）后，完整 A+B+C+D+E 树的 `npm pack --dry-run` 保持 **`26` 文件**、压缩包 **`432,236 B`**（`-58.3%` vs `1c9d36f`）、解压 **`2,030,522 B`**（`-62.5%` vs `1c9d36f`）。

---

### 2.2 集成版 `npm run verify:e03` 中文+空格隔离目录干净安装实测（`8a5c6d2`）

- **执行命令**：`npm run verify:e03`（`node scripts/verify-pack-e03.mjs`）
- **退出码**：**`0`** ｜ **脚本内耗时**：**`37.63 s`**（`37,630 ms`，外层 Stopwatch `38,240 ms`）
- **隔离工作目录**：仓库根目录外临时路径 `SpiceGuard E03 干净测试-1797860191982-3108ce87`（同时含中文字符与空格），`installMode: "prefer-offline"`，安装结束后自动清理且仓库根目录 **0 个 `.tgz` 残留**。

| 验证环节 | 实测结果（`8a5c6d2`） | 关键断言与跨模块协同观察 |
|---|---|---|
| **Tarball 结构与 bin 垫片** | `eprj3-spice-guard-0.1.0.tgz`（`26` 文件 / `429,722 B` / 解压 `2,023,327 B`） | 0 `.map`、0 `dist/assets`、0 `dist/schemas`、`dist/cli.js` 含 `#!/usr/bin/env node`、`node_modules/.bin/spice-guard.cmd` 存在 |
| **CLI `--version` & `doctor --json`** | `0.1.0`；`ok=true`，`vOutAt5ms = 4.966426 V`（`75` pts） | 脱离源码仓库后 WASM Worker 正常启动与自检 |
| **CLI `validate`（Case 1 & Case 3）** | Case 1 退出 `0`（`solverCalls=0`）；Case 3 退出 `2`（`solverCalls=0`, `UNMODELED_COMPONENT`） | 异常样本严格 0 求解拦截 |
| **CLI `analyze --joint --pareto --mc-samples 16 --concurrency 2 --html --json`** | 退出 `1`（`status="fail"`, `completeness="complete"`），**`541` 次求解**，离线 HTML **`481,450 B`** | 较 Part B 独立运行（`546` 次 / `463,190 B`）同时体现 **Part A 缓存节省 5 次重复求解**与 **Part C 一页纸中文决策卡**，且含 `0` 条 `http(s)://` 外链 |
| **CLI `fault --auto --max-faults 6 --concurrency 2 --json`** | 退出 `1`（`status="blindspot"`），`6` 项故障 / `5` 次求解，`readOnlyGuaranteed=true` | 隔离复制的 Case 1 工程只读无篡改 |
| **外部 ESM SDK 全量加载与运行** | `dist/worker.js`（`75` pts）、`12` 类模型 + `manifest.json` 均解析自已安装 `node_modules/.../assets/models`、2 份报告资产（0 外链）、3 份 JSON Schema 解析通过；`analyzeProject` `68` 次求解（较无缓存 `73` 节省 5 次）、`runFaultInjection` `3` 故障/`4` 求解、`renderHtmlReport` **`419,339 B`**（`0` 外链） | 证明 `assets/` 与 `schemas/` 零回指源码仓库，单份安装目录完全自包含 |

---

### 2.3 Part D · 10 基准 WASM-only 本机校验与远端 CI 待触发状态（`8a5c6d2`）

- **执行命令**：`node scripts/verify-native-ngspice.mjs --wasm-only`（调用编译后的 `dist/index.js`，退出码 **`0`**）
- **本机 `doctor --json` 环境探针**：`Node v24.21.0`，`eecircuit-engine (ngspice WASM)` `vOutAt5ms=4.966426 V`（`75` pts, `23.49 ms`）；`lceda-pro 4.1.128.eafc08c8` 已连通（`HALF_OFFLINE`, 0 warnings）；`nativeNgspice.available = false`（本机 Windows 未安装原生 `ngspice` 二进制）。
- **10/10 WASM 基准与 18/18 工程指标实测明细**（全部 `missingVars = 0`）：

| # | 基准 ID | 分析类型 | WASM 采样点 | 缺失变量 | 工程指标校验 | WASM-only 结论 |
|---:|---|---|---:|---:|---:|---|
| 1 | `golden-rc-tran` | `.tran` | `522` | `0` | `0/0` | **PASS** |
| 2 | `golden-rc-ac` | `.ac` | `81` | `0` | `0/0` | **PASS** |
| 3 | `golden-divider-dc` | `.dc` | `1` | `0` | `0/0` | **PASS** |
| 4 | `golden-divider-op` | `.op` | `1` | `0` | `0/0` | **PASS** |
| 5 | `case1-555-breathing` | `.tran` | `2,017` | `0` | `5/5` | **PASS** |
| 6 | `case2-active-filter-ac` | `.ac` | `401` | `0` | `2/2` | **PASS** |
| 7 | `case2-tl431-tran` | `.tran` | `170` | `0` | `3/3` | **PASS** |
| 8 | `stranger-01-multisheet-ldo-opamp` | `.op` | `1` | `0` | `2/2` | **PASS** |
| 9 | `stranger-02-mosfet-zener-mixed-gnd` | `.tran` | `248` | `0` | `4/4` | **PASS** |
| 10 | `stranger-03-dual-opamp-8pin` | `.ac` | `161` | `0` | `2/2` | **PASS** |

- **远端 CI 与原生 `ngspice` 交叉校准实测结论（已推送验证通过，`2026-12-22`）**：
  - **主 CI 四矩阵（`.github/workflows/ci.yml`，Run `#51036017430`，提交 `bafbf4d`）**：**4/4 全绿、0 项 Node 20 弃用告警**——`verify (windows-latest, 24)` (`8m43s`)、`verify (windows-latest, 20)` (`6m31s`)、`verify (ubuntu-latest, 24)` (`8m10s`)、`verify (ubuntu-latest, 20)` (`7m32s`)，四平台均完整跑通 `npm run check`（280/280）与 `npm run verify:e03` 中文+空格隔离安装冒烟；
  - **10 基准原生 `ngspice` 交叉校准（`.github/workflows/regression.yml`，Run `#51036020330`，Job `157571912824`，`ubuntu-latest` + `ngspice-45.2` + Node `v24.24.0`）**：**10/10 基准全部 PASS（25s）、18/18 工程指标全部 PASS**，全量跨后端最大相对误差 **`1.329e-11`**（11–16 位有效数字吻合），脱敏完整校准报告已归档至 [native-ngspice-cross-calibration.md](native-ngspice-cross-calibration.md) 与 [native-ngspice-cross-calibration.json](native-ngspice-cross-calibration.json)。

