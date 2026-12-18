import {
  createDiagnostic,
  isMlccDielectric,
  type ComponentKind,
  type Diagnostic,
  type MlccDielectric,
  type ParsedQuantity,
  type QuantitySyntax,
  type QuantityUnit,
} from "../core/index.js";

export interface QuantityParseOptions {
  readonly expectedUnit?: QuantityUnit;
  readonly strict?: boolean;
  readonly file?: string;
  readonly line?: number;
  readonly ref?: string;
}

export interface QuantityParseError {
  readonly code: "INVALID_UNIT_VALUE" | "AMBIGUOUS_UNIT_VALUE";
  readonly message: string;
  readonly offset: number;
  readonly column: number;
  readonly token: string;
}

export interface QuantityParseResult {
  readonly ok: boolean;
  readonly quantity?: ParsedQuantity;
  readonly error?: QuantityParseError;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ComponentValueParseOptions {
  readonly kind?: ComponentKind;
  readonly expectedUnit?: QuantityUnit;
  readonly strict?: boolean;
  readonly file?: string;
  readonly line?: number;
  readonly ref?: string;
}

export interface ComponentValueParseResult {
  readonly ok: boolean;
  readonly quantity?: ParsedQuantity;
  readonly tolerance?: number;
  readonly tempcoPpm?: number;
  readonly dielectric?: MlccDielectric;
  readonly voltageRatingV?: number;
  readonly error?: QuantityParseError;
  readonly diagnostics: readonly Diagnostic[];
}

const EDA_PREFIX_EXPONENTS: Readonly<Record<string, number>> = {
  f: -15,
  p: -12,
  n: -9,
  u: -6,
  "\u00b5": -6, // MICRO SIGN µ
  "\u03bc": -6, // GREEK SMALL LETTER MU μ
  m: -3,
  k: 3,
  K: 3,
  M: 6,
  G: 9,
  T: 12,
};

const SPICE_PREFIX_SCALE: Readonly<Record<string, { exp?: number; factor?: number }>> = {
  f: { exp: -15 },
  p: { exp: -12 },
  n: { exp: -9 },
  u: { exp: -6 },
  m: { exp: -3 },
  mil: { factor: 25.4e-6 },
  k: { exp: 3 },
  meg: { exp: 6 },
  g: { exp: 9 },
  t: { exp: 12 },
};

const UNIT_ALIASES: ReadonlyArray<{ readonly pattern: string; readonly unit: QuantityUnit; readonly caseSensitive?: boolean }> = [
  { pattern: "ohms", unit: "ohm" },
  { pattern: "ohm", unit: "ohm" },
  { pattern: "\u03a9", unit: "ohm", caseSensitive: true }, // GREEK CAPITAL LETTER OMEGA Ω
  { pattern: "\u2126", unit: "ohm", caseSensitive: true }, // OHM SIGN Ω
  { pattern: "R", unit: "ohm", caseSensitive: true },
  { pattern: "r", unit: "ohm", caseSensitive: true },
  { pattern: "Hz", unit: "Hz" },
  { pattern: "sec", unit: "s" },
  { pattern: "s", unit: "s", caseSensitive: true },
  { pattern: "S", unit: "s" },
  { pattern: "F", unit: "F", caseSensitive: true },
  { pattern: "H", unit: "H", caseSensitive: true },
  { pattern: "V", unit: "V", caseSensitive: true },
  { pattern: "A", unit: "A", caseSensitive: true },
  { pattern: "W", unit: "W", caseSensitive: true },
  { pattern: "\u2103", unit: "degC", caseSensitive: true }, // ℃
  { pattern: "\u00b0C", unit: "degC" }, // °C
  { pattern: "degC", unit: "degC" },
  { pattern: "ppm", unit: "ppm" },
  { pattern: "%", unit: "percent", caseSensitive: true },
];

const TOLERANCE_LETTER_MAP: Readonly<Record<string, number>> = {
  B: 0.001,
  C: 0.0025,
  D: 0.005,
  F: 0.01,
  G: 0.02,
  J: 0.05,
  K: 0.1,
  M: 0.2,
};

function normalizeOptions(
  expectedUnitOrOptions?: QuantityUnit | QuantityParseOptions
): QuantityParseOptions {
  if (typeof expectedUnitOrOptions === "string") {
    return { expectedUnit: expectedUnitOrOptions };
  }
  return expectedUnitOrOptions ?? {};
}

function buildErrorResult(
  code: "INVALID_UNIT_VALUE" | "AMBIGUOUS_UNIT_VALUE",
  message: string,
  raw: string,
  offset: number,
  token: string,
  syntax: QuantitySyntax,
  options: QuantityParseOptions,
  suggestion?: string
): QuantityParseResult {
  const safeOffset = Math.max(0, offset);
  const column = safeOffset + 1;
  const diagnostic = createDiagnostic({
    code,
    severity: "error",
    stage: "parse",
    message,
    suggestion,
    location: {
      file: options.file ?? "<value>",
      ...(options.line !== undefined ? { line: options.line } : {}),
      column,
    },
    ...(options.ref !== undefined ? { ref: options.ref } : {}),
    details: { raw, offset: safeOffset, column, token, syntax },
  });
  return {
    ok: false,
    error: { code, message, offset: safeOffset, column, token },
    diagnostics: [diagnostic],
  };
}

/**
 * Scales a decimal string by 10^extraExp using decimal exponent combination
 * so values like 100nF (1e-7) and 47uF (4.7e-5) stay exact in IEEE-754.
 */
function scaleDecimalExact(mantissaRaw: string, extraExp: number): number {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE]([+-]?\d+))?$/.exec(mantissaRaw);
  if (!match || !match[1]) {
    return Number.NaN;
  }
  const base = match[1];
  const baseExp = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const totalExp = baseExp + extraExp;
  const result = Number(`${base}e${totalExp}`);
  return Object.is(result, -0) ? 0 : result;
}

