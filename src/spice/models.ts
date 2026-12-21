import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isMlccDielectric,
  type ComponentIR,
  type ComponentKind,
  type ComponentPinIR,
  type MissingModelPinInfo,
  type MissingModelTemplate,
  type MlccDielectric,
  type ProvenanceSource,
  type SimSpec,
  type ValueProvenance,
} from "../core/index.js";

export type SpiceDevicePrefix = "R" | "C" | "L" | "D" | "Q" | "V" | "I" | "X";

export type SpicePinRole = "passive" | "signal" | "power" | "ground";

export interface SpicePinDescriptor {
  readonly spiceIndex: number;
  readonly expectedPinNumber?: string;
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly role: SpicePinRole;
  readonly optional?: boolean;
}

export interface SpiceModelDescriptor {
  readonly id: string;
  readonly spicePrefix: SpiceDevicePrefix;
  readonly spiceModelName?: string;
  readonly kind: ComponentKind;
  readonly aliases: readonly string[];
  readonly pins: readonly SpicePinDescriptor[];
  readonly allowUnorderedPassive?: boolean;
  readonly requirePowerPins?: boolean;
  readonly fixedPackagePinNumbers?: boolean;
  readonly assetFile?: string;
  readonly spiceDefinition?: string;
}

export interface PinOrderMismatchIssue {
  readonly reason: string;
  readonly pinNumber?: string;
  readonly pinName?: string;
  readonly expectedPin?: string;
  readonly expectedCount?: number;
  readonly actualCount?: number;
}

export interface ResolvedPinOrderResult {
  readonly ok: boolean;
  readonly orderedPins: readonly ComponentPinIR[];
  readonly issues: readonly PinOrderMismatchIssue[];
}

export interface NonSimulatableCheck {
  readonly excluded: boolean;
  readonly reason?: string;
}

export interface SubcktHeaderInfo {
  readonly name: string;
  readonly ports: readonly string[];
}

export interface MlccTempCurvePoint {
  readonly tempC: number;
  readonly factor: number;
}

/**
 * Default thick-film SMD resistor temperature coefficient (ppm/°C).
 * Matches common 0603/0805 ±1% thick-film parts (e.g. UNI-ROYAL ±100 ppm/°C).
 */
export const DEFAULT_RESISTOR_TC1_PPM = 100;

/**
 * Reference temperature (°C) for MLCC capacitance derating curves and default resistor tnom.
 */
export const DEFAULT_NOMINAL_TEMP_C = 25;

/**
 * Piecewise-linear MLCC capacitance derating curves relative to 25°C (factor = C(T) / C(25°C)).
 *
 * Breakpoints follow standard EIA Class I / Class II / Class III ceramic behavior:
 * - C0G / NP0 (EIA Class I, ±30 ppm/°C): virtually flat (~1.000 across -55°C to +125°C).
 * - X7R (EIA ±15% over -55°C..+125°C): -55°C -> 0.88, -20°C -> 0.95, 0°C -> 0.98,
 *   25°C -> 1.00, 55°C -> 0.97, 85°C -> 0.92, 105°C -> 0.89, 125°C -> 0.85.
 * - X5R (EIA ±15% over -55°C..+85°C, steeper drop above 60°C): -55°C -> 0.86, -20°C -> 0.93,
 *   0°C -> 0.97, 25°C -> 1.00, 60°C -> 0.95, 85°C -> 0.85, 105°C -> 0.72, 125°C -> 0.60.
 * - Y5V (EIA +22%/-82% over -30°C..+85°C, strong derating): -55°C -> 0.18, -30°C -> 0.25,
 *   -20°C -> 0.45, 0°C -> 0.80, 25°C -> 1.00, 45°C -> 0.85, 65°C -> 0.60, 85°C -> 0.35,
 *   105°C -> 0.22, 125°C -> 0.18.
 */
export const MLCC_TEMP_CURVES: Readonly<Record<MlccDielectric, readonly MlccTempCurvePoint[]>> = {
  C0G: [
    { tempC: -55, factor: 0.9976 },
    { tempC: -20, factor: 0.99865 },
    { tempC: 25, factor: 1.0 },
    { tempC: 85, factor: 1.0018 },
    { tempC: 125, factor: 1.003 },
  ],
  NP0: [
    { tempC: -55, factor: 0.9976 },
    { tempC: -20, factor: 0.99865 },
    { tempC: 25, factor: 1.0 },
    { tempC: 85, factor: 1.0018 },
    { tempC: 125, factor: 1.003 },
  ],
  X7R: [
    { tempC: -55, factor: 0.88 },
    { tempC: -20, factor: 0.95 },
    { tempC: 0, factor: 0.98 },
    { tempC: 25, factor: 1.0 },
    { tempC: 55, factor: 0.97 },
    { tempC: 85, factor: 0.92 },
    { tempC: 105, factor: 0.89 },
    { tempC: 125, factor: 0.85 },
  ],
  X5R: [
    { tempC: -55, factor: 0.86 },
    { tempC: -20, factor: 0.93 },
    { tempC: 0, factor: 0.97 },
    { tempC: 25, factor: 1.0 },
    { tempC: 60, factor: 0.95 },
    { tempC: 85, factor: 0.85 },
    { tempC: 105, factor: 0.72 },
    { tempC: 125, factor: 0.6 },
  ],
  Y5V: [
    { tempC: -55, factor: 0.18 },
    { tempC: -30, factor: 0.25 },
    { tempC: -20, factor: 0.45 },
    { tempC: 0, factor: 0.8 },
    { tempC: 25, factor: 1.0 },
    { tempC: 45, factor: 0.85 },
    { tempC: 65, factor: 0.6 },
    { tempC: 85, factor: 0.35 },
    { tempC: 105, factor: 0.22 },
    { tempC: 125, factor: 0.18 },
  ],
};

/**
 * Evaluates the piecewise-linear MLCC capacitance temperature derating factor
 * C(tempC) / C(25°C) for the given EIA dielectric class.
 */
export function evaluateMlccTempFactor(dielectric: MlccDielectric, tempC: number): number {
  const curve = MLCC_TEMP_CURVES[dielectric];
  const first = curve[0];
  const last = curve[curve.length - 1];
  if (!first || !last) {
    return 1.0;
  }
  if (!Number.isFinite(tempC)) {
    return 1.0;
  }
  if (tempC <= first.tempC) {
    return first.factor;
  }
  if (tempC >= last.tempC) {
    return last.factor;
  }

  for (let i = 0; i < curve.length - 1; i++) {
    const p0 = curve[i];
    const p1 = curve[i + 1];
    if (!p0 || !p1) {
      continue;
    }
    if (tempC >= p0.tempC && tempC <= p1.tempC) {
      const span = p1.tempC - p0.tempC;
      if (span <= 0) {
        return p0.factor;
      }
      const ratio = (tempC - p0.tempC) / span;
      return p0.factor + ratio * (p1.factor - p0.factor);
    }
  }

  return 1.0;
}

const MODEL_ASSET_RELATIVE_CANDIDATES = [
  "./assets/models/",
  "../assets/models/",
  "../../assets/models/",
] as const;

let cachedModelAssetsDir: string | undefined;
const modelAssetCache = new Map<string, string>();

/**
 * Resolves the built-in SPICE model assets directory relative to `import.meta.url`.
 * Works identically in dev (`src/spice/models.ts` via `tsx`), built `dist/` (`dist/assets/models/`),
 * and installed npm packages (`assets/models/`).
 */
