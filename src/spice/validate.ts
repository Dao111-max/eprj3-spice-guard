import {
  createDiagnostic,
  findUnsafeSpiceDirectives,
  hasErrorDiagnostics,
  resolveGroundSpec,
  validateSimSpec,
  type CircuitIR,
  type ComponentIR,
  type ComponentPinIR,
  type Diagnostic,
  type MissingModelTemplate,
  type SimSpec,
  type SubstitutionSpec,
} from "../core/index.js";
import {
  generateSubcktTemplate,
  getBuiltInModelByName,
  isNonSimulatableComponent,
  parseSubcktHeader,
  resolveBuiltInModel,
  resolveModelPinOrder,
  resolveSubcktPinOrder,
  type SpiceModelDescriptor,
  type SpicePinDescriptor,
} from "./models.js";

export type ResolvedComponentMode =
  | "builtin"
  | "subckt-substitution"
  | "resistor-substitution"
  | "source-substitution"
  | "short-substitution"
  | "open-substitution";

export interface ResolvedComponentPlan {
  readonly component: ComponentIR;
  readonly mode: ResolvedComponentMode;
  readonly descriptor?: SpiceModelDescriptor;
  readonly substitution?: SubstitutionSpec;
  readonly orderedPins: readonly ComponentPinIR[];
  readonly subcktName?: string;
  readonly subcktDefinition?: string;
  readonly numericValue?: number;
}

export interface PreflightValidationResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly resolvedGroundNets: readonly string[];
  readonly resolvedComponents: readonly ResolvedComponentPlan[];
}

const DEFAULT_GROUND_CANDIDATES = ["GND", "0", "AGND", "DGND", "PGND", "VSS"] as const;

const POWER_PIN_NAME_REGEX =
  /^(VCC|VDD|V\+|VS\+|VCC\+|AVCC|DVCC|PVCC|VPWR|VEE|VSS|V-|VS-|VCC-|GND|AGND|DGND|PGND|GROUND)$/i;

const EMBEDDED_ANALYSIS_DIRECTIVE_PATTERNS: ReadonlyArray<{
  readonly directive: string;
  readonly pattern: RegExp;
}> = [
  { directive: ".tran", pattern: /^\.tran(?:\s|$)/i },
  { directive: ".ac", pattern: /^\.ac(?:\s|$)/i },
  { directive: ".dc", pattern: /^\.dc(?:\s|$)/i },
  { directive: ".op", pattern: /^\.op(?:\s|$)/i },
  { directive: ".noise", pattern: /^\.noise(?:\s|$)/i },
];

const SIMPLE_QUANTITY_MULTIPLIERS: Readonly<Record<string, number>> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  μ: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  meg: 1e6,
  M: 1e6,
  G: 1e9,
  g: 1e9,
  T: 1e12,
};

/**
 * Fallback parser for simple passive/source values when `component.parsedValue` is not pre-populated.
 */
export function parseFallbackNumericValue(raw: string | number | undefined): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  // Extract leading value token (e.g. "4.7kΩ ±1%" -> "4.7kΩ", "100nF/50V" -> "100nF")
  const firstToken = trimmed.split(/[\s/,;±]/)[0] ?? "";
  if (!firstToken) {
    return undefined;
  }

  // European shorthand: 4k7, 5R1, 2u2
  const rkmMatch = firstToken.match(/^([+-]?\d+)(meg|[fpnuµμmkKMGRr])(\d+)$/i);
  if (rkmMatch) {
    const whole = rkmMatch[1] ?? "";
    const sym = rkmMatch[2] ?? "";
    const frac = rkmMatch[3] ?? "";
    const num = Number(`${whole}.${frac}`);
    if (!Number.isFinite(num)) return undefined;
    if (sym === "R" || sym === "r") return num;
    const mult =
      sym.toLowerCase() === "meg"
        ? 1e6
        : SIMPLE_QUANTITY_MULTIPLIERS[sym] ?? SIMPLE_QUANTITY_MULTIPLIERS[sym.toLowerCase()];
    return mult !== undefined ? num * mult : undefined;
  }

  // Standard value + optional SI prefix + optional unit (case-sensitive prefix so "10F" != femto)
  const match = firstToken.match(
    /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(meg|MEG|Meg|[fpnuµμmkKMGT])?(?:Ω|ohms?|OHMS?|R|r|F|H|V|A)?$/
  );
  if (!match) {
    return undefined;
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num)) {
    return undefined;
  }
  const prefix = match[2];
  if (!prefix) {
    return num;
  }
  if (prefix.toLowerCase() === "meg") {
    return num * 1e6;
  }
  const mult = SIMPLE_QUANTITY_MULTIPLIERS[prefix];
  return mult !== undefined ? num * mult : undefined;
}

