import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import {
  WasmSpiceSolver,
  findVariable,
  type SpiceComplexNumber,
} from "../src/index.js";

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures"
);

const solver = new WasmSpiceSolver({ defaultTimeoutMs: 15_000 });

after(async () => {
  await solver.dispose();
});

async function readFixture(relativePath: string): Promise<string> {
  return readFile(path.join(FIXTURES_DIR, relativePath), "utf8");
}

function linearInterpolateReal(
  xs: readonly number[],
  ys: readonly number[],
  targetX: number
): number {
  assert.equal(xs.length, ys.length, "Array lengths must match");
  assert.ok(xs.length >= 2, "Need at least 2 points to interpolate");

  const tolerance = Math.max(1e-12, Math.abs(targetX) * 1e-6);
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    const y = ys[i];
    if (x !== undefined && y !== undefined && Math.abs(x - targetX) <= tolerance) {
      return y;
    }
  }

  for (let i = 0; i < xs.length - 1; i++) {
    const x0 = xs[i];
    const x1 = xs[i + 1];
    const y0 = ys[i];
    const y1 = ys[i + 1];
    if (
      x0 === undefined ||
      x1 === undefined ||
      y0 === undefined ||
      y1 === undefined
    ) {
      continue;
    }
    if (x0 <= targetX && targetX <= x1) {
      const span = x1 - x0;
      assert.ok(span > 0, `Expected strictly increasing x around ${targetX}`);
      const t = (targetX - x0) / span;
      return y0 + t * (y1 - y0);
    }
  }

  assert.fail(
    `Target ${targetX} is outside sampled range [${xs[0]}, ${xs[xs.length - 1]}]`
  );
}

function linearInterpolateComplex(
  xs: readonly number[],
  ys: readonly SpiceComplexNumber[],
  targetX: number
): SpiceComplexNumber {
  const reals = ys.map((c) => c.real);
  const imgs = ys.map((c) => c.img);
  return {
    real: linearInterpolateReal(xs, reals, targetX),
    img: linearInterpolateReal(xs, imgs, targetX),
  };
}

test("I01: RC low-pass transient step response matches analytical curve", async () => {
  const netlist = await readFixture("rc-lowpass/tran-step.cir");
  const result = await solver.run(netlist);

  assert.equal(result.dataType, "real");
  assert.equal(result.analysis, "tran");

  const timeVar = findVariable(result, "time");
  const outVar = findVariable(result, "v(out)");
  assert.ok(timeVar, "Expected time variable");
  assert.ok(outVar, "Expected v(out) variable");
  assert.ok(timeVar.values.length > 50, "Expected > 50 transient points");

  for (let i = 0; i < timeVar.values.length; i++) {
    const t = timeVar.values[i];
    const v = outVar.values[i];
    assert.ok(t !== undefined && Number.isFinite(t), `Expected finite time at ${i}`);
    assert.ok(v !== undefined && Number.isFinite(v), `Expected finite v(out) at ${i}`);
    if (i > 0) {
      const prev = timeVar.values[i - 1]!;
      assert.ok(
        t > prev,
        `Expected strictly monotonic time: time[${i}]=${t} <= time[${i - 1}]=${prev}`
      );
    }
  }

  const v1ms = linearInterpolateReal(timeVar.values, outVar.values, 0.001);
  const expected1ms = 5 * (1 - Math.exp(-1));
  assert.ok(
    Math.abs(v1ms - expected1ms) <= 0.02,
    `Expected v(out)@1ms within 0.02V of ${expected1ms.toFixed(6)}V, got ${v1ms.toFixed(6)}V`
  );

  const v5ms = linearInterpolateReal(timeVar.values, outVar.values, 0.005);
  const expected5ms = 5 * (1 - Math.exp(-5));
  assert.ok(
    Math.abs(v5ms - expected5ms) <= 0.02,
    `Expected v(out)@5ms within 0.02V of ${expected5ms.toFixed(6)}V, got ${v5ms.toFixed(6)}V`
  );
});

test("I02: RC low-pass AC sweep matches -3 dB magnitude and -45 deg phase at 1 kHz", async () => {
  const netlist = await readFixture("rc-lowpass/ac-1khz.cir");
  const result = await solver.run(netlist);

  assert.equal(result.dataType, "complex");
  assert.equal(result.analysis, "ac");

  const freqVar = findVariable(result, "frequency");
  const outVar = findVariable(result, "v(out)");
  assert.ok(freqVar, "Expected frequency variable");
  assert.ok(outVar, "Expected v(out) variable");

  const freqs = freqVar.values.map((c) => c.real);
  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i];
    const v = outVar.values[i];
    assert.ok(f !== undefined && Number.isFinite(f), `Expected finite frequency at ${i}`);
    assert.ok(
      v !== undefined && Number.isFinite(v.real) && Number.isFinite(v.img),
      `Expected finite complex voltage at ${i}`
    );
  }

  const h10Hz = linearInterpolateComplex(freqs, outVar.values, 10);
  const mag10Hz = Math.hypot(h10Hz.real, h10Hz.img);
  assert.ok(mag10Hz > 0.99, `Expected |H(10Hz)| > 0.99, got ${mag10Hz}`);

  const h1kHz = linearInterpolateComplex(freqs, outVar.values, 1000);
  const mag1kHz = Math.hypot(h1kHz.real, h1kHz.img);
  const phase1kHzDeg = (Math.atan2(h1kHz.img, h1kHz.real) * 180) / Math.PI;
  assert.ok(
    Math.abs(mag1kHz - 0.7071) <= 0.01,
    `Expected |H(1kHz)| within 0.7071 +/- 0.01, got ${mag1kHz}`
  );
  assert.ok(
    Math.abs(phase1kHzDeg - -45) <= 1,
    `Expected phase(1kHz) within -45 +/- 1 deg, got ${phase1kHzDeg}`
  );

  const h100kHz = linearInterpolateComplex(freqs, outVar.values, 100_000);
  const mag100kHz = Math.hypot(h100kHz.real, h100kHz.img);
  assert.ok(mag100kHz < 0.02, `Expected |H(100kHz)| < 0.02, got ${mag100kHz}`);
});

