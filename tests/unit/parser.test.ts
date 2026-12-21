import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseEprj3Project, transformLocalPoint } from "../../src/parser/index.js";

function rec(header: Record<string, unknown>, body?: Record<string, unknown> | null): string {
  const h = JSON.stringify(header);
  if (body === null || body === undefined) {
    return `${h}|||`;
  }
  return `${h}||${JSON.stringify(body)}|`;
}

function buildManifestJson(
  projectName: string,
  sheets: ReadonlyArray<{ readonly uuid: string; readonly title: string; readonly zIndex: number }>
): string {
  const sheetEntries: Record<string, unknown> = {};
  for (const s of sheets) {
    sheetEntries[s.uuid] = {
      uuid: s.uuid,
      title: s.title,
      schematic_uuid: "sch-main",
      zIndex: s.zIndex,
      source: "",
    };
  }
  return JSON.stringify(
    {
      name: projectName,
      format: "folder",
      profile: {
        schematics: {
          "sch-main": { uuid: "sch-main", name: "Schematic1", board: "board-1" },
        },
        sheets: sheetEntries,
      },
    },
    null,
    2
  );
}

function buildEcfg(): string {
  return [
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SCH", client: "u02-test", uuid: "sch-main" }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "Schematic1", source: "", board: "board-1" }),
  ].join("\n");
}

function standardResistorSymbol(uuid = "sym-r"): string[] {
  return [
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "RES_STD", docType: 2, tags: ["电阻"] }),
    rec({ type: "PART", ticket: 1, id: "RES.1" }, { BBOX: [-10, -4, 10, 4], title: "RES.1" }),
    rec({ type: "PIN", ticket: 2, id: "rp1" }, { partId: "RES.1", x: -20, y: 0, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "rp1-num" }, { parentId: "rp1", key: "Pin Number", value: "1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "rp1-name" }, { parentId: "rp1", key: "Pin Name", value: "1", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 3, id: "rp2" }, { partId: "RES.1", x: 20, y: 0, length: 10, rotation: 180, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "rp2-num" }, { parentId: "rp2", key: "Pin Number", value: "2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "rp2-name" }, { parentId: "rp2", key: "Pin Name", value: "2", yAxisDirection: "up" }),
  ];
}

function standardAsymmetricSymbol(uuid = "sym-ic3"): string[] {
  // Asymmetric 3-pin symbol so mirror + rotation transforms can be distinguished unambiguously
  return [
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "ASYM_IC", docType: 2, tags: ["芯片"] }),
    rec({ type: "PART", ticket: 1, id: "ASYM.1" }, { BBOX: [-20, -20, 20, 20], title: "ASYM.1" }),
    rec({ type: "PIN", ticket: 2, id: "ip1" }, { partId: "ASYM.1", x: -30, y: 10, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "ip1-num" }, { parentId: "ip1", key: "Pin Number", value: "1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "ip1-name" }, { parentId: "ip1", key: "Pin Name", value: "IN", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 3, id: "ip2" }, { partId: "ASYM.1", x: 30, y: -10, length: 10, rotation: 180, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "ip2-num" }, { parentId: "ip2", key: "Pin Number", value: "2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "ip2-name" }, { parentId: "ip2", key: "Pin Name", value: "OUT", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 4, id: "ip3" }, { partId: "ASYM.1", x: 0, y: -30, length: 10, rotation: 90, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 4, id: "ip3-num" }, { parentId: "ip3", key: "Pin Number", value: "3", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 4, id: "ip3-name" }, { parentId: "ip3", key: "Pin Name", value: "GND", yAxisDirection: "up" }),
  ];
}

function gndFlagSymbol(uuid = "sym-gnd"): string[] {
  return [
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "Ground-GND", docType: 18, tags: ["网络标识"] }),
    rec({ type: "PART", ticket: 1, id: "gnd.1" }, { BBOX: [-10, 0, 10, -10], title: "" }),
    rec({ type: "PIN", ticket: 2, id: "gp1" }, { partId: "gnd.1", x: 0, y: 0, length: 10, rotation: 270, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "gp1-num" }, { parentId: "gp1", key: "Pin Number", value: "1", yAxisDirection: "up" }),
  ];
}

function netPortSymbol(uuid = "sym-port"): string[] {
  return [
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "NetPort", docType: 19, tags: ["网络端口"] }),
    rec({ type: "PART", ticket: 1, id: "port.1" }, { BBOX: [-10, -5, 10, 5], title: "" }),
    rec({ type: "PIN", ticket: 2, id: "pp1" }, { partId: "port.1", x: 0, y: 0, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "pp1-num" }, { parentId: "pp1", key: "Pin Number", value: "1", yAxisDirection: "up" }),
  ];
}

