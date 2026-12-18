# Case 3：异常工程与不可仿真边界安全拦截

本目录对应 [开发规划](../../docs/project-plan.md) 第 4.2 节 **Case 3**，提供三份独立、自包含的异常 `.eprj3` 工程样本，用于验证 SpiceGuard 在启动 SPICE 求解器之前的安全预检与错误定位能力：

- **统一硬约束**：三类异常场景在执行 `spice-guard validate` 时均须返回退出码 `2`、求解器调用次数 `solverCalls = 0`、零伪造波形、零工程写回。
- **独立可复现**：每份子案例均自带完整的 `.eprj3` 清单、`sch/Schematic1/Schematic1.ecfg`、`sch/Schematic1/P1.esch2`，以及对应的验证规格（`spec/sim-spec.json`）与预期拦截基线（`reference/expected.json`）。

## 子案例清单

| 子目录 | 异常类型 | 预期诊断码 | 关键诊断输出 | 预期退出码 / 求解次数 |
|---|---|---|---|---|
| `01-missing-model-ic/` | 含未建模专用 IC（`U1`，`CUSTOM_PMIC_X99`） | `UNMODELED_COMPONENT` | 标定位号 `U1`、器件型号 `CUSTOM_PMIC_X99`，并生成包含引脚编号、引脚名与连接网络的待填 `.subckt` 模板 | `2` / `0` |
| `02-missing-gnd/` | 缺失 `GND` 参考网络 | `MISSING_GROUND` | 拦截无参考地拓扑，列出当前工程中的孤立网络（`VIN`、`VOUT`、`RTN`） | `2` / `0` |
| `03-corrupted-dochead/` | 损坏的 `DOCHEAD` 记录流 | `CORRUPTED_DOCHEAD` | 精确输出相对文件路径 `sch/Schematic1/P1.esch2` 与 1-based 行号 `12` | `2` / `0` |

## 复现命令

先在仓库根目录完成构建（`npm run build`），随后依次执行以下三条校验命令：

### 1. 含未建模专用 IC（`01-missing-model-ic`）

```powershell
node dist/cli.js validate examples/03-invalid-guards/01-missing-model-ic/missing-model-ic.eprj3 --spec examples/03-invalid-guards/01-missing-model-ic/spec/sim-spec.json
node dist/cli.js validate examples/03-invalid-guards/01-missing-model-ic/missing-model-ic.eprj3 --spec examples/03-invalid-guards/01-missing-model-ic/spec/sim-spec.json --json
```

预期结果：退出码为 `2`，`solverCalls` 为 `0`，诊断包含 `UNMODELED_COMPONENT`（位号 `U1`），并输出 `CUSTOM_PMIC_X99` 的 `.subckt` 补全模板（含 `VIN`、`GND`、`VOUT`、`EN` 引脚及所连网络信息）。

### 2. 缺失 `GND` 参考网络（`02-missing-gnd`）

```powershell
node dist/cli.js validate examples/03-invalid-guards/02-missing-gnd/missing-gnd.eprj3 --spec examples/03-invalid-guards/02-missing-gnd/spec/sim-spec.json
node dist/cli.js validate examples/03-invalid-guards/02-missing-gnd/missing-gnd.eprj3 --spec examples/03-invalid-guards/02-missing-gnd/spec/sim-spec.json --json
```

预期结果：退出码为 `2`，`solverCalls` 为 `0`，诊断包含 `MISSING_GROUND`，并列出未接参考地的孤立网络 `VIN`、`VOUT`、`RTN`。

### 3. 损坏的 `DOCHEAD` 记录流（`03-corrupted-dochead`）

```powershell
node dist/cli.js validate examples/03-invalid-guards/03-corrupted-dochead/corrupted-dochead.eprj3
node dist/cli.js validate examples/03-invalid-guards/03-corrupted-dochead/corrupted-dochead.eprj3 --json
```

预期结果：退出码为 `2`，`solverCalls` 为 `0`，诊断包含 `CORRUPTED_DOCHEAD`，并精确定位至 `sch/Schematic1/P1.esch2` 第 `12` 行。
