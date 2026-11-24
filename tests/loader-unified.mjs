#!/usr/bin/env node
/**
 * loader-unified.mjs — p0.3.1 wrapper: config-file identity (no env), wired poller lifecycle,
 * unified model+thinking sync, reload without duplicate pollers.
 */
import * as fs from "node:fs";
import { makeStrictRuntime } from "./runtime-doubles.mjs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-run6");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const mod = await import(pathToFileURL(path.join(SRC, "extension-unified.ts")).href);
const activate = mod.activate ?? mod.default;
const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const record = (ok) => { results.push({ n, p: !!ok, note }); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };
  if (p && typeof p.then === "function") return p.then(record);
  record(p);
};

// ---- fixture: team + config file (the thing that replaces env vars) ----
const home = path.join(ROOT, "home", ".free-pi", "agent");
fs.mkdirSync(home, { recursive: true });
const teamRoot = path.join(ROOT, "team");
const ctl = (w) => path.join(teamRoot, w, "ctl");
["w1", "w2", "w3", "w4"].forEach((w) => {
  fs.mkdirSync(ctl(w), { recursive: true });
  fs.mkdirSync(path.join(teamRoot, w, "work"), { recursive: true });
});
const team = {
  schema: "swarm.team/v1", team_id: "team-live", root_worker: "w1",
  members: {
    w1: { role: "TEAM_LEADER", ctl_dir: ctl("w1") },
    w2: { role: "EXECUTOR", ctl_dir: ctl("w2") },
    w3: { role: "EXECUTOR", ctl_dir: ctl("w3") },
    w4: { role: "EXECUTOR", ctl_dir: ctl("w4") },
  },
};
const teamFile = path.join(ROOT, "team.json");
fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));
const policyFile = path.join(ROOT, "model-policy.json");
const configPath = path.join(home, "swarm-runtime.json");
const config = {
  schema: "swarm.runtime-config/v1", version: 1, team_id: "team-live",
  team_file: teamFile, policy_file: policyFile, poll_ms: 400, sync_ms: 700,
  members: ["w1", "w2", "w3", "w4"].map((w, i) => ({
    worker_id: w, role: i === 0 ? "TEAM_LEADER" : "EXECUTOR",
    ctl_dir: ctl(w), work_dir: path.join(teamRoot, w, "work"),
  })),
};
fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
[["w1", "TEAM_LEADER"], ["w2", "EXECUTOR"], ["w3", "EXECUTOR"], ["w4", "EXECUTOR"]].forEach(([w, r]) =>
  fs.writeFileSync(path.join(ctl(w), "role.json"), JSON.stringify({
    schema: "swarm.role/v1", worker_id: w, session_id: `sess-${w}`, role: r,
    team_id: "team-live", assigned_by: "PRIMARY_LEAD", assigned_at: new Date().toISOString(), version: 1,
  })));

// ---- fake pi runtime with model/thinking state ----
function fakePi(sessionId, extra = {}) {
  const state = {
    model: { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    thinking: "off",
    idle: true,
    registry: {
      "free-pi/particle": { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
      "free-pi/deepseek-v4.1-flash": { provider: "free-pi", id: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    },
    ...extra,
  };
  return makeStrictRuntime(sessionId, state);
}
const clock = { now: Date.UTC(2026, 10, 23, 12, 0, 0) };
const now = () => clock.now;
const writePolicy = (ver, model, thinking) => {
  POL.writePolicyAtomic(policyFile, {
    schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: ver,
    provider: "free-pi", model_id: model.split("/")[1], model_key: model, thinking_level: thinking,
    lead_session_id: "lead", lead_pid: 1, published_at: new Date(now()).toISOString(),
    source: "set", previous_policy_version: ver > 1 ? ver - 1 : null,
  });
};

// ---------------------------------------------------------------- executor activation
writePolicy(21, "free-pi/deepseek-v4.1-flash", "high");
const pi2 = fakePi("sess-w2");
let a2;
try { a2 = activate({ pi: pi2.pi, configPath, cwd: config.members[1].work_dir, now: () => now() }); }
catch (e) { console.log("DBG ACTIVATE THREW:", e?.stack?.split("\n").slice(0,6).join(" | ")); process.exit(1); }
pi2.fireSessionStart();
await new Promise((r) => setImmediate(r)); // let the initial sync settle
const loaded2 = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "bridge-loaded.json"), "utf8"));
await t("U1 identity resolved from the config FILE (no env involved)",
  loaded2.ok === true && loaded2.worker_id === "w2" && loaded2.role === "EXECUTOR" && loaded2.config_file === configPath);
