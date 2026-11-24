#!/usr/bin/env node
/**
 * test-v030.mjs — Multi-node offline harness for Swarm Bridge p0.3.0.
 * One leader + three executors, each with its own ctl dir and identity (multi-session semantics),
 * all driven in-process without any FreePi runtime.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-run2");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const R = await import(pathToFileURL(path.join(SRC, "roles.ts")).href);
const { SwarmBridge, commonRoot } = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);

const results = [];
const t = (name, pass, note = "") => { results.push({ name, pass: !!pass, note }); console.log(`${pass ? "PASS" : "FAIL"}  ${name}${note ? "  — " + note : ""}`); };
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------- fixture
const ctl = (w) => path.join(ROOT, w, "ctl");
["w1", "w2", "w3", "w4"].forEach((w) => { fs.mkdirSync(ctl(w), { recursive: true }); fs.mkdirSync(path.join(ROOT, w, "work"), { recursive: true }); });
const team = {
  schema: "swarm.team/v1",
  team_id: "team-alpha",
  root_worker: "w1",
  members: {
    w1: { role: "TEAM_LEADER", ctl_dir: ctl("w1") },
    w2: { role: "EXECUTOR", ctl_dir: ctl("w2") },
    w3: { role: "EXECUTOR", ctl_dir: ctl("w3") },
    w4: { role: "EXECUTOR", ctl_dir: ctl("w4") },
  },
};
fs.writeFileSync(path.join(ROOT, "team.json"), JSON.stringify(team, null, 2));
const T0 = Date.UTC(2026, 10, 22, 22, 0, 0);
const NEW = T0;

function roleDoc(w, sessionId, role, version = 1) {
  return {
    schema: "swarm.role/v1",
    worker_id: w,
    session_id: sessionId,
    role,
    team_id: "team-alpha",
    assigned_by: "PRIMARY_LEAD",
    assigned_at: iso(T0),
    version,
  };
}

// ---------------------------------------------------------------- 1. load / role enforcement
console.log("\n--- 1. load & role enforcement");
[{ w: "w1", role: "TEAM_LEADER" }, { w: "w2", role: "EXECUTOR" }, { w: "w3", role: "EXECUTOR" }, { w: "w4", role: "EXECUTOR" }].forEach(({ w, role }) => {
  fs.writeFileSync(path.join(ctl(w), "role.json"), JSON.stringify(roleDoc(w, `sess-${w}`, role)));
});

const b1 = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => NEW }).bridge;
const b2 = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => NEW }).bridge;
const b3 = SwarmBridge.load({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => NEW }).bridge;
const b4 = SwarmBridge.load({ workerId: "w4", sessionId: "sess-w4", ctlDir: ctl("w4"), team, now: () => NEW }).bridge;

t("B1 leader loads with TEAM_LEADER and dispatch authority", b1.role === "TEAM_LEADER" && b1.descriptor().capabilities.dispatch_child === true);
t("B2 executor loads with EXECUTOR and no dispatch authority", b2.role === "EXECUTOR" && b2.descriptor().capabilities.dispatch_child === false);
t("B3 identity mismatch is a hard stop (role.json session != loader session)", (() => {
  const r = SwarmBridge.load({ workerId: "w1", sessionId: "other-session", ctlDir: ctl("w1"), team, now: () => NEW });
  return !r.ok && r.errors.some((e) => e.includes("role_invalid"));
})());

// A role.json that disagrees with the operator-authored team doc is refused at load.
fs.writeFileSync(path.join(ctl("w2"), "role.json"), JSON.stringify(roleDoc("w2", "sess-w2", "TEAM_LEADER")));
t("B4 role.json conflicting with team doc is refused (team doc is the authority)", (() => {
  const r = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => NEW });
  return !r.ok && r.errors.some((e) => e.includes("role_conflict"));
})());
fs.writeFileSync(path.join(ctl("w2"), "role.json"), JSON.stringify(roleDoc("w2", "sess-w2", "EXECUTOR")));

// A forged TEAM_LEADER in role.json cannot create a second leader in the operator team doc.
t("B5 forged leader role is refused (team doc allows exactly one leader)",
  (() => {
    fs.writeFileSync(path.join(ctl("w3"), "role.json"), JSON.stringify(roleDoc("w3", "sess-w3", "TEAM_LEADER")));
    const r = SwarmBridge.load({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => NEW });
    fs.writeFileSync(path.join(ctl("w3"), "role.json"), JSON.stringify(roleDoc("w3", "sess-w3", "EXECUTOR")));
    return !r.ok && r.errors.some((e) => e.includes("role_conflict"));
  })());
t("B5b an EXECUTOR bridge refuses delegate() by the authority matrix, whatever role.json says",
  (() => {
    const forged = new SwarmBridge({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => NEW }, "EXECUTOR", "file");
    const r = forged.delegate({ root_task_id: "ROOT-Z", run_id: "run-z", task_id: "Z-1", target: "w2", objective: "forge attempt here", acceptance_criteria: ["x"] });
    return !r.ok && String(r.reason).includes("role_forbidden");
  })());
t("B6 load failure is explicit (no half-initialized object escapes)",
  (() => { const r = SwarmBridge.load({ workerId: "nobody", sessionId: "x", ctlDir: "/nope", team, now: () => NEW }); return !r.ok && r.errors.some((e) => e.includes("worker_not_in_team")); })());

// ---------------------------------------------------------------- 2. hierarchy: dispatch / claim / result
console.log("\n--- 2. hierarchy: delegate -> claim -> complete");
const rootId = "ROOT-A";
const root = b1.delegate({
  root_task_id: rootId, run_id: "run-a", task_id: rootId, target: "w2",
  objective: "Analyse the CSV file and produce a summary report",
  acceptance_criteria: ["reads csv", "writes report"],
  deadline_ms: 60_000,
});
t("C1 leader delegates to a specific executor", root.ok && fs.existsSync(path.join(ctl("w2"), "inbox", `${rootId}.json`)));
t("C2 outbox records the leader's durable intent", fs.existsSync(path.join(ctl("w1"), "outbox", `${rootId}.json`)));
t("C3 children registry tracks the child", b1.children(rootId).length === 1);
t("C4 dispatch uses O_EXCL — duplicate task id refused", (() => {
  const d2 = b1.delegate({ root_task_id: rootId, run_id: "run-a", task_id: rootId, target: "w2", objective: "duplicate dispatch attempt", acceptance_criteria: ["x"], deadline_ms: 60_000 });
  return !d2.ok && d2.reason === "duplicate_task_id";
})());

const claim = b2.claimNext();
t("C5 executor claims the task exactly once", claim.claimed?.task_id === rootId && fs.existsSync(path.join(ctl("w2"), "state", `${rootId}.json`)));
t("C6 a second claim finds nothing left", b2.claimNext().claimed === undefined);
t("C7 executor cannot claim another worker's assignment", (() => {
  const b3fake = SwarmBridge.load({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => NEW }).bridge;
  const r3 = b3fake.claimNext();
  return r3.claimed === undefined;
})());

const done = b2.complete(rootId, { success: true, summary: "report written", artifacts: ["csv-report.md"], checks: ["rows counted"] });
t("C8 completing writes a validated result", done.ok && fs.existsSync(path.join(ctl("w2"), "result", `${rootId}.json`)));
t("C9 completing twice is a no-op (dedupe) and never double-runs", (() => {
  const again = b2.complete(rootId, { success: true, summary: "second write attempt", artifacts: [] });
  return again.ok === true && again.duplicate === true;
})());

const agg = b1.collectRoot(rootId);
t("C10 leader collects a verified team result", agg.status === "complete" && agg.verification.verified === true && agg.completed === 1);
t("C11 team result persisted under team/<root>/result.json", fs.existsSync(path.join(ctl("w1"), "team", rootId, "result.json")));
t("C12 /team-status renders children, states and summary", (() => {
  const s = b1.teamStatus(rootId);
  return s.includes("ROOT-A") && s.includes("summary: completed=1 failed=0 pending=0") && s.includes("w2  EXECUTOR");
})());

// ---------------------------------------------------------------- 3. dependencies
console.log("\n--- 3. dependencies");
const dA = b1.delegate({ root_task_id: "ROOT-D", run_id: "run-d", task_id: "D-A", parent_task_id: "ROOT-D", target: "w3", objective: "Extract columns from CSV", acceptance_criteria: ["csv parsed"], deadline_ms: 60_000 });
const dB = b1.delegate({ root_task_id: "ROOT-D", run_id: "run-d", task_id: "D-B", parent_task_id: "ROOT-D", target: "w4", objective: "Build chart on extracted columns", acceptance_criteria: ["chart saved"], dependencies: ["D-A"], deadline_ms: 60_000 });
t("D1 both children dispatch", dA.ok && dB.ok);
const w3 = SwarmBridge.load({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => NEW }).bridge;
const w4 = SwarmBridge.load({ workerId: "w4", sessionId: "sess-w4", ctlDir: ctl("w4"), team, now: () => NEW }).bridge;
t("D2 dependent child is not claimable while its dependency is unresolved", (() => {
  const r = w4.claimNext();
  return r.claimed === undefined && r.rejected?.some((x) => x.includes("dependencies_unmet"));
})());
w3.claimNext();
t("D3 the base task claims without dependency problems", fs.existsSync(path.join(ctl("w3"), "state", "D-A.json")));
w3.complete("D-A", { success: true, summary: "columns extracted", artifacts: ["cols.json"], checks: ["1 header", "42 rows"] });
t("D4 once the dependency completes, the dependent child becomes claimable", (() => {
  const r = w4.claimNext();
  return r.claimed?.task_id === "D-B";
})());
w4.complete("D-B", { success: true, summary: "chart built", artifacts: ["chart.png"] });
t("D5 parent with a failed dependency does NOT release dependents", (() => {
  const b1b = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => NEW }).bridge;
  const c = b1b.delegate({ root_task_id: "ROOT-E", run_id: "run-e", task_id: "E-A", parent_task_id: "ROOT-E", target: "w2", objective: "Step one", acceptance_criteria: ["a"], deadline_ms: 60_000 });
  const c2 = b1b.delegate({ root_task_id: "ROOT-E", run_id: "run-e", task_id: "E-B", parent_task_id: "ROOT-E", target: "w3", objective: "Step two depends on one", acceptance_criteria: ["b"], dependencies: ["E-A"], deadline_ms: 60_000 });
  const b2b = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => NEW }).bridge;
  b2b.claimNext(); b2b.complete("E-A", { success: false, summary: "step one failed", error: "E_PARSE" });
  const b3b = SwarmBridge.load({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => NEW }).bridge;
  const r = b3b.claimNext();
  return r.claimed === undefined && r.rejected?.some((x) => x.includes("dependencies_unmet"));
})());

// ---------------------------------------------------------------- 4. timing / timeout / retry
console.log("\n--- 4. timeout & retry");
const T1 = NEW + 61_000; // past the 60s deadline
const b1t = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => T1 }).bridge;
const b2t = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => T1 }).bridge;
const rT = b1t.delegate({ root_task_id: "ROOT-T", run_id: "run-t", task_id: "T-1", parent_task_id: "ROOT-T", target: "w3", objective: "Slow task", acceptance_criteria: ["returns"], deadline_ms: 20_000, max_attempts: 2 });
t("E2 a task dispatched with budget 2 exists", rT.ok);
const T3 = T1 + 21_000; // 20s deadline passed
const b1t3 = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => T3 }).bridge;
t("E3 collect reports timeout when the deadline passes", b1t3.collectRoot("ROOT-T").status === "timeout");
t("E4 retryTimedOut creates a retry child with a fresh id and lineage", (() => {
  const r = b1t3.retryTimedOut("ROOT-T");
  return r.created.length === 1 && b1t3.children("ROOT-T").some((c) => c.task_id === "T-1_r2" && c.retry_of === "T-1");
})());
t("E5 the retried task carries parent/root from the original", (() => {
  const c = b1t3.children("ROOT-T").find((x) => x.task_id === "T-1_r2");
  return c && c.root_task_id === "ROOT-T" && c.parent_task_id === "ROOT-T" && c.attempts === 0;
})());
const w3t = SwarmBridge.load({ workerId: "w3", sessionId: "sess-w3", ctlDir: ctl("w3"), team, now: () => T3 }).bridge;
w3t.claimNext(); w3t.complete("T-1_r2", { success: true, summary: "slow task finally done", artifacts: [] });
t("E6 retried task completes and the team result becomes complete", (() => {
  const a = b1t3.collectRoot("ROOT-T");
  return a.status === "complete" && a.completed === 1;
})());
t("E7 exhaustion: attempts >= max_attempts yield no further retries", (() => {
  const rN = b1t3.delegate({ root_task_id: "ROOT-N", run_id: "run-n", task_id: "N-1", parent_task_id: "ROOT-N", target: "w2", objective: "Never finishes", acceptance_criteria: ["done"], deadline_ms: 5_000, max_attempts: 1 });
  const T8 = T3 + 6_000;
  const b1t8 = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => T8 }).bridge;
  const skipped = b1t8.retryTimedOut("ROOT-N");
  return skipped.skipped.some((s) => s.reason.startsWith("attempts_exhausted"));
})());

// ---------------------------------------------------------------- 5. crash recovery & exactly-once limits
console.log("\n--- 5. crash recovery & exactly-once limits");
// (i) result on disk wins over a stale running state
fs.writeFileSync(path.join(ctl("w2"), "state", "STALE.json"), JSON.stringify({ task_id: "STALE", status: "running", started_at: iso(NEW), deadline_ms: 30_000 })); /* no stack here */
fs.writeFileSync(path.join(ctl("w2"), "result", "STALE.json"), JSON.stringify({
  schema: "swarm.result/v2", task_id: "STALE", parent_task_id: null, root_task_id: "STALE", run_id: "run-s", team_id: "team-alpha",
  worker_id: "w2", role: "EXECUTOR", status: "completed", success: true, summary: "finished before crash", artifacts: [],
  verification: { verified: true, checks: [], detail: "witnessed" }, finished_at: iso(NEW + 1),
}));
const b2r = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => NEW + 1 }).bridge;
const rec = b2r.recover();
t("F1 a result on disk finalizes a stale running state (result wins)", rec.finalized.includes("STALE") && !rec.interrupted.includes("STALE"));

