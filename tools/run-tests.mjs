#!/usr/bin/env node
// Runs every offline suite in tests/ and aggregates PASS/FAIL counts.
// Exit code 0 only when every suite exits 0 and no FAIL lines appear.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const dir = "tests";
// worker-child.mjs is a subprocess helper driven by mp-harness.mjs, not a standalone suite.
const HELPERS = new Set(["worker-child.mjs", "runtime-doubles.mjs", "journal-probe.mjs", "mixed-version-child.mjs", "run-scope.mjs"]);
const suites = readdirSync(dir).filter((f) => f.endsWith(".mjs") && !HELPERS.has(f)).sort();
let failed = 0, totalPass = 0, totalFail = 0;

for (const s of suites) {
  const r = spawnSync(process.execPath, [join(dir, s)], { encoding: "utf8", timeout: 300000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const pass = out.split("\n").filter((l) => /^PASS\b/.test(l)).length;
  const fail = out.split("\n").filter((l) => /^FAIL\b/.test(l)).length;
  totalPass += pass; totalFail += fail;
  const ok = r.status === 0 && fail === 0;
  if (!ok) { failed++; console.log(`FAIL ${s} (exit=${r.status})`); console.log(out.slice(-1500)); }
  else console.log(`ok   ${s} pass=${pass}`);
}
console.log(`\nTOTAL pass=${totalPass} fail=${totalFail} suites_failed=${failed}`);
process.exit(failed === 0 && totalFail === 0 ? 0 : 1);
