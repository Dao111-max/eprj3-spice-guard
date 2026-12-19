import type { ComponentIR, ToleranceSpec } from "../core/index.js";

const units = {
  temperature: "°?\\s*C|摄氏度",
  period: "ms|us|μs|毫秒|微秒|秒|seconds?|secs?|s",
  frequency: "MHz|kHz|Hz|千赫兹?|赫兹?",
  voltage: "mV|V|毫伏|伏特?",
  load: "k\\s*(?:Ω|ohms?)|Ω|ohms?|千欧姆?|欧姆?",
  current: "mA|μA|uA|A|毫安|微安|安培?",
};

type Quantity = keyof typeof units;
export type Range = { min: number; max: number };
type Consume = (matched: string) => void;
const number = String.raw`([+-]?(?:\d+(?:\.\d+)?|\.\d+))`;
const separator = String.raw`(?:~|-|–|—|…|\.\.|至|到|to|and|->|→)`;

function scale(value: string, unit: string): number {
  const u = unit.trim().toLowerCase();
  if (/^mhz/.test(u)) return Number(value + "e6");
  if (/^(?:k|千)/.test(u)) return Number(value + "e3");
  if (/^(?:m|毫)/.test(u)) return Number(value + "e-3");
  if (/^(?:u|μ|微)/.test(u)) return Number(value + "e-6");
  return Number(value);
}

/** A shared trailing unit applies to both endpoints. Never consume the number in a designator. */
export function readRange(text: string, kind: Quantity, consume: Consume, prefix = ""): Range | undefined {
  const unit = `(${units[kind]})(?![a-z0-9_])`;
  const first = String.raw`(?<![\w.])${number}\s*(?:${unit})?\s*`;
  const last = String.raw`\s*${number}\s*`;
  const match = text.match(new RegExp(prefix + first + separator + last + unit, "i"));
  if (match) {
    consume(match[0]);
    const [, a, u, b, v] = match;
    return { min: scale(a!, u ?? v!), max: scale(b!, v!) };
  }
  const bracket = text.match(new RegExp(prefix + String.raw`\[\s*${number}\s*,\s*${number}\s*\]\s*${unit}`, "i"));
  if (!bracket) return;
  consume(bracket[0]);
  return { min: scale(bracket[1]!, bracket[3]!), max: scale(bracket[2]!, bracket[3]!) };
}

export function measurementTime(text: string, consume: Consume): number | undefined {
  const pattern = String.raw`${number}\s*(${units.period})(?!\w)`;
  const match = text.match(new RegExp(String.raw`(?:\bat|t\s*=|在)\s*${pattern}`, "i"))
    ?? text.match(new RegExp(String.raw`${pattern}\s*(?:时|处)`, "i"));
  if (!match) return;
  consume(match[0]);
  return scale(match[1]!, match[2]!);
}

function symmetricBounds(text: string, kind: Quantity, consume: Consume, prefix = ""): Range | undefined {
  const pattern = String.raw`(?<![\w.])${number}\s*(${units[kind]})\s*±\s*${number}\s*(%|${units[kind]})`;
  const match = text.match(new RegExp(prefix + pattern, "i"));
  if (!match) return undefined;
  consume(match[0]);
  const center = scale(match[1]!, match[2]!);
  const delta = match[4] === "%" ? Math.abs(center) * Number(match[3]) / 100 : scale(match[3]!, match[4]!);
  return { min: Number((center - delta).toPrecision(14)), max: Number((center + delta).toPrecision(14)) };
}

export function readBounds(text: string, kind: Quantity, consume: Consume): Partial<Range> | undefined {
  const both = readRange(text, kind, consume) ?? symmetricBounds(text, kind, consume);
  if (both) return both;
  const limit = (tokens: string) => {
    const pattern = String.raw`(?:${tokens})\s*(?:为|是|:)?\s*${number}\s*(${units[kind]})(?![\w])`;
    const match = text.match(new RegExp(pattern, "i"));
    if (!match) return;
    consume(match[0]);
    return scale(match[1]!, match[2]!);
  };
  const min = limit(">=?|≥|不低于|至少|下限|大于等于|最低|at least|above|minimum|min");
  const max = limit("<=?|≤|不高于|不超过|上限|至多|小于等于|最高|at most|below|maximum|max");
  if (min !== undefined || max !== undefined) return { min, max };
  return undefined;
}

const supply = /(?:供电|电源|电池|输入|VBAT|VCC|VDD|VIN\b|supply|battery|input)\s*(?:电压|voltage)?\s*(?:范围|边界|range|boundary)?\s*[:=为]?\s*(?:从|from\s+)?/i;
const nominal = /(?:标称|nominal)\s*(?:电压|voltage)?\s*[:=为]?\s*/i;

