# E01 · 本地受控 Windows `lceda-pro` 实机对账与副本写回验证证据

- **执行时间 (UTC)**：`2026-12-19T21:51:43.340Z`
- **Node.js**：`v24.21.0`（`win32/x64`）
- **EDA 客户端**：`lceda-pro` `4.1.128.eafc08c8`（`connected=true`, `versionMatch=true`, `mode=HALF_OFFLINE`）
- **总结果**：**PASS**

## 1. 安全护栏拒绝测试（原工程零写入）

| 检查项 | 预期 | 实际 | 状态 |
|---|---|---|---|
| Reject write to original project path | UNSAFE_WRITE_TARGET | UNSAFE_WRITE_TARGET | PASS |
| Reject write to subdirectory inside original | UNSAFE_WRITE_TARGET | UNSAFE_WRITE_TARGET | PASS |
| Reject --out-project without --confirm | exitCode=2, solverCalls=0 | exitCode=2, solverCalls=0 | PASS |

## 2. 普通网表双向对账与 Ngspice 仿真网表导出

| 工程 | 普通网表对账 | 器件 / 网络 | 差异数 | 已用地网别名 | Ngspice 导出 | 结论 |
|---|---|---|---|---|---|---|
| **Case 1 (555 breathing)** | Protel2 PASS | 25 / 19 | 0 | 无 | SKIPPED（标准 PCB 原理图未提供可用的仿真网表，本次未要求 Ngspice 导出） | PASS |
| **Case 2 (Active Filter + TL431)** | Protel2 PASS | 11 / 8 | 0 | 无 | SKIPPED（标准 PCB 原理图未提供可用的仿真网表，本次未要求 Ngspice 导出） | PASS |

## 3. 隔离副本写回与复验

副本写回通过要求原件 SHA-256 不变、属性已更新、持久化和文档一致性等待均成功。复验要求同规格、同种子，修正前失败且修正后通过。

| 案例 | 修改项 | 写回前对账 | 副本写回 | Format Validate | 磁盘重解析 | Before/After 复验 | 角点 · MC（前 → 后） | 结论 |
|---|---|---|---|---|---|---|---|---|
| Case 1 · 555 Breathing LED (R6 E24) | R6: 47kΩ -> 62 kΩ | PASS | PASS | PASS err=0, warn=1 | PASS | PASS | 9/18 · 170/200 → 18/18 · 200/200 | PASS |
| Case 2 · Sallen-Key LPF AC (R1 E96) | R1: 14.3kΩ -> 17.4 kΩ | PASS | PASS | PASS err=0, warn=0 | PASS | PASS | 6/12 · 161/200 → 12/12 · 200/200 | PASS |
| Case 2 · TL431 Ref Load Step (R_TOP E96) | R_TOP: 9.76kΩ -> 10 kΩ | PASS | PASS | PASS err=0, warn=0 | PASS | PASS | 8/12 · 155/200 → 12/12 · 200/200 | PASS |

