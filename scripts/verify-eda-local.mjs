#!/usr/bin/env node
/**
 * E01 Local Controlled Windows Live Verification Script (JLCEDA Pro / EasyEDA Pro 4.1.128+)
 *
 * Usage:
 *   node scripts/verify-eda-local.mjs [--mc-samples 200] [--concurrency 4] [--headless] [--write-evidence] [--keep-copies]
 *   node --import tsx scripts/verify-eda-local.mjs --src [--mc-samples 50] [--write-evidence]
 *
 * Guarantees:
 * - Original .eprj3 project directories under examples/ are NEVER modified (SHA-256 verified before & after).
 * - All live EDA sessions operate strictly on brand-new isolated temp copies and close with --destroy true.
 * - Never touches origin:"user" editor sessions.
 * - Redacts machine-specific paths before writing evidence under docs/evidence/.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");

function parseArgs(argv) {
  const opts = {
    mcSamples: 200,
    concurrency: Math.min(4, Math.max(2, cpus().length)),
    headless: true,
    writeEvidence: false,
    keepCopies: false,
    useSrc: false,
    skipReconcile: false,
    requireNgspice: false,
    timeoutMs: 90_000,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--mc-samples") {
      opts.mcSamples = Number.parseInt(argv[++i] ?? "200", 10);
    } else if (tok === "--concurrency") {
      opts.concurrency = Number.parseInt(argv[++i] ?? "4", 10);
    } else if (tok === "--headless") {
      opts.headless = true;
    } else if (tok === "--visible") {
      opts.headless = false;
    } else if (tok === "--write-evidence") {
      opts.writeEvidence = true;
    } else if (tok === "--keep-copies") {
      opts.keepCopies = true;
    } else if (tok === "--src") {
      opts.useSrc = true;
    } else if (tok === "--skip-reconcile") {
      opts.skipReconcile = true;
    } else if (tok === "--require-ngspice") {
      opts.requireNgspice = true;
    } else if (tok === "--no-require-ngspice") {
      opts.requireNgspice = false;
    } else if (tok === "--timeout") {
      opts.timeoutMs = Number.parseInt(argv[++i] ?? "90000", 10);
    }
  }
  return opts;
}

function sanitizePathString(value) {
  if (typeof value !== "string") return value;
  const repoFwd = REPO_ROOT.replace(/\\/g, "/");
  const homeFwd = homedir().replace(/\\/g, "/");
  const tmpFwd = tmpdir().replace(/\\/g, "/");
  let out = value.replace(/\\/g, "/");
  // Replace repo root first with <REPO>
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  out = out.replace(new RegExp(esc(repoFwd), "gi"), "<REPO>");
  out = out.replace(new RegExp(esc(tmpFwd), "gi"), "<TMP>");
  out = out.replace(new RegExp(esc(homeFwd), "gi"), "<HOME>");
  out = out.replace(/[A-Za-z]:\/Program Files[^/\s"']*\/(lceda-pro|easyeda-pro)/gi, "<EDA_INSTALL>/$1");
  return out;
}

function sanitizeDeep(obj) {
  if (typeof obj === "string") return sanitizePathString(obj);
  if (Array.isArray(obj)) return obj.map(sanitizeDeep);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) {
        out[k] = sanitizeDeep(v);
      }
    }
    return out;
  }
  return obj;
}

async function loadSdk(useSrc) {
  const distIndex = join(REPO_ROOT, "dist", "index.js");
  if (!useSrc && existsSync(distIndex)) {
    const sdk = await import(`file://${distIndex.replace(/\\/g, "/")}`);
    if (typeof sdk.fixProject === "function" && typeof sdk.probeEdaClient === "function") {
      return sdk;
    }
  }
  const cliBridgeMod = await import(`file://${join(REPO_ROOT, "src", "cli-bridge", "index.ts").replace(/\\/g, "/")}`);
  const fixMod = await import(`file://${join(REPO_ROOT, "src", "app", "fix.ts").replace(/\\/g, "/")}`);
  return { ...cliBridgeMod, ...fixMod };
}

function check(ok, reason) {
  return ok ? { status: "PASS" } : { status: "FAIL", reason };
}

function skipped(reason) {
  return { status: "SKIPPED", reason };
}

function assessReconciliation(rec, options) {
  const mismatch = (source) => rec.mismatches.find((entry) => entry.source === source);
  const normal = check(
    rec.normalExported && rec.comparedComponentCount > 0 && rec.comparedNetCount > 0 && !mismatch("normal"),
    mismatch("normal")?.message ?? "普通网表未成功导出或缺少器件、网络"
  );
  const ngspice = !rec.ngspiceExported && !options.requireNgspice && !mismatch("ngspice")
    ? skipped("标准 PCB 原理图未提供可用的仿真网表，本次未要求 Ngspice 导出")
    : check(rec.ngspiceExported && !mismatch("ngspice"), mismatch("ngspice")?.message ?? "未导出仿真网表");
  const ok = rec.ok && normal.status === "PASS" && ngspice.status !== "FAIL" && !rec.mismatches.length;
  return { ...rec, ok, checks: { normal, ngspice } };
}

function assessCase(c, options) {
  const cmp = c.comparison;
  const reconciliation = options.skipReconcile
    ? skipped("指定了 --skip-reconcile，未执行副本写回前对账")
    : check(c.reconciled === true, "副本写回前对账失败或无结果");
  const writeback = !c.writebackItems?.length && reconciliation.status === "FAIL"
    ? skipped("写回前对账未通过")
    : check(c.writebackItems?.length && c.writebackItems.every((x) => x.applied)
        && c.originalUnchanged && c.persistReady && c.docsConsistent, "写回、原件哈希或持久化检查失败");
  const formatValidate = c.formatValidate
    ? check(c.formatValidate.ok && c.formatValidate.errorCount === 0, "格式检查失败")
    : skipped("副本写回未完成，缺少格式检查记录");
  const diskReparse = c.formatValidate
    ? check(c.diskReparseVerified, "重解析或拓扑校验失败")
    : skipped("未进入磁盘验证阶段");
  const beforeAfter = cmp
    ? check(cmp.sameSpecDigest && cmp.sameMonteCarloSeed && cmp.beforeStatus === "fail"
        && cmp.afterStatus === "pass" && cmp.allPassedAfter, "规格、种子或修正前后结论不符合预期")
    : skipped("没有可比较的修正前后仿真结果");
  const checks = { reconciliation, writeback, formatValidate, diskReparse, beforeAfter };
  const ok = c.ok && Object.values(checks).every((item) => item.status === "PASS");
  return { ...c, checks, ok };
}

export function evaluateEvidence(data) {
  const reconciliations = data.reconciliations.map((r) => assessReconciliation(r, data.options));
  const cases = data.cases.map((c) => assessCase(c, data.options));
  const complete = (rows, ids) => rows.length === ids.length
    && ids.every((id) => rows.some((r) => r.id === id && r.ok));
  const ok = data.safetyGuards.length === 3 && data.safetyGuards.every((g) => g.passed)
    && complete(reconciliations, ["case1-reconcile", "case2-reconcile"])
    && complete(cases, ["case1-555-breathing", "case2-ac-filter", "case2-tran-ref"]);
  return { ...data, reconciliations, cases, ok };
}

function displayCheck(item) {
  const reason = item.reason?.replaceAll("|", "&#124;").replace(/[\r\n]+/g, " ");
  return reason ? `${item.status}（${reason}）` : item.status;
}

export function buildMarkdownSummary(data) {
  const evidence = evaluateEvidence(data);
  const lines = [
    "# E01 · 本地受控 Windows `lceda-pro` 实机对账与副本写回验证证据",
    "",
    `- **执行时间 (UTC)**：\`${evidence.executedAt}\``,
    `- **Node.js**：\`${evidence.environment.nodeVersion}\`（\`${evidence.environment.platform}/${evidence.environment.arch}\`）`,
    `- **EDA 客户端**：\`${evidence.edaDoctor.distribution ?? "unknown"}\` \`${evidence.edaDoctor.version ?? "unknown"}\`（\`connected=${String(evidence.edaDoctor.connected)}\`, \`versionMatch=${String(evidence.edaDoctor.versionMatch)}\`, \`mode=${evidence.edaDoctor.mode ?? "unknown"}\`）`,
    `- **总结果**：**${evidence.ok ? "PASS" : "FAIL"}**`,
    "",
    "## 1. 安全护栏拒绝测试（原工程零写入）",
    "",
    "| 检查项 | 预期 | 实际 | 状态 |",
    "|---|---|---|---|",
  ];
  for (const g of evidence.safetyGuards) {
    lines.push(`| ${g.name} | ${g.expected} | ${g.actual} | ${g.passed ? "PASS" : "FAIL"} |`);
  }

  lines.push(
    "",
    "## 2. 普通网表双向对账与 Ngspice 仿真网表导出",
    "",
    "| 工程 | 普通网表对账 | 器件 / 网络 | 差异数 | 已用地网别名 | Ngspice 导出 | 结论 |",
    "|---|---|---|---|---|---|---|"
  );
  for (const r of evidence.reconciliations) {
    lines.push(
      `| **${r.label}** | ${r.normalFormat ?? "-"} ${displayCheck(r.checks.normal)} | ${r.comparedComponentCount} / ${r.comparedNetCount} | ${r.mismatches.length} | ${r.groundAliases.join(", ") || "无"} | ${displayCheck(r.checks.ngspice)} | ${r.ok ? "PASS" : "FAIL"} |`
    );
  }
  lines.push(
    "",
    "## 3. 隔离副本写回与复验",
    "",
    "副本写回通过要求原件 SHA-256 不变、属性已更新、持久化和文档一致性等待均成功。复验要求同规格、同种子，修正前失败且修正后通过。",
    "",
    "| 案例 | 修改项 | 写回前对账 | 副本写回 | Format Validate | 磁盘重解析 | Before/After 复验 | 角点 · MC（前 → 后） | 结论 |",
    "|---|---|---|---|---|---|---|---|---|"
  );

  for (const c of evidence.cases) {
    const changes = (c.appliedChanges ?? [])
      .map((x) => `${x.ref}: ${x.originalRaw} -> ${x.candidateFormatted}`)
      .join("; ") || "-";
    const fv = c.formatValidate
      ? ` err=${c.formatValidate.errorCount}, warn=${c.formatValidate.warningCount}`
      : "";
    const checks = c.checks;
    const beforeStr = `${c.comparison?.beforeCornersPassed ?? "-"}/${c.comparison?.beforeCornersPlanned ?? "-"} · ${c.comparison?.beforeMcPassed ?? "-"}/${c.comparison?.beforeMcPlanned ?? "-"}`;
    const afterStr = `${c.comparison?.afterCornersPassed ?? "-"}/${c.comparison?.afterCornersPlanned ?? "-"} · ${c.comparison?.afterMcPassed ?? "-"}/${c.comparison?.afterMcPlanned ?? "-"}`;
    lines.push(
      `| ${c.label} | ${changes} | ${displayCheck(checks.reconciliation)} | ${displayCheck(checks.writeback)} | ${displayCheck(checks.formatValidate)}${fv} | ${displayCheck(checks.diskReparse)} | ${displayCheck(checks.beforeAfter)} | ${beforeStr} → ${afterStr} | ${c.ok ? "PASS" : "FAIL"} |`
    );
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sdk = await loadSdk(opts.useSrc);
  const {
    LcedaCliBridge,
    probeEdaClient,
    validateCopyTargetPath,
    reconcileProjectNetlists,
    fixProject,
  } = sdk;

  const bridge = new LcedaCliBridge({ defaultTimeoutMs: opts.timeoutMs });
  const edaDoctor = await probeEdaClient({ defaultTimeoutMs: opts.timeoutMs });
  console.log("[E01] EDA Doctor:", JSON.stringify(sanitizeDeep(edaDoctor)));

  if (!edaDoctor.available || edaDoctor.versionSupported === false) {
    console.error(
      `[E01] SKIP/FAIL: Desktop JLCEDA Pro / EasyEDA Pro v4.1.118+ is required (available=${String(
        edaDoctor.available
      )}, version=${edaDoctor.version ?? "none"}).`
    );
    process.exitCode = 1;
    return;
  }

  const case1Project = join(
    REPO_ROOT,
    "examples",
    "01-555-breathing",
    "project",
    "typec-555-breathing-led.eprj3"
  );
  const case1Spec = join(REPO_ROOT, "examples", "01-555-breathing", "spec", "sim-spec.json");
  const case2Project = join(
    REPO_ROOT,
    "examples",
    "02-active-filter-ref",
    "project",
    "active-filter-ref.eprj3"
  );
  const case2AcSpec = join(
    REPO_ROOT,
    "examples",
    "02-active-filter-ref",
    "spec",
    "ac-filter.sim-spec.json"
  );
  const case2TranSpec = join(
    REPO_ROOT,
    "examples",
    "02-active-filter-ref",
    "spec",
    "tran-ref-load.sim-spec.json"
  );

  // 1. Safety guard rejection tests
  const case2Dir = dirname(case2Project);
  const guardSame = await validateCopyTargetPath(case2Dir, case2Dir);
  const guardSub = await validateCopyTargetPath(case2Dir, join(case2Dir, "sub-copy"));
  const guardNoConfirm = await fixProject(case2Project, {
    specPath: case2TranSpec,
    outProjectDir: join(tmpdir(), "sg-e01-should-not-exist"),
  });

  const safetyGuards = [
    {
      name: "Reject write to original project path",
      expected: "UNSAFE_WRITE_TARGET",
      actual: guardSame.ok ? "ALLOWED" : guardSame.diagnostic?.code ?? "REJECTED",
      passed: !guardSame.ok && guardSame.diagnostic?.code === "UNSAFE_WRITE_TARGET",
    },
    {
      name: "Reject write to subdirectory inside original",
      expected: "UNSAFE_WRITE_TARGET",
      actual: guardSub.ok ? "ALLOWED" : guardSub.diagnostic?.code ?? "REJECTED",
      passed: !guardSub.ok && guardSub.diagnostic?.code === "UNSAFE_WRITE_TARGET",
    },
    {
      name: "Reject --out-project without --confirm",
      expected: "exitCode=2, solverCalls=0",
      actual: `exitCode=${guardNoConfirm.exitCode}, solverCalls=${guardNoConfirm.solverCalls}`,
      passed: guardNoConfirm.exitCode === 2 && guardNoConfirm.solverCalls === 0,
    },
  ];

  // 2. Live reconciliation probe on Case 1 & Case 2 (isolated temp copies)
  const reconciliations = [];
  for (const target of [
    { id: "case1-reconcile", label: "Case 1 (555 breathing)", project: case1Project, spec: case1Spec },
    { id: "case2-reconcile", label: "Case 2 (Active Filter + TL431)", project: case2Project, spec: case2AcSpec },
  ]) {
    console.log(`[E01] Running live netlist reconciliation: ${target.label}...`);
    const rec = await reconcileProjectNetlists(target.project, {
      specPath: target.spec,
      bridge,
      headless: opts.headless,
      requireNgspice: opts.requireNgspice,
      timeoutMs: opts.timeoutMs,
    });
    reconciliations.push({
      id: target.id,
      label: target.label,
      project: relative(REPO_ROOT, target.project).replace(/\\/g, "/"),
      ok: rec.ok,
      normalExported: rec.normalExported,
      normalFormat: rec.normalFormat,
      ngspiceExported: rec.ngspiceExported,
      comparedComponentCount: rec.comparedComponentCount,
      comparedNetCount: rec.comparedNetCount,
      groundAliases: rec.groundAliases,
      exclusions: rec.exclusions,
      mismatches: rec.mismatches,
      diagnostics: rec.diagnostics,
    });
    console.log(
      `[E01] Reconcile ${target.id}: ok=${rec.ok}, normal=${rec.normalExported}(${rec.normalFormat ?? "-"}), ngspice=${rec.ngspiceExported}, comps=${rec.comparedComponentCount}, mismatches=${rec.mismatches.length}`
    );
  }

  // 3. Live isolated-copy writeback + format validate + disk re-parse + Before/After simulation verification
  const tempWorkRoot = await mkdtemp(join(tmpdir(), "spice-guard-e01-"));
  const caseResults = [];

  try {
    const scenarios = [
      {
        id: "case1-555-breathing",
        label: "Case 1 · 555 Breathing LED (R6 E24)",
        project: case1Project,
        spec: case1Spec,
      },
      {
        id: "case2-ac-filter",
        label: "Case 2 · Sallen-Key LPF AC (R1 E96)",
        project: case2Project,
        spec: case2AcSpec,
      },
      {
        id: "case2-tran-ref",
        label: "Case 2 · TL431 Ref Load Step (R_TOP E96)",
        project: case2Project,
        spec: case2TranSpec,
      },
    ];

    const evidenceDir = join(REPO_ROOT, "docs", "evidence");
    if (opts.writeEvidence) {
      await mkdir(evidenceDir, { recursive: true });
    }

    for (const sc of scenarios) {
      const copyTarget = join(tempWorkRoot, sc.id);
      console.log(`[E01] Running live copy writeback & Before/After verify: ${sc.label}...`);
      const res = await fixProject(sc.project, {
        specPath: sc.spec,
        outProjectDir: copyTarget,
        confirm: true,
        mcSamples: opts.mcSamples,
        concurrency: opts.concurrency,
        headless: opts.headless,
        skipReconcile: opts.skipReconcile,
        requireNgspice: opts.requireNgspice,
        timeoutMs: opts.timeoutMs,
        bridge,
      });

      let htmlEvidenceRelPath;
      if (opts.writeEvidence && res.before && typeof sdk.renderHtmlReport === "function") {
        const sanitizedBefore = sanitizeDeep(res.before);
        const rawComparison =
          typeof sdk.buildReportFixComparison === "function"
            ? sdk.buildReportFixComparison(res)
            : undefined;
        const sanitizedComparison = rawComparison ? sanitizeDeep(rawComparison) : undefined;
        const html = sdk.renderHtmlReport(sanitizedBefore, {
          title: `SpiceGuard E01 Live Verification · ${sc.label}`,
          ...(sanitizedComparison ? { comparison: sanitizedComparison } : {}),
        });
        const htmlFileName = `e01-${sc.id}.report.html`;
        await writeFile(join(evidenceDir, htmlFileName), html, "utf8");
        htmlEvidenceRelPath = `docs/evidence/${htmlFileName}`;
      }

      const summary = {
        id: sc.id,
        label: sc.label,
        project: relative(REPO_ROOT, sc.project).replace(/\\/g, "/"),
        spec: relative(REPO_ROOT, sc.spec).replace(/\\/g, "/"),
        ...(htmlEvidenceRelPath ? { htmlReport: htmlEvidenceRelPath } : {}),
        ok: res.ok,
        status: res.status,
        exitCode: res.exitCode,
        mode: res.mode,
        degraded: res.degraded,
        solverCalls: res.solverCalls,
        originalUnchanged: res.writeback?.originalUnchanged ?? false,
        persistReady: res.writeback?.persistReady ?? false,
        docsConsistent: res.writeback?.docsConsistent ?? false,
        diskReparseVerified: res.writeback?.diskReparseVerified ?? false,
        reconciled: res.writeback?.reconciliation?.ok ?? null,
        formatValidate: res.writeback?.formatValidate,
        appliedChanges: res.appliedChangeSet?.changes.map((ch) => ({
          ref: ch.ref,
          originalRaw: ch.originalRaw,
          candidateFormatted: ch.candidateFormatted,
          series: ch.series,
          bomActionRequired: ch.bomActionRequired,
          bomTarget: ch.bomTarget,
        })),
        writebackItems: res.writeback?.items,
        comparison: res.comparison,
        warnings: res.diagnostics
          .filter((d) => d.severity === "warning")
          .map((d) => ({ code: d.code, ref: d.ref, message: d.message })),
        errors: res.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => ({ code: d.code, ref: d.ref, message: d.message })),
      };
      caseResults.push(summary);
      console.log(
        `[E01] ${sc.id}: ok=${res.ok}, exit=${res.exitCode}, origUnchanged=${summary.originalUnchanged}, fmtErr=${summary.formatValidate?.errorCount ?? "n/a"}, before=${res.before?.status} -> after=${res.after?.status}`
      );
    }
  } finally {
    if (!opts.keepCopies) {
      await rm(tempWorkRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const evidence = evaluateEvidence(sanitizeDeep({
    schemaVersion: 1,
    executedAt: new Date().toISOString(),
    options: {
      mcSamples: opts.mcSamples,
      concurrency: opts.concurrency,
      headless: opts.headless,
      requireNgspice: opts.requireNgspice,
      skipReconcile: opts.skipReconcile,
    },
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    edaDoctor,
    safetyGuards,
    reconciliations,
    cases: caseResults,
  }));
  for (const row of [...evidence.reconciliations, ...evidence.cases]) {
    const checks = Object.entries(row.checks).map(([name, item]) => `${name}=${displayCheck(item)}`);
    console.log(`[E01] ${row.id} ${row.ok ? "PASS" : "FAIL"}: ${checks.join(", ")}`);
  }

  if (opts.writeEvidence) {
    const evidenceDir = join(REPO_ROOT, "docs", "evidence");
    await mkdir(evidenceDir, { recursive: true });
    const jsonPath = join(evidenceDir, "e01-eda-local-verification.json");
    const mdPath = join(evidenceDir, "e01-eda-local-verification.md");
    await writeFile(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    await writeFile(mdPath, buildMarkdownSummary(evidence), "utf8");
    console.log(`[E01] Wrote sanitized evidence to docs/evidence/e01-eda-local-verification.{json,md}`);
  }

  if (!evidence.ok) {
    console.error("[E01] Verification FAILED. Inspect errors above.");
    process.exitCode = 1;
    return;
  }

  console.log("[E01] All required local EDA verification checks PASSED.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main().catch((err) => {
  console.error(`[E01] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
