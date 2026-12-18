import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SimSpec } from "../../src/index.js";

export interface GoldenProjectFixture {
  readonly rootDir: string;
  readonly manifestPath: string;
  readonly ecfgPath: string;
  readonly esch2Path: string;
  readonly specPath: string;
  readonly spec: SimSpec;
}

function buildManifestJson(name: string): string {
  return JSON.stringify(
    {
      name,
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
  );
}

function buildEcfgStream(): string {
  return [
    '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH","client":"test","uuid":"s-1","editVersion":"4.1.128"}|',
    '{"type":"META","ticket":1,"id":"META"}||{"title":"Schematic1","source":"","board":"b-1"}|',
  ].join("\n");
}

/**
 * Computes the SHA-256 hex digest of a file on disk for read-only verification.
 */
export async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Creates a minimal valid `.eprj3` RC low-pass project (`R1=1kΩ ±1%`, `C1=1µF ±10%` ideal,
 * nets `IN`, `OUT`, `GND`) with a matching 200-sample Monte Carlo `SimSpec`.
 */
export async function createRcLowpassProject(
  dir: string,
  specOverrides?: Partial<SimSpec>
): Promise<GoldenProjectFixture> {
  const schDir = join(dir, "sch", "Schematic1");
  await mkdir(schDir, { recursive: true });

  const manifestPath = join(dir, "rc-lowpass.eprj3");
  const ecfgPath = join(schDir, "Schematic1.ecfg");
  const esch2Path = join(schDir, "P1.esch2");
  const specPath = join(dir, "sim-spec.json");

  await writeFile(manifestPath, buildManifestJson("rc-lowpass"), "utf8");
  await writeFile(ecfgPath, buildEcfgStream(), "utf8");

  const esch2Content = [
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
    '{"type":"META","ticket":32,"id":"META"}||{"title":"C_1U","tags":["电容"],"attributes":{"Symbol":"sym-c","Designator":"C?","Value":"1µF","Tolerance":"±10%"}}|',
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
  ].join("\n");

  await writeFile(esch2Path, esch2Content, "utf8");

  const baseSpec: SimSpec = {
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
    monteCarlo: {
      seed: 20261218,
      samples: 200,
      temperatureC: 25,
      vary: [
        { ref: "R1", distribution: "uniform", relativeHalfWidth: 0.01 },
        { ref: "C1", distribution: "uniform", relativeHalfWidth: 0.1 },
      ],
    },
    limits: [
      {
        id: "vout-5ms",
        probe: "v(OUT)",
        atS: 0.005,
        minV: 4.85,
        maxV: 5.05,
      },
    ],
  };

  const spec: SimSpec = specOverrides ? { ...baseSpec, ...specOverrides } : baseSpec;
  await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

  return {
    rootDir: dir,
    manifestPath,
    ecfgPath,
    esch2Path,
    specPath,
    spec,
  };
}

/**
 * Creates a minimal valid `.eprj3` 5V resistive divider-load project (`R1=1kΩ ±1%`,
 * `R2=1kΩ` load between `OUT` and `GND`, nets `IN`, `OUT`, `GND`) with a matching
 * corner/boundary/fix `SimSpec`.
 */
export async function createDividerLoadProject(
  dir: string,
  specOverrides?: Partial<SimSpec>
): Promise<GoldenProjectFixture> {
  const schDir = join(dir, "sch", "Schematic1");
  await mkdir(schDir, { recursive: true });

  const manifestPath = join(dir, "divider-load.eprj3");
  const ecfgPath = join(schDir, "Schematic1.ecfg");
  const esch2Path = join(schDir, "P1.esch2");
  const specPath = join(dir, "sim-spec.json");

  await writeFile(manifestPath, buildManifestJson("divider-load"), "utf8");
  await writeFile(ecfgPath, buildEcfgStream(), "utf8");

  const esch2Content = [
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
    '{"type":"DOCHEAD","ticket":30}||{"docType":"DEVICE","client":"test","uuid":"dev-gnd","editVersion":"4.1.128"}|',
    '{"type":"META","ticket":30,"id":"META"}||{"title":"Ground-GND","tags":["特殊器件","网络标识"],"attributes":{"Global Net Name":"GND","Name":"GND","Symbol":"sym-gnd"}}|',
    '{"type":"DOCHEAD","ticket":31}||{"docType":"DEVICE","client":"test","uuid":"dev-r1","editVersion":"4.1.128"}|',
    '{"type":"META","ticket":31,"id":"META"}||{"title":"R_1K_1PCT","tags":["电阻"],"attributes":{"Symbol":"sym-r","Designator":"R?","Value":"1kΩ","Tolerance":"±1%","Temperature Coefficient":"±100ppm/℃"}}|',
    '{"type":"DOCHEAD","ticket":32}||{"docType":"DEVICE","client":"test","uuid":"dev-r2","editVersion":"4.1.128"}|',
    '{"type":"META","ticket":32,"id":"META"}||{"title":"R_LOAD_1K","tags":["电阻"],"attributes":{"Symbol":"sym-r","Designator":"R?","Value":"1kΩ"}}|',
    '{"type":"DOCHEAD","ticket":50}||{"docType":"SCH_PAGE","client":"test","uuid":"p-1","editVersion":"4.1.128"}|',
    '{"type":"META","ticket":50,"id":"META"}||{"title":"P1","schematic":"s-1","zIndex":1}|',
    '{"type":"COMPONENT","ticket":51,"id":"cr1"}||{"partId":"RES.1","x":200,"y":200,"rotation":0,"isMirror":false}|',
    '{"type":"ATTR","ticket":51,"id":"cr1-sym"}||{"parentId":"cr1","key":"Symbol","value":"sym-r"}|',
    '{"type":"ATTR","ticket":51,"id":"cr1-dev"}||{"parentId":"cr1","key":"Device","value":"dev-r1"}|',
    '{"type":"ATTR","ticket":51,"id":"cr1-uid"}||{"parentId":"cr1","key":"Unique ID","value":"gge1"}|',
    '{"type":"ATTR","ticket":51,"id":"cr1-des"}||{"parentId":"cr1","key":"Designator","value":"R1"}|',
    '{"type":"ATTR","ticket":51,"id":"cr1-val"}||{"parentId":"cr1","key":"Value","value":"1kΩ"}|',
    '{"type":"COMPONENT","ticket":52,"id":"cr2"}||{"partId":"RES.1","x":300,"y":200,"rotation":0,"isMirror":false}|',
    '{"type":"ATTR","ticket":52,"id":"cr2-sym"}||{"parentId":"cr2","key":"Symbol","value":"sym-r"}|',
    '{"type":"ATTR","ticket":52,"id":"cr2-dev"}||{"parentId":"cr2","key":"Device","value":"dev-r2"}|',
    '{"type":"ATTR","ticket":52,"id":"cr2-uid"}||{"parentId":"cr2","key":"Unique ID","value":"gge2"}|',
    '{"type":"ATTR","ticket":52,"id":"cr2-des"}||{"parentId":"cr2","key":"Designator","value":"R2"}|',
    '{"type":"ATTR","ticket":52,"id":"cr2-val"}||{"parentId":"cr2","key":"Value","value":"1kΩ"}|',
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
  ].join("\n");

  await writeFile(esch2Path, esch2Content, "utf8");

  const baseSpec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "dc", source: "V1", start: 5, stop: 5, step: 1 },
    sources: [
      {
        name: "V1",
        kind: "voltage",
        posNet: "IN",
        negNet: "GND",
        waveform: { kind: "dc", value: 5 },
      },
    ],
    tolerances: [
      {
        ref: "R1",
        distribution: "uniform",
        relativeHalfWidth: 0.01,
        source: "spec",
      },
    ],
    corners: {
      temperatureC: [25],
      loadRef: "R2",
      loadOhm: [620, 1200],
      includeToleranceExtrema: true,
    },
    boundarySearch: [
      {
        id: "load-boundary",
        parameter: { kind: "component", ref: "R2" },
        min: 620,
        max: 1200,
        coarseSteps: 8,
        relativeTolerance: 0.01,
      },
    ],
    fix: {
      allowedRefs: ["R1"],
      series: "E24",
    },
    limits: [
      {
        id: "vout-min",
        probe: "v(OUT)",
        minV: 2.0,
      },
    ],
  };

  const spec: SimSpec = specOverrides ? { ...baseSpec, ...specOverrides } : baseSpec;
  await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

  return {
    rootDir: dir,
    manifestPath,
    ecfgPath,
    esch2Path,
    specPath,
    spec,
  };
}
