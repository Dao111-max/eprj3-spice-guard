import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { computeProjectDigests } from "../../src/app/analyze.js";
import { fixProject } from "../../src/app/fix.js";
import {
  RESERVED_COMPONENT_PROPERTY_KEYS,
  parseNgspiceNetlist,
  parseNormalNetlist,
  reconcileNetlists,
  stripReservedComponentProperties,
  validateCopyTargetPath,
  writeChangeSetToCopy,
  type EdaBridge,
  type EdaCliEnvelope,
  type EdaExportedNetlists,
  type EdaFormatValidateValue,
  type EdaSourceComponentDetail,
  type EdaSourceIdentity,
  type EdaWaitConsistentResult,
  type EdaWaitPersistResult,
  type ReconcileNetlistsInput,
} from "../../src/cli-bridge/index.js";
import { validateSimSpec, type ChangeSet, type CircuitIR, type EdaDoctorStatus } from "../../src/core/index.js";
import { buildChangeSet, extractFixableComponentTarget } from "../../src/fixer/index.js";
import { loadEprj3Manifest, parseEprj3Project } from "../../src/parser/index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const CASE2_PROJECT = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "project",
  "active-filter-ref.eprj3"
);
const CASE2_TRAN_SPEC = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "spec",
  "tran-ref-load.sim-spec.json"
);

function buildProtel2FromIr(ir: CircuitIR): string {
  const lines: string[] = [];
  for (const comp of ir.components) {
    lines.push("[", comp.ref, comp.footprint ?? "0603", comp.valueRaw, "]");
  }
  for (const net of ir.nets) {
    lines.push("(", net.name);
    for (const p of net.pins) {
      lines.push(`${p.ref}-${p.pinNumber}`);
    }
    lines.push(")");
  }
  return `${lines.join("\n")}\n`;
}

function buildNgspiceFromIr(ir: CircuitIR): string {
  const lines: string[] = ["* Simulated Ngspice Export from Test CircuitIR"];
  for (const comp of ir.components) {
    const pins = [...comp.pins].sort((a, b) => Number(a.pinNumber) - Number(b.pinNumber));
    const nodes = pins.map((p) => {
      const n = (p.netName ?? "NC").trim();
      return n.toUpperCase() === "GND" ? "0" : n;
    });
    if (comp.kind === "resistor") {
      // Deliberately swap pins on R1 to verify symmetric passive handling
      const pair = comp.ref === "R1" ? [nodes[1], nodes[0]] : [nodes[0], nodes[1]];
      lines.push(`${comp.ref} ${pair[0]} ${pair[1]} ${comp.parsedValue?.value ?? 1000}`);
    } else if (comp.kind === "capacitor") {
      lines.push(`${comp.ref} ${nodes[0]} ${nodes[1]} ${comp.parsedValue?.value ?? 1e-9}`);
    } else if (comp.kind === "ic") {
      lines.push(`X${comp.ref} ${nodes.join(" ")} ${comp.modelName ?? comp.valueRaw}`);
    }
  }
  lines.push(".end");
  return `${lines.join("\n")}\n`;
}

async function patchEsch2ComponentAttribute(
  esch2Path: string,
  primitiveId: string,
  updates: Readonly<Record<string, string>>,
  dropAttrKey?: string
): Promise<void> {
  const raw = await readFile(esch2Path, "utf8");
  const lines = raw.split(/\r?\n/);
  const outLines: string[] = [];
  const handledKeys = new Set<string>();

  for (const line of lines) {
    const sepIdx = line.indexOf("||");
    if (sepIdx <= 0) {
      outLines.push(line);
      continue;
    }
    try {
      const head = JSON.parse(line.slice(0, sepIdx)) as { type?: string };
      const rawPayload = line.slice(sepIdx + 2);
      const hasTrailingPipe = rawPayload.endsWith("|");
      const jsonPayload = hasTrailingPipe ? rawPayload.slice(0, -1) : rawPayload;
      const payload = JSON.parse(jsonPayload) as Record<string, unknown>;
      if (head.type === "ATTR" && payload.parentId === primitiveId && typeof payload.key === "string") {
        if (dropAttrKey && payload.key === dropAttrKey) {
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(updates, payload.key)) {
          payload.value = updates[payload.key];
          handledKeys.add(payload.key);
          outLines.push(`${line.slice(0, sepIdx)}||${JSON.stringify(payload)}${hasTrailingPipe ? "|" : ""}`);
          continue;
        }
      }
    } catch {
      // Leave unparsed line intact
    }
    outLines.push(line);
  }

  // If a key like Value didn't have its own component-level ATTR, still keep file valid
  void handledKeys;
  await writeFile(esch2Path, outLines.join("\n"), "utf8");
}