export function resolveModelAssetsDir(): string {
  if (cachedModelAssetsDir !== undefined) {
    return cachedModelAssetsDir;
  }

  const checked: string[] = [];
  for (const rel of MODEL_ASSET_RELATIVE_CANDIDATES) {
    const dirPath = fileURLToPath(new URL(rel, import.meta.url));
    checked.push(dirPath);
    if (existsSync(join(dirPath, "manifest.json")) || existsSync(join(dirPath, "sg-ne555.subckt"))) {
      cachedModelAssetsDir = dirPath;
      return dirPath;
    }
  }

  throw new Error(
    `Unable to locate SpiceGuard model assets directory via import.meta.url (${import.meta.url}). Checked: ${checked.join(", ")}`
  );
}

/**
 * Loads a built-in `.subckt` or `.model` text asset from `assets/models/` with LF normalization.
 */
export function loadModelAsset(filename: string): string {
  const cached = modelAssetCache.get(filename);
  if (cached !== undefined) {
    return cached;
  }

  const fullPath = join(resolveModelAssetsDir(), filename);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing SpiceGuard SPICE model asset: ${fullPath}`);
  }

  const text = readFileSync(fullPath, "utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();

  if (!text) {
    throw new Error(`SpiceGuard SPICE model asset is empty: ${fullPath}`);
  }

  modelAssetCache.set(filename, text);
  return text;
}

const BUILTIN_D_GENERIC_MODEL = loadModelAsset("sg-d-generic.model");
const BUILTIN_LED_GENERIC_MODEL = loadModelAsset("sg-led-generic.model");
const BUILTIN_NPN_GENERIC_MODEL = loadModelAsset("sg-npn-generic.model");
const BUILTIN_PNP_GENERIC_MODEL = loadModelAsset("sg-pnp-generic.model");
const BUILTIN_OPAMP_5PIN_SUBCKT = loadModelAsset("sg-opamp-5pin.subckt");
const BUILTIN_OPAMP_DUAL_8PIN_SUBCKT = loadModelAsset("sg-opamp-dual-8pin.subckt");
const BUILTIN_TL431_SUBCKT = loadModelAsset("sg-tl431.subckt");
const BUILTIN_NE555_SUBCKT = loadModelAsset("sg-ne555.subckt");
const BUILTIN_NMOS_GENERIC_SUBCKT = loadModelAsset("sg-nmos-generic.subckt");
const BUILTIN_PMOS_GENERIC_SUBCKT = loadModelAsset("sg-pmos-generic.subckt");
const BUILTIN_ZENER_5V1_SUBCKT = loadModelAsset("sg-zener-5v1.subckt");
const BUILTIN_LDO_3V3_SUBCKT = loadModelAsset("sg-ldo-3v3.subckt");

export const BUILTIN_SPICE_MODELS: readonly SpiceModelDescriptor[] = [
  {
    id: "R",
    spicePrefix: "R",
    kind: "resistor",
    aliases: ["R", "RES", "RESISTOR"],
    allowUnorderedPassive: true,
    pins: [
      { spiceIndex: 1, canonicalName: "1", aliases: ["1", "P1", "A", "+"], role: "passive" },
      { spiceIndex: 2, canonicalName: "2", aliases: ["2", "P2", "B", "-"], role: "passive" },
    ],
  },
  {
    id: "C",
    spicePrefix: "C",
    kind: "capacitor",
    aliases: ["C", "CAP", "CAPACITOR"],
    allowUnorderedPassive: true,
    pins: [
      { spiceIndex: 1, canonicalName: "1", aliases: ["1", "P1", "+", "POS"], role: "passive" },
      { spiceIndex: 2, canonicalName: "2", aliases: ["2", "P2", "-", "NEG"], role: "passive" },
    ],
  },
  {
    id: "L",
    spicePrefix: "L",
    kind: "inductor",
    aliases: ["L", "IND", "INDUCTOR"],
    allowUnorderedPassive: true,
    pins: [
      { spiceIndex: 1, canonicalName: "1", aliases: ["1", "P1", "+"], role: "passive" },
      { spiceIndex: 2, canonicalName: "2", aliases: ["2", "P2", "-"], role: "passive" },
    ],
  },
  {
    id: "V",
    spicePrefix: "V",
    kind: "source",
    aliases: ["V", "VSRC", "VSOURCE", "VOLTAGE_SOURCE"],
    pins: [
      { spiceIndex: 1, canonicalName: "+", aliases: ["+", "POS", "P", "1"], role: "signal" },
      { spiceIndex: 2, canonicalName: "-", aliases: ["-", "NEG", "N", "2"], role: "signal" },
    ],
  },
  {
    id: "I",
    spicePrefix: "I",
    kind: "source",
    aliases: ["I", "ISRC", "ISOURCE", "CURRENT_SOURCE"],
    pins: [
      { spiceIndex: 1, canonicalName: "+", aliases: ["+", "POS", "P", "1"], role: "signal" },
      { spiceIndex: 2, canonicalName: "-", aliases: ["-", "NEG", "N", "2"], role: "signal" },
    ],
  },
  {
    id: "SW",
    spicePrefix: "R",
    kind: "switch",
    aliases: ["SW", "SWITCH", "SPST", "KEY", "BUTTON"],
    allowUnorderedPassive: true,
    pins: [
      { spiceIndex: 1, canonicalName: "1", aliases: ["1", "P1", "A", "COM"], role: "passive" },
      { spiceIndex: 2, canonicalName: "2", aliases: ["2", "P2", "B", "NO"], role: "passive" },
    ],
  },
  {
    id: "D",
    spicePrefix: "D",
    spiceModelName: "SG_D_GENERIC",
    kind: "diode",
    aliases: [
      "D",
      "DIODE",
      "1N4148",
      "1N4148W",
      "1N4001",
      "1N4004",
      "1N4007",
      "1N5819",
      "SS14",
      "SS34",
      "BAT54",
      "BAV99",
    ],
    pins: [
      { spiceIndex: 1, canonicalName: "A", aliases: ["A", "ANODE", "+", "POS", "P"], role: "signal" },
      { spiceIndex: 2, canonicalName: "K", aliases: ["K", "C", "CATHODE", "-", "NEG", "N"], role: "signal" },
    ],
    assetFile: "sg-d-generic.model",
    spiceDefinition: BUILTIN_D_GENERIC_MODEL,
  },
  {
    id: "ZENER",
    spicePrefix: "X",
    spiceModelName: "SG_ZENER_5V1",
    kind: "diode",
    aliases: [
      "ZENER",
      "ZENER_5V1",
      "ZENER5V1",
      "BZT52C5V1",
      "BZT52B5V1",
      "1N4733",
      "1N4733A",
      "MMSZ5231",
      "MMBZ5231",
      "BZX84C5V1",
      "BZX55C5V1",
      "DZ5V1",
    ],
    pins: [
      { spiceIndex: 1, canonicalName: "A", aliases: ["A", "ANODE", "+", "POS", "P"], role: "signal" },
      { spiceIndex: 2, canonicalName: "K", aliases: ["K", "C", "CATHODE", "-", "NEG", "N"], role: "signal" },
    ],
    assetFile: "sg-zener-5v1.subckt",
    spiceDefinition: BUILTIN_ZENER_5V1_SUBCKT,
  },
  {
    id: "LED",
    spicePrefix: "D",
    spiceModelName: "SG_LED_GENERIC",
    kind: "led",
    aliases: ["LED", "LED_RED", "LED_GREEN", "LED_BLUE", "LED_WHITE", "LED_YELLOW"],
    pins: [
      { spiceIndex: 1, canonicalName: "A", aliases: ["A", "ANODE", "+", "POS", "P"], role: "signal" },
      { spiceIndex: 2, canonicalName: "K", aliases: ["K", "C", "CATHODE", "-", "NEG", "N"], role: "signal" },
    ],
    assetFile: "sg-led-generic.model",
    spiceDefinition: BUILTIN_LED_GENERIC_MODEL,
  },
  {
    id: "NPN",
    spicePrefix: "Q",
    spiceModelName: "SG_NPN_GENERIC",
    kind: "transistor",
    aliases: [
      "NPN",
      "2N2222",
      "2N2222A",
      "2N3904",
      "MMBT3904",
      "S8050",
      "SS8050",
      "BC547",
      "BC548",
      "BC847",
      "C1815",
      "2SC1815",
    ],
    pins: [
      { spiceIndex: 1, canonicalName: "C", aliases: ["C", "COL", "COLLECTOR"], role: "signal" },
      { spiceIndex: 2, canonicalName: "B", aliases: ["B", "BASE"], role: "signal" },
      { spiceIndex: 3, canonicalName: "E", aliases: ["E", "EMI", "EMITTER"], role: "signal" },
    ],
    assetFile: "sg-npn-generic.model",
    spiceDefinition: BUILTIN_NPN_GENERIC_MODEL,
  },
  {
    id: "PNP",
    spicePrefix: "Q",
    spiceModelName: "SG_PNP_GENERIC",
    kind: "transistor",
    aliases: [
      "PNP",
      "2N2907",
      "2N2907A",
      "2N3906",
      "MMBT3906",
      "S8550",
      "SS8550",
      "BC557",
      "BC558",
      "BC857",
      "A1015",
      "2SA1015",
    ],
    pins: [
      { spiceIndex: 1, canonicalName: "C", aliases: ["C", "COL", "COLLECTOR"], role: "signal" },
      { spiceIndex: 2, canonicalName: "B", aliases: ["B", "BASE"], role: "signal" },
      { spiceIndex: 3, canonicalName: "E", aliases: ["E", "EMI", "EMITTER"], role: "signal" },
    ],
    assetFile: "sg-pnp-generic.model",
    spiceDefinition: BUILTIN_PNP_GENERIC_MODEL,
  },
  {
    id: "NMOS",
    spicePrefix: "X",
    spiceModelName: "SG_NMOS_GENERIC",
    kind: "transistor",
    aliases: [
      "NMOS",
      "N_MOS",
      "NFET",
      "NMOSFET",
      "2N7002",
      "2N7000",
      "AO3400",
      "SI2302",
      "BSS138",
      "CJ2302",
      "IRLZ44",
      "IRF540",
    ],
    pins: [
      { spiceIndex: 1, canonicalName: "D", aliases: ["D", "DRN", "DRAIN"], role: "signal" },
      { spiceIndex: 2, canonicalName: "G", aliases: ["G", "GATE"], role: "signal" },
      { spiceIndex: 3, canonicalName: "S", aliases: ["S", "SRC", "SOURCE"], role: "signal" },
    ],
    assetFile: "sg-nmos-generic.subckt",
    spiceDefinition: BUILTIN_NMOS_GENERIC_SUBCKT,
  },
  {
    id: "PMOS",
    spicePrefix: "X",
    spiceModelName: "SG_PMOS_GENERIC",
    kind: "transistor",
    aliases: [
      "PMOS",
      "P_MOS",
      "PFET",
      "PMOSFET",
      "AO3401",
      "SI2301",
      "BSS84",
      "CJ2301",
      "IRF9540",
    ],
    pins: [
      { spiceIndex: 1, canonicalName: "D", aliases: ["D", "DRN", "DRAIN"], role: "signal" },
      { spiceIndex: 2, canonicalName: "G", aliases: ["G", "GATE"], role: "signal" },
      { spiceIndex: 3, canonicalName: "S", aliases: ["S", "SRC", "SOURCE"], role: "signal" },
    ],
    assetFile: "sg-pmos-generic.subckt",
    spiceDefinition: BUILTIN_PMOS_GENERIC_SUBCKT,
  },
  {
    id: "NE555",
    spicePrefix: "X",
    spiceModelName: "SG_NE555",
    kind: "ic",
    aliases: ["NE555", "NE555DR", "NE555P", "LM555", "NA555", "SA555", "SE555", "TLC555", "ICM7555", "LMC555"],
    requirePowerPins: true,
    fixedPackagePinNumbers: true,
    pins: [
      { spiceIndex: 1, expectedPinNumber: "1", canonicalName: "GND", aliases: ["GND", "VSS", "V-", "GROUND"], role: "ground" },
      { spiceIndex: 2, expectedPinNumber: "2", canonicalName: "TRIG", aliases: ["TRIG", "TRG", "TRIGGER", "~TRIG", "/TRIG"], role: "signal" },
      { spiceIndex: 3, expectedPinNumber: "3", canonicalName: "OUT", aliases: ["OUT", "Q", "OUTPUT"], role: "signal" },
      { spiceIndex: 4, expectedPinNumber: "4", canonicalName: "RESET", aliases: ["RESET", "RST", "~RESET", "/RESET", "~RST", "/RST", "MR"], role: "signal" },
      { spiceIndex: 5, expectedPinNumber: "5", canonicalName: "CONT", aliases: ["CONT", "CV", "CTRL", "CONTROL", "VCONT", "CVOLT"], role: "signal", optional: true },
      { spiceIndex: 6, expectedPinNumber: "6", canonicalName: "THRES", aliases: ["THRES", "THR", "THRESH", "THRESHOLD"], role: "signal" },
      { spiceIndex: 7, expectedPinNumber: "7", canonicalName: "DISCH", aliases: ["DISCH", "DIS", "DISCHARGE", "DISC"], role: "signal", optional: true },
      { spiceIndex: 8, expectedPinNumber: "8", canonicalName: "VCC", aliases: ["VCC", "VDD", "V+", "VS", "VCC+"], role: "power" },
    ],
    assetFile: "sg-ne555.subckt",
    spiceDefinition: BUILTIN_NE555_SUBCKT,
  },
  {
    id: "OPAMP_5PIN",
    spicePrefix: "X",
    spiceModelName: "SG_OPAMP_5PIN",
    kind: "ic",
    aliases: ["OPAMP", "LM358", "LM358DR", "LM358P", "TL072", "TL071", "LM324", "LM741", "NE5532", "MCP6001", "MCP6002", "OPA2134"],
    requirePowerPins: true,
    pins: [
      { spiceIndex: 1, canonicalName: "IN+", aliases: ["IN+", "+", "NONINV", "NON-INV", "INP", "IN_P", "VIN+", "IN1+", "INA+"], role: "signal" },
      { spiceIndex: 2, canonicalName: "IN-", aliases: ["IN-", "-", "INV", "INN", "IN_N", "VIN-", "IN1-", "INA-"], role: "signal" },
      { spiceIndex: 3, canonicalName: "VCC", aliases: ["VCC", "VDD", "V+", "VS+", "VCC+", "VP", "POS_SUPPLY"], role: "power" },
      { spiceIndex: 4, canonicalName: "VEE", aliases: ["VEE", "VSS", "V-", "VS-", "VCC-", "VN", "GND", "NEG_SUPPLY"], role: "ground" },
      { spiceIndex: 5, canonicalName: "OUT", aliases: ["OUT", "VOUT", "OUTPUT", "OUT1", "OUTA"], role: "signal" },
    ],
    assetFile: "sg-opamp-5pin.subckt",
    spiceDefinition: BUILTIN_OPAMP_5PIN_SUBCKT,
  },
  {
    id: "OPAMP_DUAL_8PIN",
    spicePrefix: "X",
    spiceModelName: "SG_OPAMP_DUAL_8PIN",
    kind: "ic",
    aliases: ["LM358", "LM358DR", "LM358P", "TL072", "NE5532", "MCP6002", "OPA2134"],
    requirePowerPins: true,
    fixedPackagePinNumbers: true,
    pins: [
      { spiceIndex: 1, expectedPinNumber: "1", canonicalName: "OUTA", aliases: ["OUTA", "OUT1", "1OUT", "OUT_A"], role: "signal" },
      { spiceIndex: 2, expectedPinNumber: "2", canonicalName: "INA-", aliases: ["INA-", "IN1-", "1IN-", "INNA", "IN1_N"], role: "signal" },
      { spiceIndex: 3, expectedPinNumber: "3", canonicalName: "INA+", aliases: ["INA+", "IN1+", "1IN+", "INPA", "IN1_P"], role: "signal" },
      { spiceIndex: 4, expectedPinNumber: "4", canonicalName: "VEE", aliases: ["VEE", "VSS", "GND", "V-", "VS-", "VCC-"], role: "ground" },
      { spiceIndex: 5, expectedPinNumber: "5", canonicalName: "INB+", aliases: ["INB+", "IN2+", "2IN+", "INPB", "IN2_P"], role: "signal" },
      { spiceIndex: 6, expectedPinNumber: "6", canonicalName: "INB-", aliases: ["INB-", "IN2-", "2IN-", "INNB", "IN2_N"], role: "signal" },
      { spiceIndex: 7, expectedPinNumber: "7", canonicalName: "OUTB", aliases: ["OUTB", "OUT2", "2OUT", "OUT_B"], role: "signal" },
      { spiceIndex: 8, expectedPinNumber: "8", canonicalName: "VCC", aliases: ["VCC", "VDD", "V+", "VS+", "VCC+"], role: "power" },
    ],
    assetFile: "sg-opamp-dual-8pin.subckt",
    spiceDefinition: BUILTIN_OPAMP_DUAL_8PIN_SUBCKT,
  },
  {
    id: "TL431",
    spicePrefix: "X",
    spiceModelName: "SG_TL431",
    kind: "ic",
    aliases: ["TL431", "TL431A", "TL431B", "TL431I", "AZ431", "LM431", "KA431"],
    pins: [
      { spiceIndex: 1, canonicalName: "REF", aliases: ["REF", "R", "VREF", "ADJ"], role: "signal" },
      { spiceIndex: 2, canonicalName: "A", aliases: ["A", "ANOD", "ANODE", "GND", "-"], role: "ground" },
      { spiceIndex: 3, canonicalName: "K", aliases: ["K", "C", "CATH", "CATHODE", "+"], role: "signal" },
    ],
    assetFile: "sg-tl431.subckt",
    spiceDefinition: BUILTIN_TL431_SUBCKT,
  },
  {
    id: "LDO_3PIN",
    spicePrefix: "X",
    spiceModelName: "SG_LDO_3V3",
    kind: "ic",
    aliases: [
      "LDO_3PIN",
      "LDO_3V3",
      "LDO3V3",
      "AMS1117-3.3",
      "AMS1117_3.3",
      "AMS1117-3V3",
      "AMS1117_3V3",
      "AMS1117",
      "LM1117-3.3",
      "LM1117_3.3",
      "LM1117-3V3",
      "XC6206P332",
      "ME6211C33",
      "HT7333",
      "AP2112K-3.3",
      "LD1117S33",
    ],
    requirePowerPins: true,
    pins: [
      { spiceIndex: 1, canonicalName: "IN", aliases: ["IN", "VIN", "VI", "VCC", "VDD", "INPUT", "PWR_IN"], role: "power" },
      { spiceIndex: 2, canonicalName: "GND", aliases: ["GND", "ADJ", "ADJ/GND", "GND/ADJ", "VSS", "COM", "GROUND"], role: "ground" },
      { spiceIndex: 3, canonicalName: "OUT", aliases: ["OUT", "VOUT", "VO", "OUTPUT", "3V3", "VDD_3V3"], role: "signal" },
    ],
    assetFile: "sg-ldo-3v3.subckt",
    spiceDefinition: BUILTIN_LDO_3V3_SUBCKT,
  },
];

const MODEL_BY_ID: ReadonlyMap<string, SpiceModelDescriptor> = new Map(
  BUILTIN_SPICE_MODELS.map((model) => [model.id.toUpperCase(), model])
);

const MECHANICAL_REF_REGEX = /^(FID|MH|TP|LOGO|MECH|HOLE|MP)\d*$/i;
const MECHANICAL_NAME_REGEX =
  /\b(fiducial|mounting[\s_-]*hole|test[\s_-]*point|standoff|heatsink|mechanical|silkscreen|frame|logo)\b/i;

/**
 * Identifies non-simulatable net symbols, external connectors, and explicitly marked mechanical parts.
 * Unknown ICs are NEVER excluded here so they always trigger `UNMODELED_COMPONENT`.
 */
export function isNonSimulatableComponent(component: ComponentIR): NonSimulatableCheck {
  if (component.kind === "power" || component.kind === "ground") {
    return { excluded: true, reason: `Net flag / ${component.kind} symbol` };
  }
  if (component.kind === "connector") {
    return { excluded: true, reason: "External connector interface (unsubstituted)" };
  }

  const attrs = component.attributes;
  for (const [key, val] of Object.entries(attrs)) {
    const k = key.trim().toLowerCase();
    const v = val.trim().toLowerCase();
    if (
      (k === "exclude from simulation" || k === "exclude_from_simulation") &&
      (v === "yes" || v === "true" || v === "1")
    ) {
      if (component.kind !== "ic") {
        return { excluded: true, reason: "Marked Exclude from Simulation" };
      }
    }
    if (k === "simulate" && (v === "no" || v === "false" || v === "0")) {
      if (component.kind !== "ic") {
        return { excluded: true, reason: "Marked Simulate=no" };
      }
    }
    if (k === "component kind" && (v === "mechanical" || v === "graphic" || v === "fiducial")) {
      if (component.kind !== "ic") {
        return { excluded: true, reason: `Component Kind=${val}` };
      }
    }
  }

  if (component.kind === "unknown") {
    const refTrim = component.ref.trim();
    const descriptorText = `${component.deviceName ?? ""} ${component.name} ${component.valueRaw}`;
    if (MECHANICAL_REF_REGEX.test(refTrim) || MECHANICAL_NAME_REGEX.test(descriptorText)) {
      return { excluded: true, reason: "Passive mechanical / fiducial / mounting element" };
    }
  }

  return { excluded: false };
}

function normalizeModelToken(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[-_](SOIC|SOP|DIP|TSSOP|MSOP|SOT|TO|DFN|QFN|SMD)\d*$/i, "");
}

function getCandidateModelTokens(component: ComponentIR): string[] {
  const candidates = [
    component.modelName,
    component.deviceName,
    component.name,
    component.valueRaw,
    component.attributes["SPICE Model"],
    component.attributes["Model"],
    component.attributes["Device"],
    component.attributes["Manufacturer Part"],
  ];
  const tokens: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeModelToken(candidate);
    if (normalized && !tokens.includes(normalized)) {
      tokens.push(normalized);
    }
  }
  return tokens;
}

/**
 * Looks up a built-in SPICE model descriptor by catalog ID or SPICE model/subckt name.
 */
export function getBuiltInModelByName(name: string): SpiceModelDescriptor | undefined {
  const normalized = normalizeModelToken(name);
  if (!normalized) {
    return undefined;
  }
  const direct = MODEL_BY_ID.get(normalized);
  if (direct) {
    return direct;
  }
  for (const model of BUILTIN_SPICE_MODELS) {
    if (model.spiceModelName && normalizeModelToken(model.spiceModelName) === normalized) {
      return model;
    }
    if (model.aliases.some((alias) => normalizeModelToken(alias) === normalized)) {
      return model;
    }
  }
  return undefined;
}

const NON_3V3_AMS1117_REGEX = /^AMS1117[-_]?(?:1\.2|1\.5|1\.8|2\.5|2\.85|5\.0|5V|1V2|1V5|1V8|2V5|ADJ)/i;

function tokenMatchesAlias(token: string, alias: string): boolean {
  if (alias === "AMS1117" && NON_3V3_AMS1117_REGEX.test(token)) {
    return false;
  }
  return token === alias || token.startsWith(alias);
}

function matchZenerTokens(component: ComponentIR, tokens: readonly string[]): SpiceModelDescriptor | undefined {
  const zener = MODEL_BY_ID.get("ZENER");
  if (!zener) return undefined;
  for (const token of tokens) {
    if (zener.aliases.some((alias) => tokenMatchesAlias(token, alias)) || token.includes("ZENER")) {
      return zener;
    }
  }
  if (/^ZD\d*/i.test(component.ref.trim())) {
    if (tokens.some((t) => t === "5V1" || t === "5.1V" || t.includes("5V1") || t.includes("5.1V"))) {
      return zener;
    }
  }
  return undefined;
}

function matchTransistorTokens(tokens: readonly string[]): SpiceModelDescriptor | undefined {
  const nmos = MODEL_BY_ID.get("NMOS");
  const pmos = MODEL_BY_ID.get("PMOS");
  const npn = MODEL_BY_ID.get("NPN");
  const pnp = MODEL_BY_ID.get("PNP");
  for (const token of tokens) {
    if (nmos?.aliases.some((alias) => tokenMatchesAlias(token, alias))) {
      return nmos;
    }
    if (pmos?.aliases.some((alias) => tokenMatchesAlias(token, alias))) {
      return pmos;
    }
    if (npn?.aliases.some((alias) => tokenMatchesAlias(token, alias))) {
      return npn;
    }
    if (pnp?.aliases.some((alias) => tokenMatchesAlias(token, alias))) {
      return pnp;
    }
    if (token.includes("NMOS") || token.includes("N-CH") || token.includes("NCH")) return nmos;
    if (token.includes("PMOS") || token.includes("P-CH") || token.includes("PCH")) return pmos;
    if (token.includes("NPN")) return npn;
    if (token.includes("PNP")) return pnp;
  }
  return undefined;
}

/**
 * Resolves the built-in SPICE model descriptor for a ComponentIR, if supported.
 * Returns undefined for unmodeled ICs or unknown active devices (never silently skipped).
 */
export function resolveBuiltInModel(component: ComponentIR): SpiceModelDescriptor | undefined {
  switch (component.kind) {
    case "resistor":
      return MODEL_BY_ID.get("R");
    case "capacitor":
      return MODEL_BY_ID.get("C");
    case "inductor":
      return MODEL_BY_ID.get("L");
    case "diode": {
      const tokens = getCandidateModelTokens(component);
      const zener = matchZenerTokens(component, tokens);
      if (zener) return zener;
      return MODEL_BY_ID.get("D");
    }
    case "led":
      return MODEL_BY_ID.get("LED");
    case "switch":
      return MODEL_BY_ID.get("SW");
    case "source": {
      const refUpper = component.ref.trim().toUpperCase();
      if (refUpper.startsWith("I") || component.parsedValue?.unit === "A") {
        return MODEL_BY_ID.get("I");
      }
      return MODEL_BY_ID.get("V");
    }
    case "transistor": {
      const tokens = getCandidateModelTokens(component);
      return matchTransistorTokens(tokens);
    }
    case "ic":
    case "unknown": {
      const tokens = getCandidateModelTokens(component);
      if (component.kind === "unknown") {
        const zener = matchZenerTokens(component, tokens);
        if (zener) return zener;
      }
      const dualOpamp = MODEL_BY_ID.get("OPAMP_DUAL_8PIN");
      const singleOpamp = MODEL_BY_ID.get("OPAMP_5PIN");
      for (const model of BUILTIN_SPICE_MODELS) {
        if (model.kind !== "ic") continue;
        if (model.id === "OPAMP_DUAL_8PIN" || model.id === "OPAMP_5PIN") continue;
        for (const token of tokens) {
          if (model.aliases.some((alias) => tokenMatchesAlias(token, alias))) {
            return model;
          }
        }
      }
      // Op-amp matching: choose 8-pin dual descriptor when symbol has 8 pins, else 5-pin single descriptor.
      const opampAliases = singleOpamp?.aliases ?? [];
      for (const token of tokens) {
        if (opampAliases.some((alias) => tokenMatchesAlias(token, alias))) {
          if (component.pins.length === 8 && dualOpamp) {
            return dualOpamp;
          }
          return singleOpamp;
        }
      }
      if (component.kind === "unknown") {
        const trans = matchTransistorTokens(tokens);
        if (trans) return trans;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function normalizePinToken(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

function isGenericPinName(pin: ComponentPinIR): boolean {
  const cleanName = normalizePinToken(pin.pinName);
  const cleanNum = normalizePinToken(pin.pinNumber);
  if (!cleanName || cleanName === cleanNum) {
    return true;
  }
  return /^(P|PIN)\d+$/i.test(cleanName) || /^\d+$/.test(cleanName);
}

function pinMatchesDescriptor(pinName: string, desc: SpicePinDescriptor): boolean {
  const norm = normalizePinToken(pinName);
  if (!norm) return false;
  if (normalizePinToken(desc.canonicalName) === norm) return true;
  return desc.aliases.some((alias) => normalizePinToken(alias) === norm);
}

function findMatchingDescriptorPin(
  pinName: string,
  descriptors: readonly SpicePinDescriptor[]
): SpicePinDescriptor | undefined {
  for (const desc of descriptors) {
    if (pinMatchesDescriptor(pinName, desc)) {
      return desc;
    }
  }
  return undefined;
}

/**
 * Validates and resolves component pins into the exact SPICE port order required by a built-in descriptor.
 */
export function resolveModelPinOrder(
  component: ComponentIR,
  descriptor: SpiceModelDescriptor
): ResolvedPinOrderResult {
  const issues: PinOrderMismatchIssue[] = [];
  const expectedCount = descriptor.pins.length;
  const actualCount = component.pins.length;

  if (actualCount !== expectedCount) {
    issues.push({
      reason: `Model "${descriptor.id}" expects ${expectedCount} pin(s), but component "${component.ref}" has ${actualCount}.`,
      expectedCount,
      actualCount,
    });
    return { ok: false, orderedPins: [], issues };
  }

  const hasExplicitSpiceOrder = component.pins.some((p) => p.spiceOrder !== undefined);

  if (descriptor.allowUnorderedPassive) {
    if (hasExplicitSpiceOrder) {
      const ordered = new Array<ComponentPinIR | undefined>(expectedCount);
      for (const pin of component.pins) {
        const order = pin.spiceOrder;
        if (order === undefined || !Number.isInteger(order) || order < 1 || order > expectedCount) {
          issues.push({
            reason: `Invalid spiceOrder (${String(order)}) on pin ${pin.pinNumber} of "${component.ref}".`,
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
          });
          continue;
        }
        if (ordered[order - 1] !== undefined) {
          issues.push({
            reason: `Duplicate spiceOrder ${order} on "${component.ref}".`,
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
          });
          continue;
        }
        ordered[order - 1] = pin;
      }
      if (issues.length > 0 || ordered.some((p) => p === undefined)) {
        return { ok: false, orderedPins: [], issues };
      }
      return { ok: true, orderedPins: ordered as ComponentPinIR[], issues: [] };
    }
    const sorted = [...component.pins].sort((a, b) =>
      a.pinNumber.localeCompare(b.pinNumber, undefined, { numeric: true })
    );
    return { ok: true, orderedPins: sorted, issues: [] };
  }

  // Case 1: Explicit spiceOrder present -> validate slot assignment and semantic pinName compatibility.
  if (hasExplicitSpiceOrder) {
    const ordered = new Array<ComponentPinIR | undefined>(expectedCount);
    for (const pin of component.pins) {
      const order = pin.spiceOrder;
      if (order === undefined || !Number.isInteger(order) || order < 1 || order > expectedCount) {
        issues.push({
          reason: `Component "${component.ref}" pin ${pin.pinNumber} (${pin.pinName}) has invalid spiceOrder "${String(order)}" (expected 1..${expectedCount}).`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
        continue;
      }
      if (ordered[order - 1] !== undefined) {
        issues.push({
          reason: `Component "${component.ref}" has duplicate spiceOrder ${order}.`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
        continue;
      }
      ordered[order - 1] = pin;
    }

    if (issues.length === 0) {
      for (let idx = 0; idx < expectedCount; idx++) {
        const pin = ordered[idx];
        const desc = descriptor.pins[idx];
        if (!pin || !desc) continue;
        if (!isGenericPinName(pin) && !pinMatchesDescriptor(pin.pinName, desc)) {
          const conflicting = findMatchingDescriptorPin(pin.pinName, descriptor.pins);
          const detail = conflicting
            ? `matches "${conflicting.canonicalName}" (slot ${conflicting.spiceIndex})`
            : `does not match expected "${desc.canonicalName}"`;
          issues.push({
            reason: `Pin order mismatch on "${component.ref}": spiceOrder ${idx + 1} is pin ${pin.pinNumber} ("${pin.pinName}"), which ${detail}; expected "${desc.canonicalName}".`,
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
            expectedPin: desc.canonicalName,
          });
        }
      }
    }

    if (issues.length > 0 || ordered.some((p) => p === undefined)) {
      return { ok: false, orderedPins: [], issues };
    }
    return { ok: true, orderedPins: ordered as ComponentPinIR[], issues: [] };
  }

  // Case 2: Fixed package pinout (e.g. NE555 DIP-8, LM358 dual 8-pin).
  if (descriptor.fixedPackagePinNumbers) {
    const pinByNumber = new Map<string, ComponentPinIR>();
    for (const pin of component.pins) {
      const key = normalizePinToken(pin.pinNumber);
      if (pinByNumber.has(key)) {
        issues.push({
          reason: `Duplicate pin number "${pin.pinNumber}" on "${component.ref}".`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
      }
      pinByNumber.set(key, pin);
    }

    const ordered: ComponentPinIR[] = [];
    for (const desc of descriptor.pins) {
      const expectedNum = desc.expectedPinNumber ?? String(desc.spiceIndex);
      const pin = pinByNumber.get(normalizePinToken(expectedNum));
      if (!pin) {
        issues.push({
          reason: `Component "${component.ref}" is missing expected pin number ${expectedNum} ("${desc.canonicalName}") for model "${descriptor.id}".`,
          expectedPin: `${expectedNum}:${desc.canonicalName}`,
        });
        continue;
      }
      if (!isGenericPinName(pin) && !pinMatchesDescriptor(pin.pinName, desc)) {
        issues.push({
          reason: `Pin order mismatch on "${component.ref}": pin ${pin.pinNumber} is named "${pin.pinName}", expected "${desc.canonicalName}" for "${descriptor.id}".`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
          expectedPin: desc.canonicalName,
        });
      }
      ordered.push(pin);
    }

    if (issues.length > 0 || ordered.length !== expectedCount) {
      return { ok: false, orderedPins: [], issues };
    }
    return { ok: true, orderedPins: ordered, issues: [] };
  }

  // Case 3: Semantic pin-name resolution for non-fixed-package ordered parts (BJT, D, LED, TL431, 5-pin opamp, V/I).
  const hasAnySemanticName = component.pins.some((p) => !isGenericPinName(p));
  if (hasAnySemanticName) {
    const ordered = new Array<ComponentPinIR | undefined>(expectedCount);
    for (const pin of component.pins) {
      if (isGenericPinName(pin)) {
        issues.push({
          reason: `Component "${component.ref}" mixes named pins with unnamed pin ${pin.pinNumber}; cannot unambiguously resolve pin order for "${descriptor.id}".`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
        continue;
      }
      const matched = findMatchingDescriptorPin(pin.pinName, descriptor.pins);
      if (!matched) {
        issues.push({
          reason: `Unrecognized pin name "${pin.pinName}" (pin ${pin.pinNumber}) on "${component.ref}" for model "${descriptor.id}" (expected one of: ${descriptor.pins.map((d) => d.canonicalName).join(", ")}).`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
        continue;
      }
      if (ordered[matched.spiceIndex - 1] !== undefined) {
        issues.push({
          reason: `Duplicate pin role "${matched.canonicalName}" on "${component.ref}" (pin ${pin.pinNumber}).`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
          expectedPin: matched.canonicalName,
        });
        continue;
      }
      ordered[matched.spiceIndex - 1] = pin;
    }

    if (issues.length > 0 || ordered.some((p) => p === undefined)) {
      return { ok: false, orderedPins: [], issues };
    }
    return { ok: true, orderedPins: ordered as ComponentPinIR[], issues: [] };
  }

  // Fallback for generic numeric-only pins (e.g. "1", "2"): sort numerically.
  const sorted = [...component.pins].sort((a, b) =>
    a.pinNumber.localeCompare(b.pinNumber, undefined, { numeric: true })
  );
  return { ok: true, orderedPins: sorted, issues: [] };
}

/**
 * Extracts the `.subckt <name> <port1> <port2> ...` header from a SPICE subcircuit block,
 * respecting `*` full-line comments, `;` inline comments, `+` continuation lines, and `params:`.
 */
export function parseSubcktHeader(subcktDefinition: string): SubcktHeaderInfo | undefined {
  const lines = subcktDefinition.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const logical: string[] = [];

  for (const rawLine of lines) {
    if (rawLine.trimStart().startsWith("*")) {
      continue;
    }
    const stripped = rawLine.replace(/;.*$/, "").trim();
    if (!stripped) {
      continue;
    }
    if (stripped.startsWith("+")) {
      const cont = stripped.slice(1).trim();
      if (logical.length > 0 && cont) {
        logical[logical.length - 1] = `${logical[logical.length - 1]} ${cont}`;
      }
      continue;
    }
    logical.push(stripped);
  }

  for (const stmt of logical) {
    if (!/^\.subckt(?:\s|$)/i.test(stmt)) {
      continue;
    }
    const tokens = stmt.split(/\s+/).filter((t) => t.length > 0);
    const name = tokens[1];
    if (!name) {
      return undefined;
    }
    const ports: string[] = [];
    for (let i = 2; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      if (token.toLowerCase().startsWith("params:") || token.includes("=")) {
        break;
      }
      ports.push(token);
    }
    return { name, ports };
  }

  return undefined;
}

function findComponentPinByKey(
  pins: readonly ComponentPinIR[],
  key: string
): ComponentPinIR | undefined {
  const norm = normalizePinToken(key);
  const byNumber = pins.find((p) => normalizePinToken(p.pinNumber) === norm);
  if (byNumber) return byNumber;
  return pins.find((p) => normalizePinToken(p.pinName) === norm);
}

/**
 * Validates and resolves component pins against a custom `.subckt` port list,
 * honoring explicit `pinMap` and detecting pin-count or positional name conflicts.
 */
export function resolveSubcktPinOrder(
  component: ComponentIR,
  subcktName: string,
  subcktPorts: readonly string[],
  pinMap?: Readonly<Record<string, string>>
): ResolvedPinOrderResult {
  const issues: PinOrderMismatchIssue[] = [];
  const expectedCount = subcktPorts.length;
  const actualCount = component.pins.length;

  if (expectedCount === 0) {
    issues.push({
      reason: `Subcircuit "${subcktName}" declares 0 ports.`,
      expectedCount: 0,
      actualCount,
    });
    return { ok: false, orderedPins: [], issues };
  }

  const portIndexByNorm = new Map<string, number>();
  subcktPorts.forEach((port, idx) => {
    portIndexByNorm.set(normalizePinToken(port), idx);
  });

  if (pinMap && Object.keys(pinMap).length > 0) {
    const entries = Object.entries(pinMap);
    const keysAreCompPins = entries.every(([k]) => findComponentPinByKey(component.pins, k) !== undefined);
    const valsArePorts = entries.every(([, v]) => portIndexByNorm.has(normalizePinToken(v)));
    const keysArePorts = entries.every(([k]) => portIndexByNorm.has(normalizePinToken(k)));
    const valsAreCompPins = entries.every(([, v]) => findComponentPinByKey(component.pins, v) !== undefined);

    const ordered = new Array<ComponentPinIR | undefined>(expectedCount);
    const usedPinNumbers = new Set<string>();

    if (keysAreCompPins && valsArePorts) {
      for (const [compKey, portName] of entries) {
        const pin = findComponentPinByKey(component.pins, compKey);
        const portIdx = portIndexByNorm.get(normalizePinToken(portName));
        if (!pin || portIdx === undefined) continue;
        if (ordered[portIdx] !== undefined) {
          issues.push({
            reason: `pinMap on "${component.ref}" maps multiple pins to subckt port "${portName}".`,
            pinNumber: pin.pinNumber,
            expectedPin: portName,
          });
          continue;
        }
        if (usedPinNumbers.has(pin.pinNumber)) {
          issues.push({
            reason: `pinMap on "${component.ref}" maps component pin ${pin.pinNumber} more than once.`,
            pinNumber: pin.pinNumber,
          });
          continue;
        }
        usedPinNumbers.add(pin.pinNumber);
        ordered[portIdx] = pin;
      }
    } else if (keysArePorts && valsAreCompPins) {
      for (const [portName, compKey] of entries) {
        const pin = findComponentPinByKey(component.pins, compKey);
        const portIdx = portIndexByNorm.get(normalizePinToken(portName));
        if (!pin || portIdx === undefined) continue;
        if (ordered[portIdx] !== undefined) {
          issues.push({
            reason: `pinMap on "${component.ref}" maps multiple pins to subckt port "${portName}".`,
            pinNumber: pin.pinNumber,
            expectedPin: portName,
          });
          continue;
        }
        if (usedPinNumbers.has(pin.pinNumber)) {
          issues.push({
            reason: `pinMap on "${component.ref}" maps component pin ${pin.pinNumber} more than once.`,
            pinNumber: pin.pinNumber,
          });
          continue;
        }
        usedPinNumbers.add(pin.pinNumber);
        ordered[portIdx] = pin;
      }
    } else {
      for (const [k, v] of entries) {
        const kPin = findComponentPinByKey(component.pins, k);
        const vPort = portIndexByNorm.has(normalizePinToken(v));
        const kPort = portIndexByNorm.has(normalizePinToken(k));
        const vPin = findComponentPinByKey(component.pins, v);
        if (!(kPin && vPort) && !(kPort && vPin)) {
          issues.push({
            reason: `Invalid pinMap entry "${k}" -> "${v}" on "${component.ref}" for subckt "${subcktName}" (ports: ${subcktPorts.join(", ")}).`,
            pinNumber: k,
            expectedPin: v,
          });
        }
      }
      return { ok: false, orderedPins: [], issues };
    }

    for (let i = 0; i < expectedCount; i++) {
      if (ordered[i] === undefined) {
        issues.push({
          reason: `pinMap on "${component.ref}" is missing mapping for subckt "${subcktName}" port "${subcktPorts[i] ?? String(i + 1)}".`,
          expectedPin: subcktPorts[i],
        });
      }
    }

    if (issues.length > 0) {
      return { ok: false, orderedPins: [], issues };
    }
    return { ok: true, orderedPins: ordered as ComponentPinIR[], issues: [] };
  }

  // No pinMap provided: require exact pin count and positional agreement.
  if (actualCount !== expectedCount) {
    issues.push({
      reason: `Subcircuit "${subcktName}" expects ${expectedCount} port(s) (${subcktPorts.join(", ")}), but "${component.ref}" has ${actualCount} pin(s).`,
      expectedCount,
      actualCount,
    });
    return { ok: false, orderedPins: [], issues };
  }

  const hasExplicitSpiceOrder = component.pins.some((p) => p.spiceOrder !== undefined);
  let positional: ComponentPinIR[];
  if (hasExplicitSpiceOrder) {
    const ordered = new Array<ComponentPinIR | undefined>(expectedCount);
    for (const pin of component.pins) {
      const order = pin.spiceOrder;
      if (order === undefined || !Number.isInteger(order) || order < 1 || order > expectedCount) {
        issues.push({
          reason: `Invalid spiceOrder (${String(order)}) on pin ${pin.pinNumber} of "${component.ref}".`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
        continue;
      }
      if (ordered[order - 1] !== undefined) {
        issues.push({
          reason: `Duplicate spiceOrder ${order} on "${component.ref}".`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
        });
        continue;
      }
      ordered[order - 1] = pin;
    }
    if (issues.length > 0 || ordered.some((p) => p === undefined)) {
      return { ok: false, orderedPins: [], issues };
    }
    positional = ordered as ComponentPinIR[];
  } else {
    positional = [...component.pins].sort((a, b) =>
      a.pinNumber.localeCompare(b.pinNumber, undefined, { numeric: true })
    );
  }

  // Detect positional name conflicts (e.g. pin 1 named OUT while port 1 is IN and port 2 is OUT).
  for (let i = 0; i < expectedCount; i++) {
    const pin = positional[i];
    const port = subcktPorts[i];
    if (!pin || !port) continue;
    if (isGenericPinName(pin)) continue;
    const normPin = normalizePinToken(pin.pinName);
    const normPort = normalizePinToken(port);
    if (normPin !== normPort) {
      const matchedOtherIdx = portIndexByNorm.get(normPin);
      if (matchedOtherIdx !== undefined && matchedOtherIdx !== i) {
        issues.push({
          reason: `Pin order mismatch on "${component.ref}": position ${i + 1} has pin ${pin.pinNumber} ("${pin.pinName}"), but subckt "${subcktName}" expects port "${port}" here ("${pin.pinName}" is port ${matchedOtherIdx + 1}). Provide an explicit pinMap to remap.`,
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
          expectedPin: port,
        });
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, orderedPins: [], issues };
  }
  return { ok: true, orderedPins: positional, issues: [] };
}

function sanitizeSpiceIdentifier(raw: string, fallbackPrefix: string): string {
  const cleaned = raw
    .trim()
    .replace(/\+/g, "P")
    .replace(/-/g, "N")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) {
    return fallbackPrefix;
  }
  if (/^[0-9]/.test(cleaned)) {
    return `${fallbackPrefix}_${cleaned}`;
  }
  return cleaned;
}

function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string | undefined {
  for (const v of values) {
    if (v !== undefined && v.trim().length > 0) {
      return v.trim();
    }
  }
  return undefined;
}

/**
 * Generates a clean, ready-to-fill `.subckt` template with real pin numbers, pin names,
 * and connected net provenance for an unmodeled component.
 */
export function generateSubcktTemplate(component: ComponentIR): MissingModelTemplate {
  const deviceLabel =
    firstNonEmpty(component.deviceName, component.name, component.valueRaw, component.ref) ??
    component.ref;
  const rawModel =
    firstNonEmpty(
      component.modelName,
      component.deviceName,
      component.name,
      component.valueRaw,
      component.ref
    ) ?? component.ref;
  const sanitizedModelName = sanitizeSpiceIdentifier(rawModel, "MODEL").toUpperCase();

  const sortedPins = [...component.pins].sort((a, b) =>
    a.pinNumber.localeCompare(b.pinNumber, undefined, { numeric: true })
  );

  const usedPortNames = new Set<string>();
  const portNames: string[] = [];
  const pinInfos: MissingModelPinInfo[] = [];

  for (const pin of sortedPins) {
    const baseName =
      pin.pinName.trim() && !/^\d+$/.test(pin.pinName.trim())
        ? sanitizeSpiceIdentifier(pin.pinName, `P${pin.pinNumber}`)
        : sanitizeSpiceIdentifier(`P${pin.pinNumber}`, "PIN");

    let candidate = baseName;
    let suffix = 2;
    while (usedPortNames.has(candidate.toLowerCase())) {
      candidate = `${baseName}_${pin.pinNumber}`;
      if (usedPortNames.has(candidate.toLowerCase())) {
        candidate = `${baseName}_${suffix++}`;
      }
    }
    usedPortNames.add(candidate.toLowerCase());
    portNames.push(candidate);

    const info: {
      pinNumber: string;
      pinName: string;
      netName?: string;
      connection: ComponentPinIR["connection"];
    } = {
      pinNumber: pin.pinNumber,
      pinName: pin.pinName,
      connection: pin.connection,
    };
    if (pin.netName !== undefined) {
      info.netName = pin.netName;
    }
    pinInfos.push(info);
  }

  const locationStr =
    component.source.line !== undefined
      ? `${component.source.file}:${component.source.line}`
      : component.source.file;

  const pinCommentLines = pinInfos.map((p, idx) => {
    const portLabel = portNames[idx] ?? `P${p.pinNumber}`;
    const connLabel =
      p.connection === "connected" && p.netName
        ? `net ${p.netName}`
        : p.connection === "explicit-nc"
          ? "explicit-nc"
          : "floating";
    return `*   Port ${idx + 1} (${portLabel}): Pin ${p.pinNumber} [${p.pinName || p.pinNumber}] -> ${connLabel}`;
  });

  const portList = portNames.length > 0 ? portNames.join(" ") : "P1 P2";
  const templateLines = [
    `* TODO: Provide a self-contained SPICE .subckt model for ${component.ref}`,
    `* Component: ${component.ref} (${deviceLabel})`,
    `* Sheet: ${component.sheetName} | Source: ${locationStr}`,
    "* Pins:",
    ...(pinCommentLines.length > 0 ? pinCommentLines : ["*   (no pins recorded in schematic)"]),
    `.subckt ${sanitizedModelName} ${portList}`,
    "* Replace this comment with internal passive/behavioral SPICE primitives.",
    "* External .include/.lib/.control directives are forbidden for security.",
    `.ends ${sanitizedModelName}`,
  ];

  const result: {
    ref: string;
    deviceName: string;
    modelName?: string;
    sheetName?: string;
    location?: ComponentIR["source"];
    pins: readonly MissingModelPinInfo[];
    template: string;
  } = {
    ref: component.ref,
    deviceName: deviceLabel,
    modelName: sanitizedModelName,
    sheetName: component.sheetName,
    location: component.source,
    pins: pinInfos,
    template: templateLines.join("\n"),
  };

  return result;
}

const TEMPCO_ATTR_KEYS = [
  "temperature coefficient",
  "tempco",
  "tc1",
  "tc",
  "tcr",
  "温度系数",
];

/**
 * Parses a resistor temperature coefficient in ppm/°C from a schematic attribute string
 * (e.g. "±100ppm/℃", "+200 ppm/C", "-50ppm/°C").
 */
export function parseTempcoPpmString(raw: string): number | undefined {
  const match = raw.match(/([+-]|±)?\s*(\d+(?:\.\d+)?)\s*ppm/i);
  if (!match) {
    return undefined;
  }
  const sign = match[1];
  const magnitude = Number(match[2]);
  if (!Number.isFinite(magnitude)) {
    return undefined;
  }
  if (sign === "-") {
    return -magnitude;
  }
  return magnitude;
}

/**
 * Resolves a resistor's linear temperature coefficient `tc1` (in ppm/°C) and provenance.
 * Priority:
 * 1. Schematic attribute (`component.tempcoPpm` with source `"schematic"`, or parsed schematic attribute)
 * 2. `SimSpec.temperatureDrift.components` per-ref override
 * 3. `SimSpec.temperatureDrift.defaultResistorTc1Ppm`
 * 4. Non-schematic `component.tempcoPpm` if already present
 * 5. Standard thick-film default (`100` ppm/°C, source `"default-class"`)
 */
export function resolveResistorTc1Ppm(
  component: ComponentIR,
  spec?: SimSpec
): ValueProvenance<number> {
  // 1. Schematic attribute priority
  if (
    component.tempcoPpm !== undefined &&
    component.tempcoPpm.source === "schematic" &&
    Number.isFinite(component.tempcoPpm.value)
  ) {
    return {
      value: component.tempcoPpm.value,
      source: "schematic",
    };
  }

  for (const [key, value] of Object.entries(component.attributes)) {
    if (TEMPCO_ATTR_KEYS.includes(key.trim().toLowerCase())) {
      const parsed = parseTempcoPpmString(value);
      if (parsed !== undefined) {
        return { value: parsed, source: "schematic" };
      }
    }
  }

  // 2. SimSpec per-component override
  const refLower = component.ref.trim().toLowerCase();
  const specEntry = spec?.temperatureDrift?.components?.find(
    (entry) => entry.ref.trim().toLowerCase() === refLower
  );
  if (specEntry?.tc1Ppm !== undefined && Number.isFinite(specEntry.tc1Ppm)) {
    const source: ProvenanceSource = specEntry.source ?? "spec";
    return { value: specEntry.tc1Ppm, source };
  }

  // 3. SimSpec default resistor tc1
  if (
    spec?.temperatureDrift?.defaultResistorTc1Ppm !== undefined &&
    Number.isFinite(spec.temperatureDrift.defaultResistorTc1Ppm)
  ) {
    return {
      value: spec.temperatureDrift.defaultResistorTc1Ppm,
      source: "spec",
    };
  }

  // 4. Non-schematic tempcoPpm on IR (e.g. inferred)
  if (component.tempcoPpm !== undefined && Number.isFinite(component.tempcoPpm.value)) {
    return {
      value: component.tempcoPpm.value,
      source: component.tempcoPpm.source,
    };
  }

  // 5. Standard thick-film default
  return {
    value: DEFAULT_RESISTOR_TC1_PPM,
    source: "default-class",
  };
}

const DIELECTRIC_TOKEN_REGEX = /\b(C0G|NP0|X7R|X5R|Y5V)\b/i;

/**
 * Resolves a capacitor's MLCC dielectric class (C0G/NP0/X7R/X5R/Y5V) and provenance,
 * prioritizing schematic attribute -> spec component override -> inferred IR dielectric.
 */
export function resolveCapacitorDielectric(
  component: ComponentIR,
  spec?: SimSpec
): ValueProvenance<MlccDielectric> | undefined {
  if (component.dielectric !== undefined && component.dielectric.source === "schematic") {
    return component.dielectric;
  }

  const attrTexts: string[] = [
    component.attributes["Dielectric"] ?? "",
    component.attributes["Temperature Characteristic"] ?? "",
    component.attributes["Temperature Coefficient"] ?? "",
    component.attributes["Description"] ?? "",
    component.valueRaw,
    component.name,
    component.deviceName ?? "",
  ];
  for (const text of attrTexts) {
    const match = text.match(DIELECTRIC_TOKEN_REGEX);
    if (match?.[1]) {
      const upper = match[1].toUpperCase();
      if (isMlccDielectric(upper)) {
        return { value: upper, source: "schematic" };
      }
    }
  }

  const refLower = component.ref.trim().toLowerCase();
  const specEntry = spec?.temperatureDrift?.components?.find(
    (entry) => entry.ref.trim().toLowerCase() === refLower
  );
  if (specEntry?.dielectric !== undefined) {
    return {
      value: specEntry.dielectric,
      source: specEntry.source ?? "spec",
    };
  }

  if (component.dielectric !== undefined) {
    return component.dielectric;
  }

  return undefined;
}