function matchUnitToken(
  token: string,
  allowCaseInsensitiveSingleLetter: boolean
): QuantityUnit | undefined {
  if (!token) return undefined;
  for (const entry of UNIT_ALIASES) {
    if (entry.caseSensitive && !allowCaseInsensitiveSingleLetter) {
      if (token === entry.pattern) return entry.unit;
    } else {
      if (token.toLowerCase() === entry.pattern.toLowerCase()) return entry.unit;
    }
  }
  return undefined;
}

function expectedUnitForKind(kind?: ComponentKind): QuantityUnit | undefined {
  switch (kind) {
    case "resistor":
      return "ohm";
    case "capacitor":
      return "F";
    case "inductor":
      return "H";
    default:
      return undefined;
  }
}

/**
 * Parses an EDA-syntax physical quantity (e.g. `4.7kΩ`, `100nF`, `47µF`, `1MΩ`, `100mΩ`, `4k7`, `100R`, `0R`).
 * Case-sensitive on `M` (1e6) vs `m` (1e-3).
 */
export function parseEdaQuantity(
  raw: string,
  expectedUnitOrOptions?: QuantityUnit | QuantityParseOptions
): QuantityParseResult {
  const options = normalizeOptions(expectedUnitOrOptions);
  const leadingSpaces = raw.length - raw.trimStart().length;
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      "Quantity string is empty.",
      raw,
      0,
      "",
      "eda",
      options,
      "Provide a numeric value with optional EDA SI prefix and unit (e.g. 4.7kΩ, 100nF)."
    );
  }

  // Handle RKM (IEC 60062) shorthand: e.g. 4k7, 5k1, 4R7, 2u2, 4n7, 1M5, 3V3, R01, R005
  const leadingZeroRkm = /^([+-]?)([Rr])(0\d+)$/.exec(trimmed);
  if (leadingZeroRkm && leadingZeroRkm[3]) {
    const sign = leadingZeroRkm[1] ?? "";
    const digits = leadingZeroRkm[3];
    const value = Number(`${sign}0.${digits}`);
    const unit: QuantityUnit = "ohm";
    if (options.expectedUnit && options.expectedUnit !== unit) {
      return buildErrorResult(
        "INVALID_UNIT_VALUE",
        `Unit mismatch in "${trimmed}": expected ${options.expectedUnit}, got ${unit}.`,
        raw,
        leadingSpaces + sign.length,
        leadingZeroRkm[2] ?? "R",
        "eda",
        options
      );
    }
    return {
      ok: true,
      quantity: { value, unit, syntax: "eda", raw },
      diagnostics: [],
    };
  }

  const rkmMatch = /^([+-]?\d+)([RrkKMm\u00b5\u03bcunpfVH])(\d+)$/.exec(trimmed);
  if (rkmMatch && rkmMatch[1] && rkmMatch[2] && rkmMatch[3]) {
    const intPart = rkmMatch[1];
    const marker = rkmMatch[2];
    const fracPart = rkmMatch[3];
    const markerOffset = leadingSpaces + intPart.length;

    let exp = 0;
    let unit: QuantityUnit = options.expectedUnit ?? "dimensionless";
    if (marker === "R" || marker === "r") {
      unit = "ohm";
    } else if (marker === "V") {
      unit = "V";
    } else if (marker === "H") {
      unit = "H";
    } else {
      const prefixExp = EDA_PREFIX_EXPONENTS[marker];
      if (prefixExp === undefined) {
        return buildErrorResult(
          "INVALID_UNIT_VALUE",
          `Invalid RKM suffix "${marker}" in "${trimmed}".`,
          raw,
          markerOffset,
          marker,
          "eda",
          options
        );
      }
      exp = prefixExp;
      if (options.strict && marker === "M") {
        return buildErrorResult(
          "AMBIGUOUS_UNIT_VALUE",
          `Ambiguous unitless "M" multiplier in "${trimmed}" under strict mode (EDA 1e6 vs SPICE 1e-3).`,
          raw,
          markerOffset,
          marker,
          "eda",
          options,
          'Include an explicit unit such as "1.5MΩ" for EDA or use "1.5meg" in SPICE.'
        );
      }
    }

    if (options.expectedUnit && unit !== "dimensionless" && unit !== options.expectedUnit) {
      return buildErrorResult(
        "INVALID_UNIT_VALUE",
        `Unit mismatch in "${trimmed}": expected ${options.expectedUnit}, got ${unit}.`,
        raw,
        markerOffset,
        marker,
        "eda",
        options
      );
    }

    const value = scaleDecimalExact(`${intPart}.${fracPart}`, exp);
    return {
      ok: true,
      quantity: { value, unit, syntax: "eda", raw },
      diagnostics: [],
    };
  }

  // Standard number + optional whitespace + optional prefix + optional unit
  const numMatch = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(.*)$/.exec(trimmed);
  if (!numMatch || !numMatch[1]) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      `Invalid numeric quantity "${trimmed}".`,
      raw,
      leadingSpaces,
      trimmed,
      "eda",
      options
    );
  }

  const numStr = numMatch[1];
  const suffix = numMatch[2] ?? "";
  const suffixOffset = raw.indexOf(suffix, leadingSpaces + numStr.length);
  const effectiveSuffixOffset = suffixOffset >= 0 ? suffixOffset : leadingSpaces + numStr.length;

  if (suffix.length === 0) {
    const value = scaleDecimalExact(numStr, 0);
    if (!Number.isFinite(value)) {
      return buildErrorResult("INVALID_UNIT_VALUE", `Non-finite numeric value "${trimmed}".`, raw, leadingSpaces, numStr, "eda", options);
    }
    return {
      ok: true,
      quantity: {
        value,
        unit: options.expectedUnit ?? "dimensionless",
        syntax: "eda",
        raw,
      },
      diagnostics: [],
    };
  }

  // Detect SPICE-style "meg" suffix passed into EDA parser
  if (/^meg(?:$|(?=[a-zA-Z\u03a9\u2126]))/i.test(suffix)) {
    return buildErrorResult(
      "AMBIGUOUS_UNIT_VALUE",
      `SPICE multiplier "meg" used in EDA quantity "${trimmed}".`,
      raw,
      effectiveSuffixOffset,
      suffix,
      "eda",
      options,
      'Use uppercase "M" (e.g. "1MΩ") for EDA syntax or parseSpiceQuantity() for SPICE syntax.'
    );
  }

  // First check if the entire suffix is a pure unit with no SI prefix (e.g. "Ω", "R", "F", "H", "Hz", "V", "m" is NOT a pure unit)
  const directUnit = matchUnitToken(suffix, false);
  if (directUnit !== undefined) {
    if (options.expectedUnit && directUnit !== options.expectedUnit) {
      return buildErrorResult(
        "INVALID_UNIT_VALUE",
        `Unit mismatch in "${trimmed}": expected ${options.expectedUnit}, got ${directUnit}.`,
        raw,
        effectiveSuffixOffset,
        suffix,
        "eda",
        options
      );
    }
    const value = scaleDecimalExact(numStr, 0);
    return {
      ok: true,
      quantity: { value, unit: directUnit, syntax: "eda", raw },
      diagnostics: [],
    };
  }

  // Otherwise check single-char SI prefix + optional unit
  const firstChar = suffix[0] ?? "";
  const prefixExp = EDA_PREFIX_EXPONENTS[firstChar];
  if (prefixExp === undefined) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      `Invalid EDA unit suffix "${suffix}" in "${trimmed}".`,
      raw,
      effectiveSuffixOffset,
      suffix,
      "eda",
      options
    );
  }

  const unitPart = suffix.slice(1);
  if (unitPart.length === 0) {
    if (options.strict && firstChar === "M") {
      return buildErrorResult(
        "AMBIGUOUS_UNIT_VALUE",
        `Ambiguous bare "M" suffix in "${trimmed}" under strict mode (EDA 1e6 vs SPICE 1e-3).`,
        raw,
        effectiveSuffixOffset,
        suffix,
        "eda",
        options,
        'Write "1MΩ" (or explicit unit) for EDA mega, or "1meg" / "1m" in SPICE.'
      );
    }
    const value = scaleDecimalExact(numStr, prefixExp);
    return {
      ok: true,
      quantity: {
        value,
        unit: options.expectedUnit ?? "dimensionless",
        syntax: "eda",
        raw,
      },
      diagnostics: [],
    };
  }

  const parsedUnit = matchUnitToken(unitPart, false);
  if (parsedUnit === undefined) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      `Invalid EDA unit "${unitPart}" after prefix "${firstChar}" in "${trimmed}".`,
      raw,
      effectiveSuffixOffset + 1,
      unitPart,
      "eda",
      options
    );
  }

  if (options.expectedUnit && parsedUnit !== options.expectedUnit) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      `Unit mismatch in "${trimmed}": expected ${options.expectedUnit}, got ${parsedUnit}.`,
      raw,
      effectiveSuffixOffset + 1,
      unitPart,
      "eda",
      options
    );
  }

  const value = scaleDecimalExact(numStr, prefixExp);
  return {
    ok: true,
    quantity: { value, unit: parsedUnit, syntax: "eda", raw },
    diagnostics: [],
  };
}