function voltageAfter(text: string, prefix: RegExp, consume: Consume): number | undefined {
  const match = text.match(new RegExp(prefix.source + String.raw`${number}\s*(${units.voltage})(?!\w)`, "i"));
  if (!match) return;
  consume(match[0]);
  return scale(match[1]!, match[2]!);
}

export function readSupply(text: string, fallback: number | undefined, consume: Consume) {
  const interval = readRange(text, "voltage", consume, supply.source);
  const range = interval ?? symmetricBounds(text, "voltage", consume, supply.source);
  if (!range) {
    const setting = voltageAfter(text, supply, consume);
    return { voltage: setting ?? fallback, explicit: setting !== undefined };
  }
  const { min, max } = range;
  const requested = voltageAfter(text, nominal, consume);
  const inRange = interval && fallback && min <= fallback && fallback <= max;
  const voltage = requested ?? (inRange ? fallback : (min + max) / 2);
  const valid = min > 0 && min < max && voltage >= min && voltage <= max;
  return { voltage, explicit: true, valid, scales: { min: min / voltage, max: max / voltage } };
}

// A valid primary target cannot excuse a second, unsupported constraint. Consume
// one occurrence per mapping, so a duplicate condition is still visible here.
export class Constraints {
  constructor(public remaining: string) {}

  consume = (matched: string) => {
    this.remaining = this.remaining.replace(matched, " ");
  };

  hasUnmappedNumbers(): boolean {
    const value = String.raw`(?<![\w.])${number}\s*`;
    const quantity = new RegExp(value + `(?:${Object.values(units).join("|")}|%|dB|W|°F|度)(?!\\w)`, "i");
    const interval = new RegExp(value + separator + String.raw`\s*${number}`, "i");
    const limit = /(?:[≥≤<>]|至少|至多|不低于|不高于|不超过|上限|下限|at (?:least|most)|above|below)\s*[:=为]?\s*[+\-.\d]/i;
    return quantity.test(this.remaining) || interval.test(this.remaining) || limit.test(this.remaining);
  }
}

export function readSampleCount(text: string): number | undefined {
  const after = text.match(/(?:蒙特卡[洛罗]|monte[ -]?carlo|\bmc)\s*(?:仿真|分析|采样|样本数|次数|samples?)?\s*[:=]?\s*(\d+)(?![\w.%])/i);
  const before = text.match(/(?<![\w.])(\d+)\s*(?:次|个?样本|组|[- ]?(?:monte[ -]?carlo|mc\b|samples?|runs?|trials?))/i);
  const raw = after?.[1] ?? before?.[1];
  return raw ? Number(raw) : undefined;
}

export type Variation = ToleranceSpec & { ref: string };

// Preserve explicit per-reference > component class > general > schematic precedence.
export function readVariations(text: string, components: readonly ComponentIR[], consume: Consume) {
  const overrides = new Map<string, number>();
  const pattern = /(?:([RC](?:\d+|_[A-Z0-9_]+)|电容|电阻|capacitors?|resistors?)\s*)?(?:容差|误差|tolerances?)?\s*[:=]?\s*±\s*(\d+(?:\.\d+)?)\s*%/gi;
  const withoutTargets = text.replace(/\d\s*(?:[mk]?(?:Hz|V|s)|秒|伏)\s*±\s*\d+(?:\.\d+)?\s*%/gi, "");
  for (const match of withoutTargets.matchAll(pattern)) {
    consume(match[0]);
    const name = match[1]?.toUpperCase() ?? "*";
    const key = /电容|CAPACITOR/.test(name) ? "capacitor" : /电阻|RESISTOR/.test(name) ? "resistor" : name;
    const width = Number(match[2]) / 100;
    if (overrides.has(key) && overrides.get(key) !== width) return { vary: [], unknown: true };
    overrides.set(key, width);
  }
  const result: Variation[] = [];
  for (const { ref, kind, tolerance } of components) {
    if (kind !== "resistor" && kind !== "capacitor") continue;
    const explicit = overrides.get(ref.toUpperCase()) ?? overrides.get(kind) ?? overrides.get("*");
    const relativeHalfWidth = explicit ?? tolerance?.value;
    if (relativeHalfWidth === undefined) continue;
    result.push({ ref, distribution: "uniform", relativeHalfWidth, source: explicit === undefined ? "schematic" : "spec" });
  }
  const unknown = [...overrides.keys()].some(key =>
    /^[RC](?:\d|_)/.test(key) && !components.some(c => c.ref.toUpperCase() === key));
  return { vary: result, unknown };
}