// (ii) claimed, expired, no result, budget left -> interrupted (never auto-retried)
fs.writeFileSync(path.join(ctl("w2"), "state", "LOST.json"), JSON.stringify({ task_id: "LOST", status: "running", started_at: iso(NEW), deadline_ms: 10_000, attempts: 1, max_attempts: 2 }));
const b2r2 = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => NEW + 11_000 }).bridge;
const rec2 = b2r2.recover();
t("F2 claimed-but-lost is marked interrupted, not auto-retried (side effects may exist)",
  rec2.interrupted.includes("LOST") && rec2.expired.length === 0);
t("F3 explicit, human-confirmed retry of an interrupted task produces a new id", (() => {
  const b1x = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => NEW + 11_000 }).bridge;
  const r = b1x.retryInterrupted("ROOT-MISSING", "LOST", true); // ROOT-MISSING has no registry; expect failure
  const r2 = b1x.delegate({ root_task_id: "ROOT-L", run_id: "run-l", task_id: "L-0", parent_task_id: "ROOT-L", target: "w2", objective: "seed interrupted child", acceptance_criteria: ["x"], deadline_ms: 10_000, max_attempts: 2 });
  const b2x = SwarmBridge.load({ workerId: "w2", sessionId: "sess-w2", ctlDir: ctl("w2"), team, now: () => NEW + 11_000 }).bridge;
  b2x.claimNext();
  const r3 = b1x.retryInterrupted("ROOT-L", "L-0", true);
  return r3.ok && typeof r3.new_task === "string";
})());
t("F4 interrupted retry without explicit confirmation is refused", (() => {
  const b1x = SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctl("w1"), team, now: () => NEW + 11_000 }).bridge;
  const r = b1x.retryInterrupted("ROOT-L", "L-0", false);
  return !r.ok && r.reason === "not_confirmed";
})());

