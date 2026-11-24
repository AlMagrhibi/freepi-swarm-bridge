#!/usr/bin/env node
/**
 * execution-guarantees.mjs — the contract around retries and duplicate effects (G1–G9).
 *
 * Names matter here. The runtime guarantees:
 *   * Result commit: exactly-once per (task, attempt, digest) — idempotency key + atomic rename.
 *   * Execution: at-least-once — a retried or crashed attempt may run the side effects twice.
 * Nothing in this repository may claim "exactly-once execution", and anything that cannot tolerate
 * a repeated side effect must not be re-dispatched automatically. This suite pins both halves.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = path.join(HERE, "..", ".test-tmp", process.env.SWARM_TEST_SCOPE ?? `eg-${process.pid}`, "tmp-eg");
fs.rmSync(ROOT, { recursive: true, force: true });

const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);
const B = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);
const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);
const C = await import(pathToFileURL(path.join(SRC, "commit.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const ctl = (w) => path.join(ROOT, w, "ctl");
const work = (w) => path.join(ROOT, w, "work");
const team = {
  schema: "swarm.team/v1", team_id: "T-G", name: "G", sign: "⭐",
  members: {
    w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "lead", ctl_dir: ctl("w1"), work_dir: work("w1") },
    w2: { worker_id: "w2", role: "EXECUTOR", display_name: "w2", ctl_dir: ctl("w2"), work_dir: work("w2") },
  },
};
for (const w of ["w1", "w2"]) {
  for (const d of ["inbox", "state", "result"]) fs.mkdirSync(path.join(ctl(w), d), { recursive: true });
  fs.mkdirSync(work(w), { recursive: true });
}

const leader = B.SwarmBridge.load({ workerId: "w1", sessionId: "s-lead", ctlDir: ctl("w1"), team }).bridge;
const exec = B.SwarmBridge.load({ workerId: "w2", sessionId: "s-exec", ctlDir: ctl("w2"), team }).bridge;
const journal = new J.Journal(path.join(ctl("w2"), "journal.ndjson"));

const OLD = new Date(Date.now() - 10_000_000).toISOString();
const mkTask = (id, over = {}) => ({ ...P.makeTask({
  task_id: id, parent_task_id: "ROOT-G", root_task_id: "ROOT-G", run_id: "run-g", team_id: "T-G",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w2", role: "EXECUTOR" },
  objective: "guarantee probe", acceptance_criteria: ["done"], work_dir: work("w2"),
}), ...over });
const payload = { success: true, summary: "done", artifacts: [] };
const commit = (id, attempt, digest, over = {}) =>
  C.commitResult(ctl("w2"), id, attempt, "w2", payload, journal, { task: mkTask(id, over) }, digest ? { digest } : undefined);

// G1 — a completed task is never retried, even after its deadline
const at = J.newAttemptId();
const first = commit("G-1", at, null);
const reg = path.join(B.teamDir(ctl("w1"), "ROOT-G"), "children.json");
fs.mkdirSync(path.dirname(reg), { recursive: true });
fs.writeFileSync(reg, JSON.stringify({
  children: [mkTask("G-1", { dispatched_at: OLD, deadline_ms: 1, max_attempts: 3 })],
}));
t("G1 a task that already has a result is never retried", first.ok === true && leader.retryTimedOut("ROOT-G").created.length === 0);

// G2 — replaying the same completion is a duplicate, not a second result
const again = commit("G-1", at, null);
t("G2 replaying the same completion is a no-op duplicate", again.ok === true && again.duplicate === true, JSON.stringify(again).slice(0, 70));

// G3 — exactly one completion record, one result file, no matter how often the marker is replayed
const completes = journal.readAll().filter((e) => e.type === "completed" && e.task_id === "G-1");
const resultFiles = fs.readdirSync(path.join(ctl("w2"), "result")).filter((f) => f.startsWith("G-1"));
t("G3 exactly one completion record and one result file", completes.length === 1 && resultFiles.length === 1, `${completes.length}/${resultFiles.length}`);

// G4 — a task without a shipped envelope cannot be committed (never write a result no reader accepts)
const naked = C.commitResult(ctl("w2"), "G-1", at, "w2", payload, journal, {});
t("G4 commit without a task envelope is refused", naked.ok === false && /missing_task_envelope/.test(String(naked.reason ?? "")), naked.reason);

// G5 — retry respects max_attempts instead of looping forever
fs.mkdirSync(path.join(B.teamDir(ctl("w1"), "ROOT-G2")), { recursive: true });
fs.writeFileSync(path.join(B.teamDir(ctl("w1"), "ROOT-G2"), "children.json"), JSON.stringify({
  children: [mkTask("G-5", { root_task_id: "ROOT-G2", dispatched_at: OLD, deadline_ms: 1, max_attempts: 1 })],
}));
const rr2 = leader.retryTimedOut("ROOT-G2");
t("G5 retry stops at max_attempts", rr2.created.length === 0 && rr2.skipped.some((s) => /attempts_exhausted/.test(s.reason)), JSON.stringify(rr2).slice(0, 80));

// G6 — retry does happen for an expired task that never produced a result (deadline only, not a timer)
fs.mkdirSync(path.join(B.teamDir(ctl("w1"), "ROOT-G3")), { recursive: true });
fs.writeFileSync(path.join(B.teamDir(ctl("w1"), "ROOT-G3"), "children.json"), JSON.stringify({
  children: [mkTask("G-6", { root_task_id: "ROOT-G3", dispatched_at: OLD, deadline_ms: 1, max_attempts: 3 })],
}));
const rr3 = leader.retryTimedOut("ROOT-G3");
t("G6 an expired, result-less task is retried explicitly", rr3.created.length === 1, rr3.created.join(","));

// G7 — nothing retries on its own: the poller never dispatches retries, only the operator command does
const pollerSrc = fs.readFileSync(path.join(SRC, "poller.ts"), "utf8");
t("G7 the poller contains no retry path", !/retryTimedOut|retry_of/.test(pollerSrc));

// G8 — nothing in the sources claims exactly-once execution
const srcFiles = fs.readdirSync(SRC).filter((f) => f.endsWith(".ts"));
const claims = srcFiles.filter((f) => /exactly[- ]once execution/i.test(fs.readFileSync(path.join(SRC, f), "utf8")));
t("G8 no source file claims exactly-once execution", claims.length === 0, claims.join(","));

// G9 — the docs name the weaker guarantee honestly
const docs = ["TASK_JOURNAL.md", "HIERARCHICAL_TASK_PROTOCOL.md", "SECURITY_ISOLATION.md"]
  .map((f) => path.join(HERE, "..", "docs", f)).filter((f) => fs.existsSync(f))
  .map((f) => fs.readFileSync(f, "utf8")).join("\n");
t("G9 the docs state at-least-once execution explicitly", /at-least-once/i.test(docs));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "EXECUTION_GUARANTEES: FAIL" : "EXECUTION_GUARANTEES: PASS");
process.exit(failed.length ? 1 : 0);