interface FakeBridgeOverrides {
  readonly doctor?: EdaDoctorStatus;
  readonly overrideSessionPath?: string;
  readonly exportedNetlists?: EdaExportedNetlists;
  readonly driftLiveValue?: string;
  readonly persistFailCode?: string;
  readonly consistentResult?: EdaWaitConsistentResult;
  readonly formatValidateResult?: EdaFormatValidateValue;
  readonly dropAttrKeyOnDisk?: string;
}

function createFakeEdaBridge(overrides: FakeBridgeOverrides = {}): {
  readonly bridge: EdaBridge;
  readonly calls: {
    openedPaths: string[];
    closedSessions: Array<{ id: string; destroy: boolean }>;
    updatePayloads: Array<{ primitiveId: string; properties: Readonly<Record<string, string>> }>;
    persistWaits: number;
    consistentWaits: number;
    formatValidatedFiles: string[];
    persistStateQueries: number;
  };
} {
  const calls = {
    openedPaths: [] as string[],
    closedSessions: [] as Array<{ id: string; destroy: boolean }>,
    updatePayloads: [] as Array<{ primitiveId: string; properties: Readonly<Record<string, string>> }>,
    persistWaits: 0,
    consistentWaits: 0,
    formatValidatedFiles: [] as string[],
    persistStateQueries: 0,
  };

  let activeManifestPath: string | undefined;
  let activeIr: CircuitIR | undefined;
  let activeEsch2ByPage = new Map<string, string>();
  let sessionCounter = 0;

  const bridge: EdaBridge = {
    async getClientInfo() {
      const avail = overrides.doctor?.available ?? true;
      return {
        found: avail,
        ...(avail ? { executable: "mock://lceda-pro.exe", distribution: "lceda-pro" as const, version: "4.1.128.mock" } : {}),
        versionSupported: overrides.doctor?.versionSupported ?? avail,
        warnings: [],
      };
    },
    async probeDoctor() {
      return (
        overrides.doctor ?? {
          available: true,
          executable: "mock://lceda-pro.exe",
          distribution: "lceda-pro",
          edition: "mainland",
          version: "4.1.128.mock",
          versionSupported: true,
          connected: true,
          bridgeVersion: "4.1.128.mock",
          versionMatch: true,
          mode: "HALF_OFFLINE",
          warnings: [],
        }
      );
    },
    async queryMode() {
      return { ok: true, value: { mode: "HALF_OFFLINE" } };
    },
    async listSessions() {
      return { ok: true, value: [] };
    },
    async openProject(manifestPath) {
      calls.openedPaths.push(manifestPath);
      activeManifestPath = manifestPath;
      const manifestRes = await loadEprj3Manifest(manifestPath);
      const parseRes = await parseEprj3Project(manifestPath);
      activeIr = parseRes.circuitIr;
      activeEsch2ByPage = new Map();
      for (const s of manifestRes.manifest?.sheets ?? []) {
        activeEsch2ByPage.set(s.name, s.absolutePath);
      }
      sessionCounter += 1;
      return {
        ok: true,
        value: {
          sessionId: `fake-session-${sessionCounter}`,
          path: overrides.overrideSessionPath ?? manifestPath,
          headless: true,
        },
      };
    },
    async closeSession(sessionId, opts) {
      calls.closedSessions.push({ id: sessionId, destroy: opts?.destroy !== false });
      return { ok: true, value: {} };
    },
    async getProjectContext() {
      const sheets = activeIr?.project.sheets ?? [];
      const schName = sheets[0]?.schematicName ?? "Schematic1";
      return {
        ok: true,
        value: {
          projectId: "proj-fake-001",
          projectName: activeIr?.project.name ?? "fake-project",
          schematics: [
            {
              uuid: "sch-fake-001",
              name: schName,
              pages: sheets.map((s) => ({ uuid: s.id, name: s.name, parentSchematicUuid: "sch-fake-001" })),
            },
          ],
        },
      };
    },
    async activateSchematicPage() {
      return { ok: true, value: { tabId: "tab-1", ready: true } };
    },
    async exportNetlists(): Promise<EdaCliEnvelope<EdaExportedNetlists>> {
      if (overrides.exportedNetlists) {
        return { ok: true, value: overrides.exportedNetlists };
      }
      if (!activeIr) {
        return { ok: true, value: {} };
      }
      const normalText = buildProtel2FromIr(activeIr);
      const ngspiceText = buildNgspiceFromIr(activeIr);
      return {
        ok: true,
        value: {
          normal: { name: "netlist.net", size: normalText.length, text: normalText, format: "Protel2" },
          ngspice: { name: "sim.cir", size: ngspiceText.length, text: ngspiceText, format: "Ngspice" },
        },
      };
    },
    async getComponent(_sessionId, _identity: EdaSourceIdentity, selector) {
      const comp = activeIr?.components.find((c) =>
        "primitiveId" in selector
          ? c.primitiveId === selector.primitiveId
          : c.ref.toLowerCase() === selector.designator.toLowerCase()
      );
      if (!comp) {
        return {
          ok: true,
          value: { ok: false, error: { code: "PRIMITIVE_NOT_FOUND", message: "Not found" } },
        };
      }
      const props: Record<string, string> = {
        ...comp.attributes,
        // Include reserved keys to verify writeback strips all of them before calling update
        Symbol: comp.attributes["Symbol"] ?? "sym-1",
        SymbolName: '{"name":"res"}',
        Device: comp.attributes["Device"] ?? "dev-1",
        DeviceName: '{"name":"res"}',
        Devices: "[]",
        Footprint: comp.attributes["Footprint"] ?? "R0603",
        FootprintName: '{"name":"R0603"}',
        Footprints: "[]",
        "Unique ID": comp.uniqueId,
        Designator: comp.ref,
      };
      if (overrides.driftLiveValue !== undefined) {
        props["Value"] = overrides.driftLiveValue;
      }
      const detail: EdaSourceComponentDetail = {
        primitiveId: comp.primitiveId,
        designator: comp.ref,
        properties: props,
      };
      return { ok: true, value: { ok: true, value: detail } };
    },
    async updateComponentProperties(_sessionId, identity, primitiveId, properties) {
      calls.updatePayloads.push({ primitiveId, properties: { ...properties } });
      // Enforce real lceda-pro reserved-key rejection!
      for (const reserved of RESERVED_COMPONENT_PROPERTY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(properties, reserved)) {
          return {
            ok: true,
            value: {
              ok: false,
              error: {
                code: "PARAM_INVALID",
                message: `Reserved key "${reserved}" rejected by Source API.`,
              },
            },
          };
        }
      }
      const esch2Path = activeEsch2ByPage.get(identity.pageName);
      if (esch2Path && activeManifestPath) {
        await patchEsch2ComponentAttribute(
          esch2Path,
          primitiveId,
          properties,
          overrides.dropAttrKeyOnDisk
        );
      }
      return { ok: true, value: { ok: true, value: { primitiveId } } };
    },
    async getPersistState() {
      calls.persistStateQueries += 1;
      return {
        ok: true,
        value: {
          ok: true,
          value: {
            isFolder: true,
            pendingDocs: overrides.persistFailCode ? ["sheet-case2-01-p1"] : [],
            pendingManifest: false,
          },
        },
      };
    },
    async waitForPersistReady(): Promise<EdaCliEnvelope<{ ok: true; value: EdaWaitPersistResult } | { ok: false; error: { code: string; message: string } }>> {
      calls.persistWaits += 1;
      if (overrides.persistFailCode) {
        return {
          ok: true,
          value: {
            ok: false,
            error: {
              code: overrides.persistFailCode,
              message: `Simulated persist failure: ${overrides.persistFailCode}`,
            },
          },
        };
      }
      return { ok: true, value: { ok: true, value: { pendingDocs: [], pendingManifest: false } } };
    },
    async waitForAllDocsConsistent() {
      calls.consistentWaits += 1;
      return {
        ok: true,
        value: overrides.consistentResult ?? {
          ok: true,
          timeout: false,
          startTime: 1000,
          endTime: 1020,
        },
      };
    },
    async validateFormatFile(filePath) {
      calls.formatValidatedFiles.push(filePath);
      return {
        ok: true,
        value: overrides.formatValidateResult ?? {
          ok: true,
          summary: { error: 0, warning: 0, info: 1 },
          problems: [],
        },
      };
    },
  };

  return { bridge, calls };
}

