#!/usr/bin/env node
/**
 * journal.mjs — durable task journal guarantees (p0.4.0), J1–J16.
 *
 * These tests pin the *honest* claims: exactly-once RESULT COMMIT and journal transitions,
 * at-least-once EXECUTION. Nothing here asserts exactly-once execution.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-journal");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);
const C = await import(pathToFileURL(path.join(SRC, "commit.ts")).href);
const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);
const mkTask = (id) => P.makeTask({
  task_id: id, parent_task_id: null, root_task_id: `ROOT-${id}`, run_id: "run-j", team_id: "T01",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w2", role: "EXECUTOR" },
  objective: "journal test", acceptance_criteria: ["x"], work_dir: "/tmp",
});

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const ctl = path.join(ROOT, "ctl");
fs.mkdirSync(ctl, { recursive: true });
const jf = path.join(ctl, "journal.ndjson");
const payload = { success: true, summary: "built the thing", artifacts: ["a.py", "b.py"] };

// J1 append + monotonic seq + durable file
const j = new J.Journal(jf);
const e1 = j.append({ type: "claimed", task_id: "T1", attempt_id: "att-1", worker_id: "w2" });
const e2 = j.append({ type: "started", task_id: "T1", attempt_id: "att-1", worker_id: "w2" });
t("J1 append assigns monotonic seq and persists one JSONL line per record",
  e1.seq === 1 && e2.seq === 2 && fs.readFileSync(jf, "utf8").trim().split("\n").length === 2);

// J2 schema stamping
t("J2 every record is stamped with the journal schema and a timestamp",
  j.readAll().every((e) => e.schema === "swarm.journal/v1" && typeof e.at === "string"));

// J3 stable task id + owner + attempt recorded together
const first = j.readAll()[0];
t("J3 claim record carries stable task id, attempt id and worker identity",
  first.task_id === "T1" && first.attempt_id === "att-1" && first.worker_id === "w2");

// J4 exactly-once result commit
const o1 = C.commitResult(ctl, "T1", "att-1", "w2", payload, j, { task: mkTask("T1") });
t("J4 first completion commits a result file and returns duplicate=false",
  o1.ok === true && o1.duplicate === false && fs.existsSync(C.resultPath(ctl, "T1")));

// J5 replay of the identical payload is a no-op (exactly-once result commit)
const o2 = C.commitResult(ctl, "T1", "att-1", "w2", payload, j, { task: mkTask("T1") });
t("J5 replaying the identical completion is detected as a duplicate and writes nothing new",
  o2.ok === true && o2.duplicate === true);

// J6 artifact reordering must NOT look like a new completion
const o3 = C.commitResult(ctl, "T1", "att-1", "w2", { ...payload, artifacts: ["b.py", "a.py"] }, j, { task: mkTask("T1") });
t("J6 the same artifacts in a different order are the same digest (no false conflict)",
  o3.ok === true && o3.duplicate === true);

// J7 a different payload for the same attempt is refused
const o4 = C.commitResult(ctl, "T1", "att-1", "w2", { success: true, summary: "totally different", artifacts: [] }, j, { task: mkTask("T1") });
t("J7 a different result for the same attempt is refused as digest_conflict",
  o4.ok === false && o4.reason === "digest_conflict");

// J8 idempotency key shape
const key = J.completionKey("T1", "att-1", J.resultDigest(payload));
t("J8 idempotency key binds task + attempt + digest",
  key === `T1|att-1|${J.resultDigest(payload)}` && j.hasCompletion("T1", "att-1", J.resultDigest(payload)));

// J9 durable state transitions are all present and ordered
const types = j.readAll().map((e) => e.type);
t("J9 the lifecycle records claimed -> started -> completed in order",
  types.join(",") === "claimed,started,completed", types.join(","));

// J10 restart: a fresh Journal instance sees the same history and the same terminal view
const j2 = new J.Journal(jf);
const v = j2.view().get("T1");
t("J10 a new process re-reads the journal and derives the same terminal state",
  v?.status === "completed" && v.terminal === true && v.attempt_id === "att-1");

// J11 torn last line (crash mid-write) is tolerated, history intact
fs.appendFileSync(jf, '{"schema":"swarm.journal/v1","seq":99,"ty');
const j3 = new J.Journal(jf);
t("J11 a torn trailing record from a crash is ignored without losing earlier history",
  j3.readAll().length === 3 && j3.view().get("T1")?.status === "completed");

// J12 next append continues the sequence without reusing the torn number
const e4 = j3.append({ type: "reconciled", task_id: "T1", detail: "test" });
t("J12 the sequence continues monotonically after a torn record", e4.seq === 4, `seq=${e4.seq}`);

// J13 crash between result rename and journal append -> reconcile records it
const ctl2 = path.join(ROOT, "ctl2");
fs.mkdirSync(path.join(ctl2, "result"), { recursive: true });
const j4 = new J.Journal(path.join(ctl2, "journal.ndjson"));
fs.writeFileSync(
  path.join(ctl2, "result", "T9.json"),
  JSON.stringify({ schema: "swarm.result/v2", task_id: "T9", attempt_id: "att-9", worker_id: "w3", success: true, summary: "orphan", artifacts: [], digest: "deadbeef" }),
);
const acts = C.reconcile(ctl2, j4);
t("J13 reconcile records a completion that crashed between rename and append",
  acts.some((a) => a.task_id === "T9" && a.action === "record_missing_completion") &&
  j4.hasCompletion("T9", "att-9", "deadbeef"),
  JSON.stringify(acts));

// J14 reconcile is idempotent (running it twice changes nothing the second time)
const acts2 = C.reconcile(ctl2, j4);
t("J14 reconciliation is idempotent on a second run", !acts2.some((a) => a.action === "record_missing_completion"));

// J15 open state for a terminal task is closed by reconcile
const ctl3 = path.join(ROOT, "ctl3");
fs.mkdirSync(path.join(ctl3, "state"), { recursive: true });
fs.mkdirSync(path.join(ctl3, "result"), { recursive: true });
fs.writeFileSync(path.join(ctl3, "state", "T5.json"), JSON.stringify({ task_id: "T5", status: "running" }));
fs.writeFileSync(path.join(ctl3, "result", "T5.json"), JSON.stringify({ schema: "swarm.result/v2", task_id: "T5", success: true, summary: "x", digest: "aa" }));
const j5 = new J.Journal(path.join(ctl3, "journal.ndjson"));
C.reconcile(ctl3, j5);
const st5 = JSON.parse(fs.readFileSync(path.join(ctl3, "state", "T5.json"), "utf8"));
t("J15 reconcile closes a state file left 'running' for an already-committed result",
  st5.status === "completed", st5.status);

// J16 honest naming: no exactly-once-execution claim anywhere in the shipped sources
const srcDir = SRC;
const bad = [];
for (const f of fs.readdirSync(srcDir).filter((x) => x.endsWith(".ts"))) {
  const txt = fs.readFileSync(path.join(srcDir, f), "utf8");
  for (const line of txt.split("\n")) {
    if (/exactly[-_ ]?once\s+(execution|side[-_ ]?effect)/i.test(line) && !/never|not|no such|at-least/i.test(line)) {
      bad.push(`${f}: ${line.trim().slice(0, 90)}`);
    }
  }
}
t("J16 no source file claims exactly-once execution (only result-commit exactly-once)",
  bad.length === 0, bad.join(" | "));

// J17 concurrent commits from two processes still yield exactly one result
const ctl4 = path.join(ROOT, "ctl4");
fs.mkdirSync(ctl4, { recursive: true });
const jA = new J.Journal(path.join(ctl4, "journal.ndjson"));
const ra = C.commitResult(ctl4, "T7", "att-7", "w2", { success: true, summary: "same", artifacts: [] }, jA, { task: mkTask("T7") });
const rb = C.commitResult(ctl4, "T7", "att-7", "w2", { success: true, summary: "same", artifacts: [] }, jA, { task: mkTask("T7") });
t("J17 two sequential commits of the same result produce exactly one durable record",
  ra.ok && !ra.duplicate && rb.ok && rb.duplicate &&
  jA.readAll().filter((e) => e.type === "completed").length === 1);

// J18 attempt ids are unique and stable in shape
const ids = new Set(Array.from({ length: 200 }, () => J.newAttemptId()));
t("J18 200 generated attempt ids are unique", ids.size === 200);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "JOURNAL: FAIL" : "JOURNAL: PASS");
process.exit(failed.length ? 1 : 0);
