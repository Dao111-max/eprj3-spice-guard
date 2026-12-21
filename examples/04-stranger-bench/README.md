# Stranger Project Benchmark Suite (`examples/04-stranger-bench`)

Four independent, realistic `.eprj3` projects designed to validate SpiceGuard generalization beyond the original seed cases (`01-555-breathing`, `02-active-filter-ref`, `03-invalid-guards`). Every schematic file carries complete PCB/BOM metadata (`Add into BOM`, `Convert to PCB`, `Footprint`, `Manufacturer Part`, `Supplier Part`, `Unique ID`) and is verified with local `lceda-pro format validate` (0 Error) and live `lceda-pro` Protel2 netlist reconciliation.

## Projects

| # | Directory | Circuit & Topology Stress Test | Built-in Models Exercised | Expected Outcome |
|---|---|---|---|---|
| 1 | `01-multisheet-ldo-opamp/` | 2-sheet schematic (`P1.esch2` AMS1117-3.3 LDO supply + `P2.esch2` MCP6001 2x non-inverting amplifier) linked across sheets via `VDD_3V3` & `GND` global net flags, with rotated (`90°`, `180°`, `270°`) and horizontally mirrored (`isMirror: true`) components | `LDO_3PIN` (`SG_LDO_3V3`), `OPAMP_5PIN` (`SG_OPAMP_5PIN`), `R`, `C` | Parse & Protel2 reconcile PASS; `.op` nominal/corners/MC PASS; `supplyScale` boundary search locates LDO dropout under-voltage threshold |
| 2 | `02-mosfet-zener-mixed-gnd/` | `AO3400` NMOS low-side switch (`DGND`) + `BZT52C5V1` 5.1 V Zener overvoltage clamp (`AGND`) with explicitly separated physical `AGND`/`DGND` nets bridged by a 0 Ω star-ground tie resistor `R_TIE` | `NMOS` (`SG_NMOS_GENERIC`), `ZENER` (`SG_ZENER_5V1`), `R` (incl. `0Ω` jumper -> `1 mΩ`), `C` | Parse & Protel2 reconcile PASS with `AGND`/`DGND` kept physically distinct (zero implicit ground folding); `.tran` switching + 5.1 V Zener clamp PASS across `-20°C..+85°C` |
| 3 | `03-dual-opamp-8pin/` | `LM358DR` 8-pin dual op-amp (`OPAMP_DUAL_8PIN`) two-stage Sallen-Key LPF (Ch A) + 2x non-inverting buffer (Ch B) | `OPAMP_DUAL_8PIN` (`SG_OPAMP_DUAL_8PIN`), `R`, `C` (X7R thermal derating) | Parse & Protel2 reconcile PASS; `.ac` frequency response exposes hot-corner X7R cutoff drift; joint worst-case search & Pareto multi-objective fix find feasible standard-series / C0G trade-offs |
| 4 | `04-unmodeled-mcu-reject/` | Realistic mixed board: modeled `AMS1117-3.3` LDO supply + unmodeled `STM32F103C8T6` MCU (`U2`, 8 pins wired to `VDD_3V3`, `GND`, `MCU_NRST`, `MCU_BOOT0`, `ADC_IN`, `PWM_OUT`, `UART_TX`, `UART_RX`) | `LDO_3PIN` (modeled), `STM32F103C8T6` (unmodeled guard) | Parse & Protel2 reconcile PASS; `validate` & `analyze` honestly reject with `exitCode: 2`, `solverCalls: 0`, `UNMODELED_COMPONENT` on `U2`, and ready-to-fill `.subckt STM32F103C8T6` template |

## Evidence

Full machine-verified parse, `lceda-pro format validate`, live `lceda-pro` Protel2 netlist reconciliation, and simulation benchmark evidence is recorded in:
- [phase4-stranger-benchmark.md](../../docs/evidence/phase4-stranger-benchmark.md)
- [phase4-stranger-benchmark.json](../../docs/evidence/phase4-stranger-benchmark.json)
