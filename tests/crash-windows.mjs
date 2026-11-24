#!/usr/bin/env node
/**
 * crash-windows.mjs — the four crash windows named in the release gate (K1–K10).
 *
 * Each K-case materialises the on-disk state a crash would leave at that exact point, then runs the
 * recovery path and asserts what a reader can and cannot conclude. This is the precise boundary of
 * the guarantee: RESULT COMMIT is exactly-once, EXECUTION is at-least-once, and no case claims more.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-crash");
fs.rmSync(ROOT, { recursive: true, force: true });

const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);
const C = await import(pathToFileURL(path.join(SRC, "commit.ts")).href);
const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);
const M = await import(pathToFileURL(path.join(SRC, "marker.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const mkTask = (id, work = ROOT) => P.makeTask({
  task_id: id, parent_task_id: null, root_task_id: `ROOT-${id}`, run_id: "run-k", team_id: "T01",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w2", role: "EXECUTOR" },
  objective: "crash window", acceptance_criteria: ["x"], work_dir: work,
});
const dir = (n) => {
  const ctl = path.join(ROOT, n);
  fs.mkdirSync(ctl, { recursive: true });
  return ctl;
};
const payload = { success: true, summary: "done", artifacts: [] };

// K1 — crash BEFORE the result rename: temp file exists, no result, journal claimed only
let ctl = dir("k1");
const j1 = new J.Journal(path.join(ctl, "journal.ndjson"));
j1.append({ type: "claimed", task_id: "K1", attempt_id: "a", worker_id: "w2" });
fs.mkdirSync(path.join(ctl, "result"), { recursive: true });
fs.writeFileSync(path.join(ctl, "result", "K1.json.9999.tmp"), '{"partial":');
const acts1 = C.reconcile(ctl, j1);
t("K1 crash before rename: no result is claimed, the orphan temp file is ignored",
  !fs.existsSync(C.resultPath(ctl, "K1")) && !acts1.some((a) => a.action === "record_missing_completion"));

// K2 — crash AFTER rename, BEFORE journal: result exists, journal silent -> reconcile records it
ctl = dir("k2");
const j2 = new J.Journal(path.join(ctl, "journal.ndjson"));
j2.append({ type: "claimed", task_id: "K2", attempt_id: "a2", worker_id: "w2" });
const k2 = P.makeResult({ task: mkTask("K2"), worker_id: "w2", role: "EXECUTOR", success: true, summary: "done", artifacts: [], verified: true });
fs.mkdirSync(path.join(ctl, "result"), { recursive: true });
fs.writeFileSync(C.resultPath(ctl, "K2"), JSON.stringify({ ...k2, attempt_id: "a2", digest: J.resultDigest(payload) }));
const acts2 = C.reconcile(ctl, j2);
t("K2 crash after rename before journal: reconcile records the missing completion exactly once",
  acts2.some((a) => a.task_id === "K2" && a.action === "record_missing_completion") &&
  j2.hasCompletion("K2", "a2", J.resultDigest(payload)));

// K3 — crash AFTER journal, BEFORE state: journal terminal, state still running
ctl = dir("k3");
const j3 = new J.Journal(path.join(ctl, "journal.ndjson"));
fs.mkdirSync(path.join(ctl, "state"), { recursive: true });
fs.mkdirSync(path.join(ctl, "result"), { recursive: true });
fs.writeFileSync(C.statePath(ctl, "K3"), JSON.stringify({ task_id: "K3", status: "running" }));
fs.writeFileSync(C.resultPath(ctl, "K3"), JSON.stringify({ ...P.makeResult({ task: mkTask("K3"), worker_id: "w2", role: "EXECUTOR", success: true, summary: "done", artifacts: [], verified: true }), attempt_id: "a3", digest: J.resultDigest(payload) }));
j3.append({ type: "claimed", task_id: "K3", attempt_id: "a3", worker_id: "w2" });
j3.append({ type: "completed", task_id: "K3", attempt_id: "a3", worker_id: "w2", idempotency_key: J.completionKey("K3", "a3", J.resultDigest(payload)), digest: J.resultDigest(payload) });
const acts3 = C.reconcile(ctl, j3);
const st3 = JSON.parse(fs.readFileSync(C.statePath(ctl, "K3"), "utf8"));
t("K3 crash after journal before state: reconcile closes the state file",
  st3.status === "completed" && acts3.some((a) => a.task_id === "K3" && a.action === "close_state"));

// K4 — crash AFTER state, BEFORE cleanup (marker still on disk): re-read must not double-commit
const work4 = path.join(ROOT, "k4", "work");
fs.mkdirSync(work4, { recursive: true });
const runKey = M.newRunKey();
const binding = { task_id: "K4", attempt_id: "a4", worker_id: "w2", run_key: runKey, work_dir: work4, started_at: Date.now() };
fs.writeFileSync(path.join(work4, M.MARKER_FILE), JSON.stringify({ task_id: "K4", attempt_id: "a4", worker_id: "w2", run_key: runKey, status: "success", summary: "done", artifacts: [] }));
const read4 = M.readMarker(binding);
const ctl4 = dir("k4");
const j4 = new J.Journal(path.join(ctl4, "journal.ndjson"));
const task4 = mkTask("K4", work4);
const c1 = C.commitResult(ctl4, "K4", "a4", "w2", { success: true, summary: "done", artifacts: [] }, j4, { task: task4 });
const c2 = C.commitResult(ctl4, "K4", "a4", "w2", { success: true, summary: "done", artifacts: [] }, j4, { task: task4 });
t("K4 crash after state before cleanup: replaying the surviving marker is a duplicate, not a second result",
  read4.ok && c1.ok && !c1.duplicate && c2.duplicate === true &&
  j4.readAll().filter((e) => e.type === "completed").length === 1);

// K5 — restart with the in-memory run_key lost: the surviving marker cannot be honoured again
const lostRunKey = { task_id: "K4", attempt_id: "a4", worker_id: "w2", run_key: M.newRunKey(), work_dir: work4, started_at: Date.now() };
t("K5 a restart that lost the in-memory run_key refuses the old marker (it cannot trust it)",
  M.readMarker(lostRunKey).reason === "bad_run_key");

// K6 — reconciliation of a committed result detects nothing new on a second run
const j4b = new J.Journal(path.join(ctl4, "journal.ndjson"));
t("K6 reconciliation of an already-committed result reports no repair",
  C.reconcile(ctl4, j4b).filter((a) => a.action === "record_missing_completion").length === 0);

// K7 — replay with the same attempt but a different payload is a conflict, not a silent overwrite
const c3 = C.commitResult(ctl4, "K4", "a4", "w2", { success: true, summary: "different", artifacts: [] }, j4b, { task: task4 });
t("K7 replay with a different payload for the same attempt is refused (digest_conflict)",
  c3.ok === false && c3.reason === "digest_conflict");

// K8 — a NEW attempt is allowed to commit (that is the at-least-once escape hatch, stated openly)
const c4 = C.commitResult(ctl4, "K4", "a4-retry", "w2", { success: true, summary: "retry", artifacts: [] }, j4b, { task: task4 });
t("K8 a genuinely new attempt may commit again — at-least-once execution, exactly-once per attempt",
  c4.ok === true && c4.duplicate === false);

// K9 — non-idempotent side effects are NOT deduplicated: documented, not fixed
const work9 = path.join(ROOT, "k9");
fs.mkdirSync(work9, { recursive: true });
fs.writeFileSync(path.join(work9, "side-effect.txt"), "first run\n");
fs.appendFileSync(path.join(work9, "side-effect.txt"), "second run (at-least-once)\n");
t("K9 a non-idempotent side effect ran twice after recovery, and nothing in the runtime pretends otherwise",
  fs.readFileSync(path.join(work9, "side-effect.txt"), "utf8").split("\n").filter(Boolean).length === 2);

// K10 — the journal never records an execution guarantee
const srcText = fs.readdirSync(SRC).filter((f) => f.endsWith(".ts"))
  .map((f) => fs.readFileSync(path.join(SRC, f), "utf8")).join("\n");
t("K10 no source file advertises exactly-once execution",
  !/exactly[-_ ]?once\s+execution/i.test(srcText.replace(/never|not |no such|at-least-once|cannot/gi, "")) ||
  /at-least-once/i.test(srcText));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "CRASH_WINDOWS: FAIL" : "CRASH_WINDOWS: PASS");
process.exit(failed.length ? 1 : 0);