function findEmbeddedAnalysisDirectives(spiceText: string): string[] {
  const found: string[] = [];
  const lines = spiceText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const trimmed = rawLine.trimStart();
    if (trimmed.startsWith("*")) continue;
    const stripped = trimmed.replace(/;.*$/, "").trim();
    if (!stripped) continue;
    for (const entry of EMBEDDED_ANALYSIS_DIRECTIVE_PATTERNS) {
      if (entry.pattern.test(stripped) && !found.includes(entry.directive)) {
        found.push(entry.directive);
      }
    }
  }
  return found;
}

function extractProbeReferences(probe: string): {
  readonly kind: "voltage" | "current" | "unknown";
  readonly targets: readonly string[];
} {
  const trimmed = probe.trim();
  const voltMatch = trimmed.match(/^v[mpdri]?b?\(\s*([^,\s)]+)(?:\s*,\s*([^,\s)]+))?\s*\)$/i);
  if (voltMatch) {
    const targets: string[] = [];
    if (voltMatch[1]) targets.push(voltMatch[1].trim());
    if (voltMatch[2]) targets.push(voltMatch[2].trim());
    return { kind: "voltage", targets };
  }
  const currMatch = trimmed.match(/^i[mpdri]?b?\(\s*([^,\s)]+)\s*\)$/i);
  if (currMatch && currMatch[1]) {
    return { kind: "current", targets: [currMatch[1].trim()] };
  }
  return { kind: "unknown", targets: [] };
}

function resolveGroundNets(
  ir: CircuitIR,
  spec?: SimSpec
): {
  readonly expectedNames: readonly string[];
  readonly matchedNets: readonly string[];
} {
  const expectedNames = spec
    ? (() => {
        const resolved = resolveGroundSpec(spec.ground);
        return [resolved.net, ...resolved.aliases];
      })()
    : [...DEFAULT_GROUND_CANDIDATES];

  const expectedLower = new Set(expectedNames.map((n) => n.trim().toLowerCase()));
  const matchedNets: string[] = [];

  for (const net of ir.nets) {
    const nameMatch = expectedLower.has(net.name.trim().toLowerCase());
    const normMatch = expectedLower.has(net.normalizedName.trim().toLowerCase());
    const labelMatch = net.labels.some((lbl) => expectedLower.has(lbl.trim().toLowerCase()));
    const flagMatch = spec === undefined && net.isGround;

    if (nameMatch || normMatch || labelMatch || flagMatch) {
      matchedNets.push(net.name);
    }
  }

  return { expectedNames, matchedNets };
}