async function withTempProject(
  files: Record<string, string>,
  fn: (rootDir: string) => Promise<void>
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spice-guard-u02-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content, "utf-8");
    }
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function netPinMap(nets: ReadonlyArray<{ readonly name: string; readonly pins: ReadonlyArray<{ readonly ref: string; readonly pinNumber: string }> }>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const n of nets) {
    out[n.name] = n.pins.map((p) => `${p.ref}-${p.pinNumber}`).sort();
  }
  return out;
}

test("U02: segments multi-document DOCHEAD streams without duplicating embedded symbols/footprints or tombstoned records", async () => {
  const esch2Lines = [
    ...standardResistorSymbol("sym-r"),
    ...gndFlagSymbol("sym-gnd"),
    // Title block symbol (docType 20) must NOT become a circuit component
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid: "sym-frame" }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "Drawing-Symbol_A4", docType: 20, tags: ["特殊器件"] }),
    // Embedded FOOTPRINT sub-document containing PAD/ATTR records
    rec({ type: "DOCHEAD", ticket: 2 }, { docType: "FOOTPRINT", client: "u02-test", uuid: "fp-0603" }),
    rec({ type: "META", ticket: 2, id: "META" }, { title: "R0603" }),
    rec({ type: "PAD", ticket: 2, id: "pad1" }, { num: "1", centerX: -10, centerY: 0 }),
    // Embedded DEVICE sub-document
    rec({ type: "DOCHEAD", ticket: 3 }, { docType: "DEVICE", client: "u02-test", uuid: "dev-r4k7" }),
    rec(
      { type: "META", ticket: 3, id: "META" },
      {
        title: "0603WAF4701T5E",
        tags: ["电阻"],
        attributes: { Value: "4.7kΩ", Tolerance: "±1%", "Temperature Coefficient": "±100ppm/℃", Footprint: "fp-0603", Name: "={Value}" },
      }
    ),
    // Embedded BLOB sub-document
    rec({ type: "DOCHEAD", ticket: 4 }, { docType: "BLOB", client: "u02-test", uuid: "BLOB" }),
    rec({ type: "BLOB", ticket: 4, id: "b1" }, { content: "base64..." }),
    // Actual SCH_PAGE document
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
    // Placed title block (ignored)
    rec({ type: "COMPONENT", ticket: 11, id: "c-frame" }, { partId: "", x: 0, y: 0, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "c-frame-s" }, { parentId: "c-frame", key: "Symbol", value: "sym-frame", yAxisDirection: "up" }),
    // Placed R1
    rec({ type: "COMPONENT", ticket: 12, id: "c-r1" }, { partId: "RES.1", x: 100, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-s" }, { parentId: "c-r1", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-d" }, { parentId: "c-r1", key: "Device", value: "dev-r4k7", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-u" }, { parentId: "c-r1", key: "Unique ID", value: "gge1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-ref" }, { parentId: "c-r1", key: "Designator", value: "R1", yAxisDirection: "up" }),
    // Deleted component via tombstone (must NOT appear!)
    rec({ type: "COMPONENT", ticket: 13, id: "c-ghost" }, { partId: "RES.1", x: 300, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "g-ref" }, { parentId: "c-ghost", key: "Designator", value: "R99", yAxisDirection: "up" }),
    rec({ type: "COMPONENT", ticket: 20, id: "c-ghost" }, null),
    // GND flag connected to R1-2 (120, 100)
    rec({ type: "COMPONENT", ticket: 14, id: "c-gnd" }, { partId: "gnd.1", x: 120, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "gnd-s" }, { parentId: "c-gnd", key: "Symbol", value: "sym-gnd", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "gnd-n" }, { parentId: "c-gnd", key: "Global Net Name", value: "GND", yAxisDirection: "up" }),
    // Wire on R1-1 (80, 100) named VIN
    rec({ type: "WIRE", ticket: 15, id: "w-vin" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 15, id: "l-vin" }, { lineGroup: "w-vin", startX: 40, startY: 100, endX: 80, endY: 100, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 15, id: "a-vin" }, { parentId: "w-vin", key: "NET", value: "VIN", yAxisDirection: "up" }),
  ];

  const r1Line = esch2Lines.findIndex((l) => l.includes('"id":"c-r1"')) + 1;

  await withTempProject(
    {
      "demo.eprj3": buildManifestJson("demo", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": esch2Lines.join("\n"),
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
      assert.ok(res.circuitIr);
      assert.equal(res.circuitIr.components.length, 1, "Only R1 should be present (no symbol/frame/tombstone duplicates)");
      const r1 = res.circuitIr.components[0]!;
      assert.equal(r1.ref, "R1");
      assert.equal(r1.uniqueId, "gge1");
      assert.equal(r1.parsedValue?.value, 4700);
      assert.equal(r1.tolerance?.value, 0.01);
      assert.equal(r1.tempcoPpm?.value, 100);
      assert.equal(r1.footprint, "R0603");
      assert.equal(r1.name, "4.7kΩ");
      assert.deepEqual(r1.source, { file: "sch/Schematic1/P1.esch2", line: r1Line });
      assert.deepEqual(netPinMap(res.circuitIr.nets), {
        GND: ["R1-2"],
        VIN: ["R1-1"],
      });
    }
  );
});

