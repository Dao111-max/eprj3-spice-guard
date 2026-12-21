import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type {
  AnalysisResult,
  FaultInjectionReport,
  JointAnalysisResult,
  ParetoOptimizationResult,
} from "../../src/core/index.js";
import {
  buildDecisionMarkdownSummary,
  buildDecisionSummaryCards,
  buildReportPayload,
  loadReportAsset,
  renderHtmlReport,
  renderJointAnalysisSection,
  resolveReportAssetsDir,
  type ReportPayload,
} from "../../src/render/index.js";

function makeBaseAnalysisResult(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    schemaVersion: 1,
    ok: false,
    status: "fail",
    specStatus: "fail",
    completeness: "complete",
    incompleteReasons: [],
    exitCode: 1,
    solverCalls: 128,
    projectPath: "examples/01-555-breathing/project/typec-555-breathing-led.eprj3",
    projectName: "typec-555-breathing-led",
    specPath: "examples/01-555-breathing/spec/sim-spec.json",
    validation: {
      sheetCount: 1,
      componentCount: 25,
      netCount: 19,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 1,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    nominal: {
      id: "nominal",
      kind: "nominal",
      index: 0,
      status: "pass",
      parameters: {
        id: "nominal",
        kind: "nominal",
        index: 0,
        temperatureC: 25,
        supplyScale: 1,
        componentValues: { R6: 47000 },
      },
      limits: [
        {
          limitId: "breathing-period",
          probe: "v(OUT_555)",
          metric: "period",
          status: "pass",
          measuredValue: 3.075,
          min: 2.7,
          max: 5.5,
          unit: "s",
          margin: 0.375,
        },
      ],
      worstMargin: 0.375,
    },
    corners: {
      totalPlanned: 18,
      yield: {
        planned: 18,
        passed: 9,
        failed: 9,
        unknown: 0,
        evaluated: 18,
        effectiveYield: 0.5,
        overallYieldLowerBound: 0.5,
        overallYieldUpperBound: 0.5,
        allPassed: false,
      },
      cases: [],
      worstCaseId: "corner-17",
      worstMargin: -0.285,
      metrics: [],
    },
    monteCarlo: {
      seed: 20260322,
      algorithmVersion: "lcg-boxmuller-v1",
      temperatureC: 25,
      varyRefs: ["R6", "C5"],
      yield: {
        planned: 40,
        passed: 34,
        failed: 6,
        unknown: 0,
        evaluated: 40,
        effectiveYield: 0.85,
        overallYieldLowerBound: 0.85,
        overallYieldUpperBound: 0.85,
        allPassed: false,
      },
      cases: [],
      worstCaseId: "mc-14",
      worstMargin: -0.142,
      metrics: [],
    },
    boundarySearches: [
      {
        id: "temp-boundary",
        parameterLabel: "Temperature",
        parameterKind: "temperature",
        unit: "°C",
        searchRange: [-20, 85],
        initialSpan: 105,
        targetWidth: 1,
        status: "found",
        intervals: [
          {
            lastPassValue: 77.78,
            firstFailValue: 78.44,
            lowerBound: 77.78,
            upperBound: 78.44,
            width: 0.66,
            relativeWidth: 0.0063,
            direction: "pass-to-fail",
            converged: true,
            evaluationsUsed: 8,
          },
        ],
        evaluationsUsed: 8,
        budget: 16,
      },
    ],
    sensitivity: [],
    diagnostics: [],
    waveforms: [
      {
        probe: "v(OUT_555)",
        analysis: "tran",
        xLabel: "Time",
        xUnit: "s",
        xScale: "linear",
        yLabel: "Voltage",
        yUnit: "V",
        rawPointCount: 200,
        downsampled: false,
        nominal: {
          caseId: "nominal",
          label: "Nominal",
          x: [0, 1, 2],
          y: [0, 3.7, 0],
        },
        thresholds: [],
      },
    ],
    ...overrides,
  };
}

