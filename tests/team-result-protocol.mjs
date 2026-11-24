#!/usr/bin/env node
/**
 * team-result-protocol.mjs — p0.4.0 aggregate fields + validation + backward compatibility (T1–T12).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-teamresult");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const root = P.makeTask({
  task_id: "ROOT-T", parent_task_id: null, root_task_id: "ROOT-T", run_id: "run-t",
  team_id: "T01", assigned_by: { worker_id: "w1", role: "TEAM_LEADER" },
  assigned_to: { worker_id: "w1", role: "TEAM_LEADER" }, objective: "aggregate",
  acceptance_criteria: ["x"], work_dir: ROOT,
});

const outcome = {
  status: "complete",
  missing: [],
  duplicates: [],
  rejected: [],
  invalid: [],
  results: [
    { task_id: "C1", worker_id: "w2", role: "EXECUTOR", status: "completed", success: true, summary: "core", artifacts: ["core.py"], completed_at: new Date().toISOString() },
    { task_id: "C2", worker_id: "w3", role: "EXECUTOR", status: "completed", success: true, summary: "stats", artifacts: ["stats.py", "t.py"], completed_at: new Date().toISOString() },
  ],
};

const targets = new Map([["C1", "w2"], ["C2", "w3"]]);
const agg = P.aggregateTeamResult(root, outcome, targets);

// T1 target + worker_id on every child
t("T1 every child carries both worker_id and target",
  agg.children.length === 2 && agg.children.every((c) => typeof c.worker_id === "string" && typeof c.target === "string"),
  JSON.stringify(agg.children.map((c) => `${c.task_id}:${c.worker_id}->${c.target}`)));

// T2 root identity fields
t("T2 the aggregate carries team_id, root_task_id, source_worker and destination",
  agg.team_id === "T01" && agg.root_task_id === "ROOT-T" && agg.source_worker === "w1" && agg.destination === "primary",
  `team=${agg.team_id} src=${agg.source_worker} dst=${agg.destination}`);

// T3 child_task_ids
t("T3 child_task_ids lists exactly the aggregated children",
  Array.isArray(agg.child_task_ids) && agg.child_task_ids.join(",") === "C1,C2");

// T4 artifact references flattened
t("T4 artifact_references is the flattened list of child artifacts",
  agg.artifact_references.join(",") === "core.py,stats.py,t.py", JSON.stringify(agg.artifact_references));

// T5 timestamps
t("T5 started_at and finished_at are both present ISO strings",
  typeof agg.started_at === "string" && typeof agg.finished_at === "string" &&
  !Number.isNaN(Date.parse(agg.started_at)) && !Number.isNaN(Date.parse(agg.finished_at)));

// T6 validation accepts the aggregate
const v = P.validateTeamResult(agg);
t("T6 validateTeamResult accepts a well-formed aggregate", v.ok === true && v.errors.length === 0, JSON.stringify(v.errors));

// T7 no legacy fields reported for a fresh aggregate
t("T7 a fresh p0.4.0 aggregate reports no legacy (missing) fields", v.legacy.length === 0, JSON.stringify(v.legacy));

// T8 backward compatibility: a p0.3.7 payload validates and only lists new fields as legacy
const v037 = {
  schema: "swarm.team-result/v1", root_task_id: "ROOT-R3", run_id: "run-r3", team_id: "T01",
  status: "complete", child_tasks: 2, completed: 2, failed: 0, rejected: [], invalid: [],
  verification: { verified: true, detail: "2/2 children verified" },
  children: [
    { task_id: "R3-W2-CORE", worker_id: "w2", status: "completed", success: true, summary: "s", artifacts: [] },
    { task_id: "R3-W3-STATS", worker_id: "w3", status: "completed", success: true, summary: "s", artifacts: [] },
  ],
  finished_at: "2026-11-23T12:31:58.000Z",
};
const b = P.validateTeamResult(v037);
t("T8 a real p0.3.7 payload still validates (backward compatible)",
  b.ok === true && b.errors.length === 0, JSON.stringify(b.errors));
t("T9 the p0.3.7 payload reports its missing p0.4.0 fields as legacy, not as errors",
  b.legacy.includes("source_worker") && b.legacy.includes("child_task_ids") &&
  b.legacy.includes("child:R3-W2-CORE:target"),
  JSON.stringify(b.legacy));

// T10 negative: mismatch between declared ids and children
const bad = { ...agg, child_task_ids: ["C1"] };
t("T10 a child_task_ids mismatch is rejected", P.validateTeamResult(bad).errors.includes("child_task_ids_mismatch"));

// T11 negative: claims verified while incomplete
const lie = { ...agg, verification: { verified: true, detail: "x" }, failed: 1 };
t("T11 an aggregate that says verified while it has failures is rejected",
  P.validateTeamResult(lie).errors.includes("verified_but_incomplete"));

// T12 negative: duplicate child id
const dup = { ...agg, children: [...agg.children, { ...agg.children[0] }], child_tasks: 3, child_task_ids: ["C1", "C2", "C1"] };
t("T12 a duplicated child task id is rejected", P.validateTeamResult(dup).errors.includes("child:C1:duplicate"));

// T13 negative: missing worker id
const noWorker = { ...agg, children: [{ ...agg.children[0], worker_id: undefined }] };
t("T13 a child without worker_id is rejected", P.validateTeamResult(noWorker).errors.some((e) => e.includes("missing_worker_id")));

// T14 negative: wrong schema
t("T14 an unknown schema is rejected", P.validateTeamResult({ ...agg, schema: "swarm.team-result/v0" }).errors.includes("schema"));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "TEAM_RESULT: FAIL" : "TEAM_RESULT: PASS");
process.exit(failed.length ? 1 : 0);