/**
 * Parses a SPICE-syntax quantity (case-insensitive: `1meg` = 1e6, `1m` = 1e-3, `1M` = 1e-3, `100n`, `47u`).
 */
export function parseSpiceQuantity(
  raw: string,
  expectedUnitOrOptions?: QuantityUnit | QuantityParseOptions
): QuantityParseResult {
  const options = normalizeOptions(expectedUnitOrOptions);
  const leadingSpaces = raw.length - raw.trimStart().length;
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      "SPICE quantity string is empty.",
      raw,
      0,
      "",
      "spice",
      options
    );
  }

  const numMatch = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(.*)$/.exec(trimmed);
  if (!numMatch || !numMatch[1]) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      `Invalid SPICE numeric quantity "${trimmed}".`,
      raw,
      leadingSpaces,
      trimmed,
      "spice",
      options
    );
  }

  const numStr = numMatch[1];
  const suffix = numMatch[2] ?? "";
  const suffixOffset = raw.indexOf(suffix, leadingSpaces + numStr.length);
  const effectiveSuffixOffset = suffixOffset >= 0 ? suffixOffset : leadingSpaces + numStr.length;

  if (suffix.length === 0) {
    const value = scaleDecimalExact(numStr, 0);
    return {
      ok: true,
      quantity: {
        value,
        unit: options.expectedUnit ?? "dimensionless",
        syntax: "spice",
        raw,
      },
      diagnostics: [],
    };
  }

  // Flag EDA-only Unicode symbols (Ω, Ω, µ, μ) when passed to SPICE parser
  if (/[\u03a9\u2126\u00b5\u03bc]/.test(suffix)) {
    return buildErrorResult(
      "AMBIGUOUS_UNIT_VALUE",
      `EDA Unicode unit/prefix "${suffix}" is not valid SPICE syntax in "${trimmed}".`,
      raw,
      effectiveSuffixOffset,
      suffix,
      "spice",
      options,
      'Use ASCII SPICE suffixes ("u", "meg", "k", "m") or parseEdaQuantity() for EDA syntax.'
    );
  }

  const lowerSuffix = suffix.toLowerCase();

  // Check multi-letter SPICE scale factors first ("meg", "mil")
  let scaleKey = "";
  let unitPart = "";
  if (lowerSuffix.startsWith("meg")) {
    scaleKey = "meg";
    unitPart = suffix.slice(3);
  } else if (lowerSuffix.startsWith("mil")) {
    scaleKey = "mil";
    unitPart = suffix.slice(3);
  } else {
    // Check if the entire suffix is a pure unit with no SPICE scale prefix (e.g. "V", "Hz", "ohm", "H", "A", "W", "s")
    // Note: single "f" / "F" in SPICE is femto (1e-15), NOT Farad! ("100f" = 1e-13, "100nF" = 1e-7 F)
    const pureUnit =
      lowerSuffix === "f" || lowerSuffix === "m"
        ? undefined
        : matchUnitToken(suffix, true);
    if (pureUnit !== undefined && !["k", "g", "t", "p", "n", "u", "f", "m"].includes(lowerSuffix)) {
      if (options.expectedUnit && pureUnit !== options.expectedUnit) {
        return buildErrorResult(
          "INVALID_UNIT_VALUE",
          `SPICE unit mismatch in "${trimmed}": expected ${options.expectedUnit}, got ${pureUnit}.`,
          raw,
          effectiveSuffixOffset,
          suffix,
          "spice",
          options
        );
      }
      const value = scaleDecimalExact(numStr, 0);
      return {
        ok: true,
        quantity: { value, unit: pureUnit, syntax: "spice", raw },
        diagnostics: [],
      };
    }

    const firstLower = lowerSuffix[0] ?? "";
    if (SPICE_PREFIX_SCALE[firstLower] !== undefined) {
      scaleKey = firstLower;
      unitPart = suffix.slice(1);
    } else {
      return buildErrorResult(
        "INVALID_UNIT_VALUE",
        `Invalid SPICE suffix "${suffix}" in "${trimmed}".`,
        raw,
        effectiveSuffixOffset,
        suffix,
        "spice",
        options
      );
    }
  }

  // Strict check: uppercase "M" in SPICE is milli (1e-3) which commonly surprises EDA authors expecting mega (1e6)
  if (options.strict && scaleKey === "m" && suffix[0] === "M") {
    return buildErrorResult(
      "AMBIGUOUS_UNIT_VALUE",
      `Ambiguous uppercase "M" in SPICE quantity "${trimmed}" (SPICE treats "M" as milli 1e-3, not mega 1e6).`,
      raw,
      effectiveSuffixOffset,
      suffix,
      "spice",
      options,
      'Use lowercase "m" for milli (1e-3) or "meg" for mega (1e6).'
    );
  }

  let unit: QuantityUnit = options.expectedUnit ?? "dimensionless";
  if (unitPart.length > 0) {
    const parsedUnit = matchUnitToken(unitPart, true);
    if (parsedUnit === undefined) {
      return buildErrorResult(
        "INVALID_UNIT_VALUE",
        `Invalid trailing unit "${unitPart}" in SPICE quantity "${trimmed}".`,
        raw,
        effectiveSuffixOffset + scaleKey.length,
        unitPart,
        "spice",
        options
      );
    }
    if (options.expectedUnit && parsedUnit !== options.expectedUnit) {
      return buildErrorResult(
        "INVALID_UNIT_VALUE",
        `SPICE unit mismatch in "${trimmed}": expected ${options.expectedUnit}, got ${parsedUnit}.`,
        raw,
        effectiveSuffixOffset + scaleKey.length,
        unitPart,
        "spice",
        options
      );
    }
    unit = parsedUnit;
  }

  const scaleEntry = SPICE_PREFIX_SCALE[scaleKey];
  if (!scaleEntry) {
    return buildErrorResult(
      "INVALID_UNIT_VALUE",
      `Unsupported SPICE scale factor "${scaleKey}" in "${trimmed}".`,
      raw,
      effectiveSuffixOffset,
      suffix,
      "spice",
      options
    );
  }

  const value =
    scaleEntry.exp !== undefined
      ? scaleDecimalExact(numStr, scaleEntry.exp)
      : scaleDecimalExact(numStr, 0) * (scaleEntry.factor ?? 1);

  return {
    ok: true,
    quantity: { value, unit, syntax: "spice", raw },
    diagnostics: [],
  };
}

