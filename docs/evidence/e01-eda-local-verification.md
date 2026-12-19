# E01 · 本地受控 Windows `lceda-pro` 实机对账与副本写回验证证据

- **执行时间 (UTC)**：`2026-12-19T11:40:03.121Z`
- **Node.js**：`v24.21.0`（`win32/x64`）
- **EDA 客户端**：`lceda-pro` `4.1.128.eafc08c8`（`connected=true`, `versionMatch=true`, `mode=HALF_OFFLINE`）
- **总结果**：**PASS**

## 1. 安全护栏拒绝测试（原工程零写入）

| 检查项 | 预期 | 实际 | 状态 |
|---|---|---|---|
| Reject write to original project path | UNSAFE_WRITE_TARGET | UNSAFE_WRITE_TARGET | PASS |
| Reject write to subdirectory inside original | UNSAFE_WRITE_TARGET | UNSAFE_WRITE_TARGET | PASS |
| Reject --out-project without --confirm | exitCode=2, solverCalls=0 | exitCode=2, solverCalls=0 | PASS |

## 2. 隔离副本写回、Format Validate 与修正前后复验（同规格同种子）

| 案例 | 修改项 | 原件 SHA-256 不变 | Persist & Consistent | Format Validate | 磁盘重解析 | Before Corners · MC | After Corners · MC | 结论 |
|---|---|---|---|---|---|---|---|---|
| Case 1 · 555 Breathing LED (R6 E24) | R6: 47kΩ -> 62 kΩ | YES | YES | ok=true, err=0, warn=1 | YES | 9/18 · 170/200 | 18/18 · 200/200 | PASS |
| Case 2 · Sallen-Key LPF AC (R1 E96) | R1: 14.3kΩ -> 17.4 kΩ | YES | YES | ok=true, err=0, warn=0 | YES | 6/12 · 161/200 | 12/12 · 200/200 | PASS |
| Case 2 · TL431 Ref Load Step (R_TOP E96) | R_TOP: 9.76kΩ -> 10 kΩ | YES | YES | ok=true, err=0, warn=0 | YES | 8/12 · 155/200 | 12/12 · 200/200 | PASS |

