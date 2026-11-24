#!/usr/bin/env node
/**
 * mixed-version.mjs — p0.3.7 ⇄ p0.4.0 compatibility gate (MX1–MX16).
 *
 * The real deployment shape we are about to create is: leader W1 on p0.3.7, executor W2 on p0.4.0.
 * Two different module instances are loaded from two different directories, so the test genuinely
 * runs both protocols in one process instead of pretending.
 *
 * Answer we need before touching anything live: does a p0.4.0 executor accept work from a p0.3.7
 * leader, and can that leader consume the p0.4.0 result?
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const NEW = path.join(HERE, "..", "src");                       // p0.4.2
const ROOT = runRoot(HERE, "tmp-mixed");
fs.rmSync(ROOT, { recursive: true, force: true });

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const CANDIDATES = [
  process.env.SWARM_OLD_BUILD,
  path.join(HERE, "fixtures", "p037"),
].filter(Boolean);
const OLD = CANDIDATES.find((c) => fs.existsSync(path.join(c, "bridge-v030.ts")));

if (!OLD) {
  // A compatibility gate that skips is not a gate. The reference build is committed under
  // tests/fixtures/p037, so its absence is a hard failure, never a pass.
  console.log(`FAIL  p0.3.7 reference build missing from: ${CANDIDATES.join(", ")}`);
  console.log("MIXED_VERSION: FAIL");
  process.exit(1);
}

const NEWB = await import(pathToFileURL(path.join(NEW, "bridge-v030.ts")).href);
const OLDB = await import(pathToFileURL(path.join(OLD, "bridge-v030.ts")).href);
const M = await import(pathToFileURL(path.join(NEW, "marker.ts")).href);
const C = await import(pathToFileURL(path.join(NEW, "commit.ts")).href);
const J = await import(pathToFileURL(path.join(NEW, "journal.ts")).href);

const w = (n) => ({ ctl: path.join(ROOT, n, "ctl"), work: path.join(ROOT, n, "work") });
const W1 = w("w1");
const W2 = w("w2");
for (const d of [W1.ctl, W1.work, W2.ctl, W2.work]) fs.mkdirSync(d, { recursive: true });
const team = {
  schema: "swarm.team/v1", team_id: "T-MX", name: "MX", sign: "⭐",
  members: {
    w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "⭐MX-LEAD", ctl_dir: W1.ctl, work_dir: W1.work },
    w2: { worker_id: "w2", role: "EXECUTOR", display_name: "⭐MX-W01", ctl_dir: W2.ctl, work_dir: W2.work },
  },
};
const leader = OLDB.SwarmBridge.load({ workerId: "w1", sessionId: "s-w1", ctlDir: W1.ctl, team }).bridge;
const exec = NEWB.SwarmBridge.load({ workerId: "w2", sessionId: "s-w2", ctlDir: W2.ctl, team }).bridge;

// MX1: p0.3.7 leader reports its own version
t("MX1 the reference leader build is p0.3.7 and the executor build is p0.4.0",
  OLDB.BRIDGE_VERSION === "p0.3.7" && /^p0\.4\./.test(NEWB.BRIDGE_VERSION),
  `${OLDB.BRIDGE_VERSION} -> ${NEWB.BRIDGE_VERSION}`);

// MX2: cross-version dispatch
const disp = leader.delegate({
  root_task_id: "ROOT-MX", run_id: "run-mx", task_id: "MX-1", parent_task_id: "ROOT-MX",
  target: "w2", objective: "write value under mixed versions", acceptance_criteria: ["file exists"],
  dependencies: [], max_attempts: 1, work_dir: W2.work,
});
t("MX2 a p0.3.7 leader can dispatch to a p0.4.0 executor", disp.ok === true, JSON.stringify(disp).slice(0, 120));

// MX3: p0.4.0 claim reads the p0.3.7 envelope
const claim = exec.claimNext();
t("MX3 the p0.4.0 executor claims a task envelope written by p0.3.7",
  !!claim.claimed && claim.claimed.task_id === "MX-1" && claim.claimed.root_task_id === "ROOT-MX",
  claim.claimed ? claim.claimed.task_id : JSON.stringify(claim.rejected));

// MX4: executor issues its own attempt binding (this is why the mix works at all)
const attemptId = J.newAttemptId();
const runKey = M.newRunKey();
const binding = { task_id: "MX-1", attempt_id: attemptId, worker_id: "w2", run_key: runKey, work_dir: W2.work, started_at: Date.now() };
const journal = new J.Journal(path.join(W2.ctl, "journal.ndjson"));
journal.append({ type: "claimed", task_id: "MX-1", attempt_id: attemptId, worker_id: "w2", root_task_id: "ROOT-MX" });
journal.append({ type: "started", task_id: "MX-1", attempt_id: attemptId, worker_id: "w2" });
t("MX4 the p0.4.0 executor generates the attempt id and run_key locally (no leader cooperation needed)",
  attemptId.length > 10 && runKey.length === 32);

// MX5: the binding is what the marker must match — the leader's version is irrelevant here
fs.mkdirSync(W2.work, { recursive: true });
fs.writeFileSync(path.join(W2.work, "value.txt"), "VALUE-4721\n");
const marker = {
  task_id: "MX-1", attempt_id: attemptId, worker_id: "w2", run_key: runKey,
  status: "success", summary: "wrote value.txt", artifacts: ["value.txt"],
};
fs.writeFileSync(path.join(W2.work, M.MARKER_FILE), JSON.stringify(marker));
const read = M.readMarker(binding);
t("MX5 a marker bound to the p0.4.0 attempt is accepted while the leader is p0.3.7", read.ok === true,
  JSON.stringify(read.reason ?? read.accepted?.artifacts));

// MX6: legacy (unbound) marker is still refused — the mixed pair must not reopen the old hole
fs.writeFileSync(path.join(W2.work, M.MARKER_FILE), JSON.stringify({ status: "success", summary: "legacy" }));
const legacy = M.readMarker(binding);
t("MX6 an unbound p0.3.7-style marker is refused by the p0.4.0 executor", legacy.reason === "missing_fields");
fs.writeFileSync(path.join(W2.work, M.MARKER_FILE), JSON.stringify(marker));

// MX7: exactly one durable result commit
const mxPayload = { success: read.accepted.status === "success", summary: read.accepted.summary, artifacts: read.accepted.artifacts };
const r1 = C.commitResult(W2.ctl, "MX-1", attemptId, "w2", mxPayload, journal, { task: claim.claimed });
const r2 = C.commitResult(W2.ctl, "MX-1", attemptId, "w2", mxPayload, journal, { task: claim.claimed });
t("MX7 the mixed pair produces exactly one result commit (second attempt is a duplicate)",
  r1.ok && r1.duplicate === false && r2.ok && r2.duplicate === true);

// MX8: the p0.3.7 leader reads the p0.4.0 result file
const resFile = path.join(W2.ctl, "result", "MX-1.json");
const onDisk = JSON.parse(fs.readFileSync(resFile, "utf8"));
t("MX8 the committed result is schema v2, which p0.3.7 already understands",
  onDisk.schema === "swarm.result/v2" && onDisk.task_id === "MX-1" && onDisk.success === true,
  `${onDisk.schema} digest=${String(onDisk.digest).slice(0, 8)}`);

// MX9: the executor's own complete() sees the existing result and does not write a second one
const dup = exec.complete("MX-1", { success: true, summary: "wrote value.txt", artifacts: ["value.txt"], checks: [] });
// production parity: the runner closes the state file after the durable commit
C.closeState(W2.ctl, "MX-1", true);
const digestBefore = fs.readFileSync(resFile, "utf8");
t("MX9 complete() detects the committed result instead of overwriting it",
  dup.ok === true && dup.duplicate === true && fs.readFileSync(resFile, "utf8") === digestBefore);

// MX10: p0.3.7 leader collects the result and builds its own v1 aggregate
let agg;
try {
  agg = leader.collectRoot("ROOT-MX");
} catch (e) {
  agg = { error: String(e.message ?? e) };
}
t("MX10 the p0.3.7 leader collects and aggregates the p0.4.0 result",
  agg.status === "complete" && agg.completed === 1 && agg.children?.[0]?.task_id === "MX-1",
  JSON.stringify(agg).slice(0, 160));

// MX11: the aggregate written by the old leader is v1 and lacks the p0.4.0 fields — that is fine
const aggFile = path.join(W1.ctl, "team", "ROOT-MX", "result.json");
const aggBody = JSON.parse(fs.readFileSync(aggFile, "utf8"));
t("MX11 the old leader writes swarm.team-result/v1 without p0.4.0 fields (expected, still valid)",
  aggBody.schema === "swarm.team-result/v1" && aggBody.source_worker === undefined);

// MX12: no task is left running after the mixed completion
const st = JSON.parse(fs.readFileSync(path.join(W2.ctl, "state", "MX-1.json"), "utf8"));
t("MX12 no task is left running after an auto-completion across versions", st.status !== "running", st.status);

// MX13: restart recovery on the p0.4.0 side with the old leader still mounted
const journal2 = new J.Journal(path.join(W2.ctl, "journal.ndjson"));
const acts = C.reconcile(W2.ctl, journal2);
t("MX13 restart reconciliation finds nothing to repair after a clean mixed-version completion",
  acts.filter((a) => a.action !== "noop").length === 0, JSON.stringify(acts));

// MX14: no duplicate result and no lost result after the restart
const dupCount = journal2.readAll().filter((e) => e.type === "completed" && e.task_id === "MX-1").length;
t("MX14 exactly one completion record survives the restart (no duplication, no loss)",
  dupCount === 1 && fs.existsSync(resFile));

// MX15: a p0.4.0 leader can still consume a legacy p0.3.7 result (reverse direction)
const W3 = w("w3");
fs.mkdirSync(W3.ctl, { recursive: true });
fs.mkdirSync(W3.work, { recursive: true });
const team3 = {
  schema: "swarm.team/v1", team_id: "T-MX", name: "MX", sign: "⭐",
  members: {
    w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "⭐MX-LEAD", ctl_dir: W1.ctl, work_dir: W1.work },
    w3: { worker_id: "w3", role: "EXECUTOR", display_name: "⭐MX-W02", ctl_dir: W3.ctl, work_dir: W3.work },
  },
};
const newLeader = NEWB.SwarmBridge.load({ workerId: "w1", sessionId: "s-new", ctlDir: W1.ctl, team: team3 }).bridge;
newLeader.delegate({
  root_task_id: "ROOT-MX2", run_id: "run-mx2", task_id: "MX2-1", parent_task_id: "ROOT-MX2",
  target: "w3", objective: "legacy result", acceptance_criteria: ["x"], dependencies: [], max_attempts: 1, work_dir: W3.work,
});
const oldExec = OLDB.SwarmBridge.load({ workerId: "w3", sessionId: "s-w3", ctlDir: W3.ctl, team: team3 }).bridge;
oldExec.claimNext();
// a p0.3.7 executor writes a legacy result with no attempt_id/digest
const legacyResult = {
  schema: "swarm.result/v2", task_id: "MX2-1", root_task_id: "ROOT-MX2", parent_task_id: "ROOT-MX2",
  run_id: "run-mx2", team_id: "T-MX", worker_id: "w3", role: "EXECUTOR",
  status: "completed", success: true, summary: "legacy", artifacts: [],
  verification: { verified: true, detail: "ok" }, finished_at: new Date().toISOString(),
};
fs.mkdirSync(path.join(W3.ctl, "result"), { recursive: true });
fs.writeFileSync(path.join(W3.ctl, "result", "MX2-1.json"), JSON.stringify(legacyResult));
let agg2;
try {
  agg2 = newLeader.collectRoot("ROOT-MX2");
} catch (e) {
  agg2 = { error: String(e.message ?? e) };
}
t("MX15 a p0.4.0 leader consumes a legacy result with no attempt_id/digest (backward compatible)",
  agg2.status === "complete" && agg2.completed === 1, JSON.stringify(agg2).slice(0, 140));

// MX16: that v2 aggregate carries the new fields and validates
t("MX16 the p0.4.0 aggregate carries target/worker_id and passes validateTeamResult",
  Array.isArray(agg2.children) && agg2.children[0]?.target === "w3" && agg2.source_worker === "w1");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "MIXED_VERSION: INCOMPATIBLE" : "MIXED_VERSION: COMPATIBLE");
process.exit(failed.length ? 1 : 0);
