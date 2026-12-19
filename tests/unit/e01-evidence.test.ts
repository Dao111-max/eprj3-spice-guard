import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("E01 archived and generated verification rows have the same nine columns", async () => {
  const evidence = new URL("../../docs/evidence/e01-eda-local-verification.md", import.meta.url);
  const markdown = (await readFile(evidence, "utf8")).replaceAll("\r\n", "\n");
  const rows = markdown.split("\n").filter((row) => row.startsWith("| Case "));
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.split("|").length - 2, 9);
  const script = new URL("../../scripts/verify-eda-local.mjs", import.meta.url);
  const { buildMarkdownSummary } = await import(script.href);
  const data = JSON.parse(await readFile(new URL(evidence.href.replace(/md$/, "json")), "utf8"));
  assert.equal(buildMarkdownSummary(data).trim(), markdown.trim());
});
