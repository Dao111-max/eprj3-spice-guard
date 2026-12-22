# Native `ngspice` vs WASM Cross-Calibration Report

- **CI Provenance**: GitHub Actions `.github/workflows/regression.yml` · Run `#51036020330` (Job `157571912824`, `ubuntu-latest`) · Commit `bafbf4d` · Main CI `#51036017430` (4/4 PASS)

- **Status**: `passed` (**PASS**)
- **Executed (UTC)**: `2026-12-22T10:38:04.553Z`
- **Environment**: Node `v24.24.0` (`linux/x64`)
- **SDK Source**: `dist/index.js`
- **Native ngspice**: `available=true`, version=`ngspice-45.2`, source=`path`

## Summary

| Benchmark | Analysis | Points (WASM / Native) | Duration ms (WASM / Native) | Max Abs Err | Max Rel Err | Metrics | Result |
|---|---|---|---|---|---|---|---|
| Golden RC Step Transient (.tran) | `tran` | 522 / 522 | 25.26 / 19.99 | 2.309e-14 | 4.679e-15 | - | **PASS** |
| Golden RC Low-Pass AC (.ac) | `ac` | 81 / 81 | 5.24 / 14.16 | 4.336e-16 | 2.117e-15 | - | **PASS** |
| Golden Voltage Divider (.dc) | `dc` | 1 / 1 | 1.81 / 13.3 | 0 | 0 | - | **PASS** |
| Golden Voltage Divider (.op) | `op` | 1 / 1 | 1.36 / 12.47 | 0 | 0 | - | **PASS** |
| Case 1 - 555 Breathing LED Nominal (.tran) | `tran` | 2017 / 2017 | 161.03 / 67.19 | 1.332e-15 | 5.409e-16 | 5/5 | **PASS** |
| Case 2 - Sallen-Key Active Filter Nominal (.ac) | `ac` | 401 / 401 | 23.6 / 39.18 | 2.305e-14 | 3.344e-13 | 2/2 | **PASS** |
| Case 2 - TL431 Reference Load Step Nominal (.tran) | `tran` | 170 / 170 | 33.6 / 29.65 | 5.507e-13 | 1.112e-13 | 3/3 | **PASS** |
| Stranger 01 - Multi-Sheet LDO + OpAmp Nominal (.op) | `op` | 1 / 1 | 8.44 / 21.61 | 2.921e-11 | 1.329e-11 | 2/2 | **PASS** |
| Stranger 02 - NMOS + Zener + Split AGND/DGND Nominal (.tran) | `tran` | 248 / 248 | 7.07 / 20.42 | 1.090e-13 | 1.093e-13 | 4/4 | **PASS** |
| Stranger 03 - Dual OpAmp 8-Pin Active Filter + Buffer Nominal (.ac) | `ac` | 161 / 161 | 7.41 / 20.76 | 8.378e-14 | 4.760e-14 | 2/2 | **PASS** |

## Compiled Example Engineering Metric Agreement

| Benchmark | Limit ID | Probe | WASM | Native | Abs Err | Rel Err | Status |
|---|---|---|---|---|---|---|---|
| case1-555-breathing | `breathing-period` | `v(OUT_555)` | 3.075 s | 3.075 s | 8.882e-16 | 2.888e-16 | PASS |
| case1-555-breathing | `breathing-duty` | `v(OUT_555)` | 0.515446 ratio | 0.515446 ratio | 8.882e-16 | 1.723e-15 | PASS |
| case1-555-breathing | `ramp-peak-to-peak` | `v(V_RAMP)` | 1.23008 V | 1.23008 V | 1.954e-14 | 1.589e-14 | PASS |
| case1-555-breathing | `led3-peak` | `i(LED3)` | 0.00919518 A | 0.00919518 A | 1.308e-15 | 1.422e-13 | PASS |
| case1-555-breathing | `led3-modulation` | `i(LED3)` | 0.00889963 A | 0.00889963 A | 7.234e-16 | 8.128e-14 | PASS |
| case2-active-filter-ac | `filter-cutoff-hz` | `v(VOUT_FLT)` | 1065.7 Hz | 1065.7 Hz | 1.728e-11 | 1.622e-14 | PASS |
| case2-active-filter-ac | `filter-passband-gain` | `v(VOUT_FLT)` | -0.00263883 dB | -0.00263883 dB | 9.928e-14 | 9.928e-12 | PASS |
| case2-tl431-tran | `vref-steady-avg` | `v(VOUT_REF)` | 4.9518 V | 4.9518 V | 2.398e-14 | 4.843e-15 | PASS |
| case2-tl431-tran | `vref-loadstep-min` | `v(VOUT_REF)` | 4.95129 V | 4.95129 V | 1.155e-14 | 2.332e-15 | PASS |
| case2-tl431-tran | `vref-loadstep-max` | `v(VOUT_REF)` | 4.95214 V | 4.95214 V | 1.865e-13 | 3.766e-14 | PASS |
| stranger-01-multisheet-ldo-opamp | `ldo-vout-3v3` | `v(VDD_3V3)` | 3.29718 V | 3.29718 V | 8.882e-16 | 2.694e-16 | PASS |
| stranger-01-multisheet-ldo-opamp | `amp-vout-2x` | `v(VOUT_AMP)` | 2.19769 V | 2.19769 V | 2.921e-11 | 1.329e-11 | PASS |
| stranger-02-mosfet-zener-mixed-gnd | `nmos-off-drain` | `v(V_DRAIN)` | 12 V | 12 V | 3.906e-12 | 3.255e-13 | PASS |
| stranger-02-mosfet-zener-mixed-gnd | `nmos-on-drain` | `v(V_DRAIN)` | 0.00915856 V | 0.00915856 V | 6.939e-18 | 7.576e-16 | PASS |
| stranger-02-mosfet-zener-mixed-gnd | `zener-clamp-5v1` | `v(V_CLAMP)` | 5.09331 V | 5.09331 V | 0 | 0 | PASS |
| stranger-02-mosfet-zener-mixed-gnd | `agnd-tie-drop` | `v(AGND)` | 6.907e-6 V | 6.907e-6 V | 4.185e-18 | 2.093e-15 | PASS |
| stranger-03-dual-opamp-8pin | `dual-cutoff-hz` | `v(VOUT_BUF)` | 1066.18 Hz | 1066.18 Hz | 7.731e-12 | 7.251e-15 | PASS |
| stranger-03-dual-opamp-8pin | `dual-passband-gain` | `v(VOUT_BUF)` | 6.00675 dB | 6.00675 dB | 3.411e-13 | 5.678e-14 | PASS |