async function buildCase2RTopChangeSet(projectPath: string, specPath: string): Promise<{
  readonly changeSet: ChangeSet;
  readonly spec: NonNullable<ReturnType<typeof validateSimSpec>["spec"]>;
}> {
  const manifestRes = await loadEprj3Manifest(projectPath);
  assert.equal(manifestRes.ok, true);
  const parseRes = await parseEprj3Project(projectPath);
  assert.equal(parseRes.ok, true);
  const rawSpec = JSON.parse(await readFile(specPath, "utf8")) as unknown;
  const specRes = validateSimSpec(rawSpec);
  assert.equal(specRes.ok, true);
  const digests = await computeProjectDigests(manifestRes.manifest!, specRes.spec!);
  const rTop = parseRes.circuitIr!.components.find((c) => c.ref === "R_TOP");
  assert.ok(rTop, "Expected R_TOP in Case 2");
  const target = extractFixableComponentTarget(rTop);
  assert.ok(target, "Expected R_TOP to be fixable");

  const changeSet = buildChangeSet({
    projectPath,
    inputDigest: digests.inputDigest,
    series: "E96",
    changes: [{ target, candidateValue: 10_000 }],
  });
  return { changeSet, spec: specRes.spec! };
}

test("U07.1 · Path guards: rejects original path, subdirectory, ancestor, existing dir, and symlink/junction back to original", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "sg-u07-path-"));
  try {
    const origDir = join(tempRoot, "orig-project");
    await mkdir(origDir, { recursive: true });
    const existingSibling = join(tempRoot, "existing-dir");
    await mkdir(existingSibling, { recursive: true });

    // 1. Original path itself
    const same = await validateCopyTargetPath(origDir, origDir);
    assert.equal(same.ok, false);
    assert.equal(same.diagnostic?.code, "UNSAFE_WRITE_TARGET");

    // 2. Subdirectory inside original
    const sub = await validateCopyTargetPath(origDir, join(origDir, "nested-copy"));
    assert.equal(sub.ok, false);
    assert.equal(sub.diagnostic?.code, "UNSAFE_WRITE_TARGET");

    // 3. Ancestor containing original
    const parent = await validateCopyTargetPath(origDir, tempRoot);
    assert.equal(parent.ok, false);
    assert.equal(parent.diagnostic?.code, "UNSAFE_WRITE_TARGET");

    // 4. Pre-existing sibling directory
    const existing = await validateCopyTargetPath(origDir, existingSibling);
    assert.equal(existing.ok, false);
    assert.equal(existing.diagnostic?.code, "UNSAFE_WRITE_TARGET");

    // 5. Symlink / Windows junction pointing back to original (and child path through it)
    const linkPath = join(tempRoot, "link-to-orig");
    await symlink(origDir, linkPath, process.platform === "win32" ? "junction" : "dir");

    const directLink = await validateCopyTargetPath(origDir, linkPath);
    assert.equal(directLink.ok, false);
    assert.equal(directLink.diagnostic?.code, "UNSAFE_WRITE_TARGET");

    const childThroughLink = await validateCopyTargetPath(origDir, join(linkPath, "child-copy"));
    assert.equal(childThroughLink.ok, false);
    assert.equal(childThroughLink.diagnostic?.code, "UNSAFE_WRITE_TARGET");

    // 6. Brand-new sibling directory -> allowed
    const cleanTarget = join(tempRoot, "brand-new-copy");
    const allowed = await validateCopyTargetPath(origDir, cleanTarget);
    assert.equal(allowed.ok, true);
    assert.equal(allowed.resolvedTarget, resolve(cleanTarget));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("U07.2 · Netlist parsers & T1 reconciliation: Protel2 + Ngspice match with GND/0 aliases & flipped passives; empty/mismatch blocks", async () => {
  const parseRes = await parseEprj3Project(CASE2_PROJECT);
  assert.equal(parseRes.ok, true);
  const ir = parseRes.circuitIr!;

  const normalText = buildProtel2FromIr(ir);
  const ngspiceText = buildNgspiceFromIr(ir);

  assert.equal(parseNormalNetlist(normalText).format, "protel2");
  assert.ok(parseNgspiceNetlist(ngspiceText).elements.length >= 10);

  // Verify real lceda-pro 4.1.128 PROTEL NETLIST 2.0 (DESIGNATOR key/value pairs) & JLCEDA JSON v2.0.0 formats
  const realProtel2 = [
    "PROTEL NETLIST 2.0",
    "[",
    "DESIGNATOR",
    "R1",
    "FOOTPRINT",
    "R0603",
    "Value",
    "14.3kΩ",
    "]",
    "(",
    "GND",
    "R1-2 0603WAF-2 Passive",
    ")",
  ].join("\r\n");
  const parsedRealProtel = parseNormalNetlist(realProtel2);
  assert.equal(parsedRealProtel.format, "protel2");
  assert.equal(parsedRealProtel.components.has("R1"), true);
  assert.equal(parsedRealProtel.components.has("DESIGNATOR"), false);
  assert.equal(parsedRealProtel.nets.get("GND")?.[0]?.ref, "R1");
  assert.equal(parsedRealProtel.nets.get("GND")?.[0]?.pin, "2");

  const realJlcedaJson = JSON.stringify({
    version: "2.0.0",
    components: {
      gge1: {
        props: { Designator: "R1" },
        pinInfoMap: {
          "1": { number: "1", net: "VIN_FLT" },
          "2": { number: "2", net: "GND" },
        },
      },
    },
  });
  const parsedJlceda = parseNormalNetlist(realJlcedaJson);
  assert.equal(parsedJlceda.format, "json");
  assert.equal(parsedJlceda.components.has("R1"), true);
  assert.equal(parsedJlceda.nets.get("VIN_FLT")?.[0]?.pin, "1");

  // The declared reference maps to node 0 in Ngspice only.
  const spec = validateSimSpec(JSON.parse(await readFile(CASE2_TRAN_SPEC, "utf8"))).spec!;
  const okRec = reconcileNetlists({
    circuitIr: ir,
    normalNetlistText: normalText,
    normalNetlistFormat: "Protel2",
    ngspiceNetlistText: ngspiceText,
  }, { spec });
  assert.equal(okRec.ok, true, `Expected clean reconcile, mismatches: ${JSON.stringify(okRec.mismatches)}`);
  assert.equal(okRec.normalExported, true);
  assert.equal(okRec.ngspiceExported, true);
  assert.deepEqual(okRec.groundAliases, []);

  // Empty normal export -> blocks
  const emptyNormal = reconcileNetlists({
    circuitIr: ir,
    normalNetlistText: "   ",
    ngspiceNetlistText: ngspiceText,
  }, { spec });
  assert.equal(emptyNormal.ok, false);
  assert.ok(emptyNormal.diagnostics.some((d) => d.code === "NETLIST_EXPORT_FAILED"));

  // Empty Ngspice export -> blocks when requireNgspice is true
  const emptySim = reconcileNetlists({
    circuitIr: ir,
    normalNetlistText: normalText,
    ngspiceNetlistText: "",
  }, { spec });
  assert.equal(emptySim.ok, false);
  assert.ok(emptySim.diagnostics.some((d) => d.code === "NETLIST_EXPORT_FAILED"));

  // Tamper Protel2 netlist (disconnect R_TOP-1 from VOUT_REF onto GND) -> blocks with NETLIST_MISMATCH
  const brokenNormal = normalText.replace("R_TOP-1", "R_TOP-99");
  const badNormalRec = reconcileNetlists({
    circuitIr: ir,
    normalNetlistText: brokenNormal,
    ngspiceNetlistText: ngspiceText,
  }, { spec });
  assert.equal(badNormalRec.ok, false);
  assert.ok(badNormalRec.mismatches.some((m) => m.source === "normal" && m.ref === "R_TOP"));
  assert.ok(badNormalRec.diagnostics.some((d) => d.code === "NETLIST_MISMATCH"));

  // Tamper Ngspice netlist (connect R_TOP both ends to 0) -> blocks with ground-mismatch
  const brokenNgspice = ngspiceText.replace(/^R_TOP\s+\S+\s+\S+/m, "R_TOP 0 0");
  const badSimRec = reconcileNetlists({
    circuitIr: ir,
    normalNetlistText: normalText,
    ngspiceNetlistText: brokenNgspice,
  }, { spec });
  assert.equal(badSimRec.ok, false);
  assert.ok(badSimRec.mismatches.some((m) => m.source === "ngspice" && m.ref === "R_TOP"));
});

test("555 Protel2 reports both resistors separated from GND unless explicitly aliased", async () => {
  const project = join(REPO_ROOT, "examples/01-555-breathing/project/typec-555-breathing-led.eprj3");
  const { circuitIr } = await parseEprj3Project(project);
  assert.ok(circuitIr);
  const normal = buildProtel2FromIr(circuitIr);
  const split = normal.replace("R1-2\nR2-2\n", "") + "(\nAGND\nR1-2\nR2-2\n)\n";
  const input = { circuitIr, normalNetlistText: split };
  const options = { requireNgspice: false };
  assert.equal(reconcileNetlists({ ...input, normalNetlistText: normal }, options).ok, true);
  const result = reconcileNetlists(input, options);
  assert.equal(result.ok, false);
  for (const ref of ["R1", "R2"]) {
    assert.ok(result.mismatches.some(m => m.source === "normal" && m.ref === ref && m.pin === "2"
      && m.irNet === "GND" && m.externalNet === "AGND"));
  }
  assert.deepEqual(result.groundAliases, []);
  const allowed = reconcileNetlists(input, { ...options, groundAliases: [" agnd "] });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.groundAliases, ["AGND"]);
});

