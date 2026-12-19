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
export function readRange(text: string, kind: Quantity): Range | undefined {
  const unit = `(${units[kind]})(?![a-z0-9_])`;
  const first = String.raw`(?<![\w.])${number}\s*(?:${unit})?\s*`;
  const last = String.raw`\s*${number}\s*`;
  const match = text.match(new RegExp(first + separator + last + unit, "i"));
  if (match) {
    const [, a, u, b, v] = match;
    return { min: scale(a!, u ?? v!), max: scale(b!, v!) };
  }
  const bracket = text.match(new RegExp(String.raw`\[\s*${number}\s*,\s*${number}\s*\]\s*${unit}`, "i"));
  if (bracket) return { min: scale(bracket[1]!, bracket[3]!), max: scale(bracket[2]!, bracket[3]!) };
  return undefined;
}

export function measurementTime(text: string): number | undefined {
  const pattern = String.raw`${number}\s*(${units.period})(?!\w)`;
  const match = text.match(new RegExp(String.raw`(?:\bat|t\s*=|在)\s*${pattern}`, "i"))
    ?? text.match(new RegExp(String.raw`${pattern}\s*(?:时|处)`, "i"));
  return match && match[1] && match[2] ? scale(match[1], match[2]) : undefined;
}

function symmetricBounds(text: string, kind: Quantity): Range | undefined {
  const pattern = String.raw`(?<![\w.])${number}\s*(${units[kind]})\s*±\s*${number}\s*(%|${units[kind]})`;
  const match = text.match(new RegExp(pattern, "i"));
  if (!match) return undefined;
  const center = scale(match[1]!, match[2]!);
  const delta = match[4] === "%" ? Math.abs(center) * Number(match[3]) / 100 : scale(match[3]!, match[4]!);
  return { min: Number((center - delta).toPrecision(14)), max: Number((center + delta).toPrecision(14)) };
}

export function readBounds(text: string, kind: Quantity): Partial<Range> | undefined {
  const both = readRange(text, kind) ?? symmetricBounds(text, kind);
  if (both) return both;
  const limit = (tokens: string) => {
    const pattern = String.raw`(?:${tokens})\s*(?:为|是|:)?\s*${number}\s*(${units[kind]})(?![\w])`;
    const match = text.match(new RegExp(pattern, "i"));
    return match ? scale(match[1]!, match[2]!) : undefined;
  };
  const min = limit(">=?|≥|不低于|至少|下限|大于等于|最低|at least|above|minimum|min");
  const max = limit("<=?|≤|不高于|不超过|上限|至多|小于等于|最高|at most|below|maximum|max");
  if (min !== undefined || max !== undefined) return { min, max };
  return undefined;
}

export function readSampleCount(text: string): number | undefined {
  const after = text.match(/(?:蒙特卡[洛罗]|monte[ -]?carlo|\bmc)\s*(?:仿真|分析|采样|样本数|次数|samples?)?\s*[:=]?\s*(\d+)(?![\w.%])/i);
  const before = text.match(/(?<![\w.])(\d+)\s*(?:次|个?样本|组|[- ]?(?:monte[ -]?carlo|mc\b|samples?|runs?|trials?))/i);
  const raw = after?.[1] ?? before?.[1];
  return raw ? Number(raw) : undefined;
}

export type Variation = ToleranceSpec & { ref: string };

// Preserve explicit per-reference > component class > general > schematic precedence.
export function readVariations(text: string, components: readonly ComponentIR[]) {
  const overrides = new Map<string, number>();
  const pattern = /(?:([RC](?:\d+|_[A-Z0-9_]+)|电容|电阻|capacitors?|resistors?)\s*)?(?:容差|误差|tolerances?)?\s*[:=]?\s*±\s*(\d+(?:\.\d+)?)\s*%/gi;
  const withoutTargets = text.replace(/\d\s*(?:[mk]?(?:Hz|V|s)|秒|伏)\s*±\s*\d+(?:\.\d+)?\s*%/gi, "");
  for (const match of withoutTargets.matchAll(pattern)) {
    const name = match[1]?.toUpperCase() ?? "*";
    const key = /电容|CAPACITOR/.test(name) ? "capacitor" : /电阻|RESISTOR/.test(name) ? "resistor" : name;
    overrides.set(key, Number(match[2]) / 100);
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