function makeFullJoint(): JointAnalysisResult {
  return {
    worstCaseSearch: {
      status: "converged",
      converged: true,
      algorithm: "adaptive-sensitivity-joint-v1",
      fullCombinatorialSpace: 294912,
      evaluationsUsed: 28,
      budget: 80,
      cacheHits: 6,
      speedupRatio: 10533,
      topK: 3,
      stageBreakdown: {
        screening: 10,
        predictedCorner: 2,
        interactionRefinement: 6,
        localSearch: 4,
        safetyRadius: 6,
      },
      axes: [
        {
          id: "temp",
          kind: "temperature",
          label: "Temperature",
          unit: "°C",
          nominal: 25,
          min: -20,
          max: 85,
          levels: [-20, 25, 85],
          source: "environment",
        },
        {
          id: "R6",
          kind: "component",
          ref: "R6",
          label: "R6",
          unit: "ohm",
          nominal: 47000,
          min: 44650,
          max: 49350,
          levels: [44650, 47000, 49350],
          source: "tolerance",
        },
        {
          id: "C5",
          kind: "component",
          ref: "C5",
          label: "C5",
          unit: "F",
          nominal: 47e-6,
          min: 39.95e-6,
          max: 54.05e-6,
          levels: [39.95e-6, 47e-6, 54.05e-6],
          source: "tolerance",
        },
      ],
      axisSensitivities: [],
      topKAxisIds: ["temp", "R6", "C5"],
      nominalPoint: {
        caseId: "joint-nom",
        status: "pass",
        worstMargin: 0.375,
        worstLimitId: "breathing-period",
        unit: "s",
        temperatureC: 25,
        supplyScale: 1,
        componentValues: { R6: 47000, C5: 47e-6 },
        axisValues: { temp: 25, R6: 47000, C5: 47e-6 },
        normalizedOffsets: { temp: 0, R6: 0, C5: 0 },
      },
      worstCase: {
        caseId: "joint-wc-1",
        status: "fail",
        worstMargin: -0.312,
        worstLimitId: "breathing-period",
        unit: "s",
        temperatureC: 85,
        supplyScale: 0.92,
        componentValues: { R6: 44650, C5: 39.95e-6 },
        axisValues: { temp: 85, R6: 44650, C5: 39.95e-6 },
        normalizedOffsets: { temp: 1.0, R6: -1.0, C5: -1.0 },
      },
      safetyRadius: {
        status: "found",
        converged: true,
        nominalStatus: "pass",
        alpha: 0.642,
        alphaLower: 0.631,
        alphaUpper: 0.653,
        intervalWidth: 0.022,
        evaluationsUsed: 6,
        nearestFailure: {
          caseId: "joint-sr-6",
          status: "fail",
          worstMargin: -0.014,
          worstLimitId: "breathing-period",
          unit: "s",
          temperatureC: 64.2,
          supplyScale: 0.95,
          componentValues: { R6: 45496, C5: 42.4e-6 },
          axisValues: { temp: 64.2, R6: 45496, C5: 42.4e-6 },
          normalizedOffsets: { temp: 0.653, R6: -0.653, C5: -0.653 },
        },
      },
    },
  };
}