test("Physical net names remain distinct even when all connected pins are unchanged", async () => {
  const { circuitIr } = await parseEprj3Project(CASE2_PROJECT);
  assert.ok(circuitIr);
  const spec = validateSimSpec(JSON.parse(await readFile(CASE2_TRAN_SPEC, "utf8"))).spec!;
  const normal = buildProtel2FromIr(circuitIr);
  for (const name of ["AGND", "DGND", "PGND", "SGND", "EARTH", "0"]) {
    const input: ReconcileNetlistsInput = {
      circuitIr, normalNetlistText: normal.replace("\nGND\n", "\n" + name + "\n"),
    };
    const options = { spec, requireNgspice: false };
    assert.equal(reconcileNetlists(input, options).ok, false, name);
    const ground = { net: "GND", aliases: [name] };
    const allowed = reconcileNetlists(input, { ...options, spec: { ...spec, ground } });
    assert.equal(allowed.ok, true, name);
    assert.deepEqual(allowed.groundAliases, [name]);
  }
});

test("Ngspice node zero requires a declared reference, regardless of IR isGround hints", async () => {
  const { circuitIr } = await parseEprj3Project(CASE2_PROJECT);
  assert.ok(circuitIr);
  const spec = validateSimSpec(JSON.parse(await readFile(CASE2_TRAN_SPEC, "utf8"))).spec!;
  const input = {
    circuitIr, normalNetlistText: buildProtel2FromIr(circuitIr), ngspiceNetlistText: buildNgspiceFromIr(circuitIr),
  };
  assert.equal(reconcileNetlists(input).ok, false);
  const withRef = (ground: typeof spec.ground) => reconcileNetlists(input, { spec: { ...spec, ground } });
  assert.equal(withRef("GND").ok, true);
  assert.equal(withRef("AGND").ok, false);
  assert.equal(withRef({ net: "AGND", aliases: ["GND"] }).ok, true);
});