test("divider load fixtures calibrate min-620, max-1200, and candidate-910-worst", async () => {
  const cases = [
    {
      file: "divider-load/load-min-620.cir",
      expected: 1.91358,
      passesThreshold: false,
    },
    {
      file: "divider-load/load-max-1200.cir",
      expected: 2.727273,
      passesThreshold: true,
    },
    {
      file: "divider-load/candidate-910-worst.cir",
      expected: 2.014164,
      passesThreshold: true,
    },
  ] as const;

  for (const entry of cases) {
    const netlist = await readFixture(entry.file);
    const result = await solver.run(netlist);
    assert.equal(result.dataType, "real");
    assert.equal(result.analysis, "dc");

    const vOut = findVariable(result, "v(out)")?.values[0];
    assert.ok(vOut !== undefined && Number.isFinite(vOut), `Missing v(out) for ${entry.file}`);
    assert.ok(
      Math.abs(vOut - entry.expected) <= 0.001,
      `Expected ${entry.file} v(out)=${entry.expected} +/- 0.001V, got ${vOut}`
    );
    if (entry.passesThreshold) {
      assert.ok(vOut >= 2.0, `Expected ${entry.file} >= 2.0V, got ${vOut}`);
    } else {
      assert.ok(vOut < 2.0, `Expected ${entry.file} < 2.0V, got ${vOut}`);
    }
  }
});

test("thermal drift: resistor tc1= matches analytical formula with .options tnom=25", async () => {
  const temps = [-20, 25, 85] as const;
  const outputs: number[] = [];

  for (const temp of temps) {
    const netlist = [
      `Resistor Thermal Drift (${temp}C)`,
      "V1 in 0 DC 5",
      "R1 in out 1k tc1=0.002",
      "R2 out 0 1k",
      ".options tnom=25",
      `.temp ${temp}`,
      ".op",
      ".end",
    ].join("\n");

    const result = await solver.run(netlist);
    assert.equal(result.dataType, "real");
    const vOut = findVariable(result, "v(out)")?.values[0];
    assert.ok(vOut !== undefined && Number.isFinite(vOut), `Missing v(out) at ${temp}C`);

    const expected = (5 * 1000) / (1000 * (1 + 0.002 * (temp - 25)) + 1000);
    assert.ok(
      Math.abs(vOut - expected) <= 0.001,
      `Expected v(out)@${temp}C=${expected.toFixed(6)}V +/- 0.001V, got ${vOut.toFixed(6)}V`
    );
    outputs.push(vOut);
  }

  assert.ok(
    outputs[0]! > outputs[1]! && outputs[1]! > outputs[2]!,
    `Expected strictly decreasing voltage with temperature, got ${outputs.join(", ")}`
  );
});

test("thermal drift: silicon diode junction equation exhibits negative temperature coefficient", async () => {
  const temps = [-20, 25, 85] as const;
  const vfs: number[] = [];

  for (const temp of temps) {
    const netlist = [
      `Diode Thermal Drift (${temp}C)`,
      "I1 0 out DC 1m",
      "D1 out 0 DMOD",
      ".model DMOD D(IS=1e-14 N=1)",
      `.temp ${temp}`,
      ".op",
      ".end",
    ].join("\n");

    const result = await solver.run(netlist);
    assert.equal(result.dataType, "real");
    const vf = findVariable(result, "v(out)")?.values[0];
    assert.ok(vf !== undefined && Number.isFinite(vf), `Missing Vf at ${temp}C`);
    vfs.push(vf);
  }

  const [vfNeg20, vf25, vf85] = vfs as [number, number, number];
  assert.ok(
    vfNeg20 > vf25 && vf25 > vf85,
    `Expected Vf(-20C) > Vf(25C) > Vf(85C), got ${vfNeg20}, ${vf25}, ${vf85}`
  );

  const avgSlope = (vf85 - vfNeg20) / 105;
  assert.ok(
    avgSlope >= -0.0025 && avgSlope <= -0.0012,
    `Expected average diode slope in [-0.0025, -0.0012] V/C, got ${avgSlope}`
  );
});
