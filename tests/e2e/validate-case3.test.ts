import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  validateNetlist,
  validateProject,
  type MissingModelPinInfo,
  type SimSpec,
  type ValidationReport,
} from "../../src/index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const CASE3_DIR = join(REPO_ROOT, "examples", "03-invalid-guards");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");

function runCli(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, ["--import", "tsx", CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function readExpectedJson<T>(relativePath: string): Promise<T> {
  const raw = await readFile(join(CASE3_DIR, relativePath), "utf8");
  return JSON.parse(raw) as T;
}

test("Case 3-1 (01-missing-model-ic): SDK and CLI reject unmodeled IC with exit 2, 0 solver calls, and .subckt template", async () => {
  const projectPath = join(CASE3_DIR, "01-missing-model-ic", "missing-model-ic.eprj3");
  const specPath = join(CASE3_DIR, "01-missing-model-ic", "spec", "sim-spec.json");
  const expectedFile = await readExpectedJson<{
    expected: {
      ok: boolean;
      exitCode: number;
      solverCalls: number;
      requiredDiagnosticCodes: string[];
      expectedRef: string;
      expectedDeviceName: string;
      expectedPins: Array<{ pinNumber: string; pinName: string; net: string }>;
      requiresSubcktTemplate: boolean;
    };
  }>("01-missing-model-ic/reference/expected.json");

  // 1. SDK verification
  const report = await validateProject(projectPath, { specPath });
  assert.equal(report.ok, expectedFile.expected.ok);
  assert.equal(report.exitCode, 2);
  assert.equal(report.solverCalls, 0);
  assert.equal(report.summary.specValidated, true);
  assert.equal(report.summary.netlistCompiled, false);

  const unmodeledDiag = report.diagnostics.find((d) => d.code === "UNMODELED_COMPONENT");
  assert.ok(
    unmodeledDiag,
    `Expected UNMODELED_COMPONENT diagnostic, got: ${JSON.stringify(report.diagnostics)}`
  );
  assert.equal(unmodeledDiag.ref, expectedFile.expected.expectedRef);
  assert.match(unmodeledDiag.message, /CUSTOM_PMIC_X99/);

  assert.equal(report.missingModelTemplates.length, 1);
  const tpl = report.missingModelTemplates[0];
  if (!tpl) {
    assert.fail("Expected a missing model template for U1");
  }
  assert.equal(tpl.ref, "U1");
  assert.match(tpl.deviceName, /CUSTOM_PMIC_X99/);
  assert.match(tpl.template, /\.subckt\s+CUSTOM_PMIC_X99/i);
  assert.match(tpl.template, /\.ends\b/i);
  for (const pin of expectedFile.expected.expectedPins) {
    const matchedPin: MissingModelPinInfo | undefined = tpl.pins.find(
      (p) => p.pinNumber === pin.pinNumber
    );
    if (!matchedPin) {
      throw new Error(`Expected pin ${pin.pinNumber} (${pin.pinName}) in template pins`);
    }
    assert.equal(matchedPin.pinName, pin.pinName);
    assert.equal(matchedPin.netName, pin.net);
    assert.ok(
      tpl.template.includes(pin.pinName) && tpl.template.includes(pin.net),
      `Expected template text to include pin ${pin.pinName} and net ${pin.net}`
    );
  }

  // 2. CLI --json verification
  const jsonRun = runCli(["validate", projectPath, "--spec", specPath, "--json"]);
  assert.equal(jsonRun.status, 2, `CLI --json stderr: ${jsonRun.stderr}`);
  const cliReport = JSON.parse(jsonRun.stdout) as ValidationReport;
  assert.equal(cliReport.ok, false);
  assert.equal(cliReport.exitCode, 2);
  assert.equal(cliReport.solverCalls, 0);
  assert.ok(cliReport.diagnostics.some((d) => d.code === "UNMODELED_COMPONENT" && d.ref === "U1"));
  assert.equal(cliReport.missingModelTemplates.length, 1);

  // 3. CLI human-readable verification
  const humanRun = runCli(["validate", projectPath, "--spec", specPath]);
  assert.equal(humanRun.status, 2);
  assert.match(humanRun.stdout, /UNMODELED_COMPONENT/);
  assert.match(humanRun.stdout, /\[ref=U1\]/);
  assert.match(humanRun.stdout, /\.subckt\s+CUSTOM_PMIC_X99/i);
  assert.match(humanRun.stdout, /solverCalls=0/);
});

test("Case 3-2 (02-missing-gnd): SDK and CLI reject missing ground with exit 2, 0 solver calls, and isolated nets", async () => {
  const projectPath = join(CASE3_DIR, "02-missing-gnd", "missing-gnd.eprj3");
  const specPath = join(CASE3_DIR, "02-missing-gnd", "spec", "sim-spec.json");
  const expectedFile = await readExpectedJson<{
    expected: {
      ok: boolean;
      exitCode: number;
      solverCalls: number;
      requiredDiagnosticCodes: string[];
      expectedIsolatedNets: string[];
    };
  }>("02-missing-gnd/reference/expected.json");

  // 1. SDK verification
  const report = await validateProject(projectPath, { specPath });
  assert.equal(report.ok, expectedFile.expected.ok);
  assert.equal(report.exitCode, 2);
  assert.equal(report.solverCalls, 0);
  assert.equal(report.summary.netlistCompiled, false);

  const missingGnd = report.diagnostics.find((d) => d.code === "MISSING_GROUND");
  assert.ok(
    missingGnd,
    `Expected MISSING_GROUND diagnostic, got: ${JSON.stringify(report.diagnostics)}`
  );
  const isolatedNets = (missingGnd.details?.isolatedNets as string[] | undefined) ?? [];
  assert.deepEqual([...isolatedNets].sort(), [...expectedFile.expected.expectedIsolatedNets].sort());
  for (const netName of expectedFile.expected.expectedIsolatedNets) {
    assert.ok(
      missingGnd.message.includes(netName),
      `Expected MISSING_GROUND message to mention isolated net ${netName}: ${missingGnd.message}`
    );
  }

  // 2. CLI --json verification
  const jsonRun = runCli(["validate", projectPath, "--spec", specPath, "--json"]);
  assert.equal(jsonRun.status, 2, `CLI --json stderr: ${jsonRun.stderr}`);
  const cliReport = JSON.parse(jsonRun.stdout) as ValidationReport;
  assert.equal(cliReport.ok, false);
  assert.equal(cliReport.exitCode, 2);
  assert.equal(cliReport.solverCalls, 0);
  const cliMissingGnd = cliReport.diagnostics.find((d) => d.code === "MISSING_GROUND");
  assert.ok(cliMissingGnd);
  assert.deepEqual(
    [...((cliMissingGnd.details?.isolatedNets as string[] | undefined) ?? [])].sort(),
    ["RTN", "VIN", "VOUT"]
  );

  // 3. CLI human-readable verification
  const humanRun = runCli(["validate", projectPath, "--spec", specPath]);
  assert.equal(humanRun.status, 2);
  assert.match(humanRun.stdout, /MISSING_GROUND/);
  assert.match(humanRun.stdout, /VIN/);
  assert.match(humanRun.stdout, /VOUT/);
  assert.match(humanRun.stdout, /RTN/);
  assert.match(humanRun.stdout, /solverCalls=0/);
});

test("Case 3-3 (03-corrupted-dochead): SDK and CLI reject corrupted DOCHEAD with exit 2, 0 solver calls, relative path and line number", async () => {
  const projectPath = join(CASE3_DIR, "03-corrupted-dochead", "corrupted-dochead.eprj3");
  const expectedFile = await readExpectedJson<{
    expected: {
      ok: boolean;
      exitCode: number;
      solverCalls: number;
      requiredDiagnosticCodes: string[];
      expectedLocation: { file: string; line: number };
    };
  }>("03-corrupted-dochead/reference/expected.json");

  // 1. SDK verification
  const report = await validateProject(projectPath);
  assert.equal(report.ok, expectedFile.expected.ok);
  assert.equal(report.exitCode, 2);
  assert.equal(report.solverCalls, 0);
  assert.equal(report.circuitIr, undefined);

  const corrupted = report.diagnostics.find((d) => d.code === "CORRUPTED_DOCHEAD");
  assert.ok(
    corrupted,
    `Expected CORRUPTED_DOCHEAD diagnostic, got: ${JSON.stringify(report.diagnostics)}`
  );
  assert.equal(corrupted.location?.file, expectedFile.expected.expectedLocation.file);
  assert.equal(corrupted.location?.line, expectedFile.expected.expectedLocation.line);

  // 2. CLI --json verification
  const jsonRun = runCli(["validate", projectPath, "--json"]);
  assert.equal(jsonRun.status, 2, `CLI --json stderr: ${jsonRun.stderr}`);
  const cliReport = JSON.parse(jsonRun.stdout) as ValidationReport;
  assert.equal(cliReport.ok, false);
  assert.equal(cliReport.exitCode, 2);
  assert.equal(cliReport.solverCalls, 0);
  const cliCorrupted = cliReport.diagnostics.find((d) => d.code === "CORRUPTED_DOCHEAD");
  assert.ok(cliCorrupted);
  assert.equal(cliCorrupted.location?.file, "sch/Schematic1/P1.esch2");
  assert.equal(cliCorrupted.location?.line, 12);

  // 3. CLI human-readable verification
  const humanRun = runCli(["validate", projectPath]);
  assert.equal(humanRun.status, 2);
  assert.match(humanRun.stdout, /CORRUPTED_DOCHEAD/);
  assert.match(humanRun.stdout, /sch\/Schematic1\/P1\.esch2:12/);
  assert.match(humanRun.stdout, /solverCalls=0/);
});

test("validate rejects missing project path and invalid JSON spec with exit code 2 and 0 solver calls", async () => {
  const missingRun = runCli(["validate", join(CASE3_DIR, "does-not-exist.eprj3"), "--json"]);
  assert.equal(missingRun.status, 2);
  const missingReport = JSON.parse(missingRun.stdout) as ValidationReport;
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.exitCode, 2);
  assert.equal(missingReport.solverCalls, 0);
  assert.ok(missingReport.diagnostics.some((d) => d.code === "MANIFEST_NOT_FOUND"));

  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-invalid-spec-"));
  try {
    const badSpecPath = join(tempDir, "broken-spec.json");
    await writeFile(badSpecPath, "{ not valid json", "utf8");
    const projectPath = join(CASE3_DIR, "02-missing-gnd", "missing-gnd.eprj3");

    const badSpecRun = runCli(["validate", projectPath, "--spec", badSpecPath, "--json"]);
    assert.equal(badSpecRun.status, 2);
    const badSpecReport = JSON.parse(badSpecRun.stdout) as ValidationReport;
    assert.equal(badSpecReport.ok, false);
    assert.equal(badSpecReport.exitCode, 2);
    assert.equal(badSpecReport.solverCalls, 0);
    assert.ok(badSpecReport.diagnostics.some((d) => d.code === "INVALID_SPEC_SCHEMA"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("valid minimal RC .eprj3 project + SimSpec passes validate with exit 0, 0 solver calls, and valid compiled netlist preview", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-valid-rc-"));
  try {
    const schDir = join(tempDir, "sch", "Schematic1");
    await mkdir(schDir, { recursive: true });

    const manifestPath = join(tempDir, "rc-valid.eprj3");
    await writeFile(
      manifestPath,
      JSON.stringify(
        {
          name: "rc-valid",
          format: "folder",
          profile: {
            boards: { "b-1": { uuid: "b-1", title: "Board1", zIndex: 1 } },
            schematics: {
              "s-1": { uuid: "s-1", name: "Schematic1", board: "b-1", source: "" },
            },
            sheets: {
              "p-1": { uuid: "p-1", title: "P1", schematic_uuid: "s-1", zIndex: 1 },
            },
            pcbs: {},
            panels: {},
          },
        },
        null,
        2
      ),
      "utf8"
    );

    await writeFile(
      join(schDir, "Schematic1.ecfg"),
      [
        '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH","client":"test","uuid":"s-1","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":1,"id":"META"}||{"title":"Schematic1","source":"","board":"b-1"}|',
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      join(schDir, "P1.esch2"),
      [
        '{"type":"DOCHEAD","ticket":1}||{"docType":"SYMBOL","client":"test","uuid":"sym-gnd","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":1,"id":"META"}||{"title":"Ground-GND","tags":["特殊器件","网络标识"],"docType":18}|',
        '{"type":"PART","ticket":1,"id":"gnd.1"}||{"BBOX":[-10,0,10,-19],"title":""}|',
        '{"type":"ATTR","ticket":2,"id":"ga1"}||{"partId":"gnd.1","parentId":"gnd.1","key":"Global Net Name","value":"GND"}|',
        '{"type":"PIN","ticket":3,"id":"gp1"}||{"partId":"gnd.1","x":0,"y":0,"length":10,"rotation":270}|',
        '{"type":"ATTR","ticket":4,"id":"gp1n"}||{"partId":"gnd.1","parentId":"gp1","key":"Pin Name","value":"Pin1"}|',
        '{"type":"ATTR","ticket":5,"id":"gp1num"}||{"partId":"gnd.1","parentId":"gp1","key":"Pin Number","value":"1"}|',
        '{"type":"DOCHEAD","ticket":10}||{"docType":"SYMBOL","client":"test","uuid":"sym-r","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":10,"id":"META"}||{"title":"RES","tags":["电阻"],"docType":2}|',
        '{"type":"PART","ticket":10,"id":"RES.1"}||{"BBOX":[-10,-4,10,4],"title":"RES.1"}|',
        '{"type":"PIN","ticket":11,"id":"rp1"}||{"partId":"RES.1","x":-20,"y":0,"length":10,"rotation":0}|',
        '{"type":"ATTR","ticket":12,"id":"rp1n"}||{"partId":"RES.1","parentId":"rp1","key":"Pin Name","value":"1"}|',
        '{"type":"ATTR","ticket":13,"id":"rp1num"}||{"partId":"RES.1","parentId":"rp1","key":"Pin Number","value":"1"}|',
        '{"type":"PIN","ticket":14,"id":"rp2"}||{"partId":"RES.1","x":20,"y":0,"length":10,"rotation":180}|',
        '{"type":"ATTR","ticket":15,"id":"rp2n"}||{"partId":"RES.1","parentId":"rp2","key":"Pin Name","value":"2"}|',
        '{"type":"ATTR","ticket":16,"id":"rp2num"}||{"partId":"RES.1","parentId":"rp2","key":"Pin Number","value":"2"}|',
        '{"type":"DOCHEAD","ticket":20}||{"docType":"SYMBOL","client":"test","uuid":"sym-c","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":20,"id":"META"}||{"title":"CAP","tags":["电容"],"docType":2}|',
        '{"type":"PART","ticket":20,"id":"CAP.1"}||{"BBOX":[-10,-8,10,8],"title":"CAP.1"}|',
        '{"type":"PIN","ticket":21,"id":"cp1"}||{"partId":"CAP.1","x":-20,"y":0,"length":10,"rotation":0}|',
        '{"type":"ATTR","ticket":22,"id":"cp1n"}||{"partId":"CAP.1","parentId":"cp1","key":"Pin Name","value":"1"}|',
        '{"type":"ATTR","ticket":23,"id":"cp1num"}||{"partId":"CAP.1","parentId":"cp1","key":"Pin Number","value":"1"}|',
        '{"type":"PIN","ticket":24,"id":"cp2"}||{"partId":"CAP.1","x":20,"y":0,"length":10,"rotation":180}|',
        '{"type":"ATTR","ticket":25,"id":"cp2n"}||{"partId":"CAP.1","parentId":"cp2","key":"Pin Name","value":"2"}|',
        '{"type":"ATTR","ticket":26,"id":"cp2num"}||{"partId":"CAP.1","parentId":"cp2","key":"Pin Number","value":"2"}|',
        '{"type":"DOCHEAD","ticket":30}||{"docType":"DEVICE","client":"test","uuid":"dev-gnd","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":30,"id":"META"}||{"title":"Ground-GND","tags":["特殊器件","网络标识"],"attributes":{"Global Net Name":"GND","Name":"GND","Symbol":"sym-gnd"}}|',
        '{"type":"DOCHEAD","ticket":31}||{"docType":"DEVICE","client":"test","uuid":"dev-r1","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":31,"id":"META"}||{"title":"R_1K","tags":["电阻"],"attributes":{"Symbol":"sym-r","Designator":"R?","Value":"1kΩ","Tolerance":"±1%","Temperature Coefficient":"±100ppm/℃"}}|',
        '{"type":"DOCHEAD","ticket":32}||{"docType":"DEVICE","client":"test","uuid":"dev-c1","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":32,"id":"META"}||{"title":"C_1U","tags":["电容"],"attributes":{"Symbol":"sym-c","Designator":"C?","Value":"1µF","Tolerance":"±10%","Temperature Coefficient":"X7R"}}|',
        '{"type":"DOCHEAD","ticket":50}||{"docType":"SCH_PAGE","client":"test","uuid":"p-1","editVersion":"4.1.128"}|',
        '{"type":"META","ticket":50,"id":"META"}||{"title":"P1","schematic":"s-1","zIndex":1}|',
        '{"type":"COMPONENT","ticket":51,"id":"cr1"}||{"partId":"RES.1","x":200,"y":200,"rotation":0,"isMirror":false}|',
        '{"type":"ATTR","ticket":51,"id":"cr1-sym"}||{"parentId":"cr1","key":"Symbol","value":"sym-r"}|',
        '{"type":"ATTR","ticket":51,"id":"cr1-dev"}||{"parentId":"cr1","key":"Device","value":"dev-r1"}|',
        '{"type":"ATTR","ticket":51,"id":"cr1-uid"}||{"parentId":"cr1","key":"Unique ID","value":"gge1"}|',
        '{"type":"ATTR","ticket":51,"id":"cr1-des"}||{"parentId":"cr1","key":"Designator","value":"R1"}|',
        '{"type":"ATTR","ticket":51,"id":"cr1-val"}||{"parentId":"cr1","key":"Value","value":"1kΩ"}|',
        '{"type":"COMPONENT","ticket":52,"id":"cc1"}||{"partId":"CAP.1","x":300,"y":200,"rotation":0,"isMirror":false}|',
        '{"type":"ATTR","ticket":52,"id":"cc1-sym"}||{"parentId":"cc1","key":"Symbol","value":"sym-c"}|',
        '{"type":"ATTR","ticket":52,"id":"cc1-dev"}||{"parentId":"cc1","key":"Device","value":"dev-c1"}|',
        '{"type":"ATTR","ticket":52,"id":"cc1-uid"}||{"parentId":"cc1","key":"Unique ID","value":"gge2"}|',
        '{"type":"ATTR","ticket":52,"id":"cc1-des"}||{"parentId":"cc1","key":"Designator","value":"C1"}|',
        '{"type":"ATTR","ticket":52,"id":"cc1-val"}||{"parentId":"cc1","key":"Value","value":"1µF"}|',
        '{"type":"COMPONENT","ticket":53,"id":"cgnd"}||{"partId":"gnd.1","x":360,"y":200,"rotation":0,"isMirror":false}|',
        '{"type":"ATTR","ticket":53,"id":"cgnd-sym"}||{"parentId":"cgnd","key":"Symbol","value":"sym-gnd"}|',
        '{"type":"ATTR","ticket":53,"id":"cgnd-dev"}||{"parentId":"cgnd","key":"Device","value":"dev-gnd"}|',
        '{"type":"ATTR","ticket":53,"id":"cgnd-gnet"}||{"parentId":"cgnd","key":"Global Net Name","value":"GND"}|',
        '{"type":"ATTR","ticket":53,"id":"cgnd-name"}||{"parentId":"cgnd","key":"Name","value":"GND"}|',
        '{"type":"WIRE","ticket":60,"id":"w-in"}||{"groupId":""}|',
        '{"type":"LINE","ticket":60,"id":"l-in"}||{"lineGroup":"w-in","startX":140,"startY":200,"endX":180,"endY":200}|',
        '{"type":"ATTR","ticket":60,"id":"a-in"}||{"parentId":"w-in","key":"NET","value":"IN"}|',
        '{"type":"WIRE","ticket":61,"id":"w-out"}||{"groupId":""}|',
        '{"type":"LINE","ticket":61,"id":"l-out"}||{"lineGroup":"w-out","startX":220,"startY":200,"endX":280,"endY":200}|',
        '{"type":"ATTR","ticket":61,"id":"a-out"}||{"parentId":"w-out","key":"NET","value":"OUT"}|',
        '{"type":"WIRE","ticket":62,"id":"w-gnd"}||{"groupId":""}|',
        '{"type":"LINE","ticket":62,"id":"l-gnd"}||{"lineGroup":"w-gnd","startX":320,"startY":200,"endX":360,"endY":200}|',
        '{"type":"ATTR","ticket":62,"id":"a-gnd"}||{"parentId":"w-gnd","key":"NET","value":"GND"}|',
      ].join("\n"),
      "utf8"
    );

    const spec: SimSpec = {
      schemaVersion: 1,
      ground: "GND",
      analysis: { kind: "tran", stepS: 0.00001, stopS: 0.005, uic: true },
      sources: [
        {
          name: "V1",
          kind: "voltage",
          posNet: "IN",
          negNet: "GND",
          waveform: {
            kind: "pulse",
            initial: 0,
            pulsed: 5,
            delayS: 0,
            riseS: 1e-6,
            fallS: 1e-6,
            widthS: 0.01,
            periodS: 0.02,
          },
        },
      ],
      limits: [{ id: "vout-5ms", probe: "v(OUT)", atS: 0.005, minV: 4.85, maxV: 5.05 }],
    };
    const specPath = join(tempDir, "sim-spec.json");
    await writeFile(specPath, JSON.stringify(spec, null, 2), "utf8");

    // 1. SDK verification
    const report = await validateProject(manifestPath, { specPath });
    assert.equal(report.ok, true, `Unexpected diagnostics: ${JSON.stringify(report.diagnostics)}`);
    assert.equal(report.exitCode, 0);
    assert.equal(report.solverCalls, 0);
    assert.equal(report.summary.sheetCount, 1);
    assert.equal(report.summary.componentCount, 2);
    assert.equal(report.summary.netCount, 3);
    assert.equal(report.summary.specValidated, true);
    assert.equal(report.summary.netlistCompiled, true);
    assert.ok(report.compiledNetlistPreview);
    assert.match(report.compiledNetlistPreview, /R1\s+/);
    assert.match(report.compiledNetlistPreview, /tc1=/);
    assert.match(report.compiledNetlistPreview, /C1\s+/);
    assert.match(report.compiledNetlistPreview, /\.tran\s+/i);
    assert.match(report.compiledNetlistPreview, /\.end\b/i);

    const netlistCheck = validateNetlist(report.compiledNetlistPreview);
    assert.equal(netlistCheck.valid, true, `Compiled netlist invalid: ${netlistCheck.issues.join("; ")}`);

    // 2. CLI --json verification
    const jsonRun = runCli(["validate", manifestPath, "--spec", specPath, "--json"]);
    assert.equal(jsonRun.status, 0, `CLI stderr: ${jsonRun.stderr}`);
    const cliReport = JSON.parse(jsonRun.stdout) as ValidationReport;
    assert.equal(cliReport.ok, true);
    assert.equal(cliReport.exitCode, 0);
    assert.equal(cliReport.solverCalls, 0);
    assert.equal(cliReport.summary.netlistCompiled, true);
    assert.ok(cliReport.compiledNetlistPreview);

    // 3. CLI human-readable verification
    const humanRun = runCli(["validate", manifestPath, "--spec", specPath]);
    assert.equal(humanRun.status, 0);
    assert.match(humanRun.stdout, /\[OK\] Validation passed/);
    assert.match(humanRun.stdout, /solverCalls=0/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