/**
 * Extracts a relative tolerance half-width (e.g. `±1%` -> 0.01, `5%` -> 0.05, standalone `F`/`J`/`K` -> 0.01/0.05/0.1).
 */
export function parseTolerance(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const pctMatch = /(?:±|\+\/-|\+-)?\s*(\d+(?:\.\d+)?)\s*%/.exec(trimmed);
  if (pctMatch && pctMatch[1]) {
    const pct = Number(pctMatch[1]);
    if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
      return Number(`${pct}e-2`);
    }
  }

  // Standalone EIA tolerance code letter (only if the whole token is a single letter)
  if (/^[BCDFGJKM]$/.test(trimmed)) {
    return TOLERANCE_LETTER_MAP[trimmed];
  }

  return undefined;
}

/**
 * Extracts a temperature coefficient in ppm/°C (e.g. `±100ppm/℃` -> 100, `-50ppm/C` -> -50, `200 ppm/K` -> 200).
 */
export function parseTempcoPpm(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const match = /(?:±|\+\/-|\+-)?\s*([+-]?\d+(?:\.\d+)?)\s*ppm(?:\s*\/\s*(?:\u2103|\u00b0?C|K))?/i.exec(trimmed);
  if (match && match[1]) {
    const ppm = Number(match[1]);
    if (Number.isFinite(ppm)) {
      return ppm;
    }
  }
  return undefined;
}