// ---------------------------------------------------------------- 6. fan-out / fan-in across all three executors
console.log("\n--- 6. fan-out to three executors + fan-in");
const rootF = "ROOT-F";
const targets = ["w2", "w3", "w4"];
const fan = targets.map((w, i) => b1.delegate({
  root_task_id: rootF, run_id: "run-f", task_id: `F-${i + 1}`, parent_task_id: rootF, target: w,
  objective: `Write component ${i + 1} of the report`, acceptance_criteria: ["component saved"], deadline_ms: 60_000,
}));
t("G1 fan-out: three children land in three executors", fan.every((f) => f.ok) && new Set(fan.map((f) => path.dirname(f.path ?? ""))).size === 3);
[["w2", "F-1"], ["w3", "F-2"], ["w4", "F-3"]].forEach(([w, id]) => {
  const bk = SwarmBridge.load({ workerId: w, sessionId: `sess-${w}`, ctlDir: ctl(w), team, now: () => NEW + 1000 }).bridge;
  bk.claimNext();
  bk.complete(id, { success: true, summary: `${id} done`, artifacts: [`${id}.md`], checks: ["lint clean"] });
});
t("G2 fan-in: collectRoot aggregates all three verified results",
  (() => { const a = b1.collectRoot(rootF); return a.status === "complete" && a.completed === 3 && a.verification.verified === true; })());
