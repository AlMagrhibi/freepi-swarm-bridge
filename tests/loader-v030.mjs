#!/usr/bin/env node
/**
 * loader-v030.mjs — loads extension-v030.ts against a fake pi runtime.
 * Proves the deployable wrapper registers its commands, publishes identity, drives an executor
 * claim -> brief -> /task-done cycle, and refuses leader-only actions for an executor.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-run3");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const mod = await import(pathToFileURL(path.join(SRC, "extension-v030.ts")).href);
const activate = mod.activate ?? mod.default;

const results = [];
const t = (n, p, note = "") => { results.push({ n, p: !!p, note }); console.log(`${p ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };

const ctl = (w) => path.join(ROOT, w, "ctl");
["w1", "w2", "w3", "w4"].forEach((w) => { fs.mkdirSync(ctl(w), { recursive: true }); fs.mkdirSync(path.join(ROOT, w, "work"), { recursive: true }); });
const team = {
  schema: "swarm.team/v1",
  team_id: "team-live",
  root_worker: "w1",
  members: {
    w1: { role: "TEAM_LEADER", ctl_dir: ctl("w1") },
    w2: { role: "EXECUTOR", ctl_dir: ctl("w2") },
    w3: { role: "EXECUTOR", ctl_dir: ctl("w3") },
    w4: { role: "EXECUTOR", ctl_dir: ctl("w4") },
  },
};
const teamFile = path.join(ROOT, "team.json");
fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));
const role = (w, r) => ({ schema: "swarm.role/v1", worker_id: w, session_id: `sess-${w}`, role: r, team_id: "team-live", assigned_by: "PRIMARY_LEAD", assigned_at: new Date().toISOString(), version: 1 });
[["w1", "TEAM_LEADER"], ["w2", "EXECUTOR"], ["w3", "EXECUTOR"], ["w4", "EXECUTOR"]].forEach(([w, r]) => fs.writeFileSync(path.join(ctl(w), "role.json"), JSON.stringify(role(w, r))));

function fakePi() {
  const handlers = new Map();
  const sent = [];
  return {
    handlers,
    sent,
    sessionId: "fake",
    on: (ev, h) => handlers.set(ev, h),
    registerCommand: (name, def) => handlers.set(`cmd:${name}`, def),
    sendUserMessage: (txt) => sent.push(txt),
  };
}
const envFor = (w, session) => ({ SWARM_CTL_DIR: ctl(w), SWARM_TEAM_FILE: teamFile, SWARM_WORKER_ID: w, SWARM_SESSION_ID: session, SWARM_RUN_ID: "run-live", SWARM_ROOT_TASK_ID: "ROOT-L" });
const clock = Date.UTC(2026, 10, 22, 23, 0, 0);

// ---------------------------------------------------------------- leader wrapper
const pi1 = fakePi();
const a1 = activate({ pi: pi1, env: envFor("w1", "sess-w1"), now: () => clock });
const loaded1 = JSON.parse(fs.readFileSync(path.join(ctl("w1"), "bridge-loaded.json"), "utf8"));
t("L1 wrapper publishes identity to bridge-loaded.json", loaded1.ok === true && loaded1.role === "TEAM_LEADER" && loaded1.bridge_version === "p0.4.2");
t("L2 leader registers all five commands", ["team-status", "delegate", "team-collect", "team-retry", "task-done"].every((c) => a1.commands.includes(c)));
t("L3 /team-status shows the hierarchy", /\bw1\b.*TEAM_LEADER/.test(pi1.handlers.get("cmd:team-status").handler("")));

const del = pi1.handlers.get("cmd:delegate").handler("w2|SUB-1|Parse the CSV and emit a summary table|reads file;prints table");
t("L4 /delegate delivers a child task to the executor inbox", del.startsWith("delegated") && fs.existsSync(path.join(ctl("w2"), "inbox", "SUB-1.json")));
t("L5 duplicate /delegate is refused, not silently overwritten",
  pi1.handlers.get("cmd:delegate").handler("w2|SUB-1|Parse the CSV again please|reads file").startsWith("refused: duplicate_task_id"));

// ---------------------------------------------------------------- executor wrapper
const pi2 = fakePi();
const a2 = activate({ pi: pi2, env: envFor("w2", "sess-w2"), now: () => clock });
t("L6 executor wrapper publishes EXECUTOR role", JSON.parse(fs.readFileSync(path.join(ctl("w2"), "bridge-loaded.json"), "utf8")).role === "EXECUTOR");
t("L7 executor /delegate is refused by the wrapper", pi2.handlers.get("cmd:delegate").handler("w3|X|do something else entirely|y").startsWith("refused"));

const tick1 = a2.tick();
t("L8 executor tick claims the task and briefs the agent exactly once", tick1.claimed === "SUB-1" && pi2.sent.length === 1 && pi2.sent[0].includes("[swarm task SUB-1]"));
t("L9 brief contains objective, acceptance criteria and the completion command",
  pi2.sent[0].includes("objective: Parse the CSV") && pi2.sent[0].includes("acceptance:") && pi2.sent[0].includes("/task-done"));
t("L10 a second tick while busy does nothing", a2.tick().reason === "busy" && pi2.sent.length === 1);

const done = pi2.handlers.get("cmd:task-done").handler("success|table printed to out/report.md|out/report.md");
t("L11 /task-done writes the result with lineage", done.startsWith("result written") && fs.existsSync(path.join(ctl("w2"), "result", "SUB-1.json")));
const res = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "result", "SUB-1.json"), "utf8"));
t("L12 result carries schema, role, root and worker identity",
  res.schema === "swarm.result/v2" && res.role === "EXECUTOR" && res.root_task_id === "ROOT-L" && res.worker_id === "w2" && res.success === true);
t("L13 /task-done after completion is not available (no task in progress)", pi2.handlers.get("cmd:task-done").handler("success|x|") === "no task in progress");

// ---------------------------------------------------------------- leader collect over the wire
const coll = pi1.handlers.get("cmd:team-collect").handler("ROOT-L");
t("L14 /team-collect aggregates a verified result", coll.includes("status=complete") && coll.includes("verified=true"));
t("L15 /team-retry reports nothing to retry", pi1.handlers.get("cmd:team-retry").handler("ROOT-L").includes("retried=none"));

// ---------------------------------------------------------------- unreported settle stays claimed
const pi3 = fakePi();
fs.mkdirSync(path.join(ctl("w3"), "inbox"), { recursive: true });
fs.writeFileSync(path.join(ctl("w3"), "inbox", "SUB-2.json"), JSON.stringify({
  schema: "swarm.task/v2", task_id: "SUB-2", parent_task_id: "ROOT-L", root_task_id: "ROOT-L", run_id: "run-live",
  team_id: "team-live", role: "EXECUTOR", assigned_by: { worker_id: "w1", role: "TEAM_LEADER" },
  assigned_to: { worker_id: "w3", role: "EXECUTOR" }, objective: "Summarise the numbers", acceptance_criteria: ["summary"],
  dependencies: [], work_dir: path.join(ROOT, "w3", "work"), status: "dispatched", attempts: 0, max_attempts: 1,
  created_at: new Date(clock - 1000).toISOString(), dispatched_at: new Date(clock - 1000).toISOString(),
  deadline_ms: 60000, artifacts: [],
}));
const a3 = activate({ pi: pi3, env: envFor("w3", "sess-w3"), now: () => clock });
t("L16 foreign-but-valid inbox task claims normally", a3.tick().claimed === "SUB-2");
t("L17 settling without /task-done reports unreported (never assumes success)", a3.settled().reason === "unreported:SUB-2");

// ---------------------------------------------------------------- load failure surface
fs.writeFileSync(path.join(ctl("w4"), "role.json"), JSON.stringify(role("w4", "TEAM_LEADER")));
const pi4 = fakePi();
const a4 = activate({ pi: pi4, env: envFor("w4", "sess-w4"), now: () => clock });
t("L18 role conflict disables the wrapper but keeps it inspectable", a4.bridge === undefined && a4.errors.some((e) => e.includes("role_conflict")));
t("L19 commands still answer with the reason instead of crashing", String(pi4.handlers.get("cmd:team-status").handler("")).startsWith("bridge unavailable"));
t("L20 nothing was dispatched while the wrapper was unhealthy", a4.tick().reason === "no_bridge");

// ---------------------------------------------------------------- a messy environment
const a5 = activate({ pi: fakePi(), env: { SWARM_CTL_DIR: ctl("w1") }, now: () => clock });
t("L21 missing team file is reported, not guessed", a5.errors.some((e) => e.includes("SWARM_TEAM_FILE") || e.includes("team_invalid")));

const failed = results.filter((r) => !r.p).length;
console.log("\n" + (results.length - failed) + "/" + results.length + " PASS");
console.log(failed ? "P030_LOADER: FAIL" : "P030_LOADER: PASS");
fs.writeFileSync(path.join(HERE, "..", "loader-v030-results.json"), JSON.stringify({ total: results.length, failed, results }, null, 2));
process.exit(failed ? 1 : 0);
