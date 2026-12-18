/**
 * IEC 60063 E24 / E96 preferred standard component series utilities.
 *
 * All decade scaling uses integer mantissas combined with decimal exponents
 * (e.g. `Number("910e0")`, `Number("470e-8")`) to avoid IEEE-754 floating-point
 * drift across decades.
 */

export const STANDARD_SERIES = ["E24", "E96"] as const;

export type StandardSeries = (typeof STANDARD_SERIES)[number];

export type StandardComponentUnit = "ohm" | "F" | "H";

export const DEFAULT_SERIES_REL_TOL = 1e-9;

export const DEFAULT_NEIGHBOR_MAX_PER_SIDE = 6;

const REL_DISTANCE_TIE_EPS = 1e-12;
const MIN_SERIES_DECADE = -300;
const MAX_SERIES_DECADE = 300;

/**
 * Exact IEC 60063 E24 base mantissas scaled by 100 (100..910).
 */
const E24_MANTISSAS_X100 = [
  100, 110, 120, 130, 150, 160, 180, 200, 220, 240, 270, 300,
  330, 360, 390, 430, 470, 510, 560, 620, 680, 750, 820, 910,
] as const;

/**
 * Exact IEC 60063 E96 base mantissas scaled by 100 (100..976).
 */
const E96_MANTISSAS_X100 = [
  100, 102, 105, 107, 110, 113, 115, 118, 121, 124, 127, 130,
  133, 137, 140, 143, 147, 150, 154, 158, 162, 165, 169, 174,
  178, 182, 187, 191, 196, 200, 205, 210, 215, 221, 226, 232,
  237, 243, 249, 255, 261, 267, 274, 280, 287, 294, 301, 309,
  316, 324, 332, 340, 348, 357, 365, 374, 383, 392, 402, 412,
  422, 432, 442, 453, 464, 475, 487, 499, 511, 523, 536, 549,
  562, 576, 590, 604, 619, 634, 649, 665, 681, 698, 715, 732,
  750, 768, 787, 806, 825, 845, 866, 887, 909, 931, 953, 976,
] as const;

/**
 * Complete IEC 60063 E24 decade base mantissas (24 values: 1.0 to 9.1).
 */
export const E24_BASE_VALUES: readonly number[] = Object.freeze(
  E24_MANTISSAS_X100.map((m) => Number(`${m}e-2`))
);

/**
 * Complete IEC 60063 E96 decade base mantissas (96 values: 1.00 to 9.76).
 */
export const E96_BASE_VALUES: readonly number[] = Object.freeze(
  E96_MANTISSAS_X100.map((m) => Number(`${m}e-2`))
);

export interface NeighborSeriesOptions {
  /** Inclusive lower bound (must be finite > 0). */
  readonly min?: number;
  /** Inclusive upper bound (must be finite > 0, >= min). */
  readonly max?: number;
  /** Maximum neighbors to include on each side (below and above nominal). Defaults to 6. */
  readonly maxPerSide?: number;
  /** Include the matching standard series value when nominalValue is already in the series. Defaults to false. */
  readonly includeNominal?: boolean;
  /** Relative tolerance for treating a standard series value as equal to nominalValue. Defaults to 1e-9. */
  readonly nominalRelTol?: number;
}

const SI_ENGINEERING_PREFIXES: Readonly<Record<number, string>> = {
  [-15]: "f",
  [-12]: "p",
  [-9]: "n",
  [-6]: "\u00b5", // MICRO SIGN µ
  [-3]: "m",
  0: "",
  3: "k",
  6: "M",
  9: "G",
  12: "T",
};

const UNIT_SYMBOLS: Readonly<Record<StandardComponentUnit, string>> = {
  ohm: "\u03a9", // GREEK CAPITAL LETTER OMEGA Ω
  F: "F",
  H: "H",
};