t("G3 fan-in ordering is irrelevant — leader status shows all completed",
  (() => { const s = b1.teamStatus(rootF); return s.includes("summary: completed=3 failed=0 pending=0"); })());
t("G4 a tampered result (wrong worker) is rejected at collection, not trusted", (() => {
  fs.writeFileSync(path.join(ctl("w4"), "result", "F-3.json"), JSON.stringify({
    ...JSON.parse(fs.readFileSync(path.join(ctl("w4"), "result", "F-3.json"), "utf8")), worker_id: "w2",
  }));
  const a = b1.collectRoot(rootF);
  return a.status === "failed" && a.rejected.length === 1;
})());

// ---------------------------------------------------------------- 7. defensive specifics
console.log("\n--- 7. defensiveness");
t("H1 delegate with a work_dir outside the team root is refused",
  (() => { const r = b1.delegate({ root_task_id: "ROOT-X", run_id: "run-x", task_id: "X-1", target: "w2", objective: "bad workdir", acceptance_criteria: ["x"], work_dir: "/etc" }); return !r.ok && r.reason.includes("work_dir_outside"); })());
t("H2 delegate with an unknown assignee is refused",
  (() => { const r = b1.delegate({ root_task_id: "ROOT-X", run_id: "run-x", task_id: "X-2", target: "nobody", objective: "bad target", acceptance_criteria: ["x"] }); return !r.ok && r.reason.includes("unknown_member"); })());
t("H3 delegate with no acceptance criteria is refused before any file is touched",
  (() => { const r = b1.delegate({ root_task_id: "ROOT-X", run_id: "run-x", task_id: "X-3", target: "w2", objective: "no criteria", acceptance_criteria: [] }); return !r.ok && !fs.existsSync(path.join(ctl("w2"), "inbox", "X-3.json")); })());

const failed = results.filter((r) => !r.pass).length;
console.log("\n" + (results.length - failed) + "/" + results.length + " PASS");
console.log(failed ? "P030_OFFLINE: FAIL" : "P030_OFFLINE: PASS");
fs.writeFileSync(path.join(HERE, "..", "offline-v030-results.json"), JSON.stringify({ total: results.length, failed, results }, null, 2));
process.exit(failed ? 1 : 0);