function validatePinConnections(
  component: ComponentIR,
  pinsToCheck: readonly ComponentPinIR[],
  descriptorPins: readonly SpicePinDescriptor[] | undefined,
  isActiveIc: boolean,
  diagnostics: Diagnostic[]
): void {
  for (let idx = 0; idx < pinsToCheck.length; idx++) {
    const pin = pinsToCheck[idx];
    if (!pin) continue;
    const descPin = descriptorPins?.[idx];
    const isPowerPin =
      descPin?.role === "power" ||
      descPin?.role === "ground" ||
      (isActiveIc && POWER_PIN_NAME_REGEX.test(pin.pinName.trim()));
    const isOptional = descPin?.optional === true;

    const hasConnectedNet = pin.connection === "connected" && Boolean(pin.netName?.trim());
    if (hasConnectedNet) {
      continue;
    }

    if (isPowerPin && isActiveIc) {
      diagnostics.push(
        createDiagnostic({
          code: "MISSING_POWER_CONNECTION",
          severity: "error",
          stage: "preflight",
          ref: component.ref,
          location: component.source,
          message: `Active component "${component.ref}" power/ground pin ${pin.pinNumber} ("${pin.pinName}") is unconnected (${pin.connection}).`,
          suggestion: `Connect pin ${pin.pinNumber} ("${pin.pinName}") on "${component.ref}" to a valid power or ground rail.`,
          details: {
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
            connection: pin.connection,
          },
        })
      );
      continue;
    }

    // Explicit No-Connect markers on non-power pins are intentional and never flagged as floating.
    if (pin.connection === "explicit-nc") {
      continue;
    }

    diagnostics.push(
      createDiagnostic({
        code: "FLOATING_NODE",
        severity: isOptional ? "warning" : "error",
        stage: "preflight",
        ref: component.ref,
        location: component.source,
        message: `Component "${component.ref}" pin ${pin.pinNumber} ("${pin.pinName}") is floating (not connected to any net).`,
        suggestion: isOptional
          ? `Connect optional pin ${pin.pinNumber} ("${pin.pinName}") or place an explicit NC marker.`
          : `Wire pin ${pin.pinNumber} ("${pin.pinName}") to a net or mark it as explicit NC if unused.`,
        details: {
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
          optional: isOptional,
        },
      })
    );
  }
}

function selectTwoSubstitutionPins(
  component: ComponentIR,
  substitution: SubstitutionSpec
): { readonly ok: boolean; readonly pins: readonly ComponentPinIR[]; readonly reason?: string } {
  if (substitution.pinMap && Object.keys(substitution.pinMap).length > 0) {
    const selected: ComponentPinIR[] = [];
    for (const [k, v] of Object.entries(substitution.pinMap)) {
      const matchByKey = component.pins.find(
        (p) =>
          p.pinNumber.trim().toLowerCase() === k.trim().toLowerCase() ||
          p.pinName.trim().toLowerCase() === k.trim().toLowerCase()
      );
      const matchByVal = component.pins.find(
        (p) =>
          p.pinNumber.trim().toLowerCase() === v.trim().toLowerCase() ||
          p.pinName.trim().toLowerCase() === v.trim().toLowerCase()
      );
      const pin = matchByKey ?? matchByVal;
      if (!pin) {
        return {
          ok: false,
          pins: [],
          reason: `Substitution pinMap entry "${k}" -> "${v}" does not match any pin on "${component.ref}".`,
        };
      }
      if (!selected.includes(pin)) {
        selected.push(pin);
      }
    }
    if (selected.length !== 2) {
      return {
        ok: false,
        pins: [],
        reason: `Substitution kind "${substitution.kind}" for "${component.ref}" requires exactly 2 pins (pinMap selected ${selected.length}).`,
      };
    }
    return { ok: true, pins: selected };
  }

  if (component.pins.length !== 2) {
    return {
      ok: false,
      pins: [],
      reason: `Substitution kind "${substitution.kind}" for "${component.ref}" requires 2 pins, but component has ${component.pins.length}. Provide pinMap to pick 2 pins.`,
    };
  }
  const sorted = [...component.pins].sort((a, b) =>
    a.pinNumber.localeCompare(b.pinNumber, undefined, { numeric: true })
  );
  return { ok: true, pins: sorted };
}

