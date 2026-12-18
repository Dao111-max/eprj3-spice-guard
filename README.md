# SpiceGuard 电路极限仿真助手（`eprj3-spice-guard`）

#嘉立创EDA AI生态热身赛

> **面向嘉立创 EDA 专业版 `.eprj3` 工程的电路极限边界搜寻、蒙特卡洛良率分析与 CLI 参数修正闭环工具。**  
> 参赛赛道：**工具生态赛道（插件 / CLI / SDK / 脚本）** ｜ 对标官方选题：**AI 辅助电路仿真**  
> `v0.1.0` 已跑通 WASM 单网表求解原型（`doctor` / `sim`）。后续按双层测试演进：先以 RC 低通与带负载分压器作为微伏级黄金解析解校准基线，再全面落地立项承诺的 **555 呼吸灯**、**二阶有源滤波+稳压基准** 与 **异常安全拦截** 三大 `.eprj3` 案例，详见 [开发规划与目录结构](docs/project-plan.md)。

---

## 一、 解决什么工程痛点

在硬件设计中，原理图与 PCB 通过 DRC 只代表“连通与间距合规”，并不保证批量打样和极端工况下性能稳定：

1. **普通立创 `.eprj3` 工程不能直接仿真**：实际工程器件普遍缺少现成 SPICE 模型与容差/温漂配置，人工改网表门槛高；
2. **手工调参极易漏判临界拐点**：阻容 ±1%~±20% 容差、温度变化（`-20℃ ~ 85℃`）和负载跳变叠加时，电路往往只在某一组偏置角失效；
3. **改完参数无法闭环回工程复验**：算出的新阻容值往往靠人工重新敲回原理图，缺少“自动算修正值 → 写回 `.eprj3` 副本 → `format validate` + 复跑全角仿真”的安全闭环。

**`SpiceGuard` 核心流水线**：`.eprj3` 静态解析 + `lceda-pro` 网表对账 → 模型与参考点校验 → 真实 SPICE 求解（`.tran` / `.ac` / `.step` / Monte Carlo）→ 二分搜索临界失效边界 + OAT/Spearman 灵敏度根因归因 → 按 E24/E96 标称值写回工程副本并复验对比。

---

## 二、开发环境与命令

- **源码开发与构建**：当前构建依赖 `tsup@9.0.0`，推荐 Node.js `>= 22.18`（本机验证环境为 `v24.21.0`，`npm run check` 全通）；`package.json` 目标运行引擎 `engines.node >= 20.0.0` 将在 W1 统一工具链兼容方案后由 CI 实测把关。
- **EDA 联动（可选增强）**：嘉立创 EDA 专业版 `lceda-pro` CLI（已在本机验证 `4.1.128.eafc08c8`）；纯离线仿真核可在无桌面客户端环境下独立运行 `.cir` 求解与 HTML 报告生成。

```powershell
# 仓库初始化、类型检查、打包与测试命令
npm install
npm run typecheck
npm run build
npm test

# CLI 子命令：
# 1. 探测本机 SPICE WASM 求解器与运行环境（已可用）
#    node dist/cli.js doctor
# 2. 直接运行标准 SPICE 网表（.cir / .sp）
#    node dist/cli.js sim <netlist.cir>
# 3. 规划中：对真实 .eprj3 工程执行极限角、蒙特卡洛与边界搜索
#    node dist/cli.js analyze <eprj3_dir> --spec <sim_spec.json> --html out/report.html
# 4. 规划中：将推荐 E24/E96 参数写回工程副本并跑 format validate + 复验对比
#    node dist/cli.js fix <eprj3_dir> --spec <sim_spec.json> --out-project out/fixed_copy --verify
```

---

## 三、 目标验收表（P0 85% + P1 15%）

| 编号 | 级别 | 权重 | 验收目标 | 当前状态 | 规划测试覆盖 |
|---|---|---|---|---|---|
| **T1** | P0 | 20% | `.eprj3` 拓扑解析、网表对账与模型/浮空节点拦截 | 🚧 规划中 | Case 1 / Case 3 |
| **T2** | P0 | 20% | 真实 SPICE `.tran` / `.ac` / ≥200 次蒙特卡洛良率与 `Cpk` 统计 | 🚧 规划中 | Case 1 / Case 2 |
| **T3** | P0 | 20% | 临界温度/负载/容差边界二分搜寻与器件级灵敏度根因归因 | 🚧 规划中 | Case 1 / Case 2 |
| **T4** | P0 | 15% | E24/E96 修正写回 `lceda-pro` 副本、`format validate` 0 Error 与复验对比 | 🚧 规划中 | Case 1 / Case 2 |
| **T5** | P0 | 10% | 离线单文件 HTML 交互波形/龙卷风图工作台与可复现 `.cir` 包导出 | 🚧 规划中 | Case 1 / Case 2 |
| **T6** | P1 | 15% | 多模型 `SimSpec` 转译/根因解读（目标 8 家厂商）与无 Key 确定性降级 | 🚧 规划中 | Case 1 ~ Case 3 |

---

## 四、仓库目录结构

当前原型的主要文件如下。完整的 [目标目录树](docs/project-plan.md#一目标目录结构)、[双层测试用例](docs/project-plan.md#42-双层工程测试与正式验收案例) 和 [CI/CD 精简策略](docs/project-plan.md#五cicd-与实机验证策略热身赛轻量精简版) 随 7 周排期逐步落地：

```text
eprj3-spice-guard/
├── src/
│   ├── cli.ts              # doctor 与 sim 命令入口
│   ├── index.ts            # SDK 公开入口
│   └── spice/              # 网表校验、求解器接口、WASM 适配器
├── tests/
│   └── wasm-spice.test.ts  # 真实 WASM SPICE 求解器测试（4/4 通过）
├── docs/
│   └── project-plan.md     # 架构契约、双层案例、CI/CD 与 7 周绝对日期排期
├── package.json            # ESM、CLI、SDK 与 npm 脚本
├── package-lock.json       # 依赖版本锁文件
├── tsconfig.json           # TypeScript 严格检查
├── tsup.config.ts          # CLI 与 SDK 打包配置
├── README.md
└── LICENSE
```

> 开源协议：[MIT License](LICENSE)
