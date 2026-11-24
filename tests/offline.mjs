#!/usr/bin/env node
/**
 * offline.mjs — harness for Role Registry v1 + Hierarchical Task Protocol v2.
 * Pure offline: no FreePi process, no model request, no live session touched.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-run");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const roles = await import(pathToFileURL(path.join(SRC, "roles.ts")).href);
const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);

const results = [];
const t = (name, pass, note = "") => {
  results.push({ name, pass: !!pass, note });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${note ? "  — " + note : ""}`);
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const mkdir = (...p) => fs.mkdirSync(path.join(ROOT, ...p), { recursive: true });
const teamRoot = path.join(ROOT, "team");
mkdir("team");

// ---------------------------------------------------------------- roles
console.log("\n--- Role Registry v1");
t("R1 default role: w1 leads, w2 executes", roles.defaultRole("w1") === "TEAM_LEADER" && roles.defaultRole("w2") === "EXECUTOR");
const ctl1 = path.join(teamRoot, "w1", "ctl");
mkdir("team", "w1", "ctl");
const miss = roles.readRole(ctl1, { workerId: "w1" });
t("R2 missing role.json yields deterministic default (restart-safe)", miss.ok && miss.source === "default" && miss.role === "TEAM_LEADER");

const doc = {
  schema: "swarm.role/v1",
  worker_id: "w1",
  session_id: "sess-w1",
  role: "TEAM_LEADER",
  team_id: "team-a",
  assigned_by: "PRIMARY_LEAD",
  assigned_at: new Date().toISOString(),
  version: 1,
};
t("R3 writeRole accepts TEAM_LEADER and writes atomically", roles.writeRole(ctl1, doc).ok && fs.existsSync(path.join(ctl1, "role.json")));
t("R4 no temp files left behind", fs.readdirSync(ctl1).every((f) => !f.endsWith(".tmp")));
const read1 = roles.readRole(ctl1, { workerId: "w1", sessionId: "sess-w1" });
t("R5 readRole returns file-sourced role with matching identity", read1.ok && read1.source === "file" && read1.role === "TEAM_LEADER");

const bad = { ...doc, role: "WIZARD" };
t("R6 unknown role rejected", roles.validateRoleDoc(bad, { workerId: "w1" }).reason?.startsWith("unknown_role"));
const prim = { ...doc, role: "PRIMARY_LEAD" };
t("R7 PRIMARY_LEAD rejected inside a worker registry", roles.validateRoleDoc(prim, { workerId: "w1" }).reason?.includes("role_mismatch"));
const wrongW = { ...doc, worker_id: "w2" };
t("R8 worker_id mismatch rejected", roles.validateRoleDoc(wrongW, { workerId: "w1" }).reason?.includes("worker_id"));
const wrongS = { ...doc, session_id: "someone-else" };
t("R9 session_id mismatch rejected", roles.validateRoleDoc(wrongS, { workerId: "w1", sessionId: "sess-w1" }).reason?.includes("session_id"));
t("R10 stale version cannot silently rewrite the role", !roles.writeRole(ctl1, { ...doc, role: "EXECUTOR", version: 1 }).ok);
t("R11 higher version can reassign the role", roles.writeRole(ctl1, { ...doc, role: "EXECUTOR", version: 2 }).ok);
t("R12 authorization: executor cannot dispatch", !roles.authorize("EXECUTOR", "dispatch_child").ok);
t("R13 authorization: leader can dispatch and collect", roles.authorize("TEAM_LEADER", "dispatch_child").ok && roles.authorize("TEAM_LEADER", "collect_children").ok);
t("R14 no worker role may change roles or publish policy",
  !roles.authorize("TEAM_LEADER", "change_role").ok && !roles.authorize("TEAM_LEADER", "publish_policy").ok && !roles.authorize("EXECUTOR", "write_peer_ctl").ok);

// ---------------------------------------------------------------- protocol
console.log("\n--- Hierarchical Task Protocol v2");
const teamMembers = { w1: "TEAM_LEADER", w2: "EXECUTOR", w3: "EXECUTOR", w4: "EXECUTOR" };
for (const w of ["w1", "w2", "w3", "w4"]) mkdir("team", w, "work");
const root = P.makeTask({
  task_id: "ROOT-1",
  parent_task_id: null,
  root_task_id: "ROOT-1",
  run_id: "run-1",
  team_id: "team-a",
  assigned_by: { worker_id: "primary", role: "PRIMARY_LEAD" },
  assigned_to: { worker_id: "w1", role: "TEAM_LEADER" },
  objective: "Build a CSV analyser with tests",
  acceptance_criteria: ["cli works"],
  work_dir: path.join(teamRoot, "w1", "work"),
});
t("P1 root task validates", P.validateTask(root, { teamRoot, teamMembers }).ok);
t("P2 child may keep root_task_id of the root", (() => {
  const c = P.makeTask({ ...rootInput("SUB-1", "ROOT-1"), parent_task_id: "ROOT-1" });
  return P.validateTask(c, { teamRoot, teamMembers }).ok;
})());
function rootInput(id, rootId, worker = "w2", role = "EXECUTOR") {
  return {
    task_id: id,
    parent_task_id: null,
    root_task_id: rootId,
    run_id: "run-1",
    team_id: "team-a",
    assigned_by: { worker_id: "w1", role: "TEAM_LEADER" },
    assigned_to: { worker_id: worker, role },
    objective: "Implement the assigned component",
    acceptance_criteria: ["tests pass"],
    work_dir: path.join(teamRoot, worker, "work"),
  };
}
const child = P.makeTask({ ...rootInput("SUB-1", "ROOT-1"), parent_task_id: "ROOT-1" });
t("P3 self-parent rejected", !P.validateTask({ ...child, parent_task_id: "SUB-1" }, { teamRoot, teamMembers }).ok);
t("P4 child that pretends to be its own root rejected",
  !P.validateTask({ ...child, root_task_id: "SUB-1" }, { teamRoot, teamMembers }).ok);
t("P5 bad task id rejected", !P.validateTask({ ...child, task_id: "bad.id" }, { teamRoot, teamMembers }).ok);
t("P6 work_dir outside team root rejected",
  !P.validateTask({ ...child, work_dir: "/etc" }, { teamRoot, teamMembers }).ok);
t("P7 empty acceptance criteria rejected",
  !P.validateTask({ ...child, acceptance_criteria: [] }, { teamRoot, teamMembers }).ok);
t("P8 self dependency rejected", !P.validateTask({ ...child, dependencies: ["SUB-1"] }, { teamRoot, teamMembers, knownTasks: ["SUB-1"] }).ok);
t("P9 unresolved dependency rejected",
  !P.validateTask({ ...child, dependencies: ["GHOST"] }, { teamRoot, teamMembers, knownTasks: ["SUB-1"] }).ok);
t("P10 assignee role mismatch rejected",
  !P.validateTask({ ...child, assigned_to: { worker_id: "w2", role: "TEAM_LEADER" } }, { teamRoot, teamMembers }).ok);
t("P11 unknown assignee rejected",
  !P.validateTask({ ...child, assigned_to: { worker_id: "w9", role: "EXECUTOR" } }, { teamRoot, teamMembers }).ok);
t("P12 idempotency key is stable for identical lineage",
  P.idempotencyKey(child) === P.idempotencyKey({ ...child, created_at: "later" }));

const d1 = P.dispatchChild(child, { teamRoot, teamMembers, knownTasks: ["SUB-1"] });
t("P13 dispatch writes the child into the executor inbox", d1.ok && fs.existsSync(path.join(teamRoot, "w2", "ctl", "inbox", "SUB-1.json")));
const d2 = P.dispatchChild(child, { teamRoot, teamMembers, knownTasks: ["SUB-1"] });
t("P14 duplicate dispatch refused (O_EXCL), inbox unchanged",
  !d2.ok && d2.reason === "duplicate_task_id" && fs.readdirSync(path.join(teamRoot, "w2", "ctl", "inbox")).length === 1);
t("P15 invalid child refused before touching the inbox", !P.dispatchChild({ ...child, task_id: "SUB-2", acceptance_criteria: [] }, { teamRoot, teamMembers }).ok);

const ctl2 = path.join(teamRoot, "w2", "ctl");
const claim = P.claimTask(ctl2, "SUB-1");
t("P16 claim moves inbox -> state and marks running",
  claim.ok && claim.task.status === "running" && claim.task.attempts === 1 && fs.existsSync(path.join(ctl2, "state", "SUB-1.json")));
t("P17 second claim refused (exactly-once execution)", !P.claimTask(ctl2, "SUB-1").ok);

const res1 = P.makeResult({ task: child, worker_id: "w2", role: "EXECUTOR", success: true, summary: "parser+agg done", artifacts: ["w2/work/csvtool.py"], checks: ["unit tests pass"] });
t("P18 result validates against its task", P.validateResult(res1, child).ok);
P.writeResult(ctl2, res1);
t("P19 result written under result/<task_id>.json", fs.existsSync(path.join(ctl2, "result", "SUB-1.json")));

const resFiles = new Map([["SUB-1", path.join(ctl2, "result", "SUB-1.json")]]);
const c1 = P.collect([child], resFiles);
t("P20 collect completes a verified child", c1.status === "complete" && c1.results.length === 1 && c1.duplicates === 0);
t("P21 aggregate marks the team result verified", P.aggregateTeamResult(root, c1).verification.verified === true);

const badRes = { ...res1, worker_id: "w3" };
fs.writeFileSync(path.join(ctl2, "result", "SUB-1.json"), JSON.stringify(badRes));
const c2 = P.collect([child], resFiles);
t("P22 result from the wrong worker is rejected, not trusted", c2.status === "failed" && c2.rejected[0].errors.some((e) => e.startsWith("worker_mismatch")));

fs.writeFileSync(path.join(ctl2, "result", "SUB-1.json"), JSON.stringify({ ...res1, parent_task_id: "OTHER" }));
const c3 = P.collect([child], resFiles);
t("P23 wrong parent in a result is rejected", c3.status === "failed" && c3.rejected[0].errors.includes("parent_mismatch"));

fs.writeFileSync(path.join(ctl2, "result", "SUB-1.json"), "{not json");
const c4 = P.collect([child], resFiles);
t("P24 invalid result JSON is reported, not silently dropped", c4.status === "failed" && c4.invalid.length === 1);

const c5 = P.collect([child], new Map());
t("P25 lost result leaves the child pending (never assumed done)", c5.status === "pending" && c5.missing.includes("SUB-1"));
const late = { ...child, dispatched_at: new Date(Date.now() - 60_000).toISOString(), deadline_ms: 1000 };
const c6 = P.collect([late], new Map());
t("P26 expired deadline becomes timeout", c6.status === "timeout");
const agFail = P.aggregateTeamResult(root, c6);
t("P27 aggregate refuses to verify an incomplete team result",
  agFail.status !== "complete" && agFail.verification.verified === false && agFail.child_tasks === 1);

fs.writeFileSync(path.join(ctl2, "result", "SUB-1.json"), JSON.stringify(res1));
fs.writeFileSync(path.join(ctl2, "result", "dup.json"), JSON.stringify(res1));
const c7 = P.collect([child], new Map([["SUB-1", path.join(ctl2, "result", "SUB-1.json")]]));
t("P28 duplicate completion events do not double-count", c7.results.length === 1 && c7.status === "complete");

const failedRes = P.makeResult({ task: child, worker_id: "w2", role: "EXECUTOR", success: false, summary: "integration error", error: "E_IMPORT" });
fs.writeFileSync(path.join(ctl2, "result", "SUB-1.json"), JSON.stringify(failedRes));
const c8 = P.collect([child], resFiles);
const agPartial = P.aggregateTeamResult(root, c8);
t("P29 a failed child yields partial (not success)", agPartial.status === "partial" && agPartial.verification.verified === false && agPartial.failed === 1);

// concurrent children in three executors
const subs = ["SUB-A", "SUB-B", "SUB-C"].map((id, i) => P.makeTask({ ...rootInput(id, "ROOT-1"), parent_task_id: "ROOT-1", assigned_to: { worker_id: ["w2", "w3", "w4"][i], role: "EXECUTOR" }, work_dir: path.join(teamRoot, ["w2", "w3", "w4"][i], "work") }));
const dispatched = subs.map((s) => P.dispatchChild(s, { teamRoot, teamMembers, knownTasks: subs.map((x) => x.task_id) }));
t("P30 three children dispatch to three distinct executors", dispatched.every((d) => d.ok) &&
  new Set(dispatched.map((d) => path.dirname(path.dirname(d.path)))).size === 3);
t("P31 every child keeps the same root and run", subs.every((s) => s.root_task_id === "ROOT-1" && s.run_id === "run-1"));
subs.forEach((s) => P.claimTask(path.join(teamRoot, s.assigned_to.worker_id, "ctl"), s.task_id));
const files = new Map();
subs.forEach((s) => {
  const r = P.makeResult({ task: s, worker_id: s.assigned_to.worker_id, role: "EXECUTOR", success: true, summary: `${s.task_id} ok` });
  const w = P.writeResult(path.join(teamRoot, s.assigned_to.worker_id, "ctl"), r);
  files.set(s.task_id, w.path);
});
const c9 = P.collect(subs, files);
const agOK = P.aggregateTeamResult({ ...root, task_id: "ROOT-1" }, c9);
t("P32 concurrent children collect to complete with verified lineage",
  c9.status === "complete" && agOK.completed === 3 && agOK.verification.verified === true);
t("P33 no cross-worker artifact leakage in the aggregate",
  agOK.children.every((c) => c.summary === `${c.task_id} ok`) && new Set(agOK.children.map((c) => c.worker_id)).size === 3);

const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failedCount}/${results.length} PASS`);
console.log(failedCount === 0 ? "ROLES_PROTOCOL_OFFLINE: PASS" : "ROLES_PROTOCOL_OFFLINE: FAIL");
fs.writeFileSync(path.join(HERE, "..", "offline-results.json"), JSON.stringify({ total: results.length, failed: failedCount, results }, null, 2));
process.exit(failedCount === 0 ? 0 : 1);