function getMantissasX100(series: StandardSeries): readonly number[] {
  return series === "E24" ? E24_MANTISSAS_X100 : E96_MANTISSAS_X100;
}

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a finite positive number (got ${value}).`);
  }
}

/**
 * Scales an integer mantissa (100..976 representing 1.00..9.76) into `decade`
 * with exact 3-significant-digit decimal rounding and zero multiplication drift.
 */
function scaleSeriesMantissa(mantissaX100: number, decade: number): number {
  const scaled = Number(`${mantissaX100}e${decade - 2}`);
  return Number(scaled.toPrecision(3));
}

function seriesValueAtIndex(mantissasX100: readonly number[], index: number): number {
  const count = mantissasX100.length;
  const decade = Math.floor(index / count);
  const offset = index - decade * count;
  const mantissa = mantissasX100[offset];
  if (mantissa === undefined) {
    throw new RangeError(`Series index ${index} produced out-of-range offset ${offset}.`);
  }
  return scaleSeriesMantissa(mantissa, decade);
}

interface SeriesBracket {
  readonly lowerIdx: number;
  readonly lowerVal: number;
  readonly upperIdx: number;
  readonly upperVal: number;
}

/**
 * Finds adjacent series indices such that `lowerVal <= value < upperVal`.
 */
function bracketSeriesValue(value: number, mantissasX100: readonly number[]): SeriesBracket {
  const count = mantissasX100.length;
  const approxDecade = Math.floor(Math.log10(value));
  const minDecade = Math.max(MIN_SERIES_DECADE, approxDecade - 1);
  const maxDecade = Math.min(MAX_SERIES_DECADE, approxDecade + 1);

  let lo = minDecade * count;
  let hi = (maxDecade + 1) * count - 1;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const midVal = seriesValueAtIndex(mantissasX100, mid);
    if (midVal <= value) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const lowerIdx = hi;
  const upperIdx = hi + 1;
  return {
    lowerIdx,
    lowerVal: seriesValueAtIndex(mantissasX100, lowerIdx),
    upperIdx,
    upperVal: seriesValueAtIndex(mantissasX100, upperIdx),
  };
}

function compareByRelativeDistanceThenValue(
  a: number,
  b: number,
  nominalValue: number
): number {
  const distA = Math.abs(a - nominalValue) / nominalValue;
  const distB = Math.abs(b - nominalValue) / nominalValue;
  if (Math.abs(distA - distB) > REL_DISTANCE_TIE_EPS) {
    return distA - distB;
  }
  return a - b;
}

/**
 * Returns the immutable decade base mantissas for the requested IEC 60063 series.
 */
export function getSeriesBaseValues(series: StandardSeries): readonly number[] {
  return series === "E24" ? E24_BASE_VALUES : E96_BASE_VALUES;
}

/**
 * Generates all IEC 60063 standard values in `series` within the inclusive range
 * `[minValue, maxValue]`, spanning arbitrary decades, deduplicated and strictly sorted ascending.
 */
export function generateSeriesValues(
  series: StandardSeries,
  minValue: number,
  maxValue: number
): number[] {
  assertPositiveFinite(minValue, "minValue");
  assertPositiveFinite(maxValue, "maxValue");
  if (minValue > maxValue) {
    throw new RangeError(
      `minValue (${minValue}) must be less than or equal to maxValue (${maxValue}).`
    );
  }

  const mantissasX100 = getMantissasX100(series);
  const startDecade = Math.max(MIN_SERIES_DECADE, Math.floor(Math.log10(minValue)) - 1);
  const endDecade = Math.min(MAX_SERIES_DECADE, Math.ceil(Math.log10(maxValue)) + 1);

  const values: number[] = [];
  for (let decade = startDecade; decade <= endDecade; decade++) {
    for (const mantissa of mantissasX100) {
      const value = scaleSeriesMantissa(mantissa, decade);
      if (!Number.isFinite(value) || value <= 0) {
        continue;
      }
      if (value < minValue) {
        continue;
      }
      if (value > maxValue) {
        return values;
      }
      const prev = values[values.length - 1];
      if (prev === undefined || value > prev) {
        values.push(value);
      }
    }
  }

  return values;
}

/**
 * Finds the nearest IEC 60063 value in `series` to `value`, breaking exact
 * relative-distance ties deterministically toward the smaller value.
 */
export function findNearestSeriesValue(value: number, series: StandardSeries): number {
  assertPositiveFinite(value, "value");
  const mantissasX100 = getMantissasX100(series);
  const { lowerVal, upperVal } = bracketSeriesValue(value, mantissasX100);
  return compareByRelativeDistanceThenValue(lowerVal, upperVal, value) <= 0
    ? lowerVal
    : upperVal;
}

/**
 * Checks whether `value` belongs to `series` within `relTol` (default `1e-9`).
 */
export function isStandardSeriesValue(
  value: number,
  series: StandardSeries,
  relTol: number = DEFAULT_SERIES_REL_TOL
): boolean {
  if (!Number.isFinite(relTol) || relTol < 0) {
    throw new RangeError(`relTol must be a finite non-negative number (got ${relTol}).`);
  }
  if (!Number.isFinite(value) || value <= 0) {
    return false;
  }
  const nearest = findNearestSeriesValue(value, series);
  return Math.abs(value - nearest) / nearest <= relTol;
}

/**
 * Returns deterministic nearby IEC 60063 E24/E96 standard values around `nominalValue`
 * across decade boundaries, honoring optional `[min, max]`, `maxPerSide`, and `includeNominal`.
 * Results are sorted deterministically by relative distance from `nominalValue`, then value ascending.
 */
export function findNeighborSeriesValues(
  nominalValue: number,
  series: StandardSeries,
  options: NeighborSeriesOptions = {}
): number[] {
  assertPositiveFinite(nominalValue, "nominalValue");

  const {
    min,
    max,
    maxPerSide = DEFAULT_NEIGHBOR_MAX_PER_SIDE,
    includeNominal = false,
    nominalRelTol = DEFAULT_SERIES_REL_TOL,
  } = options;

  if (min !== undefined) {
    assertPositiveFinite(min, "options.min");
  }
  if (max !== undefined) {
    assertPositiveFinite(max, "options.max");
  }
  if (min !== undefined && max !== undefined && min > max) {
    throw new RangeError(`options.min (${min}) must be <= options.max (${max}).`);
  }
  if (
    maxPerSide !== Number.POSITIVE_INFINITY &&
    (!Number.isInteger(maxPerSide) || maxPerSide < 0)
  ) {
    throw new RangeError(
      `options.maxPerSide must be a non-negative integer or Infinity (got ${maxPerSide}).`
    );
  }
  if (maxPerSide === Number.POSITIVE_INFINITY && (min === undefined || max === undefined)) {
    throw new RangeError(
      "options.maxPerSide cannot be Infinity unless both options.min and options.max are provided."
    );
  }
  if (!Number.isFinite(nominalRelTol) || nominalRelTol < 0) {
    throw new RangeError(
      `options.nominalRelTol must be a finite non-negative number (got ${nominalRelTol}).`
    );
  }

  const mantissasX100 = getMantissasX100(series);
  const count = mantissasX100.length;
  const minIndexLimit = MIN_SERIES_DECADE * count;
  const maxIndexLimit = (MAX_SERIES_DECADE + 1) * count - 1;

  const bracket = bracketSeriesValue(nominalValue, mantissasX100);
  const lowerMatches =
    Math.abs(nominalValue - bracket.lowerVal) / bracket.lowerVal <= nominalRelTol;
  const upperMatches =
    Math.abs(nominalValue - bracket.upperVal) / bracket.upperVal <= nominalRelTol;

  let nominalIdx: number | undefined;
  if (lowerMatches && upperMatches) {
    nominalIdx =
      compareByRelativeDistanceThenValue(bracket.lowerVal, bracket.upperVal, nominalValue) <= 0
        ? bracket.lowerIdx
        : bracket.upperIdx;
  } else if (lowerMatches) {
    nominalIdx = bracket.lowerIdx;
  } else if (upperMatches) {
    nominalIdx = bracket.upperIdx;
  }

  const candidates: number[] = [];
  const seen = new Set<number>();

  const pushIfUnique = (val: number): void => {
    if (!seen.has(val)) {
      seen.add(val);
      candidates.push(val);
    }
  };

  if (includeNominal && nominalIdx !== undefined) {
    const nominalStdVal = seriesValueAtIndex(mantissasX100, nominalIdx);
    if (
      (min === undefined || nominalStdVal >= min) &&
      (max === undefined || nominalStdVal <= max)
    ) {
      pushIfUnique(nominalStdVal);
    }
  }

  if (maxPerSide > 0) {
    // Lower side: standard values strictly below nominalValue (or below nominalIdx)
    let downIdx = nominalIdx !== undefined ? nominalIdx - 1 : bracket.lowerIdx;
    if (max !== undefined && downIdx >= minIndexLimit) {
      const startDownVal = seriesValueAtIndex(mantissasX100, downIdx);
      if (startDownVal > max) {
        downIdx = Math.min(downIdx, bracketSeriesValue(max, mantissasX100).lowerIdx);
      }
    }

    let takenDown = 0;
    while (takenDown < maxPerSide && downIdx >= minIndexLimit) {
      const val = seriesValueAtIndex(mantissasX100, downIdx);
      downIdx -= 1;
      if (max !== undefined && val > max) {
        continue;
      }
      if (min !== undefined && val < min) {
        break;
      }
      pushIfUnique(val);
      takenDown += 1;
    }

    // Upper side: standard values strictly above nominalValue (or above nominalIdx)
    let upIdx = nominalIdx !== undefined ? nominalIdx + 1 : bracket.upperIdx;
    if (min !== undefined && upIdx <= maxIndexLimit) {
      const startUpVal = seriesValueAtIndex(mantissasX100, upIdx);
      if (startUpVal < min) {
        const minBracket = bracketSeriesValue(min, mantissasX100);
        const jumpIdx = minBracket.lowerVal >= min ? minBracket.lowerIdx : minBracket.upperIdx;
        upIdx = Math.max(upIdx, jumpIdx);
      }
    }

    let takenUp = 0;
    while (takenUp < maxPerSide && upIdx <= maxIndexLimit) {
      const val = seriesValueAtIndex(mantissasX100, upIdx);
      upIdx += 1;
      if (min !== undefined && val < min) {
        continue;
      }
      if (max !== undefined && val > max) {
        break;
      }
      pushIfUnique(val);
      takenUp += 1;
    }
  }

  candidates.sort((a, b) => compareByRelativeDistanceThenValue(a, b, nominalValue));
  return candidates;
}

/**
 * Formats a normalized positive scientific string (`d` or `d.ddd`) shifted by
 * `shift` powers of 10 using pure decimal string positioning (no FP division).
 */
function formatShiftedDecimal(sigStr: string, shift: number): string {
  const dotIdx = sigStr.indexOf(".");
  const digits = dotIdx >= 0 ? sigStr.slice(0, dotIdx) + sigStr.slice(dotIdx + 1) : sigStr;
  const decimalPos = (dotIdx >= 0 ? dotIdx : sigStr.length) + shift;

  let formatted: string;
  if (decimalPos <= 0) {
    formatted = `0.${"0".repeat(-decimalPos)}${digits}`;
  } else if (decimalPos >= digits.length) {
    formatted = `${digits}${"0".repeat(decimalPos - digits.length)}`;
  } else {
    formatted = `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }

  if (formatted.includes(".")) {
    formatted = formatted.replace(/\.?0+$/, "");
  }
  return formatted;
}