function validateSpecCrossReferences(
  ir: CircuitIR,
  spec: SimSpec,
  groundCandidates: readonly string[],
  hasGround: boolean,
  componentByRef: ReadonlyMap<string, ComponentIR>,
  netLookup: ReadonlySet<string>,
  diagnostics: Diagnostic[]
): void {
  const groundCandidateSet = new Set(groundCandidates.map((g) => g.trim().toLowerCase()));
  const declaredSourceNames = new Set<string>();

  for (const comp of ir.components) {
    if (comp.kind === "source") {
      declaredSourceNames.add(comp.ref.trim().toLowerCase());
    }
  }
  for (const sub of spec.substitutions ?? []) {
    if (sub.kind === "source") {
      declaredSourceNames.add(sub.ref.trim().toLowerCase());
    }
  }

  for (const src of spec.sources ?? []) {
    declaredSourceNames.add(src.name.trim().toLowerCase());
    for (const [role, netName] of [
      ["posNet", src.posNet],
      ["negNet", src.negNet],
    ] as const) {
      const lower = netName.trim().toLowerCase();
      const isExpectedGround = groundCandidateSet.has(lower);
      if (!netLookup.has(lower) && !(isExpectedGround && !hasGround)) {
        diagnostics.push(
          createDiagnostic({
            code: "UNKNOWN_SPEC_REFERENCE",
            severity: "error",
            stage: "preflight",
            ref: src.name,
            net: netName,
            message: `Source "${src.name}" references unknown ${role} net "${netName}" not present in schematic.`,
            suggestion: `Use an existing schematic net name (available: ${ir.nets.map((n) => n.name).join(", ") || "none"}).`,
            details: { sourceName: src.name, field: role, net: netName },
          })
        );
      }
    }
  }

  for (const sw of spec.switches ?? []) {
    if (!componentByRef.has(sw.ref.trim().toLowerCase())) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: sw.ref,
          message: `Switch declaration references unknown component "${sw.ref}" not present in schematic.`,
          details: { section: "switches", ref: sw.ref },
        })
      );
    }
  }

  for (const sub of spec.substitutions ?? []) {
    if (!componentByRef.has(sub.ref.trim().toLowerCase())) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: sub.ref,
          message: `Substitution references unknown component "${sub.ref}" not present in schematic.`,
          details: { section: "substitutions", ref: sub.ref },
        })
      );
    }
  }

  for (const tol of spec.tolerances ?? []) {
    if (tol.ref !== undefined && !componentByRef.has(tol.ref.trim().toLowerCase())) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: tol.ref,
          message: `Tolerance declaration references unknown component "${tol.ref}" not present in schematic.`,
          details: { section: "tolerances", ref: tol.ref },
        })
      );
    }
  }

  for (const entry of spec.temperatureDrift?.components ?? []) {
    if (!componentByRef.has(entry.ref.trim().toLowerCase())) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: entry.ref,
          message: `Temperature drift override references unknown component "${entry.ref}" not present in schematic.`,
          details: { section: "temperatureDrift.components", ref: entry.ref },
        })
      );
    }
  }

  for (const vary of spec.monteCarlo?.vary ?? []) {
    if (!componentByRef.has(vary.ref.trim().toLowerCase())) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: vary.ref,
          message: `Monte Carlo variation references unknown component "${vary.ref}" not present in schematic.`,
          details: { section: "monteCarlo.vary", ref: vary.ref },
        })
      );
    }
  }

  if (spec.analysis.kind === "dc") {
    const dcSrcLower = spec.analysis.source.trim().toLowerCase();
    if (!declaredSourceNames.has(dcSrcLower)) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: spec.analysis.source,
          message: `DC sweep analysis references unknown source "${spec.analysis.source}".`,
          suggestion: "Declare the source in SimSpec.sources or ensure it exists in the schematic.",
          details: { section: "analysis.source", source: spec.analysis.source },
        })
      );
    }
  }

  for (const limit of spec.limits) {
    const probeRef = extractProbeReferences(limit.probe);
    if (probeRef.kind === "voltage") {
      for (const targetNet of probeRef.targets) {
        const lower = targetNet.toLowerCase();
        if (lower === "0" && hasGround) continue;
        if (groundCandidateSet.has(lower)) {
          continue;
        }
        if (!netLookup.has(lower)) {
          diagnostics.push(
            createDiagnostic({
              code: "UNKNOWN_SPEC_REFERENCE",
              severity: "error",
              stage: "preflight",
              net: targetNet,
              message: `Limit probe "${limit.probe}" references unknown net "${targetNet}" not present in schematic.`,
              details: { section: "limits", probe: limit.probe, net: targetNet },
            })
          );
        }
      }
    } else if (probeRef.kind === "current") {
      for (const targetSrc of probeRef.targets) {
        const lower = targetSrc.toLowerCase();
        if (!declaredSourceNames.has(lower) && !componentByRef.has(lower)) {
          diagnostics.push(
            createDiagnostic({
              code: "UNKNOWN_SPEC_REFERENCE",
              severity: "error",
              stage: "preflight",
              ref: targetSrc,
              message: `Limit probe "${limit.probe}" references unknown source/component "${targetSrc}".`,
              details: { section: "limits", probe: limit.probe, ref: targetSrc },
            })
          );
        }
      }
    }
  }
}