test("U07.3 · Reserved keys stripping preserves all non-Value business attributes", () => {
  const input: Record<string, string> = {
    Symbol: "sym-1",
    SymbolName: "res",
    Device: "dev-1",
    DeviceName: "res",
    Devices: "[]",
    Footprint: "fp-1",
    FootprintName: "R0603",
    Footprints: "[]",
    "Unique ID": "gge8",
    Designator: "R_TOP",
    Value: "9.76kΩ",
    Tolerance: "±1%",
    "Temperature Coefficient": "±100ppm/℃",
    "Supplier Part": "C25819",
    "Manufacturer Part": "0603WAF9761T5E",
    CustomNote: "keep-me",
  };

  const cleaned = stripReservedComponentProperties(input);
  for (const key of RESERVED_COMPONENT_PROPERTY_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(cleaned, key), false, `Reserved key "${key}" must be stripped`);
  }
  assert.equal(cleaned["Value"], "9.76kΩ");
  assert.equal(cleaned["Tolerance"], "±1%");
  assert.equal(cleaned["Temperature Coefficient"], "±100ppm/℃");
  assert.equal(cleaned["Supplier Part"], "C25819");
  assert.equal(cleaned["Manufacturer Part"], "0603WAF9761T5E");
  assert.equal(cleaned["CustomNote"], "keep-me");
});

