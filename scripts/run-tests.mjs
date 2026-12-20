import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsRoot = path.join(repoRoot, "tests");

/**
 * Recursively discovers `*.test.ts` files under `dir`, sorted deterministically
 * by POSIX-normalized relative path.
 * @param {string} dir
 * @returns {string[]}
 */
function discoverTestFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }

  /** @type {string[]} */
  const found = [];

  /** @param {string} current */
  function walk(current) {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        found.push(path.relative(repoRoot, fullPath));
      }
    }
  }

  walk(dir);

  found.sort((a, b) => {
    const posixA = a.split(path.sep).join("/");
    const posixB = b.split(path.sep).join("/");
    if (posixA < posixB) return -1;
    if (posixA > posixB) return 1;
    return 0;
  });

  return found;
}

const cliArgs = process.argv.slice(2);
const hasExplicitTargets = cliArgs.some((arg) => !arg.startsWith("-"));
const hasExplicitConcurrency = cliArgs.some(
  (arg) => arg === "--test-concurrency" || arg.startsWith("--test-concurrency=")
);
const defaultTestConcurrency = Math.min(4, Math.max(1, availableParallelism()));
const concurrencyArgs = hasExplicitConcurrency
  ? []
  : [`--test-concurrency=${defaultTestConcurrency}`];

/** @type {string[]} */
let testArgs;
if (hasExplicitTargets) {
  testArgs = cliArgs;
} else {
  const discovered = discoverTestFiles(testsRoot);
  if (discovered.length === 0) {
    console.error(`[run-tests] No *.test.ts files found under ${testsRoot}`);
    process.exit(1);
  }
  testArgs = [...cliArgs, ...discovered];
}

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...concurrencyArgs, ...testArgs],
  {
    cwd: hasExplicitTargets ? process.cwd() : repoRoot,
    stdio: "inherit",
  }
);

if (result.error) {
  console.error(`[run-tests] Failed to spawn test runner: ${result.error.message}`);
  process.exit(1);
}

if (result.signal) {
  console.error(`[run-tests] Test runner terminated by signal ${result.signal}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