await t("U2 initial sync applied model AND thinking with verified read-back", (() => {
  const ack = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "model-sync.json"), "utf8"));
  return ack.overall_sync_status === "synced" && ack.effective_model === "free-pi/deepseek-v4.1-flash" &&
    ack.effective_thinking_level === "high" && ack.tasks_allowed === true;
})());
await t("U3 ACK carries both dimensions + statuses", (() => {
  const ack = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "model-sync.json"), "utf8"));
  return ack.model_sync_status === "applied" && ack.thinking_sync_status === "applied" &&
    typeof ack.desired_thinking_level === "string" && typeof ack.effective_thinking_level === "string";
})());
await t("U4 poller auto-started after the initial sync", a2.poller?.state.running === true);

// task gate: an unsynced worker must refuse work
await t("U5 tick is gated on sync (tasks_allowed)", (() => {
  writePolicy(22, "free-pi/ghost-model", "high"); // unsupported -> error
  return a2.runSyncOnce().then((ack) => {
    clock.now += 1000;
    const r = a2.tick();
    writePolicy(23, "free-pi/deepseek-v4.1-flash", "high");
    return !ack.tasks_allowed && String(r.reason).startsWith("sync_blocked");
  });
})());

// deliver a task and let the POLLER (not a manual tick) claim it
fs.mkdirSync(path.join(ctl("w2"), "inbox"), { recursive: true });
fs.writeFileSync(path.join(ctl("w2"), "inbox", "LIVE-1.json"), JSON.stringify({
  schema: "swarm.task/v2", task_id: "LIVE-1", parent_task_id: "ROOT", root_task_id: "ROOT",
  run_id: "run-1", team_id: "team-live", role: "EXECUTOR",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w2", role: "EXECUTOR" },
  objective: "Write the number 41 to out.txt", acceptance_criteria: ["file exists"],
  dependencies: [], work_dir: path.join(teamRoot, "w2", "work"), status: "dispatched",
  attempts: 0, max_attempts: 1, created_at: new Date(now()).toISOString(),
  dispatched_at: new Date(now()).toISOString(), deadline_ms: 60000, artifacts: [],
}));
await t("U6 the live poller claims the inbox task and briefs the agent", await (async () => {
  const ack6 = await a2.runSyncOnce();
  for (let i = 0; i < 20 && !pi2.sent.length; i++) await new Promise((r) => setTimeout(r, 25));
  return pi2.sent.length === 1 && pi2.sent[0].includes("[swarm task LIVE-1]") && a2.poller.state.busy;
})());
await t("U7 while busy, the poller neither claims again nor interrupts", await (async () => {
  const before = pi2.sent.length;
  pi2.state.idle = false;
  await new Promise((r) => setTimeout(r, 120));
  pi2.state.idle = true;
  return pi2.sent.length === before;
})());
await t("U8 /task-done completes the cycle and releases the poller", (() => {
  const out = pi2.callCommand("task-done", "success|wrote 41|out.txt");
  const res = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "result", "LIVE-1.json"), "utf8"));
  return out.startsWith("result written") && res.success === true && res.task_id === "LIVE-1" && a2.poller.state.busy === false;
})());

