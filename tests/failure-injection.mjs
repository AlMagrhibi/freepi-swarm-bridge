#!/usr/bin/env node
/**
 * failure-injection.mjs — p0.4.0 failure modes (F1–F14), harness only.
 *
 * No live POLARIS session is touched: everything runs in tmp-failinject with a fake runtime.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-failinject");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);
const C = await import(pathToFileURL(path.join(SRC, "commit.ts")).href);
const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);
const mkTask = (id) => P.makeTask({
  task_id: id, parent_task_id: null, root_task_id: `ROOT-${id}`, run_id: "run-f", team_id: "T01",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w2", role: "EXECUTOR" },
  objective: "failure test", acceptance_criteria: ["x"], work_dir: "/tmp",
});

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

// ---------- F1 worker crash mid-task: journal says claimed/started, no result -> recoverable
let ctl = path.join(ROOT, "f1");
const j1 = new J.Journal(path.join(ctl, "journal.ndjson"));
j1.append({ type: "claimed", task_id: "F1-T", attempt_id: "a1", worker_id: "w2" });
j1.append({ type: "started", task_id: "F1-T", attempt_id: "a1", worker_id: "w2" });
let v = j1.view().get("F1-T");
t("F1 a worker crash after start leaves a non-terminal, recoverable task state",
  v.status === "running" && v.terminal === false && !fs.existsSync(C.resultPath(ctl, "F1-T")));

// F2 reconciliation does NOT invent a completion for a crashed task
const acts1 = C.reconcile(ctl, j1);
t("F2 reconcile never fabricates a result for a crashed running task",
  !acts1.some((a) => a.task_id === "F1-T") && !fs.existsSync(C.resultPath(ctl, "F1-T")));

// F3 interrupt record is non-terminal and explicitly named
j1.append({ type: "interrupted", task_id: "F1-T", attempt_id: "a1", worker_id: "w2", detail: "process_exit" });
v = j1.view().get("F1-T");
t("F3 an interrupted task stays non-terminal and keeps its attempt lineage",
  v.status === "interrupted" && v.terminal === false && v.attempt_id === "a1");

// F4 duplicate dispatch: two claims for the same task id are both recorded, last attempt wins
j1.append({ type: "claimed", task_id: "F1-T", attempt_id: "a2", worker_id: "w2" });
v = j1.view().get("F1-T");
t("F4 a re-dispatch creates a new attempt id and supersedes the old one in the view",
  v.attempt_id === "a2" && v.status === "claimed");

// F5 duplicate dispatch does not duplicate the result commit
const p1 = { success: true, summary: "recovered", artifacts: [] };
const r1 = C.commitResult(ctl, "F1-T", "a2", "w2", p1, j1, { task: mkTask("F1-T") });
const r2 = C.commitResult(ctl, "F1-T", "a2", "w2", p1, j1, { task: mkTask("F1-T") });
t("F5 a duplicated dispatch cannot produce two result commits", r1.ok && !r1.duplicate && r2.duplicate === true);

// F6 lost ACK: a completion exists but the parent never observed it -> a second collect still sees it
const jReadBack = new J.Journal(path.join(ctl, "journal.ndjson"));
t("F6 a completion whose ACK was lost is still visible to a later reader (no data loss)",
  jReadBack.hasCompletion("F1-T", "a2", J.resultDigest(p1)) && fs.existsSync(C.resultPath(ctl, "F1-T")));

// F7 corrupted result file: journal remains authoritative, reconcile flags it without crashing
ctl = path.join(ROOT, "f7");
const j7 = new J.Journal(path.join(ctl, "journal.ndjson"));
fs.mkdirSync(path.join(ctl, "result"), { recursive: true });
fs.writeFileSync(C.resultPath(ctl, "F7-T"), "{ truncated");
const acts7 = C.reconcile(ctl, j7);
t("F7 a corrupted result file is reported, not silently trusted, and reconcile does not throw",
  acts7.some((a) => a.task_id === "F7-T" && a.detail === "unreadable_result"));

// F8 result with mismatched identity (file name vs content) is refused as authoritative
fs.writeFileSync(C.resultPath(ctl, "F8-T"), JSON.stringify({ schema: "swarm.result/v2", task_id: "SOMETHING-ELSE", success: true }));
const acts8 = C.reconcile(ctl, j7);
t("F8 a result whose task_id disagrees with its filename is flagged",
  acts8.some((a) => a.task_id === "F8-T" && a.detail === "result_identity_mismatch"));

// F9 stale completion marker: an old marker left on disk is refused after a restart with a new run_key
const M = await import(pathToFileURL(path.join(SRC, "marker.ts")).href);
const work = path.join(ROOT, "f9", "work");
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, M.MARKER_FILE), JSON.stringify({
  task_id: "F9-T", attempt_id: "old-att", worker_id: "w2", run_key: "0".repeat(32), status: "success", summary: "stale",
}));
const bind = { task_id: "F9-T", attempt_id: "new-att", worker_id: "w2", run_key: "1".repeat(32), work_dir: work, started_at: Date.now() };
t("F9 a stale marker surviving a restart is refused (wrong_attempt)",
  M.readMarker(bind).reason === "wrong_attempt");

// F10 parent aggregation failure: a missing child yields status failed, never 'complete'
const rootTask = P.makeTask({
  task_id: "ROOT-F", parent_task_id: null, root_task_id: "ROOT-F", run_id: "r", team_id: "T01",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w1", role: "TEAM_LEADER" },
  objective: "aggregate", acceptance_criteria: ["x"], work_dir: ROOT,
});
const partial = P.aggregateTeamResult(rootTask, {
  status: "complete",
  missing: ["C-MISSING"], duplicates: [], rejected: [], invalid: [],
  results: [{ task_id: "C1", worker_id: "w2", status: "completed", success: true, summary: "s", artifacts: [] }],
}, new Map([["C1", "w2"]]));
t("F10 a missing child makes the aggregate failed and unverified (no false success)",
  partial.status === "failed" && partial.verification.verified === false &&
  partial.child_tasks === 2 && partial.completed === 1,
  `status=${partial.status} verified=${partial.verification.verified}`);

// F11 aggregation of a failing child is 'partial', not 'complete'
const withFailure = P.aggregateTeamResult(rootTask, {
  status: "complete",
  missing: [], duplicates: [], rejected: [], invalid: [],
  results: [
    { task_id: "C1", worker_id: "w2", status: "completed", success: true, summary: "ok", artifacts: [] },
    { task_id: "C2", worker_id: "w3", status: "failed", success: false, summary: "boom", artifacts: [] },
  ],
}, new Map([["C1", "w2"], ["C2", "w3"]]));
t("F11 a child failure yields status=partial with verified=false",
  withFailure.status === "partial" && withFailure.verification.verified === false && withFailure.failed === 1);

// F12 restart recovery: a brand-new process repairs both crash shapes at once
ctl = path.join(ROOT, "f12");
fs.mkdirSync(path.join(ctl, "state"), { recursive: true });
fs.mkdirSync(path.join(ctl, "result"), { recursive: true });
const j12 = new J.Journal(path.join(ctl, "journal.ndjson"));
j12.append({ type: "claimed", task_id: "F12-A", attempt_id: "a", worker_id: "w2" });
fs.writeFileSync(C.resultPath(ctl, "F12-A"), JSON.stringify({ schema: "swarm.result/v2", task_id: "F12-A", attempt_id: "a", worker_id: "w2", success: true, summary: "x", digest: "d1" }));
fs.writeFileSync(C.statePath(ctl, "F12-A"), JSON.stringify({ task_id: "F12-A", status: "running" }));
fs.writeFileSync(C.statePath(ctl, "F12-B"), JSON.stringify({ task_id: "F12-B", status: "running" }));
const acts12 = C.reconcile(ctl, j12);
const stA = JSON.parse(fs.readFileSync(C.statePath(ctl, "F12-A"), "utf8"));
t("F12 one restart reconciles both a missing journal completion and an open state file",
  acts12.some((a) => a.task_id === "F12-A" && a.action === "record_missing_completion") &&
  acts12.some((a) => a.task_id === "F12-A" && a.action === "close_state") && stA.status === "completed",
  JSON.stringify(acts12));
t("F13 reconcile leaves a genuinely unfinished task (no result) alone", !acts12.some((a) => a.task_id === "F12-B"));

// F14 idempotency survives a process boundary: a second node process sees the same key
ctl = path.join(ROOT, "f14");
fs.mkdirSync(ctl, { recursive: true });
const j14 = new J.Journal(path.join(ctl, "journal.ndjson"));
C.commitResult(ctl, "F14-T", "att", "w2", { success: true, summary: "s", artifacts: [] }, j14, { task: mkTask("F14-T") });
const probe = execFileSync(process.execPath, [
  path.join(HERE, "journal-probe.mjs"), ctl, "F14-T", "att", J.resultDigest({ success: true, summary: "s", artifacts: [] }),
], { encoding: "utf8" }).trim();
t("F14 a separate OS process re-derives the same idempotency decision", probe === "duplicate", probe);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "FAILURE_INJECTION: FAIL" : "FAILURE_INJECTION: PASS");
process.exit(failed.length ? 1 : 0);