function makeFullPareto(): ParetoOptimizationResult {
  return {
    schemaVersion: 1,
    evaluationMode: "joint-worst-case",
    preferredObjective: "balanced",
    costBasis: {
      model: "offline-reference-estimate-v1",
      currency: "USD",
      disclaimer: "离线参考成本估算",
      customOverridesApplied: false,
    },
    evaluatedCandidates: 16,
    feasibleCount: 3,
    dominatedCount: 1,
    infeasibleCount: 12,
    unknownRejectedCount: 0,
    budgetExhausted: false,
    selectedSolutionId: "pareto-sol-b",
    recommendedByObjective: { balanced: "pareto-sol-b" },
    baselineReference: {
      passesAll: false,
      passRate: 0.5,
      worstMargin: -0.312,
      safetyRadiusAlpha: 0.642,
      estimatedBomDeltaUsd: 0,
      relativeCostIndex: 1,
      baselineComponentGroupUsd: 0.05,
    },
    frontier: [
      {
        id: "pareto-sol-b",
        label: "方案 B",
        objectiveTags: ["balanced"],
        passesAll: true,
        passRate: 1,
        worstMargin: 0.425,
        safetyRadiusAlpha: 1.0,
        changeCount: 1,
        precisionUpgradeCount: 1,
        dielectricUpgradeCount: 0,
        tc1UpgradeCount: 0,
        totalRelativeChange: 0.319,
        estimatedBomDeltaUsd: 0.012,
        relativeCostIndex: 1.24,
        tradeoffNotes: ["仅改 R6 并升级至 ±1%"],
        upgrades: [],
        changeSet: {
          schemaVersion: 1,
          id: "chg-pareto-b",
          projectPath: "examples/01-555-breathing/project/typec-555-breathing-led.eprj3",
          inputDigest: "sha256:demo",
          generatedAt: "2026-12-21T00:00:00Z",
          readOnlyPreview: true,
          bomActionRequired: true,
          changes: [
            {
              ref: "R6",
              uniqueId: "gge-r6",
              property: "Value",
              originalValue: 47000,
              originalRaw: "47kΩ",
              candidateValue: 62000,
              candidateFormatted: "62 kΩ",
              series: "E24",
              relativeChange: 0.3191,
              unit: "ohm",
              bomActionRequired: true,
              bomTarget: {
                targetValue: 62000,
                unit: "ohm",
                originalTolerance: 0.05,
                recommendedTolerance: 0.01,
                footprint: "R0603",
                tc1Ppm: 100,
                lcscPart: "C25819",
              },
            },
          ],
        },
      },
    ],
    allCandidates: [],
  };
}

function makeFullFmea(): FaultInjectionReport {
  return {
    schemaVersion: 1,
    ok: false,
    status: "blindspot",
    exitCode: 1,
    solverCalls: 14,
    projectPath: "examples/01-555-breathing/project/typec-555-breathing-led.eprj3",
    projectName: "typec-555-breathing-led",
    autoGenerated: true,
    totalFaults: 12,
    detectedCount: 8,
    escapedCount: 2,
    solverErrorCount: 0,
    blockedPreflightCount: 2,
    detectionRate: 0.8,
    blindspotWarnings: ["[R10 / open] LED3 限流电阻开路未被当前 SimSpec 检出"],
    cases: [
      {
        faultId: "drift-C9",
        category: "drift",
        targetRef: "C9",
        description: "退耦电容 C9 容值衰减 50%",
        outcome: "escaped",
        triggeredLimitIds: [],
        metricDeltas: [],
        severity: "minor",
        recommendation: "补充纹波检测",
      },
      {
        faultId: "open-R10",
        category: "open",
        targetRef: "R10",
        description: "LED3 限流电阻 R10 开路",
        outcome: "escaped",
        triggeredLimitIds: [],
        metricDeltas: [],
        severity: "critical",
        recommendation: "补充 LED3 电流下限限值",
      },
      {
        faultId: "open-R6",
        category: "open",
        targetRef: "R6",
        description: "定时电阻 R6 开路",
        outcome: "detected",
        triggeredLimitIds: ["breathing-period"],
        metricDeltas: [],
        severity: "critical",
        recommendation: "已拦截",
      },
    ],
    diagnostics: [],
    readOnlyGuaranteed: true,
  };
}

function extractEmbeddedPayload(html: string): ReportPayload {
  const m = /<script id="spice-guard-report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(
    html
  );
  assert.ok(m && m[1], "Missing #spice-guard-report-data JSON payload");
  return JSON.parse(m[1]) as ReportPayload;
}

