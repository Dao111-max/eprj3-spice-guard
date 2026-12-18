# SpiceGuard 电路极限仿真助手（`eprj3-spice-guard`）

#嘉立创EDA AI生态热身赛

> **面向嘉立创 EDA 专业版 `.eprj3` 工程的电路极限边界搜寻、蒙特卡洛良率分析与 CLI 参数修正闭环工具。**  
> 参赛赛道：**工具生态赛道（插件 / CLI / SDK / 脚本）** ｜ 对标官方选题：**AI 辅助电路仿真** ｜ 报名状态：**已完成官网项目报名（`2026-12-18`）**  
> `v0.1.0`（W1 基线已于 `2026-12-18` 完成）已落地独立 `worker_threads` 隔离的 WASM SPICE 求解核（`doctor` / `sim`，支持硬超时强杀与 `AbortSignal` 取消且主线程 `fetch` 零污染）、`netlist.ts` 参考地 `0` 与外部指令注入校验、Node 20/24 兼容构建链（`tsup@8` + `typescript@5.x`）、GitHub Actions 跨平台 CI 工作流，以及 RC 低通/分压器/温漂黄金解析解校准基线（**22/22 测试通过**）。后续按双层测试演进，逐步落地立项承诺的 **555 呼吸灯**、**二阶有源滤波+稳压基准** 与 **异常安全拦截** 三大 `.eprj3` 案例，详见 [开发规划与目录结构](docs/project-plan.md)。

---

## 一、 解决什么工程痛点

在硬件设计中，原理图与 PCB 通过 DRC 只代表“连通与间距合规”，并不保证批量打样和极端工况下性能稳定：

1. **普通立创 `.eprj3` 工程不能直接仿真**：实际工程器件普遍缺少现成 SPICE 模型与容差/温漂配置，人工改网表门槛高；
2. **手工调参极易漏判临界拐点**：阻容 ±1%~±20% 容差、温度变化（`-20℃ ~ 85℃`）和负载跳变叠加时，电路往往只在某一组偏置角失效；
3. **改完参数无法闭环回工程复验**：算出的新阻容值往往靠人工重新敲回原理图，缺少“自动算修正值 → 写回 `.eprj3` 副本 → `format validate` + 复跑全角仿真”的安全闭环。

**`SpiceGuard` 核心流水线**：`.eprj3` 静态解析 + `lceda-pro` 网表对账 → 模型与参考点校验 → 真实 SPICE 求解（`.tran` / `.ac` / `.step` / Monte Carlo）→ 二分搜索临界失效边界 + OAT/Spearman 灵敏度根因归因 → 按 E24/E96 标称值写回工程副本并复验对比。

---

## 二、开发环境与命令

- **源码开发与构建**：构建工具链（`tsup@^8.5.1` + `typescript@^5.9.3`）已于 `2026-12-18` 完成 Node 20/24 兼容对齐，直接支持 Node.js `>= 20.0.0`（本机验证环境为 `v24.21.0`，CI 矩阵覆盖 Ubuntu/Windows × Node `20` / `24`）。
- **EDA 联动（可选增强）**：嘉立创 EDA 专业版 `lceda-pro` CLI（已在本机验证 `4.1.128.eafc08c8`）；纯离线仿真核可在无桌面客户端环境下独立运行 `.cir` 求解与自动化测试。

```powershell
# 仓库初始化、类型检查、打包与测试命令（当前 22/22 通过）
npm install
npm run typecheck
npm run build
npm test
npm run check

# CLI 子命令：
# 1. 探测本机 SPICE WASM 求解器与运行环境（已可用）
#    node dist/cli.js doctor [--json]
# 2. 直接运行标准 SPICE 网表（.cir / .sp，已可用）
#    node dist/cli.js sim <netlist.cir> [--json] [--timeout <ms>]
# 3. 规划中：对真实 .eprj3 工程执行极限角、蒙特卡洛与边界搜索
#    node dist/cli.js analyze <eprj3_dir> --spec <sim_spec.json> --html out/report.html
# 4. 规划中：将推荐 E24/E96 参数写回工程副本并跑 format validate + 复验对比
#    node dist/cli.js fix <eprj3_dir> --spec <sim_spec.json> --out-project out/fixed_copy --verify
```