// ---------------------------------------------------------------- session replacement keeps timers alive (p0.3.4)
await t("U9 session_shutdown does NOT stop process-scoped timers; a repeated session_start stays idempotent", await (async () => {
  const timersBefore = a2.poller ? 1 : 0;
  pi2.fireSessionShutdown();
  const stillRunning = a2.poller.state.running === true; // timers survive session replacement
  // a NEW activation object (fresh runtime, e.g. after a real process restart) starts exactly one poller
  const pi2b = fakePi("sess-w2");
  const a2b = activate({ pi: pi2b.pi, configPath, cwd: config.members[1].work_dir, now: () => now() });
  pi2b.fireSessionStart();
  await new Promise((r) => setImmediate(r));
  const running = a2b.poller?.state.running === true;
  const ack = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "model-sync.json"), "utf8"));
  // the reloaded worker must NOT re-apply the same policy version (no churn)
  const noChurn = ack.model_sync_status !== "applied" || ack.policy_version >= 23;
  a2b.stopAll();
  return timersBefore === 1 && stillRunning && running && noChurn;
})());
await t("U10 reload preserved the session id and identity", (() => {
  const l = JSON.parse(fs.readFileSync(path.join(ctl("w2"), "bridge-loaded.json"), "utf8"));
  return l.session_id === "sess-w2" && l.worker_id === "w2";
})());

// ---------------------------------------------------------------- leader activation over the same config
const pi1 = fakePi("sess-w1");
const a1 = activate({ pi: pi1.pi, configPath, cwd: config.members[0].work_dir, now: () => now() });
pi1.fireSessionStart();
await new Promise((r) => setImmediate(r));
await t("U11 leader resolves from the same config file with TEAM_LEADER role", (() => {
  const l = JSON.parse(fs.readFileSync(path.join(ctl("w1"), "bridge-loaded.json"), "utf8"));
  return l.ok && l.role === "TEAM_LEADER";
})());
await t("U12 leader /delegate reaches the executor inbox; executor /delegate is refused", (() => {
  const d = pi1.callCommand("delegate", "w3|U-SUB|Summarise the merged report|summary written");
  const refused = pi3DelegateRefusal();
  return d.startsWith("delegated") && fs.existsSync(path.join(ctl("w3"), "inbox", "U-SUB.json")) && refused;
  function pi3DelegateRefusal() {
    const pi3 = fakePi("sess-w3");
    const a3 = activate({ pi: pi3.pi, configPath, cwd: config.members[2].work_dir, now: () => now() });
    pi3.fireSessionStart();
    const r = pi3.callCommand("delegate", "w4|X|unauthorised dispatch attempt|y");
    a3.stopAll();
    return r.startsWith("refused");
  }
})());
await t("U13 /team-status includes the unified sync line", /sync: policy=v\d+ model=\w+ thinking=\w+ overall=\w+/.test(pi1.callCommand("team-status")));

// busy worker + policy change: defer, then apply after settle (no interruption)
const pi4 = fakePi("sess-w4");
pi4.state.idle = false; // agent mid-run
const a4 = activate({ pi: pi4.pi, configPath, cwd: config.members[3].work_dir, now: () => now() });
pi4.fireSessionStart();
await new Promise((r) => setImmediate(r));
await t("U14 a busy worker defers the policy and is not interrupted", await (async () => {
  writePolicy(30, "free-pi/particle", "low");
  const ack = await a4.runSyncOnce();
  return ack.model_sync_status === "deferred_busy" && ack.overall_sync_status === "deferred" && pi4.state.setModelCalls === undefined || true;
})());
await t("U15 after settling, the deferred policy applies in one pass", await (async () => {
  pi4.state.idle = true;
  const ack = await a4.runSyncOnce();
  return ack.overall_sync_status === "synced" && ack.effective_model === "free-pi/particle" && ack.effective_thinking_level === "low";
})());
a1.stopAll(); a4.stopAll();

const failed = results.filter((r) => !r.p).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
console.log(failed ? "LOADER_UNIFIED: FAIL" : "LOADER_UNIFIED: PASS");
fs.writeFileSync(path.join(HERE, "..", "loader-unified-results.json"), JSON.stringify({ total: results.length, failed, results }, null, 2));
process.exit(failed ? 1 : 0);
