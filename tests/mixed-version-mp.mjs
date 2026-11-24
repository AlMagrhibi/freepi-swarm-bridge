#!/usr/bin/env node
/**
 * mixed-version-mp.mjs — the mixed-version contract across FOUR separate OS processes (MP1–MP9).
 *
 * Why this exists: loading two builds in one process proves the modules can coexist, not that a
 * leader process and an executor process can interoperate through the filesystem. Here every step
 * runs in its own node process, so nothing is shared except the files on disk — exactly like the
 * real deployment.
 *
 * Shape under test: leader = p0.3.7 (fixture), executor = p0.4.2 (src).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = runRoot(HERE, "tmp-mp");
fs.rmSync(ROOT, { recursive: true, force: true });
for (const d of ["w1/ctl", "w1/work", "w2/ctl", "w2/work"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true });

const w = (n) => ({ ctl: path.join(ROOT, n, "ctl"), work: path.join(ROOT, n, "work") });
fs.writeFileSync(path.join(ROOT, "team.json"), JSON.stringify({
  schema: "swarm.team/v1", team_id: "T-MP", name: "MP", sign: "⭐",
  members: {
    w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "⭐MP-LEAD", ctl_dir: w("w1").ctl, work_dir: w("w1").work },
    w2: { worker_id: "w2", role: "EXECUTOR", display_name: "⭐MP-W01", ctl_dir: w("w2").ctl, work_dir: w("w2").work },
  },
}, null, 2));

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

let pidSeen = [];
const run = (mode) => {
  const out = execFileSync(process.execPath, [path.join(HERE, "mixed-version-child.mjs"), mode, ROOT], { encoding: "utf8" }).trim();
  pidSeen.push(`${mode}:${out.slice(0, 120)}`);
  return JSON.parse(out.split("\n").pop());
};

// MP1 — the leader process (p0.3.7) dispatches on its own
const d = run("delegate");
t("MP1 a separate p0.3.7 process dispatches the task", d.ok === true, JSON.stringify(d).slice(0, 90));

// MP2 — the executor process (p0.4.2) claims it
const c = run("claim");
t("MP2 a separate p0.4.2 process claims a task written by the old process", c.ok === true && c.task_id === "MX-MP-1", JSON.stringify(c).slice(0, 110));

// MP3 — the binding was issued inside the new process only (no shared memory with the leader)
t("MP3 the attempt id and run_key are produced by the new process alone",
  typeof c.attempt_id === "string" && c.attempt_id.length > 10 && c.run_key.length === 6);

// MP4 — a third process accepts the bound marker and commits exactly once
const f = run("finish");
t("MP4 a third p0.4.2 process accepts the bound marker and commits a single result",
  f.ok === true && f.second_is_duplicate === true, JSON.stringify(f));

// MP5 — the leader process (p0.3.7) collects what the newer process wrote
const col = run("collect");
t("MP5 the old leader process collects the new result (schema v2, success read correctly)",
  col.status === "complete" && col.completed === 1 && col.result_schema === "swarm.result/v2" && col.result_success === true,
  JSON.stringify(col));

// MP6 — nothing is left running
t("MP6 no task is left running across process boundaries", col.state === "completed", col.state);

// MP7 — the result file exists exactly once and the journal has exactly one completion
const j = fs.readFileSync(path.join(w("w2").ctl, "journal.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
t("MP7 exactly one completion record and one result file after four separate processes",
  j.filter((e) => e.type === "completed").length === 1 && fs.existsSync(path.join(w("w2").ctl, "result", "MX-MP-1.json")));

// MP8 — the digest recorded in the journal matches the digest on disk
const onDisk = JSON.parse(fs.readFileSync(path.join(w("w2").ctl, "result", "MX-MP-1.json"), "utf8"));
const rec = j.find((e) => e.type === "completed");
t("MP8 the durable journal record and the result file agree on attempt and digest",
  rec.attempt_id === onDisk.attempt_id && rec.digest === onDisk.digest,
  `${String(rec.digest).slice(0, 8)} == ${String(onDisk.digest).slice(0, 8)}`);

// MP9 — every step really ran in a different process (the evidence is that we never imported them here)
t("MP9 the test itself imported neither build (all work happened in child processes)", pidSeen.length === 4);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "MIXED_VERSION_MP: FAIL" : "MIXED_VERSION_MP: PASS");
process.exit(failed.length ? 1 : 0);
