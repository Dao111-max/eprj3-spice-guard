import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPORT_ASSET_RELATIVE_CANDIDATES = [
  "./assets/report/",
  "../assets/report/",
  "../../assets/report/",
] as const;

let cachedReportAssetsDir: string | undefined;
const reportAssetCache = new Map<string, string>();

/**
 * Strictly escapes untrusted project, schematic, diagnostic, or netlist strings
 * before embedding into HTML text nodes or quoted HTML/SVG attributes.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

/**
 * Safely serializes arbitrary JSON data for embedding inside
 * `<script type="application/json">...</script>`, neutralizing `</script>`,
 * HTML comment tokens, `<`/`>`/`&`, and JS line-separator characters `\u2028`/`\u2029`.
 */
export function serializeJsonForScript(data: unknown): string {
  const raw = JSON.stringify(data);
  if (raw === undefined) {
    return "null";
  }
  return raw
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Resolves the built-in offline report assets directory relative to `import.meta.url`.
 * Works identically in dev (`src/render/bundle.ts` via `tsx`), built `dist/` (`dist/assets/report/`),
 * and installed npm packages (`assets/report/`).
 */
export function resolveReportAssetsDir(): string {
  if (cachedReportAssetsDir !== undefined) {
    return cachedReportAssetsDir;
  }

  const checked: string[] = [];
  for (const rel of REPORT_ASSET_RELATIVE_CANDIDATES) {
    const dirPath = fileURLToPath(new URL(rel, import.meta.url));
    checked.push(dirPath);
    if (existsSync(join(dirPath, "styles.css")) && existsSync(join(dirPath, "workbench.js"))) {
      cachedReportAssetsDir = dirPath;
      return dirPath;
    }
  }

  throw new Error(
    `Unable to locate SpiceGuard report assets directory via import.meta.url (${import.meta.url}). Checked: ${checked.join(", ")}`
  );
}

/**
 * Loads an inline report asset (`styles.css` or `workbench.js`) from `assets/report/`
 * with UTF-8 BOM stripping and LF normalization.
 */
export function loadReportAsset(filename: string): string {
  const cached = reportAssetCache.get(filename);
  if (cached !== undefined) {
    return cached;
  }

  const fullPath = join(resolveReportAssetsDir(), filename);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing SpiceGuard report asset: ${fullPath}`);
  }

  const text = readFileSync(fullPath, "utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");

  if (!text.trim()) {
    throw new Error(`SpiceGuard report asset is empty: ${fullPath}`);
  }

  reportAssetCache.set(filename, text);
  return text;
}

/**
 * Clears the in-memory report asset path/text caches (primarily for isolated tests).
 */
export function clearReportAssetCache(): void {
  cachedReportAssetsDir = undefined;
  reportAssetCache.clear();
}

export interface HtmlDocumentParts {
  readonly title: string;
  readonly bodyHtml: string;
  readonly payload: unknown;
  readonly inlineCss?: string;
  readonly inlineJs?: string;
}

/**
 * Offline Content-Security-Policy blocking all network/external requests while
 * permitting inline styles, inline workbench script, and offline Blob downloads.
 */
export const OFFLINE_REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

/**
 * Packages rendered workbench HTML, escaped JSON payload, inline CSS, and inline vanilla JS
 * into a 100% self-contained single-file offline HTML5 document with zero external URLs.
 */
export function assembleSingleFileHtml(parts: HtmlDocumentParts): string {
  const css = parts.inlineCss ?? loadReportAsset("styles.css");
  const js = parts.inlineJs ?? loadReportAsset("workbench.js");
  const safeTitle = escapeHtml(parts.title);
  const safeJson = serializeJsonForScript(parts.payload);

  // Guard inline CSS/JS against accidental tag breakout
  const safeCss = css.replace(/<\/style/gi, "<\\/style");
  const safeJs = js.replace(/<\/script/gi, "<\\/script");

  return [
    "<!DOCTYPE html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${OFFLINE_REPORT_CSP}">`,
    `<title>${safeTitle}</title>`,
    "<style>",
    safeCss,
    "</style>",
    "</head>",
    "<body>",
    parts.bodyHtml,
    `<script id="spice-guard-report-data" type="application/json">${safeJson}</script>`,
    "<script>",
    safeJs,
    "</script>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * Writes a rendered single-file HTML report to disk, creating parent directories as needed,
 * and returns the resolved output path.
 */
export async function writeHtmlReport(filePath: string, html: string): Promise<string> {
  const resolvedPath = resolve(filePath);
  await mkdir(dirname(resolvedPath), { recursive: true });
  await writeFile(resolvedPath, html, "utf8");
  return resolvedPath;
}