test("U02: computes exact pin transforms for rotated and mirrored components", async () => {
  // Verified against JLCEDA Pro 4.1.128 SCH_SourcePin.getGeometry: CCW rotation FIRST, then horizontal mirror!
  // Local (-30, 10) rotated 90° CCW -> (-10, -30), then mirroredX -> (10, -30) around (200, 300) => (210, 270)
  assert.deepEqual(transformLocalPoint(200, 300, 90, true, false, -30, 10), { x: 210, y: 270 });
  assert.deepEqual(transformLocalPoint(500, 300, 270, true, false, -30, 10), { x: 490, y: 330 });

  // U1 at (200, 300), rotation=90, isMirror=true:
  //   pin 1 (-30, 10) -> rot90 (-10, -30) -> mirrorX (10, -30) -> (210, 270)
  //   pin 2 (30, -10) -> rot90 (10, 30)   -> mirrorX (-10, 30) -> (190, 330)
  //   pin 3 (0, -30)  -> rot90 (30, 0)    -> mirrorX (-30, 0)  -> (170, 300)
  // R1 at (210, 250), rotation=90, isMirror=false:
  //   pin 1 (-20, 0) -> rot90 (0, -20) -> (210, 230)
  //   pin 2 (20, 0)  -> rot90 (0, 20)  -> (210, 270) [directly abuts U1-1!]
  const esch2 = [
    ...standardResistorSymbol("sym-r"),
    ...standardAsymmetricSymbol("sym-ic3"),
    ...gndFlagSymbol("sym-gnd"),
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
    rec({ type: "COMPONENT", ticket: 11, id: "c-u1" }, { partId: "ASYM.1", x: 200, y: 300, rotation: 90, isMirror: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1-s" }, { parentId: "c-u1", key: "Symbol", value: "sym-ic3", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1-ref" }, { parentId: "c-u1", key: "Designator", value: "U1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1-u" }, { parentId: "c-u1", key: "Unique ID", value: "gge1", yAxisDirection: "up" }),
    rec({ type: "COMPONENT", ticket: 12, id: "c-r1" }, { partId: "RES.1", x: 210, y: 250, rotation: 90, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-s" }, { parentId: "c-r1", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-ref" }, { parentId: "c-r1", key: "Designator", value: "R1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-u" }, { parentId: "c-r1", key: "Unique ID", value: "gge2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r1-v" }, { parentId: "c-r1", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // Wire on R1-1 (210, 230) -> VIN
    rec({ type: "WIRE", ticket: 13, id: "w-vin" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 13, id: "l-vin" }, { lineGroup: "w-vin", startX: 210, startY: 230, endX: 210, endY: 200, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "a-vin" }, { parentId: "w-vin", key: "NET", value: "VIN", yAxisDirection: "up" }),
    // Wire on U1-2 (190, 330) -> VOUT
    rec({ type: "WIRE", ticket: 14, id: "w-vout" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 14, id: "l-vout" }, { lineGroup: "w-vout", startX: 190, startY: 330, endX: 250, endY: 330, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "a-vout" }, { parentId: "w-vout", key: "NET", value: "VOUT", yAxisDirection: "up" }),
    // GND flag at U1-3 (170, 300)
    rec({ type: "COMPONENT", ticket: 15, id: "c-gnd" }, { partId: "gnd.1", x: 170, y: 300, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 15, id: "gnd-s" }, { parentId: "c-gnd", key: "Symbol", value: "sym-gnd", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 15, id: "gnd-n" }, { parentId: "c-gnd", key: "Global Net Name", value: "GND", yAxisDirection: "up" }),
  ].join("\n");

  await withTempProject(
    {
      "xform.eprj3": buildManifestJson("xform", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": esch2,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, true);
      const ir = res.circuitIr!;
      const u1 = ir.components.find((c) => c.ref === "U1")!;
      assert.equal(u1.transform.rotationDeg, 90);
      assert.equal(u1.transform.mirrorX, true);
      assert.deepEqual(
        u1.pins.map((p) => ({ num: p.pinNumber, x: p.x, y: p.y, net: p.netName })),
        [
          { num: "1", x: 210, y: 270, net: "NET_R1_2" },
          { num: "2", x: 190, y: 330, net: "VOUT" },
          { num: "3", x: 170, y: 300, net: "GND" },
        ]
      );
      assert.deepEqual(netPinMap(ir.nets), {
        GND: ["U1-3"],
        NET_R1_2: ["R1-2", "U1-1"],
        VIN: ["R1-1"],
        VOUT: ["U1-2"],
      });
    }
  );
});

test("U02: distinguishes non-connected wire crossings from T-junctions and explicit JUNCTIONs", async () => {
  // Horizontal wire A: (100, 200) -> (300, 200) connecting R1-1 (100, 200) & R2-1 (300, 200)
  // Vertical wire B:   (200, 100) -> (200, 300) crossing A at (200, 200) with NO endpoint/junction -> MUST NOT SHORT!
  //   R3-1 at (200, 100) and R4-1 at (200, 300)
  // T-junction wire C: (150, 200) -> (150, 260) tapping strictly inside wire A at (150, 200) -> MUST CONNECT R5-1 (150, 260) to A!
  // Explicit JUNCTION crossing: wire D (400, 200)-(500, 200) and wire E (450, 150)-(450, 250) with JUNCTION at (450, 200) -> MUST CONNECT!
  const esch2 = [
    ...standardResistorSymbol("sym-r"),
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
    // R1: pin2 at (100, 200) -> comp at (80, 200)
    rec({ type: "COMPONENT", ticket: 11, id: "c-r1" }, { partId: "RES.1", x: 80, y: 200, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "r1-s" }, { parentId: "c-r1", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "r1-ref" }, { parentId: "c-r1", key: "Designator", value: "R1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "r1-v" }, { parentId: "c-r1", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // R2: pin1 at (300, 200) -> comp at (320, 200)
    rec({ type: "COMPONENT", ticket: 12, id: "c-r2" }, { partId: "RES.1", x: 320, y: 200, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r2-s" }, { parentId: "c-r2", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r2-ref" }, { parentId: "c-r2", key: "Designator", value: "R2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "r2-v" }, { parentId: "c-r2", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // R3: pin1 at (200, 100) -> comp at (220, 100)
    rec({ type: "COMPONENT", ticket: 13, id: "c-r3" }, { partId: "RES.1", x: 220, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r3-s" }, { parentId: "c-r3", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r3-ref" }, { parentId: "c-r3", key: "Designator", value: "R3", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r3-v" }, { parentId: "c-r3", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // R4: pin1 at (200, 300) -> comp at (220, 300)
    rec({ type: "COMPONENT", ticket: 14, id: "c-r4" }, { partId: "RES.1", x: 220, y: 300, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r4-s" }, { parentId: "c-r4", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r4-ref" }, { parentId: "c-r4", key: "Designator", value: "R4", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r4-v" }, { parentId: "c-r4", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // R5: pin1 at (150, 260) -> comp at (170, 260)
    rec({ type: "COMPONENT", ticket: 15, id: "c-r5" }, { partId: "RES.1", x: 170, y: 260, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 15, id: "r5-s" }, { parentId: "c-r5", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 15, id: "r5-ref" }, { parentId: "c-r5", key: "Designator", value: "R5", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 15, id: "r5-v" }, { parentId: "c-r5", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // R6: pin2 at (400, 200) -> comp at (380, 200); R7: pin1 at (450, 250) -> comp at (470, 250)
    rec({ type: "COMPONENT", ticket: 16, id: "c-r6" }, { partId: "RES.1", x: 380, y: 200, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 16, id: "r6-s" }, { parentId: "c-r6", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 16, id: "r6-ref" }, { parentId: "c-r6", key: "Designator", value: "R6", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 16, id: "r6-v" }, { parentId: "c-r6", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    rec({ type: "COMPONENT", ticket: 17, id: "c-r7" }, { partId: "RES.1", x: 470, y: 250, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 17, id: "r7-s" }, { parentId: "c-r7", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 17, id: "r7-ref" }, { parentId: "c-r7", key: "Designator", value: "R7", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 17, id: "r7-v" }, { parentId: "c-r7", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    // Wire A (horizontal) + Wire B (vertical crossing, NOT connected to A) + Wire C (T-junction onto A)
    rec({ type: "WIRE", ticket: 20, id: "w-a" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 20, id: "l-a" }, { lineGroup: "w-a", startX: 100, startY: 200, endX: 300, endY: 200, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 20, id: "a-a" }, { parentId: "w-a", key: "NET", value: "NET_H", yAxisDirection: "up" }),
    rec({ type: "WIRE", ticket: 21, id: "w-b" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 21, id: "l-b" }, { lineGroup: "w-b", startX: 200, startY: 100, endX: 200, endY: 300, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 21, id: "a-b" }, { parentId: "w-b", key: "NET", value: "NET_V", yAxisDirection: "up" }),
    rec({ type: "WIRE", ticket: 22, id: "w-c" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 22, id: "l-c" }, { lineGroup: "w-c", startX: 150, startY: 200, endX: 150, endY: 260, yAxisDirection: "up" }),
    // Wire D + Wire E crossing with explicit JUNCTION at (450, 200)
    rec({ type: "WIRE", ticket: 23, id: "w-d" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 23, id: "l-d" }, { lineGroup: "w-d", startX: 400, startY: 200, endX: 500, endY: 200, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 23, id: "a-d" }, { parentId: "w-d", key: "NET", value: "NET_JUNC", yAxisDirection: "up" }),
    rec({ type: "WIRE", ticket: 24, id: "w-e" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 24, id: "l-e" }, { lineGroup: "w-e", startX: 450, startY: 150, endX: 450, endY: 250, yAxisDirection: "up" }),
    rec({ type: "JUNCTION", ticket: 25, id: "j-de" }, { x: 450, y: 200, yAxisDirection: "up" }),
  ].join("\n");

  await withTempProject(
    {
      "wires.eprj3": buildManifestJson("wires", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": esch2,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, true);
      assert.deepEqual(netPinMap(res.circuitIr!.nets), {
        NET_H: ["R1-2", "R2-1", "R5-1"],
        NET_JUNC: ["R6-2", "R7-1"],
        NET_V: ["R3-1", "R4-1"],
      });
    }
  );
});

test("U02: merges same-name net labels, power flags, and net ports across multiple sheets", async () => {
  const p1 = [
    ...standardResistorSymbol("sym-r"),
    ...gndFlagSymbol("sym-gnd"),
    ...netPortSymbol("sym-port"),
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
    rec({ type: "COMPONENT", ticket: 11, id: "c-r1" }, { partId: "RES.1", x: 100, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "r1-s" }, { parentId: "c-r1", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "r1-ref" }, { parentId: "c-r1", key: "Designator", value: "R1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "r1-v" }, { parentId: "c-r1", key: "Value", value: "10kΩ", yAxisDirection: "up" }),
    // Pin 1 (80, 100) connected via floating _NETLABEL_ "SIG_BUS"
    rec({ type: "WIRE", ticket: 12, id: "w-1" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 12, id: "l-1" }, { lineGroup: "w-1", startX: 60, startY: 100, endX: 80, endY: 100, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "lbl-1" }, { parentId: "$$root", key: "_NETLABEL_", value: "SIG_BUS", x: 70, y: 100, yAxisDirection: "up" }),
    // Pin 2 (120, 100) connected via NetPort "LINK_A"
    rec({ type: "COMPONENT", ticket: 13, id: "port-1" }, { partId: "port.1", x: 120, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "port1-s" }, { parentId: "port-1", key: "Symbol", value: "sym-port", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "port1-n" }, { parentId: "port-1", key: "Name", value: "LINK_A", yAxisDirection: "up" }),
  ].join("\n");

  const p2 = [
    ...standardResistorSymbol("sym-r"),
    ...gndFlagSymbol("sym-gnd"),
    ...netPortSymbol("sym-port"),
    rec({ type: "DOCHEAD", ticket: 20 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p2" }),
    rec({ type: "META", ticket: 20, id: "META" }, { title: "P2", schematic: "sch-main", zIndex: 2 }),
    rec({ type: "COMPONENT", ticket: 21, id: "c-r2" }, { partId: "RES.1", x: 200, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 21, id: "r2-s" }, { parentId: "c-r2", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 21, id: "r2-ref" }, { parentId: "c-r2", key: "Designator", value: "R2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 21, id: "r2-v" }, { parentId: "c-r2", key: "Value", value: "4.7kΩ", yAxisDirection: "up" }),
    // Pin 1 (180, 100) connected to NetPort "LINK_A"
    rec({ type: "COMPONENT", ticket: 22, id: "port-2" }, { partId: "port.1", x: 180, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 22, id: "port2-s" }, { parentId: "port-2", key: "Symbol", value: "sym-port", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 22, id: "port2-n" }, { parentId: "port-2", key: "Name", value: "LINK_A", yAxisDirection: "up" }),
    // Pin 2 (220, 100) connected to wire labeled "SIG_BUS"
    rec({ type: "WIRE", ticket: 23, id: "w-2" }, { zIndex: 1 }),
    rec({ type: "LINE", ticket: 23, id: "l-2" }, { lineGroup: "w-2", startX: 220, startY: 100, endX: 260, endY: 100, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 23, id: "a-2" }, { parentId: "w-2", key: "NET", value: "SIG_BUS", yAxisDirection: "up" }),
  ].join("\n");

  await withTempProject(
    {
      "multisheet.eprj3": buildManifestJson("multisheet", [
        { uuid: "sheet-p1", title: "P1", zIndex: 1 },
        { uuid: "sheet-p2", title: "P2", zIndex: 2 },
      ]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": p1,
      "sch/Schematic1/P2.esch2": p2,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, true);
      assert.equal(res.circuitIr!.project.sheets.length, 2);
      assert.deepEqual(netPinMap(res.circuitIr!.nets), {
        LINK_A: ["R1-2", "R2-1"],
        SIG_BUS: ["R1-1", "R2-2"],
      });
    }
  );
});

test("U02: distinguishes explicit NC (symbol, sheet override, coordinate) from truly floating pins", async () => {
  // Symbol with 5 pins:
  //   pin 1 (p1): connected to GND
  //   pin 2 (p2): symbol-level NO_CONNECT = yes -> explicit-nc
  //   pin 3 (p3): sheet-level override (p3-c-u1) NO_CONNECT = yes -> explicit-nc
  //   pin 4 (p4): coordinate NO_CONNECT record at (340, 220) -> explicit-nc
  //   pin 5 (p5): symbol-level NO_CONNECT = yes CANCELLED by sheet override NO_CONNECT = no -> floating
  //   pin 6 (p6): unwired, no NC marker -> floating
  const esch2 = [
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid: "sym-nc6" }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "IC_NC6", docType: 2, tags: ["芯片"] }),
    rec({ type: "PART", ticket: 1, id: "NC6.1" }, { title: "NC6.1" }),
    rec({ type: "PIN", ticket: 2, id: "p1" }, { partId: "NC6.1", x: -40, y: 20, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "p1n" }, { parentId: "p1", key: "Pin Number", value: "1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "p1m" }, { parentId: "p1", key: "Pin Name", value: "GND", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 3, id: "p2" }, { partId: "NC6.1", x: -40, y: 0, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "p2n" }, { parentId: "p2", key: "Pin Number", value: "2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "p2m" }, { parentId: "p2", key: "Pin Name", value: "NC_SYM", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 3, id: "p2nc" }, { parentId: "p2", key: "NO_CONNECT", value: "yes", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 4, id: "p3" }, { partId: "NC6.1", x: -40, y: -20, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 4, id: "p3n" }, { parentId: "p3", key: "Pin Number", value: "3", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 4, id: "p3m" }, { parentId: "p3", key: "Pin Name", value: "NC_SHEET", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 5, id: "p4" }, { partId: "NC6.1", x: 40, y: 20, length: 10, rotation: 180, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 5, id: "p4n" }, { parentId: "p4", key: "Pin Number", value: "4", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 5, id: "p4m" }, { parentId: "p4", key: "Pin Name", value: "NC_COORD", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 6, id: "p5" }, { partId: "NC6.1", x: 40, y: 0, length: 10, rotation: 180, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 6, id: "p5n" }, { parentId: "p5", key: "Pin Number", value: "5", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 6, id: "p5m" }, { parentId: "p5", key: "Pin Name", value: "NC_CLEARED", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 6, id: "p5nc" }, { parentId: "p5", key: "NO_CONNECT", value: "yes", yAxisDirection: "up" }),
    rec({ type: "PIN", ticket: 7, id: "p6" }, { partId: "NC6.1", x: 40, y: -20, length: 10, rotation: 180, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 7, id: "p6n" }, { parentId: "p6", key: "Pin Number", value: "6", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 7, id: "p6m" }, { parentId: "p6", key: "Pin Name", value: "FLOAT_PIN", yAxisDirection: "up" }),
    ...gndFlagSymbol("sym-gnd"),
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
    rec({ type: "COMPONENT", ticket: 11, id: "c-u1" }, { partId: "NC6.1", x: 300, y: 200, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1-s" }, { parentId: "c-u1", key: "Symbol", value: "sym-nc6", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1-ref" }, { parentId: "c-u1", key: "Designator", value: "U1", yAxisDirection: "up" }),
    // Sheet-level NO_CONNECT overrides
    rec({ type: "ATTR", ticket: 12, id: "ov-p3" }, { parentId: "p3-c-u1", key: "NO_CONNECT", value: "yes", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "ov-p5" }, { parentId: "p5-c-u1", key: "NO_CONNECT", value: "no", yAxisDirection: "up" }),
    // Coordinate NO_CONNECT marker at pin 4 (300 + 40, 200 + 20) = (340, 220)
    rec({ type: "NO_CONNECT", ticket: 13, id: "nc-pt4" }, { x: 340, y: 220, yAxisDirection: "up" }),
    // GND flag at pin 1 (300 - 40, 200 + 20) = (260, 220)
    rec({ type: "COMPONENT", ticket: 14, id: "c-gnd" }, { partId: "gnd.1", x: 260, y: 220, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "gnd-s" }, { parentId: "c-gnd", key: "Symbol", value: "sym-gnd", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "gnd-n" }, { parentId: "c-gnd", key: "Global Net Name", value: "GND", yAxisDirection: "up" }),
  ].join("\n");

  await withTempProject(
    {
      "nc.eprj3": buildManifestJson("nc", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": esch2,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, true);
      const u1 = res.circuitIr!.components.find((c) => c.ref === "U1")!;
      assert.deepEqual(
        u1.pins.map((p) => ({ num: p.pinNumber, connection: p.connection, net: p.netName })),
        [
          { num: "1", connection: "connected", net: "GND" },
          { num: "2", connection: "explicit-nc", net: undefined },
          { num: "3", connection: "explicit-nc", net: undefined },
          { num: "4", connection: "explicit-nc", net: undefined },
          { num: "5", connection: "floating", net: undefined },
          { num: "6", connection: "floating", net: undefined },
        ]
      );
      assert.deepEqual(
        res.circuitIr!.unconnectedPins.map((p) => `${p.pinNumber}:${p.connection}`),
        ["2:explicit-nc", "3:explicit-nc", "4:explicit-nc", "5:floating", "6:floating"]
      );
    }
  );
});

test("U02: rejects missing/ambiguous .eprj3 manifests and never guesses by folder name", async () => {
  await withTempProject({}, async (emptyDir) => {
    const res = await parseEprj3Project(emptyDir);
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics[0]?.code, "MANIFEST_NOT_FOUND");
  });

  const minimalValidEsch2 = [
    ...standardResistorSymbol("sym-r"),
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
  ].join("\n");

  await withTempProject(
    {
      "alpha.eprj3": buildManifestJson("alpha", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "beta.eprj3": buildManifestJson("beta", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": minimalValidEsch2,
    },
    async (ambigDir) => {
      // Directory input with 2 manifests MUST fail with AMBIGUOUS_MANIFEST
      const dirRes = await parseEprj3Project(ambigDir);
      assert.equal(dirRes.ok, false);
      assert.equal(dirRes.diagnostics[0]?.code, "AMBIGUOUS_MANIFEST");

      // Explicit file path selects the intended manifest cleanly
      const fileRes = await parseEprj3Project(path.join(ambigDir, "alpha.eprj3"));
      assert.equal(fileRes.ok, true);
      assert.equal(fileRes.circuitIr?.project.name, "alpha");
    }
  );
});

test("U02: reports CORRUPTED_DOCHEAD and MALFORMED_RECORD with exact relative path and 1-based line number", async () => {
  // Case A: corrupted DOCHEAD JSON on line 10
  const brokenLine10 = [
    ...standardResistorSymbol("sym-r"), // lines 1..9
    '{"type":"DOCHEAD","ticket":10}||{"docType":"SCH_PAGE","uuid":CORRUPT_HERE', // line 10
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
  ].join("\n");

  await withTempProject(
    {
      "corrupt.eprj3": buildManifestJson("corrupt", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/Schematic1.ecfg": buildEcfg(),
      "sch/Schematic1/P1.esch2": brokenLine10,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, false);
      assert.equal(res.circuitIr, undefined);
      const diag = res.diagnostics.find((d) => d.code === "CORRUPTED_DOCHEAD");
      assert.ok(diag, `Expected CORRUPTED_DOCHEAD, got ${JSON.stringify(res.diagnostics)}`);
      assert.deepEqual(diag.location, { file: "sch/Schematic1/P1.esch2", line: 10 });
    }
  );

  // Case B: first non-empty record is NOT DOCHEAD (line 3 after two blank lines)
  const nonDocheadFirst = [
    "",
    "   ",
    rec({ type: "META", ticket: 1, id: "META" }, { title: "P1" }), // line 3
  ].join("\n");

  await withTempProject(
    {
      "nodochead.eprj3": buildManifestJson("nodochead", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/P1.esch2": nonDocheadFirst,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, false);
      const diag = res.diagnostics.find((d) => d.code === "CORRUPTED_DOCHEAD");
      assert.ok(diag);
      assert.deepEqual(diag.location, { file: "sch/Schematic1/P1.esch2", line: 3 });
    }
  );

  // Case C: malformed JSON payload on line 12 inside SCH_PAGE
  const malformedPayload = [
    ...standardResistorSymbol("sym-r"), // lines 1..9
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }), // line 10
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }), // line 11
    '{"type":"COMPONENT","ticket":11,"id":"c1"}||{broken_json', // line 12
  ].join("\n");

  await withTempProject(
    {
      "badrec.eprj3": buildManifestJson("badrec", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/P1.esch2": malformedPayload,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, false);
      const diag = res.diagnostics.find((d) => d.code === "MALFORMED_RECORD");
      assert.ok(diag);
      assert.deepEqual(diag.location, { file: "sch/Schematic1/P1.esch2", line: 12 });
    }
  );
});

test("U02: detects DUPLICATE_DESIGNATOR while allowing multi-part units sharing Unique ID", async () => {
  const esch2 = [
    ...standardResistorSymbol("sym-r"),
    // Multi-part symbol with two parts U.1 and U.2
    rec({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", client: "u02-test", uuid: "sym-dual" }),
    rec({ type: "META", ticket: 1, id: "META" }, { title: "DUAL_OPAMP", docType: 2, tags: ["运放"] }),
    rec({ type: "PART", ticket: 1, id: "DUAL.1" }, { title: "DUAL.1" }),
    rec({ type: "PIN", ticket: 2, id: "dp1" }, { partId: "DUAL.1", x: -10, y: 0, length: 10, rotation: 0, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 2, id: "dp1n" }, { parentId: "dp1", key: "Pin Number", value: "1", yAxisDirection: "up" }),
    rec({ type: "PART", ticket: 3, id: "DUAL.2" }, { title: "DUAL.2" }),
    rec({ type: "PIN", ticket: 4, id: "dp2" }, { partId: "DUAL.2", x: 10, y: 0, length: 10, rotation: 180, display: true, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 4, id: "dp2n" }, { parentId: "dp2", key: "Pin Number", value: "2", yAxisDirection: "up" }),
    rec({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", client: "u02-test", uuid: "sheet-p1" }),
    rec({ type: "META", ticket: 10, id: "META" }, { title: "P1", schematic: "sch-main", zIndex: 1 }),
    // Valid multi-part U1 (same Unique ID gge10, different partId DUAL.1 & DUAL.2)
    rec({ type: "COMPONENT", ticket: 11, id: "c-u1a" }, { partId: "DUAL.1", x: 100, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1a-s" }, { parentId: "c-u1a", key: "Symbol", value: "sym-dual", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1a-ref" }, { parentId: "c-u1a", key: "Designator", value: "U1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 11, id: "u1a-uid" }, { parentId: "c-u1a", key: "Unique ID", value: "gge10", yAxisDirection: "up" }),
    rec({ type: "COMPONENT", ticket: 12, id: "c-u1b" }, { partId: "DUAL.2", x: 200, y: 100, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "u1b-s" }, { parentId: "c-u1b", key: "Symbol", value: "sym-dual", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "u1b-ref" }, { parentId: "c-u1b", key: "Designator", value: "U1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 12, id: "u1b-uid" }, { parentId: "c-u1b", key: "Unique ID", value: "gge10", yAxisDirection: "up" }),
    // Duplicate designator R1 (two distinct Unique IDs gge1 and gge2)
    rec({ type: "COMPONENT", ticket: 13, id: "c-r1a" }, { partId: "RES.1", x: 100, y: 200, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r1a-s" }, { parentId: "c-r1a", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r1a-ref" }, { parentId: "c-r1a", key: "Designator", value: "R1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r1a-uid" }, { parentId: "c-r1a", key: "Unique ID", value: "gge1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 13, id: "r1a-v" }, { parentId: "c-r1a", key: "Value", value: "1kΩ", yAxisDirection: "up" }),
    rec({ type: "COMPONENT", ticket: 14, id: "c-r1b" }, { partId: "RES.1", x: 200, y: 200, rotation: 0, isMirror: false, yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r1b-s" }, { parentId: "c-r1b", key: "Symbol", value: "sym-r", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r1b-ref" }, { parentId: "c-r1b", key: "Designator", value: "R1", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r1b-uid" }, { parentId: "c-r1b", key: "Unique ID", value: "gge2", yAxisDirection: "up" }),
    rec({ type: "ATTR", ticket: 14, id: "r1b-v" }, { parentId: "c-r1b", key: "Value", value: "2kΩ", yAxisDirection: "up" }),
  ].join("\n");

  await withTempProject(
    {
      "dup.eprj3": buildManifestJson("dup", [{ uuid: "sheet-p1", title: "P1", zIndex: 1 }]),
      "sch/Schematic1/P1.esch2": esch2,
    },
    async (rootDir) => {
      const res = await parseEprj3Project(rootDir);
      assert.equal(res.ok, false);
      const dupDiags = res.diagnostics.filter((d) => d.code === "DUPLICATE_DESIGNATOR");
      assert.equal(dupDiags.length, 1);
      assert.equal(dupDiags[0]?.ref, "R1");
      assert.equal(dupDiags[0]?.location?.file, "sch/Schematic1/P1.esch2");
      assert.ok((dupDiags[0]?.location?.line ?? 0) > 0);
      // U1 should be merged cleanly into 1 component with 2 pins
      const u1List = res.circuitIr!.components.filter((c) => c.ref === "U1");
      assert.equal(u1List.length, 1);
      assert.equal(u1List[0]!.pins.length, 2);
    }
  );
});