/**
 * Pure, solver-free preflight validation of a parsed `CircuitIR` (and optional `SimSpec`).
 * Never instantiates or calls any SPICE solver (`solverCalls === 0` guaranteed).
 */
export function preflightValidate(
  ir: CircuitIR,
  spec?: SimSpec
): PreflightValidationResult {
  const diagnostics: Diagnostic[] = [];
  const missingModelTemplates: MissingModelTemplate[] = [];
  const resolvedComponents: ResolvedComponentPlan[] = [];

  // 1. Reference ground verification
  const { expectedNames: groundCandidates, matchedNets: resolvedGroundNets } = resolveGroundNets(
    ir,
    spec
  );
  const hasGround = resolvedGroundNets.length > 0;

  if (!hasGround) {
    const isolatedNets = ir.nets.map((net) => net.name);
    const primaryGround = groundCandidates[0] ?? "GND";
    diagnostics.push(
      createDiagnostic({
        code: "MISSING_GROUND",
        severity: "error",
        stage: "preflight",
        net: primaryGround,
        message: `Missing reference ground net (${groundCandidates.join(" / ")}). Isolated nets in circuit: ${
          isolatedNets.length > 0 ? isolatedNets.join(", ") : "(none)"
        }.`,
        suggestion: `Connect a ground symbol or label matching "${primaryGround}" to the circuit reference node.`,
        details: {
          expectedGround: groundCandidates,
          isolatedNets,
        },
      })
    );
  }

  // Build lookups for schematic components and nets
  const componentByRef = new Map<string, ComponentIR>();
  for (const comp of ir.components) {
    componentByRef.set(comp.ref.trim().toLowerCase(), comp);
  }

  const netLookup = new Set<string>();
  for (const net of ir.nets) {
    netLookup.add(net.name.trim().toLowerCase());
    netLookup.add(net.normalizedName.trim().toLowerCase());
    for (const label of net.labels) {
      netLookup.add(label.trim().toLowerCase());
    }
  }

  // 2. Spec structural, safety, analysis window, and cross-reference checks
  const substitutionByRef = new Map<string, SubstitutionSpec>();
  const unsafeSubstitutionRefs = new Set<string>();

  if (spec !== undefined) {
    const specCheck = validateSimSpec(spec);
    for (const diag of specCheck.diagnostics) {
      diagnostics.push(diag);
      if (diag.code === "UNSAFE_SPICE_DIRECTIVE" && diag.ref) {
        unsafeSubstitutionRefs.add(diag.ref.trim().toLowerCase());
      }
    }

    // Extra defense-in-depth: block embedded top-level analysis commands inside substitution .subckt
    for (const sub of spec.substitutions ?? []) {
      const refLower = sub.ref.trim().toLowerCase();
      substitutionByRef.set(refLower, sub);
      if (sub.subcktDefinition) {
        const unsafe = findUnsafeSpiceDirectives(sub.subcktDefinition);
        if (unsafe.length > 0) {
          unsafeSubstitutionRefs.add(refLower);
        } else {
          const embeddedAnalysis = findEmbeddedAnalysisDirectives(sub.subcktDefinition);
          if (embeddedAnalysis.length > 0) {
            unsafeSubstitutionRefs.add(refLower);
            diagnostics.push(
              createDiagnostic({
                code: "UNSAFE_SPICE_DIRECTIVE",
                severity: "error",
                stage: "preflight",
                ref: sub.ref,
                message: `Substitution for "${sub.ref}" contains forbidden top-level analysis directive(s) inside .subckt: ${embeddedAnalysis.join(", ")}.`,
                suggestion: "Remove analysis directives from subcktDefinition; configure analysis in SimSpec.analysis.",
                details: { directives: embeddedAnalysis },
              })
            );
          }
        }
      }
    }

    validateSpecCrossReferences(
      ir,
      spec,
      groundCandidates,
      hasGround,
      componentByRef,
      netLookup,
      diagnostics
    );
  }

  // 3. Per-component model resolution, pin-order validation, power & floating node checks
  for (const component of ir.components) {
    const refLower = component.ref.trim().toLowerCase();
    const substitution = substitutionByRef.get(refLower);
    const nonSim = isNonSimulatableComponent(component);

    if (nonSim.excluded && !substitution) {
      continue;
    }

    const isActiveIc = component.kind === "ic";

    if (substitution) {
      if (substitution.kind === "open") {
        resolvedComponents.push({
          component,
          mode: "open-substitution",
          substitution,
          orderedPins: [],
        });
        continue;
      }

      if (
        substitution.kind === "short" ||
        substitution.kind === "resistor" ||
        substitution.kind === "source"
      ) {
        const pinSel = selectTwoSubstitutionPins(component, substitution);
        if (!pinSel.ok) {
          diagnostics.push(
            createDiagnostic({
              code: "MODEL_PIN_MISMATCH",
              severity: "error",
              stage: "preflight",
              ref: component.ref,
              location: component.source,
              message: pinSel.reason ?? `Pin mismatch for "${component.ref}" substitution.`,
              details: { substitutionKind: substitution.kind },
            })
          );
          continue;
        }
        validatePinConnections(component, pinSel.pins, undefined, false, diagnostics);

        let numericValue: number | undefined;
        if (substitution.kind === "resistor") {
          numericValue = parseFallbackNumericValue(substitution.value);
          if (numericValue === undefined || numericValue <= 0) {
            diagnostics.push(
              createDiagnostic({
                code: "INVALID_UNIT_VALUE",
                severity: "error",
                stage: "preflight",
                ref: component.ref,
                location: component.source,
                message: `Resistor substitution for "${component.ref}" requires a positive numeric value (got "${String(substitution.value)}").`,
              })
            );
            continue;
          }
        } else if (substitution.kind === "source") {
          numericValue = parseFallbackNumericValue(substitution.value ?? 0);
        }

        const mode =
          substitution.kind === "short"
            ? "short-substitution"
            : substitution.kind === "resistor"
              ? "resistor-substitution"
              : "source-substitution";
        resolvedComponents.push({
          component,
          mode,
          substitution,
          orderedPins: pinSel.pins,
          ...(numericValue !== undefined ? { numericValue } : {}),
        });
        continue;
      }

      if (substitution.kind === "subckt") {
        if (unsafeSubstitutionRefs.has(refLower)) {
          continue;
        }
        const targetModelName = substitution.modelName?.trim();
        if (!targetModelName) {
          diagnostics.push(
            createDiagnostic({
              code: "UNMODELED_COMPONENT",
              severity: "error",
              stage: "preflight",
              ref: component.ref,
              location: component.source,
              message: `Subcircuit substitution for "${component.ref}" is missing modelName.`,
            })
          );
          missingModelTemplates.push(generateSubcktTemplate(component));
          continue;
        }

        if (substitution.subcktDefinition) {
          const header = parseSubcktHeader(substitution.subcktDefinition);
          if (!header) {
            diagnostics.push(
              createDiagnostic({
                code: "INVALID_NETLIST",
                severity: "error",
                stage: "preflight",
                ref: component.ref,
                location: component.source,
                message: `Substitution subcktDefinition for "${component.ref}" does not contain a valid ".subckt <name> <ports...>" header.`,
              })
            );
            continue;
          }
          if (header.name.toLowerCase() !== targetModelName.toLowerCase()) {
            diagnostics.push(
              createDiagnostic({
                code: "MODEL_PIN_MISMATCH",
                severity: "error",
                stage: "preflight",
                ref: component.ref,
                location: component.source,
                message: `Substitution modelName "${targetModelName}" does not match .subckt header name "${header.name}" on "${component.ref}".`,
                details: { modelName: targetModelName, headerName: header.name },
              })
            );
            continue;
          }
          const pinRes = resolveSubcktPinOrder(
            component,
            header.name,
            header.ports,
            substitution.pinMap
          );
          if (!pinRes.ok) {
            diagnostics.push(
              createDiagnostic({
                code: "MODEL_PIN_MISMATCH",
                severity: "error",
                stage: "preflight",
                ref: component.ref,
                location: component.source,
                message: pinRes.issues.map((i) => i.reason).join(" "),
                suggestion: `Align schematic pin order or specify SimSpec.substitutions[].pinMap for "${component.ref}".`,
                details: { subcktName: header.name, ports: header.ports, issues: pinRes.issues },
              })
            );
          } else {
            validatePinConnections(component, pinRes.orderedPins, undefined, isActiveIc, diagnostics);
            resolvedComponents.push({
              component,
              mode: "subckt-substitution",
              substitution,
              orderedPins: pinRes.orderedPins,
              subcktName: header.name,
              subcktDefinition: substitution.subcktDefinition,
            });
          }
          continue;
        }

        // Subckt substitution referencing a built-in catalog model by name
        const builtinRef = getBuiltInModelByName(targetModelName);
        if (!builtinRef || builtinRef.spicePrefix !== "X" || !builtinRef.spiceDefinition) {
          diagnostics.push(
            createDiagnostic({
              code: "UNMODELED_COMPONENT",
              severity: "error",
              stage: "preflight",
              ref: component.ref,
              location: component.source,
              message: `Substitution for "${component.ref}" references unknown subcircuit "${targetModelName}" without an inline subcktDefinition.`,
              suggestion: `Provide an inline self-contained subcktDefinition for "${targetModelName}" using the generated template.`,
            })
          );
          missingModelTemplates.push(generateSubcktTemplate(component));
          continue;
        }

        const pinRes = substitution.pinMap
          ? resolveSubcktPinOrder(
              component,
              builtinRef.spiceModelName ?? builtinRef.id,
              builtinRef.pins.map((p) => p.canonicalName),
              substitution.pinMap
            )
          : resolveModelPinOrder(component, builtinRef);

        if (!pinRes.ok) {
          diagnostics.push(
            createDiagnostic({
              code: "MODEL_PIN_MISMATCH",
              severity: "error",
              stage: "preflight",
              ref: component.ref,
              location: component.source,
              message: pinRes.issues.map((i) => i.reason).join(" "),
              details: { modelId: builtinRef.id, issues: pinRes.issues },
            })
          );
        } else {
          validatePinConnections(
            component,
            pinRes.orderedPins,
            builtinRef.pins,
            isActiveIc || builtinRef.requirePowerPins === true,
            diagnostics
          );
          resolvedComponents.push({
            component,
            mode: "subckt-substitution",
            descriptor: builtinRef,
            substitution,
            orderedPins: pinRes.orderedPins,
            subcktName: builtinRef.spiceModelName ?? builtinRef.id,
            subcktDefinition: builtinRef.spiceDefinition,
          });
        }
        continue;
      }
    }

    // No substitution -> resolve built-in SPICE catalog model
    const descriptor = resolveBuiltInModel(component);
    if (!descriptor) {
      const deviceLabel =
        [component.deviceName, component.name, component.valueRaw, component.ref].find(
          (v): v is string => typeof v === "string" && v.trim().length > 0
        )?.trim() ?? component.ref;
      diagnostics.push(
        createDiagnostic({
          code: "UNMODELED_COMPONENT",
          severity: "error",
          stage: "preflight",
          ref: component.ref,
          location: component.source,
          message: `Component "${component.ref}" (${deviceLabel}) on sheet "${component.sheetName}" has no built-in SPICE model and no substitution in SimSpec.`,
          suggestion: `Add a self-contained .subckt substitution for "${component.ref}" in SimSpec.substitutions using the generated template.`,
          details: {
            deviceName: deviceLabel,
            kind: component.kind,
            sheetName: component.sheetName,
            pinCount: component.pins.length,
          },
        })
      );
      missingModelTemplates.push(generateSubcktTemplate(component));
      // Still check obvious unconnected power pins on active unmodeled ICs.
      if (isActiveIc) {
        validatePinConnections(component, component.pins, undefined, true, diagnostics);
      }
      continue;
    }

    // Pin order validation against built-in descriptor
    const pinOrder = resolveModelPinOrder(component, descriptor);
    if (!pinOrder.ok) {
      diagnostics.push(
        createDiagnostic({
          code: "MODEL_PIN_MISMATCH",
          severity: "error",
          stage: "preflight",
          ref: component.ref,
          location: component.source,
          message: pinOrder.issues.map((i) => i.reason).join(" "),
          suggestion: `Check symbol pin numbers/names or spiceOrder for "${component.ref}" against model "${descriptor.id}".`,
          details: {
            modelId: descriptor.id,
            expectedPins: descriptor.pins.map((p) => p.canonicalName),
            issues: pinOrder.issues,
          },
        })
      );
      // Still check power connections on active ICs even when pin order fails.
      if (isActiveIc || descriptor.requirePowerPins) {
        validatePinConnections(component, component.pins, undefined, true, diagnostics);
      }
      continue;
    }

    // Validate power & floating connections on resolved pins
    validatePinConnections(
      component,
      pinOrder.orderedPins,
      descriptor.pins,
      isActiveIc || descriptor.requirePowerPins === true,
      diagnostics
    );

    // Validate numeric value for passives (R, C, L) and schematic sources
    let numericValue: number | undefined;
    if (
      descriptor.id === "R" ||
      descriptor.id === "C" ||
      descriptor.id === "L" ||
      descriptor.id === "V" ||
      descriptor.id === "I"
    ) {
      numericValue = component.parsedValue?.value ?? parseFallbackNumericValue(component.valueRaw);
      const isPassive = descriptor.id === "R" || descriptor.id === "C" || descriptor.id === "L";
      if (isPassive) {
        if (numericValue === undefined || !Number.isFinite(numericValue) || numericValue < 0) {
          diagnostics.push(
            createDiagnostic({
              code: "INVALID_UNIT_VALUE",
              severity: "error",
              stage: "preflight",
              ref: component.ref,
              location: component.source,
              message: `Passive component "${component.ref}" has invalid or missing numeric value "${component.valueRaw}".`,
              suggestion: `Specify a valid positive value (e.g. 1kΩ, 100nF, 10uH) on "${component.ref}".`,
            })
          );
          continue;
        }
        if (descriptor.id !== "R" && numericValue === 0) {
          diagnostics.push(
            createDiagnostic({
              code: "INVALID_UNIT_VALUE",
              severity: "error",
              stage: "preflight",
              ref: component.ref,
              location: component.source,
              message: `Component "${component.ref}" value must be strictly positive (got 0).`,
            })
          );
          continue;
        }
      }
    }

    resolvedComponents.push({
      component,
      mode: "builtin",
      descriptor,
      orderedPins: pinOrder.orderedPins,
      ...(numericValue !== undefined ? { numericValue } : {}),
    });
  }

  return {
    ok: !hasErrorDiagnostics(diagnostics),
    diagnostics,
    missingModelTemplates,
    resolvedGroundNets,
    resolvedComponents,
  };
}