/**
 * Formats a physical passive component value using clean SI engineering prefixes
 * (e.g. `910 Ω`, `1 kΩ`, `4.7 kΩ`, `100 nF`, `1 µF`) without floating-point artifacts.
 */
export function formatStandardValue(value: number, unit: StandardComponentUnit): string {
  if (!Number.isFinite(value)) {
    throw new RangeError(`value must be a finite number (got ${value}).`);
  }
  const unitSymbol = UNIT_SYMBOLS[unit];
  if (value === 0) {
    return `0 ${unitSymbol}`;
  }

  const sign = value < 0 ? "-" : "";
  const cleaned = Number(Math.abs(value).toPrecision(6));
  const [sigStr = "0", expStr = "0"] = cleaned.toExponential().split("e");
  const exp = Number.parseInt(expStr, 10);

  const rawPrefixExp = Math.floor(exp / 3) * 3;
  const clampedPrefixExp = Math.max(-15, Math.min(12, rawPrefixExp));
  const shift = exp - clampedPrefixExp;

  // Fall back to clean scientific notation only for extreme magnitudes outside [1e-18, 1e18).
  if (shift < -3 || shift > 5) {
    return `${sign}${cleaned.toExponential()} ${unitSymbol}`;
  }

  const prefix = SI_ENGINEERING_PREFIXES[clampedPrefixExp] ?? "";
  const numberPart = formatShiftedDecimal(sigStr, shift);
  return `${sign}${numberPart} ${prefix}${unitSymbol}`;
}