test("U07.4 · T4 Copy writeback: default warns & preserves fixed-part attrs; strict mode blocks with 0 writes", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "sg-u07-wb-"));
  try {
    const origCopy = join(tempRoot, "orig-case2");
    await cp(dirname(CASE2_PROJECT), origCopy, { recursive: true });
    const origManifest = join(origCopy, "active-filter-ref.eprj3");
    const { changeSet, spec } = await buildCase2RTopChangeSet(origManifest, CASE2_TRAN_SPEC);

    // 1. Default mode: updates Value, preserves Manufacturer Part / Tolerance / Tempco, emits FIXED_PART_VALUE_CONFLICT warning
    const targetCopy1 = join(tempRoot, "copy-default");
    const fake1 = createFakeEdaBridge();
    const res1 = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: targetCopy1,
      confirm: true,
      bridge: fake1.bridge,
      spec,
    });

    assert.equal(res1.ok, true, `Expected writeback ok, diagnostics: ${JSON.stringify(res1.diagnostics)}`);
    assert.equal(res1.originalUnchanged, true);
    assert.equal(changeSet.bomActionRequired, true);
    assert.equal(changeSet.changes[0]?.bomActionRequired, true);
    assert.equal(res1.items[0]?.bomActionRequired, true);
    assert.equal(res1.items[0]?.bomTarget?.recommendedTolerance, 0.005);
    assert.equal(res1.items[0]?.bomTarget?.manufacturerPart, "0603WAF9761T5E");
    assert.equal(res1.items[0]?.bomTarget?.lcscPart, undefined);
    assert.equal(res1.persistReady, true);
    assert.equal(res1.docsConsistent, true);
    assert.equal(res1.formatValidate?.ok, true);
    assert.equal(res1.formatValidate?.errorCount, 0);
    assert.equal(res1.diskReparseVerified, true);
    assert.equal(fake1.calls.closedSessions.length, 1);
    assert.equal(fake1.calls.closedSessions[0]?.destroy, true);
    assert.equal(fake1.calls.updatePayloads.length, 1);
    assert.equal(fake1.calls.updatePayloads[0]?.properties["Value"], "10 kΩ");
    assert.equal(fake1.calls.updatePayloads[0]?.properties["Tolerance"], "±1%");
    assert.equal(fake1.calls.updatePayloads[0]?.properties["Manufacturer Part"], "0603WAF9761T5E");
    assert.ok(
      res1.diagnostics.some(
        (d) => d.code === "FIXED_PART_VALUE_CONFLICT" && d.severity === "warning" && d.ref === "R_TOP"
      ),
      "Expected FIXED_PART_VALUE_CONFLICT warning"
    );

    // 2. Strict mode (`blockOnFixedPartConflict: true`): blocks with error and 0 writes
    const targetCopy2 = join(tempRoot, "copy-strict");
    const fake2 = createFakeEdaBridge();
    const res2 = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: targetCopy2,
      confirm: true,
      bridge: fake2.bridge,
      spec,
      blockOnFixedPartConflict: true,
    });
    assert.equal(res2.ok, false);
    assert.equal(fake2.calls.openedPaths.length, 0);
    const blocked = res2.diagnostics.find(d => d.code === "FIXED_PART_VALUE_CONFLICT");
    assert.equal(blocked?.details?.bomActionRequired, true);
    assert.deepEqual(blocked?.details?.bomTarget, res1.items[0]?.bomTarget);
    assert.equal(fake2.calls.updatePayloads.length, 0);
    assert.ok(
      res2.diagnostics.some((d) => d.code === "FIXED_PART_VALUE_CONFLICT" && d.severity === "error")
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("U07.5 · T4 Fail-closed guards: drift, wait barriers, format validate error, disk attr loss, and graceful degradation", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "sg-u07-fail-"));
  try {
    const origCopy = join(tempRoot, "orig-case2");
    await cp(dirname(CASE2_PROJECT), origCopy, { recursive: true });
    const origManifest = join(origCopy, "active-filter-ref.eprj3");
    const { changeSet, spec } = await buildCase2RTopChangeSet(origManifest, CASE2_TRAN_SPEC);

    // A. inputDigest drift -> blocks before copy/open
    const driftedCs: ChangeSet = { ...changeSet, inputDigest: "0000deadbeef" };
    const fakeDrift = createFakeEdaBridge();
    const resDrift = await writeChangeSetToCopy(origManifest, driftedCs, {
      outProjectDir: join(tempRoot, "copy-drift"),
      confirm: true,
      bridge: fakeDrift.bridge,
      spec,
    });
    assert.equal(resDrift.ok, false);
    assert.equal(fakeDrift.calls.openedPaths.length, 0);
    assert.ok(resDrift.diagnostics.some((d) => d.code === "INPUT_DRIFT_DETECTED"));

    // B. Live Value drift in getComponent -> aborts before update, closes session with destroy
    const fakeLiveDrift = createFakeEdaBridge({ driftLiveValue: "15kΩ" });
    const resLiveDrift = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: join(tempRoot, "copy-live-drift"),
      confirm: true,
      bridge: fakeLiveDrift.bridge,
      spec,
    });
    assert.equal(resLiveDrift.ok, false);
    assert.equal(fakeLiveDrift.calls.updatePayloads.length, 0);
    assert.equal(fakeLiveDrift.calls.closedSessions[0]?.destroy, true);
    assert.ok(resLiveDrift.diagnostics.some((d) => d.code === "INPUT_DRIFT_DETECTED"));

    // C. waitForPersistReady PERSIST_TIMEOUT -> queries persistState and NEVER reports success
    const fakePersist = createFakeEdaBridge({ persistFailCode: "PERSIST_TIMEOUT" });
    const resPersist = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: join(tempRoot, "copy-persist-fail"),
      confirm: true,
      bridge: fakePersist.bridge,
      spec,
    });
    assert.equal(resPersist.ok, false);
    assert.equal(resPersist.persistReady, false);
    assert.equal(fakePersist.calls.persistStateQueries, 1);
    assert.ok(resPersist.diagnostics.some((d) => d.code === "PERSIST_WAIT_FAILED"));

    // D. waitForAllDocsConsistent unavailable (ok:false, timeout:false) -> NEVER reports success
    const fakeConsistent = createFakeEdaBridge({
      consistentResult: { ok: false, timeout: false, startTime: 0, endTime: 0 },
    });
    const resConsistent = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: join(tempRoot, "copy-consistent-fail"),
      confirm: true,
      bridge: fakeConsistent.bridge,
      spec,
      skipReconcile: true,
    });
    assert.equal(resConsistent.ok, false);
    assert.equal(resConsistent.docsConsistent, false);
    assert.ok(resConsistent.diagnostics.some((d) => d.code === "PERSIST_WAIT_FAILED"));

    // E. format validate returns error > 0 -> fails with FORMAT_VALIDATE_FAILED
    const fakeFormat = createFakeEdaBridge({
      formatValidateResult: {
        ok: false,
        summary: { error: 1, warning: 0, info: 0 },
        problems: [{ severity: "error", code: "SYNTAX_ERR", message: "Broken record", fileLine: 42 }],
      },
    });
    const resFormat = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: join(tempRoot, "copy-format-fail"),
      confirm: true,
      bridge: fakeFormat.bridge,
      spec,
    });
    assert.equal(resFormat.ok, false);
    assert.equal(resFormat.formatValidate?.ok, false);
    assert.ok(resFormat.diagnostics.some((d) => d.code === "FORMAT_VALIDATE_FAILED"));

    // F. Disk re-parse detects non-Value attribute loss (Name dropped on disk)
    const fakeAttrLoss = createFakeEdaBridge({ dropAttrKeyOnDisk: "Name" });
    const resAttrLoss = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: join(tempRoot, "copy-attr-loss"),
      confirm: true,
      bridge: fakeAttrLoss.bridge,
      spec,
    });
    assert.equal(resAttrLoss.ok, false);
    assert.equal(resAttrLoss.diskReparseVerified, false);
    assert.ok(
      resAttrLoss.diagnostics.some(
        (d) => d.code === "WRITEBACK_VERIFY_FAILED" && d.message.includes('"Name"')
      ),
      `Expected WRITEBACK_VERIFY_FAILED mentioning "Name", got: ${JSON.stringify(resAttrLoss.diagnostics)}`
    );

    // G. Graceful degradation when desktop EDA client unavailable -> degraded:true, 0 disk writes
    const fakeOffline = createFakeEdaBridge({
      doctor: { available: false, warnings: ["not installed"], error: "No lceda-pro executable found." },
    });
    const offlineTarget = join(tempRoot, "copy-offline");
    const resOffline = await writeChangeSetToCopy(origManifest, changeSet, {
      outProjectDir: offlineTarget,
      confirm: true,
      bridge: fakeOffline.bridge,
      spec,
    });
    assert.equal(resOffline.ok, false);
    assert.equal(resOffline.degraded, true);
    assert.ok(resOffline.diagnostics.some((d) => d.code === "EDA_CLIENT_UNAVAILABLE"));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("U07.6 · fixProject orchestration: flag guards, preview, graceful degradation, and confirmed Before/After same-seed verification", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "sg-u07-fix-"));
  try {
    // 1. Flag pairing guards (exit 2, 0 solver calls)
    const noConfirm = await fixProject(CASE2_PROJECT, {
      specPath: CASE2_TRAN_SPEC,
      outProjectDir: join(tempRoot, "missing-confirm"),
    });
    assert.equal(noConfirm.exitCode, 2);
    assert.equal(noConfirm.solverCalls, 0);

    const noOutProject = await fixProject(CASE2_PROJECT, {
      specPath: CASE2_TRAN_SPEC,
      confirm: true,
    });
    assert.equal(noOutProject.exitCode, 2);
    assert.equal(noOutProject.solverCalls, 0);

    // 2. Confirmed apply + independent Before/After same-spec same-seed re-verification on Case 2 TL431
    const copyOut = join(tempRoot, "case2-fixed-copy");
    const fake = createFakeEdaBridge();
    const res = await fixProject(CASE2_PROJECT, {
      specPath: CASE2_TRAN_SPEC,
      outProjectDir: copyOut,
      confirm: true,
      mcSamples: 10,
      concurrency: 2,
      bridge: fake.bridge,
    });

    assert.equal(res.mode, "applied");
    assert.equal(res.degraded, false);
    assert.equal(res.exitCode, 0, `Expected pass exit 0, diagnostics: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.ok, true);
    assert.equal(res.before?.status, "fail");
    assert.equal(res.after?.status, "pass");
    assert.equal(res.writeback?.ok, true);
    assert.equal(res.writeback?.originalUnchanged, true);
    assert.equal(res.comparison?.sameSpecDigest, true);
    assert.equal(res.comparison?.sameMonteCarloSeed, true);
    assert.equal(res.comparison?.allPassedAfter, true);
    assert.equal(res.comparison?.improved, true);
    assert.equal(res.comparison?.afterCornersPassed, res.comparison?.afterCornersPlanned);
    assert.equal(res.comparison?.afterMcPassed, 10);

    // 3. Graceful degradation in fixProject when client is unavailable (still exports feasible ChangeSet)
    const fakeOffline = createFakeEdaBridge({
      doctor: { available: false, warnings: [], error: "No desktop client" },
    });
    const degRes = await fixProject(CASE2_PROJECT, {
      specPath: CASE2_TRAN_SPEC,
      outProjectDir: join(tempRoot, "case2-degraded"),
      confirm: true,
      mcSamples: 5,
      concurrency: 2,
      bridge: fakeOffline.bridge,
    });
    assert.equal(degRes.degraded, true);
    assert.equal(degRes.mode, "preview");
    assert.equal(degRes.exitCode, 3);
    assert.equal(degRes.fixProposal?.feasible, true);
    assert.ok(degRes.diagnostics.some((d) => d.code === "EDA_CLIENT_UNAVAILABLE"));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