/**
 * Extracts an MLCC dielectric class (`C0G`, `NP0`, `X7R`, `X5R`, `Y5V`) from a string.
 */
export function parseMlccDielectric(raw: string): MlccDielectric | undefined {
  const upper = raw.toUpperCase();
  const match = /(?:^|[^A-Z0-9])(C0G|NP0|X7R|X5R|Y5V)(?:$|[^A-Z0-9])/.exec(upper);
  if (match && match[1] && isMlccDielectric(match[1])) {
    return match[1];
  }
  return undefined;
}

/**
 * Parses a schematic component Value string that may combine nominal value with ratings/tolerance/tempco/dielectric,
 * e.g. `10uF/16V`, `4.7k ±1%`, `100nF/50V X7R ±10%`, `5.1kΩ ±1% ±100ppm/℃`, `4k7`, `100R`, `0R`.
 */
export function parseComponentValue(
  raw: string,
  kindOrOptions?: ComponentKind | ComponentValueParseOptions
): ComponentValueParseResult {
  const options: ComponentValueParseOptions =
    typeof kindOrOptions === "string" ? { kind: kindOrOptions } : (kindOrOptions ?? {});
  const expectedUnit = options.expectedUnit ?? expectedUnitForKind(options.kind);

  const trimmed = raw.trim();
  if (!trimmed) {
    const errRes = parseEdaQuantity(raw, { ...options, expectedUnit });
    return { ok: false, error: errRes.error, diagnostics: errRes.diagnostics };
  }

  // Split compound annotations on whitespace or "/" (preserving `ppm/℃`, `ppm/C`, `+/-` intact)
  const protectedStr = trimmed
    .replace(/\+\/-/g, "__PM__")
    .replace(/(ppm)\s*\/\s*(\u2103|\u00b0?C|K)/gi, "$1__PER__$2");

  const rawTokens = protectedStr
    .split(/[\s/,;]+/)
    .map((tok) => tok.replace(/__PM__/g, "+/-").replace(/__PER__/g, "/"))
    .filter((tok) => tok.length > 0);

  // Merge standalone "±" / "+/-" with the following token (e.g. "4.7k ± 1%" -> ["4.7k", "±1%"])
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const cur = rawTokens[i] ?? "";
    const next = rawTokens[i + 1];
    if ((cur === "±" || cur === "+/-" || cur === "+-") && next !== undefined) {
      tokens.push(`${cur}${next}`);
      i += 1;
    } else {
      tokens.push(cur);
    }
  }

  let primaryToken = tokens[0] ?? trimmed;
  let secondaryStartIndex = 1;

  // Handle space between number and unit (e.g. "4.7 kΩ" or "100 nF") when separator in raw was whitespace (not "/")
  if (
    tokens.length >= 2 &&
    /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(primaryToken) &&
    tokens[1] !== undefined &&
    !/^\d/.test(tokens[1]) &&
    parseTolerance(tokens[1]) === undefined &&
    parseTempcoPpm(tokens[1]) === undefined &&
    parseMlccDielectric(tokens[1]) === undefined
  ) {
    const firstEnd = raw.indexOf(primaryToken) + primaryToken.length;
    const secondStart = raw.indexOf(tokens[1], firstEnd);
    const between = secondStart > firstEnd ? raw.slice(firstEnd, secondStart) : "";
    if (/^\s+$/.test(between)) {
      primaryToken = raw.slice(raw.indexOf(primaryToken), secondStart + tokens[1].length);
      secondaryStartIndex = 2;
    }
  }

  const primaryOffset = raw.indexOf(primaryToken);
  const paddedPrimary =
    primaryOffset > 0 ? `${" ".repeat(primaryOffset)}${primaryToken}` : primaryToken;

  const qtyRes = parseEdaQuantity(paddedPrimary, {
    expectedUnit,
    strict: options.strict,
    file: options.file,
    line: options.line,
    ref: options.ref,
  });

  if (!qtyRes.ok || !qtyRes.quantity) {
    return {
      ok: false,
      error: qtyRes.error,
      diagnostics: qtyRes.diagnostics,
    };
  }

  // Re-attach original full raw string onto ParsedQuantity if single-token; keep exact raw for provenance
  const quantity: ParsedQuantity = {
    value: qtyRes.quantity.value,
    unit: qtyRes.quantity.unit,
    syntax: qtyRes.quantity.syntax,
    raw,
  };

  let tolerance: number | undefined;
  let tempcoPpm: number | undefined;
  let dielectric: MlccDielectric | undefined;
  let voltageRatingV: number | undefined;

  for (let i = secondaryStartIndex; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (!token) continue;

    if (tempcoPpm === undefined) {
      const parsedTc = parseTempcoPpm(token);
      if (parsedTc !== undefined) {
        tempcoPpm = parsedTc;
        continue;
      }
    }

    if (tolerance === undefined) {
      const parsedTol = parseTolerance(token);
      if (parsedTol !== undefined) {
        tolerance = parsedTol;
        continue;
      }
    }

    if (dielectric === undefined) {
      const parsedDiel = parseMlccDielectric(token);
      if (parsedDiel !== undefined) {
        dielectric = parsedDiel;
        continue;
      }
    }

    if (voltageRatingV === undefined && expectedUnit !== "V") {
      const vRes = parseEdaQuantity(token, { expectedUnit: "V" });
      if (vRes.ok && vRes.quantity && vRes.quantity.unit === "V") {
        voltageRatingV = vRes.quantity.value;
        continue;
      }
    }
  }

  return {
    ok: true,
    quantity,
    ...(tolerance !== undefined ? { tolerance } : {}),
    ...(tempcoPpm !== undefined ? { tempcoPpm } : {}),
    ...(dielectric !== undefined ? { dielectric } : {}),
    ...(voltageRatingV !== undefined ? { voltageRatingV } : {}),
    diagnostics: [],
  };
}