test("Executive Decision Card renders all 4 cards with Joint + Pareto + FMEA, unified ZH headings, dynamic section numbering, and offline/print contracts", async () => {
  const pareto = makeFullPareto();
  const result = makeBaseAnalysisResult({
    jointAnalysis: makeFullJoint(),
    fixProposal: {
      feasible: true,
      series: "E24",
      evaluatedCandidates: 16,
      allowedRefs: ["R6"],
      pareto,
      candidates: [],
      readOnlyGuaranteed: true,
    },
  });
  const fmea = makeFullFmea();

  const html = renderHtmlReport(result, { faultInjection: fmea });

  // Hard offline / security invariants
  assert.equal(/https?:\/\//i.test(html), false, "HTML must contain ZERO http(s):// URLs");
  assert.equal(/xmlns\s*=/i.test(html), false, "HTML/SVG must contain ZERO xmlns=");
  assert.equal((html.match(/<script\b/gi) ?? []).length, 2, "Must have strictly 2 <script> tags");
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 2, "Must have strictly 2 </script> tags");

  // Source module & assets offline/security verification
  const decisionSrc = await readFile(
    join(resolveReportAssetsDir(), "..", "..", "src", "render", "decision-summary.ts"),
    "utf8"
  );
  assert.equal(/https?:\/\//i.test(decisionSrc), false, "decision-summary.ts must have ZERO URLs");

  const workbenchJs = loadReportAsset("workbench.js");
  assert.equal(/https?:\/\//i.test(workbenchJs), false, "workbench.js must have ZERO URLs");
  assert.equal(
    /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(workbenchJs),
    false,
    "workbench.js must NEVER use innerHTML/outerHTML/insertAdjacentHTML/document.write"
  );
  assert.doesNotThrow(() => new Function(workbenchJs), "workbench.js must parse cleanly");

  const stylesCss = loadReportAsset("styles.css");
  assert.equal(/https?:\/\//i.test(stylesCss), false, "styles.css must have ZERO URLs");
  assert.match(stylesCss, /@media print[\s\S]*\.sg-section[\s\S]*break-inside:\s*auto/);
  assert.match(stylesCss, /@media print[\s\S]*\.sg-decision-card[\s\S]*break-inside:\s*avoid/);
  assert.match(stylesCss, /@media print[\s\S]*\.sg-code[\s\S]*max-height:\s*none/);

  // Exact <section id="..."> order preserved & decision summary placed above #overview
  const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(sectionIds, [
    "overview",
    "waveforms",
    "montecarlo",
    "sensitivity",
    "joint",
    "pareto",
    "fmea",
    "artifacts",
  ]);
  const decisionIdx = html.indexOf('id="sg-decision-summary"');
  const overviewIdx = html.indexOf('<section id="overview"');
  assert.ok(decisionIdx > 0 && decisionIdx < overviewIdx, "Decision card must sit above #overview");

  // Unified Chinese nav links & section headings (all 8 sections, standard acronyms preserved verbatim)
  assert.ok(html.includes('<a href="#overview">1. 总览</a>'));
  assert.ok(html.includes('<a href="#waveforms">2. 波形包络</a>'));
  assert.ok(html.includes('<a href="#montecarlo">3. Monte Carlo</a>'));
  assert.ok(html.includes('<a href="#sensitivity">4. 灵敏度</a>'));
  assert.ok(html.includes('<a href="#joint">5. 多维极限边界</a>'));
  assert.ok(html.includes('<a href="#pareto">6. 多目标 Pareto 权衡</a>'));
  assert.ok(html.includes('<a href="#fmea">7. 故障注入 FMEA</a>'));
  assert.ok(html.includes('<a href="#artifacts">8. 变更集与 .cir</a>'));

  assert.ok(html.includes("1. 总览与验证结论"));
  assert.ok(html.includes("2. 交互式多工况波形包络"));
  assert.ok(html.includes("3. Monte Carlo 分布直方图"));
  assert.ok(html.includes("4. 灵敏度龙卷风与归因"));
  assert.ok(html.includes("5. 多维极限边界与安全工作区"));
  assert.ok(html.includes("6. 多目标 Pareto 自动优化与方案权衡"));
  assert.ok(html.includes("7. 自动故障注入与验收规格盲区检测 (FMEA)"));
  assert.ok(html.includes("8. 修正变更集、诊断与可复现 .cir 清单"));

  // Dynamic section index in renderJointAnalysisSection (no hardcoded 5.)
  const jointAt6 = renderJointAnalysisSection(makeFullJoint(), 6);
  assert.ok(jointAt6.includes("6. 多维极限边界与安全工作区"));
  assert.equal(jointAt6.includes("5. 多维极限边界与安全工作区"), false);

  // All 4 decision cards + copy controls present with grounded values
  assert.ok(html.includes('id="sg-copy-md-btn"'));
  assert.ok(html.includes('id="sg-copy-md-status"'));
  assert.ok(html.includes('data-decision-card="verdict"'));
  assert.ok(html.includes('data-decision-card="worst-case"'));
  assert.ok(html.includes('data-decision-card="fix-plan"'));
  assert.ok(html.includes('data-decision-card="fmea"'));

  const payload = extractEmbeddedPayload(html);
  const cards = buildDecisionSummaryCards(payload);
  assert.equal(cards.length, 4);

  // Card 1: verdict, specStatus, completeness, solverCalls
  assert.equal(cards[0]!.tone, "fail");
  assert.ok(cards[0]!.metrics.some((m) => m.includes("specStatus=fail") && m.includes("completeness=complete")));
  assert.ok(cards[0]!.metrics.some((m) => m.includes("128 次 SPICE 调用")));

  // Card 2: Joint α* & dangerous combo
  assert.ok(cards[1]!.headline.includes("0.642"));
  assert.ok(cards[1]!.metrics.some((m) => m.includes("Temperature=85 °C")));
  assert.ok(cards[1]!.metrics.some((m) => m.includes("breathing-period")));

  // Card 3: Pareto recommended solution + BOM LCSC sync
  assert.equal(cards[2]!.tone, "pass");
  assert.ok(cards[2]!.badge.includes("方案 B"));
  assert.ok(cards[2]!.headline.includes("R6: 47kΩ → 62 kΩ"));
  assert.ok(cards[2]!.metrics.some((m) => m.includes("+$0.0120")));
  assert.ok(cards[2]!.metrics.some((m) => m.includes("C25819") && m.includes("BOM 同步替换")));

  // Card 4: FMEA detection rate, blindspots, and critical escaped fault beats minor
  assert.equal(cards[3]!.tone, "fail");
  assert.ok(cards[3]!.headline.includes("80.0%") && cards[3]!.headline.includes("2 项"));
  assert.ok(
    cards[3]!.metrics.some((m) => m.includes("[CRITICAL] open-R10")),
    "Must prioritize critical escaped fault over minor"
  );

  // Markdown summary embedded and deterministic
  assert.equal(payload.decisionMarkdown, buildDecisionMarkdownSummary(payload));
  assert.ok(payload.decisionMarkdown?.includes("# SpiceGuard 工程复核摘要 — typec-555-breathing-led"));
  assert.ok(payload.decisionMarkdown?.includes("安全半径 α* = 0.642"));
  assert.ok(payload.decisionMarkdown?.includes("R6: 47kΩ → 62 kΩ"));
  assert.ok(payload.decisionMarkdown?.includes("[CRITICAL] open-R10"));
  assert.equal(/https?:\/\//i.test(payload.decisionMarkdown ?? ""), false);
});

test("Executive Decision Card falls back cleanly without Joint/Pareto/FMEA, handles incomplete reasons and non-interactive waveforms", () => {
  const result = makeBaseAnalysisResult({
    status: "incomplete",
    specStatus: "pass",
    completeness: "incomplete",
    incompleteReasons: ["Monte Carlo timed out at sample 35/40"],
    ok: false,
    exitCode: 3,
    waveforms: [],
    fixProposal: undefined,
    jointAnalysis: undefined,
  });

  const html = renderHtmlReport(result);
  assert.ok(html.includes("2. 多工况波形包络"), "Empty waveforms must use non-interactive Chinese heading");
  assert.equal(html.includes("2. 交互式多工况波形包络"), false);
  assert.ok(html.includes("Specification: pass · Completeness: incomplete"));

  const payload = buildReportPayload(result);
  const cards = buildDecisionSummaryCards(payload);

  // Card 1: incomplete warning with reason
  assert.equal(cards[0]!.tone, "warn");
  assert.ok(cards[0]!.footnote.includes("Monte Carlo timed out at sample 35/40"));

  // Card 2: fallback to corners / MC / boundarySearches
  assert.ok(cards[1]!.headline.includes("-0.285"));
  assert.ok(cards[1]!.metrics.some((m) => m.includes("角点扫描")));
  assert.ok(cards[1]!.metrics.some((m) => m.includes("Monte Carlo")));
  assert.ok(cards[1]!.metrics.some((m) => m.includes("77.78") && m.includes("78.44")));

  // Card 3: honest no-fix-proposal fallback
  assert.equal(cards[2]!.tone, "info");
  assert.ok(cards[2]!.headline.includes("未启用自动修正搜索"));

  // Card 4: clear FMEA prompt
  assert.equal(cards[3]!.tone, "info");
  assert.ok(cards[3]!.metrics.some((m) => m.includes("spice-guard fault") && m.includes("--auto")));
});

test("Executive Decision Card strictly escapes XSS across all 4 cards and Markdown payload", () => {
  const xssScript = "<script>alert(1)</script>";
  const xssImg = '<img src=x onerror="alert(2)">';
  const xssBreakout = '</script><script>alert("decision-xss")</script>';

  const joint = makeFullJoint();
  const pareto = makeFullPareto();
  const fmea = makeFullFmea();

  const poisonedResult = makeBaseAnalysisResult({
    projectName: `Proj_${xssScript}_${xssImg}`,
    incompleteReasons: [`Reason ${xssBreakout}`],
    completeness: "incomplete",
    jointAnalysis: {
      worstCaseSearch: {
        ...joint.worstCaseSearch!,
        axes: joint.worstCaseSearch!.axes.map((a, idx) =>
          idx === 0 ? { ...a, label: `Axis_${xssImg}` } : a
        ),
      },
    },
    fixProposal: {
      feasible: true,
      series: "E24",
      evaluatedCandidates: 4,
      allowedRefs: ["R6"],
      pareto: {
        ...pareto,
        frontier: pareto.frontier.map((s) => ({
          ...s,
          label: `Plan_${xssScript}`,
        })),
      },
      candidates: [],
      readOnlyGuaranteed: true,
    },
  });

  const poisonedFmea: FaultInjectionReport = {
    ...fmea,
    cases: fmea.cases.map((c) =>
      c.outcome === "escaped" ? { ...c, description: `Desc ${xssImg} ${xssBreakout}` } : c
    ),
  };

  const html = renderHtmlReport(poisonedResult, { faultInjection: poisonedFmea });
  assert.equal((html.match(/<script\b/gi) ?? []).length, 2, "Strictly 2 <script> tags under XSS");
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 2, "Strictly 2 </script> tags under XSS");
  assert.equal(html.includes(xssScript), false, "Raw <script> payload must not appear");
  assert.equal(html.includes("<img"), false, "Raw <img payload must not appear");
  assert.equal(html.includes(xssBreakout), false, "Raw </script> breakout must not appear");
  assert.equal(/https?:\/\//i.test(html), false);

  const payload = extractEmbeddedPayload(html);
  assert.ok(payload.decisionMarkdown?.includes(xssScript));
});

test("workbench.js initDecisionSummary handles clipboard API, execCommand fallback, and restricted offline fallback cleanly in node:vm FakeDOM", async () => {
  const { runInNewContext } = await import("node:vm");
  const workbenchJs = loadReportAsset("workbench.js");

  const samplePayload = buildReportPayload(makeBaseAnalysisResult());
  const expectedMd = samplePayload.decisionMarkdown!;
  assert.ok(expectedMd.length > 50);

  class FakeEl {
    public tag: string;
    public attrs = new Map<string, string>();
    public style: Record<string, string> = {};
    public textContent = "";
    public value = "";
    public hidden = false;
    public selected = false;
    public children: FakeEl[] = [];
    public listeners = new Map<string, Array<(ev: unknown) => void>>();
    public classList = { toggle: (_cls: string, _on?: boolean) => {} };
    public constructor(tag: string) {
      this.tag = tag;
    }
    public get firstChild(): FakeEl | null {
      return this.children[0] ?? null;
    }
    public appendChild(child: FakeEl): FakeEl {
      this.children.push(child);
      return child;
    }
    public removeChild(child: FakeEl): FakeEl {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }
    public setAttribute(k: string, v: string): void {
      this.attrs.set(k, v);
    }
    public getAttribute(k: string): string | null {
      return this.attrs.get(k) ?? null;
    }
    public removeAttribute(k: string): void {
      this.attrs.delete(k);
    }
    public addEventListener(evt: string, fn: (ev: unknown) => void): void {
      const arr = this.listeners.get(evt) ?? [];
      arr.push(fn);
      this.listeners.set(evt, arr);
    }
    public dispatch(evt: string): void {
      for (const fn of this.listeners.get(evt) ?? []) fn({});
    }
    public select(): void {
      this.selected = true;
    }
  }

  function runCopyScenario(opts: {
    clipboard?: { writeText: (txt: string) => Promise<void> };
    execCommand?: (cmd: string) => boolean;
  }) {
    const byId = new Map<string, FakeEl>();
    const reg = (id: string, tag: string): FakeEl => {
      const el = new FakeEl(tag);
      byId.set(id, el);
      return el;
    };
    const dataEl = reg("spice-guard-report-data", "script");
    dataEl.textContent = JSON.stringify({
      decisionMarkdown: expectedMd,
      waveforms: [],
      histograms: [],
      tornados: [],
      netlists: [],
    });
    const copyBtn = reg("sg-copy-md-btn", "button");
    const statusEl = reg("sg-copy-md-status", "span");
    const fallbackWrap = reg("sg-copy-md-fallback-wrap", "div");
    fallbackWrap.hidden = true;
    const fallbackEl = reg("sg-copy-md-fallback", "textarea");
    const body = new FakeEl("body");
    const createdTextareas: FakeEl[] = [];

    const doc: Record<string, unknown> = {
      body,
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const el = new FakeEl(tag);
        if (tag === "textarea") createdTextareas.push(el);
        return el;
      },
    };
    if (opts.execCommand) {
      doc.execCommand = opts.execCommand;
    }

    const ctx: Record<string, unknown> = {
      document: doc,
      setTimeout,
    };
    if (opts.clipboard) {
      ctx.navigator = { clipboard: opts.clipboard };
    }
    // Intentionally leave `window`, `matchMedia`, `IntersectionObserver`, `localStorage` UNDEFINED!
    runInNewContext(workbenchJs, ctx);
    copyBtn.dispatch("click");
    return { statusEl, fallbackWrap, fallbackEl, createdTextareas, body };
  }

  // Case A: Modern navigator.clipboard.writeText succeeds
  let copiedViaClipboard = "";
  const resA = runCopyScenario({
    clipboard: {
      writeText: async (txt: string) => {
        copiedViaClipboard = txt;
      },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(copiedViaClipboard, expectedMd);
  assert.ok(resA.statusEl.textContent.includes("已复制 Markdown 复核摘要"));
  assert.equal(resA.fallbackWrap.hidden, true);

  // Case B: navigator is undefined, legacy document.execCommand("copy") succeeds
  let execCmdCalled = "";
  const resB = runCopyScenario({
    execCommand: (cmd: string) => {
      execCmdCalled = cmd;
      return true;
    },
  });
  assert.equal(execCmdCalled, "copy");
  assert.equal(resB.createdTextareas[0]?.value, expectedMd);
  assert.equal(resB.body.children.length, 0, "Temporary textarea must be removed");
  assert.ok(resB.statusEl.textContent.includes("兼容模式"));

  // Case C: Both navigator and document.execCommand are undefined -> graceful offline fallback reveal
  const resC = runCopyScenario({});
  assert.equal(resC.fallbackWrap.hidden, false);
  assert.equal(resC.fallbackEl.value, expectedMd);
  assert.equal(resC.fallbackEl.selected, true);
  assert.ok(resC.statusEl.textContent.includes("离线剪贴板受限"));
});

test("All 8 optional section combinations (Joint/Pareto/FMEA) preserve continuous 1..N numbering across sections, nav links, and headings", () => {
  const joint = makeFullJoint();
  const pareto = makeFullPareto();
  const fmea = makeFullFmea();

  const combos = [
    { name: "none", hasJoint: false, hasPareto: false, hasFault: false },
    { name: "joint-only", hasJoint: true, hasPareto: false, hasFault: false },
    { name: "pareto-only", hasJoint: false, hasPareto: true, hasFault: false },
    { name: "fault-only", hasJoint: false, hasPareto: false, hasFault: true },
    { name: "joint+pareto", hasJoint: true, hasPareto: true, hasFault: false },
    { name: "joint+fault", hasJoint: true, hasPareto: false, hasFault: true },
    { name: "pareto+fault", hasJoint: false, hasPareto: true, hasFault: true },
    { name: "all-three", hasJoint: true, hasPareto: true, hasFault: true },
  ] as const;

  for (const combo of combos) {
    const result = makeBaseAnalysisResult({
      ...(combo.hasJoint ? { jointAnalysis: joint } : {}),
      ...(combo.hasPareto
        ? {
            fixProposal: {
              feasible: true,
              series: "E24",
              evaluatedCandidates: 16,
              allowedRefs: ["R6"],
              pareto,
              candidates: [],
              readOnlyGuaranteed: true,
            },
          }
        : {}),
    });

    const html = renderHtmlReport(result, combo.hasFault ? { faultInjection: fmea } : {});

    // Offline & script count invariants for every combination
    assert.equal(/https?:\/\//i.test(html), false, `${combo.name}: zero http(s)://`);
    assert.equal(/xmlns\s*=/i.test(html), false, `${combo.name}: zero xmlns=`);
    assert.equal((html.match(/<script\b/gi) ?? []).length, 2, `${combo.name}: 2 <script> tags`);

    const expectedOrder: Array<{ id: string; navText: string; headingText: string }> = [
      { id: "overview", navText: "总览", headingText: "总览与验证结论" },
      { id: "waveforms", navText: "波形包络", headingText: "交互式多工况波形包络" },
      { id: "montecarlo", navText: "Monte Carlo", headingText: "Monte Carlo 分布直方图" },
      { id: "sensitivity", navText: "灵敏度", headingText: "灵敏度龙卷风与归因" },
    ];
    if (combo.hasJoint) {
      expectedOrder.push({
        id: "joint",
        navText: "多维极限边界",
        headingText: "多维极限边界与安全工作区",
      });
    }
    if (combo.hasPareto) {
      expectedOrder.push({
        id: "pareto",
        navText: "多目标 Pareto 权衡",
        headingText: "多目标 Pareto 自动优化与方案权衡",
      });
    }
    if (combo.hasFault) {
      expectedOrder.push({
        id: "fmea",
        navText: "故障注入 FMEA",
        headingText: "自动故障注入与验收规格盲区检测 (FMEA)",
      });
    }
    expectedOrder.push({
      id: "artifacts",
      navText: "变更集与 .cir",
      headingText: "修正变更集、诊断与可复现 .cir 清单",
    });

    const actualSectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(
      actualSectionIds,
      expectedOrder.map((s) => s.id),
      `${combo.name}: section id order`
    );

    const navMatch = /<nav class="sg-nav"[\s\S]*?<\/nav>/.exec(html);
    assert.ok(navMatch, `${combo.name}: nav bar present`);
    const actualNav = [...navMatch[0].matchAll(/<a href="#([^"]+)">([^<]+)<\/a>/g)].map((m) => ({
      id: m[1],
      label: m[2],
    }));
    assert.deepEqual(
      actualNav,
      expectedOrder.map((s, i) => ({ id: s.id, label: `${i + 1}. ${s.navText}` })),
      `${combo.name}: nav links & continuous numbering`
    );

    const actualHeadings = [
      ...html.matchAll(/<h2 class="sg-section-title">([^<]+)<\/h2>/g),
    ].map((m) => m[1]);
    assert.deepEqual(
      actualHeadings,
      expectedOrder.map((s, i) => `${i + 1}. ${s.headingText}`),
      `${combo.name}: section h2 headings & continuous numbering`
    );
  }
});
