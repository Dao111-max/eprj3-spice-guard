import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "dist");
const assetsSrcDir = path.join(repoRoot, "assets");
const assetsDestDir = path.join(distDir, "assets");
const schemasSrcDir = path.join(repoRoot, "schemas");
const schemasDestDir = path.join(distDir, "schemas");

function copyDirectoryClean(srcDir, destDir, label) {
  if (!existsSync(srcDir)) {
    throw new Error(`[prepare-assets] Required ${label} source directory does not exist: ${srcDir}`);
  }
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(srcDir, destDir, { recursive: true, force: true });
}

if (!existsSync(distDir)) {
  throw new Error(`[prepare-assets] Build output directory does not exist: ${distDir}. Run tsup first.`);
}

copyDirectoryClean(assetsSrcDir, assetsDestDir, "assets");
copyDirectoryClean(schemasSrcDir, schemasDestDir, "schemas");

const manifestPath = path.join(assetsDestDir, "models", "manifest.json");
if (!existsSync(manifestPath)) {
  throw new Error(`[prepare-assets] Missing copied model manifest: ${manifestPath}`);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (!manifest || !Array.isArray(manifest.models) || manifest.models.length === 0) {
  throw new Error(`[prepare-assets] Invalid model manifest at ${manifestPath}`);
}

for (const entry of manifest.models) {
  const target = path.join(assetsDestDir, "models", entry.file);
  if (!existsSync(target)) {
    throw new Error(`[prepare-assets] Missing copied model file for ${entry.id}: ${target}`);
  }
}

const requiredReportAssets = ["styles.css", "workbench.js"];
for (const reportFile of requiredReportAssets) {
  const target = path.join(assetsDestDir, "report", reportFile);
  if (!existsSync(target)) {
    throw new Error(`[prepare-assets] Missing copied report asset file: ${target}`);
  }
  const content = readFileSync(target, "utf8");
  if (/https?:\/\//i.test(content)) {
    throw new Error(
      `[prepare-assets] Report asset "${reportFile}" must not contain external http(s):// URLs.`
    );
  }
}

const requiredSchemas = [
  "sim-spec.v1.schema.json",
  "result.v1.schema.json",
  "fault-injection.v1.schema.json",
];
for (const schemaFile of requiredSchemas) {
  const target = path.join(schemasDestDir, schemaFile);
  if (!existsSync(target)) {
    throw new Error(`[prepare-assets] Missing copied schema file: ${target}`);
  }
}

console.log(
  `[prepare-assets] Copied ${manifest.models.length} SPICE model asset(s), ${requiredReportAssets.length} report asset(s) to dist/assets, and ${requiredSchemas.length} schema(s) to dist/schemas.`
);