---

## 三、 目标验收表（P0 85% + P1 15%）

| 编号 | 级别 | 权重 | 验收目标 | 当前状态 | 规划测试覆盖 |
|---|---|---|---|---|---|
| **T1** | P0 | 20% | `.eprj3` 拓扑解析、网表对账与模型/浮空节点拦截 | 🚧 规划中（底层网表参考地 `0` 与指令注入校验已完成） | Case 1 / Case 3 |
| **T2** | P0 | 20% | 真实 SPICE `.tran` / `.ac` / ≥200 次蒙特卡洛良率与 `Cpk` 统计 | 🚧 进行中（W1 Worker 求解核与 RC/分压器/温漂黄金校准 22/22 已通过） | Case 1 / Case 2 |
| **T3** | P0 | 20% | 临界温度/负载/容差边界二分搜寻与器件级灵敏度根因归因 | 🚧 规划中 | Case 1 / Case 2 |
| **T4** | P0 | 15% | E24/E96 修正写回 `lceda-pro` 副本、`format validate` 0 Error 与复验对比 | 🚧 规划中 | Case 1 / Case 2 |
| **T5** | P0 | 10% | 离线单文件 HTML 交互波形/龙卷风图工作台与可复现 `.cir` 包导出 | 🚧 规划中 | Case 1 / Case 2 |
| **T6** | P1 | 15% | 多模型 `SimSpec` 转译/根因解读（目标 8 家厂商）与无 Key 确定性降级 | 🚧 规划中 | Case 1 ~ Case 3 |

---

## 四、仓库目录结构

当前 W1 基线（`2026-12-18`）的主要文件如下。完整的 [目标目录树](docs/project-plan.md#一目标目录结构)、[双层测试用例](docs/project-plan.md#42-双层工程测试与正式验收案例) 和 [CI/CD 精简策略](docs/project-plan.md#五cicd-与实机验证策略热身赛轻量精简版) 随 7 周排期逐步落地：

```text
eprj3-spice-guard/
├── .github/
│   └── workflows/
│       └── ci.yml                       # Ubuntu/Windows × Node 20/24 持续集成工作流
├── src/
│   ├── cli.ts                           # doctor 与 sim 命令入口
│   ├── index.ts                         # SDK 公开入口
│   └── spice/
│       ├── types.ts                     # 求解器接口、实数/复数结果与错误码
│       ├── netlist.ts                   # 网表规范化、参考地 0 与外部指令注入校验
│       ├── wasm-solver.ts               # 串行队列、硬超时/AbortSignal 取消与 Worker 管控
│       └── worker.ts                    # 独立 worker_threads WASM 求解线程（主线程 fetch 零污染）
├── tests/
│   ├── fixtures/
│   │   ├── rc-lowpass/                  # RC 低通瞬态/交流黄金解析解网表
│   │   └── divider-load/                # 带负载分压器临界与修正校准网表
│   ├── golden-calibration.test.ts       # RC/分压器黄金校准与电阻/二极管温漂测试（5/5）
│   ├── netlist.test.ts                  # 网表结构、参考地 0 与指令注入拦截测试（10/10）
│   └── wasm-spice.test.ts               # WASM Worker 求解、并发隔离与超时/取消恢复测试（7/7）
├── docs/
│   └── project-plan.md                  # 架构契约、双层案例、CI/CD 与 7 周绝对日期排期
├── package.json                         # ESM、CLI、SDK、Node >=20 与 npm 脚本
├── package-lock.json                    # 依赖版本锁文件
├── tsconfig.json                        # TypeScript 5.x 严格检查
├── tsup.config.ts                       # CLI、SDK 与 Worker 三入口打包配置（tsup 8）
├── README.md
└── LICENSE
```

> 开源协议：[MIT License](LICENSE)
