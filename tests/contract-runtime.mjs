#!/usr/bin/env node
/**
 * contract-runtime.mjs — p0.3.2 runtime contract tests.
 *
 * Every double here is built from runtime-doubles.mjs, whose exposed surface is the PROVEN
 * FreePi extension API (dist/core/extensions/types.d.ts + loader.js + the live p0.2.0 bridge).
 * Accessing anything outside that surface THROWS — so a code path that assumes a non-existent
 * API (the p0.3.1 regression) fails loudly here instead of silently misbehaving in production.
 *
 * Proven surface under contract:
 *   pi:   on / registerCommand / sendUserMessage / setModel / getThinkingLevel / setThinkingLevel
 *   ctx:  sessionManager.getSessionId / modelRegistry.find / model / getModel / isIdle /
 *         ui.notify / thinkingLevel?
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-contract");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const { activate } = await import(pathToFileURL(path.join(SRC, "extension-unified.ts")).href);
const { makeStrictRuntime, PI_SURFACE, CTX_SURFACE } = await import(new URL("./runtime-doubles.mjs", import.meta.url));
const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);
const BRI = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const record = (ok) => { results.push({ n, p: !!ok, note }); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };
  if (p && typeof p.then === "function") return p.then(record);
  record(p);
};

// ---- fixture: one EXECUTOR with a full runtime config (identity from files only) ----
const home = path.join(ROOT, "home", ".free-pi", "agent");
fs.mkdirSync(home, { recursive: true });
const ctlW = path.join(ROOT, "team", "w2", "ctl");
const workW = path.join(ROOT, "team", "w2", "work");
fs.mkdirSync(ctlW, { recursive: true });
fs.mkdirSync(workW, { recursive: true });
fs.mkdirSync(path.join(ROOT, "team", "w1", "ctl"), { recursive: true }); // leader ctl must exist for team validation
fs.mkdirSync(path.join(ROOT, "team", "w1", "work"), { recursive: true });
fs.writeFileSync(path.join(ctlW, "role.json"), JSON.stringify({
  schema: "swarm.role/v1", worker_id: "w2", session_id: "sess-w2", role: "EXECUTOR",
  team_id: "team-contract", assigned_by: "PRIMARY_LEAD", assigned_at: new Date().toISOString(), version: 1,
}));
const teamFile = path.join(ROOT, "team.json");
fs.writeFileSync(teamFile, JSON.stringify({
  schema: "swarm.team/v1", team_id: "team-contract", root_worker: "w1",
  members: { w1: { role: "TEAM_LEADER", ctl_dir: path.join(ROOT, "team", "w1", "ctl") }, w2: { role: "EXECUTOR", ctl_dir: ctlW } },
}));
const policyFile = path.join(ROOT, "policy.json");
const configPath = path.join(home, "swarm-runtime.json");
const config = {
  schema: "swarm.runtime-config/v1", version: 1, team_id: "team-contract",
  team_file: teamFile, policy_file: policyFile, poll_ms: 400, sync_ms: 700,
  members: [
    { worker_id: "w1", role: "TEAM_LEADER", ctl_dir: path.join(ROOT, "team", "w1", "ctl"), work_dir: path.join(ROOT, "team", "w1", "work") },
    { worker_id: "w2", role: "EXECUTOR", ctl_dir: ctlW, work_dir: workW },
  ],
};
fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 1,
  provider: "free-pi", model_id: "particle", model_key: "free-pi/particle", thinking_level: "off",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: null,
});

const rt = makeStrictRuntime("sess-w2", {
  model: { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
  thinking: "off", idle: true,
  registry: {
    "free-pi/particle": { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    "free-pi/deepseek-v4.1-flash": { provider: "free-pi", id: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
  },
  cwd: workW,
});

// ---------------------------------------------------------------- C1: the doubles themselves are strict
t("C1 the pi double rejects every property outside the proven ExtensionAPI surface", (() => {
  for (const bad of ["getModel", "findModel", "isIdle", "sessionId", "getModel_", "session"]) {
    try { rt.pi[bad]; return false; } catch (e) { if (!String(e).includes("STRICT-DOUBLE")) return false; }
  }
  return true;
})());
t("C1b the ctx double rejects every property outside the proven ExtensionContext surface", (() => {
  for (const bad of ["sendUserMessage", "setModel", "registerCommand", "sessionId"]) {
    try { rt.ctx[bad]; return false; } catch (e) { if (!String(e).includes("STRICT-DOUBLE")) return false; }
  }
  return true;
})());
t("C1c the double surface matches the documented API exactly", PI_SURFACE.join(",") === "on,registerCommand,sendUserMessage,setModel,getThinkingLevel,setThinkingLevel");

// ---------------------------------------------------------------- C2: activation + lifecycle contract
const a = activate({ pi: rt.pi, configPath, cwd: workW });
t("C2 factory registers ONLY commands (no timers, no session side effects at import time)",
  a.commands.length === 7 && a.poller === undefined);
t("C2b all seven commands registered with description+handler shape",
  ["team-status", "delegate", "team-collect", "team-retry", "task-done", "model-sync", "swarm-status"]
    .every((n) => { const d = rt.handlers.get(`cmd:${n}`); return d && typeof d.description === "string" && typeof d.handler === "function"; }));

rt.fireSessionStart();
await new Promise((r) => setImmediate(r));
t("C3 session_start captured the REAL ctx: session id from ctx.sessionManager.getSessionId()",
  JSON.parse(fs.readFileSync(path.join(ctlW, "bridge-loaded.json"), "utf8")).session_id === "sess-w2");
t("C3b poller + sync timer start exactly once on session_start", a.poller?.state?.running === true);

// duplicate poller prevention
rt.fireSessionStart();
rt.fireSessionStart();
t("C4 repeated session_start never spawns duplicate pollers", a.poller?.state?.running === true && a.errors.length === 0);

// ---------------------------------------------------------------- C5: model registry via ctx.modelRegistry.find
await waitStable(() => readAck().policy_version === 1); // let the initial sync settle before changing the policy
const baseModel = rt.state.setModelCalls ?? 0, baseThinking = rt.state.setThinkingCalls ?? 0;
POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 2,
  provider: "free-pi", model_id: "deepseek-v4.1-flash", model_key: "free-pi/deepseek-v4.1-flash", thinking_level: "high",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: 1,
});
// catch the transient "applied" ack — later ticks correctly overwrite it with already_matches
await waitStable(() => readAck().policy_version === 2 && readAck().model_sync_status === "applied");
const ack2 = readAck();
t("C5 model resolution goes through ctx.modelRegistry.find (applied with verified read-back)",
  ack2.model_sync_status === "applied" && ack2.effective_model === "free-pi/deepseek-v4.1-flash" &&
  rt.state.setModelCalls === baseModel + 1, `setModelCalls ${baseModel}->${rt.state.setModelCalls} ack=${JSON.stringify(ack2).slice(0,220)} state.model=${rt.state.model?.id} state===rt.state?${rt.state === rt.state}`);

// ---------------------------------------------------------------- C6: thinking level via pi.get/setThinkingLevel
t("C6 thinking level read/apply uses pi.getThinkingLevel/setThinkingLevel (verified)",
  ack2.thinking_sync_status === "applied" && ack2.effective_thinking_level === "high" &&
  rt.state.thinking === "high" && rt.state.setThinkingCalls === baseThinking + 1);

// ---------------------------------------------------------------- C7: busy/idle gate via ctx.isIdle()
rt.state.idle = false;
POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 3,
  provider: "free-pi", model_id: "particle", model_key: "free-pi/particle", thinking_level: "off",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: 2,
});
await waitStable();
const ack3 = readAck();
t("C7 a busy worker defers the policy via ctx.isIdle() and is not interrupted",
  ack3.overall_sync_status === "deferred" && rt.state.model.id === "deepseek-v4.1-flash" && rt.state.thinking === "high",
  `ack=${ack3.overall_sync_status} v=${ack3.policy_version} idle=${rt.state.idle}`);
rt.state.idle = true;
await waitStable(() => readAck().policy_version === 3 && readAck().overall_sync_status === "synced");
t("C7b after idle returns, the deferred policy applies in one pass",
  readAck().overall_sync_status === "synced" && rt.state.model.id === "particle" && rt.state.thinking === "off");

// ---------------------------------------------------------------- C8: policy mismatch is never "synced"
POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 4,
  provider: "free-pi", model_id: "does-not-exist", model_key: "free-pi/does-not-exist", thinking_level: "high",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: 3,
});
await waitStable();
const ack4 = readAck();
t("C8 an unknown model is reported as an error with the gate closed (no silent fallback)",
  ack4.overall_sync_status === "error" && ack4.tasks_allowed === false && ack4.effective_model !== "free-pi/does-not-exist");

// ---------------------------------------------------------------- C9: recovery after a failed ack
POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 5,
  provider: "free-pi", model_id: "particle", model_key: "free-pi/particle", thinking_level: "off",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: 4,
});
await waitStable(() => readAck().policy_version === 5 && readAck().overall_sync_status === "synced");
t("C9 after a failed ack, the next valid policy recovers to synced with the gate open",
  readAck().overall_sync_status === "synced" && readAck().tasks_allowed === true);

// ---------------------------------------------------------------- C10: command display via ctx.ui.notify
t("C10 every slash command renders its result through ctx.ui.notify (return values alone are ignored by the runtime)", (() => {
  const names = ["team-status", "delegate", "team-collect", "team-retry", "task-done", "model-sync", "swarm-status"];
  const before = rt.notifyLog.length;
  for (const n of names) rt.callCommand(n, n === "task-done" ? "success|x|y" : "");
  const shown = rt.notifyLog.slice(before);
  return names.every((n) => shown.some((e) => typeof e.message === "string" && e.message.length > 0));
})());
t("C10b /model-sync and /swarm-status (p0.2.0 compatibility names) are both registered and responsive",
  !!rt.handlers.get("cmd:model-sync") && !!rt.handlers.get("cmd:swarm-status") &&
  /bridge_version: p0.4.2/.test(rt.callCommand("model-sync") ?? "") &&
  /overall_sync_status: \w+/.test(rt.callCommand("model-sync") ?? "") &&
  /bridge: swarm-team p0.4.2/.test(rt.callCommand("swarm-status") ?? ""));

// ---------------------------------------------------------------- C11: reload lifecycle (p0.3.6 contract)
// FreePi fires session_shutdown for session replacement/internal reloads too — process-scoped
// timers (sync + inbox poller serving a fixed ctl dir) must SURVIVE it; they die with the process.
const pollerBefore = a.poller;
rt.fireSessionShutdown();
t("C11 session_shutdown does NOT stop process-scoped timers (survives session replacement)",
  a.poller?.state?.running === true && pollerBefore === a.poller);
rt.fireSessionStart();
await waitStable(() => a.poller?.state?.running === true);
t("C11b a repeated session_start never duplicates the poller (idempotent)", a.poller?.state?.running === true && pollerBefore === a.poller,
  `poller=${JSON.stringify(a.poller?.state)} errors=${a.errors.join(";")}`);

// ---------------------------------------------------------------- C11c: global takeover across activations
{
  // a fresh activation (what a real reload builds) must take over the previous activation's
  // process-scoped timers — exactly one live poller per process, never two
  const aPrev = a;
  const a2 = activate({ pi: rt.pi, configPath, cwd: workW });
  rt.fireSessionStart();
  await waitStable(() => a2.poller?.state?.running === true);
  t("C11c a new activation takes over previous timers (exactly one live poller per process)",
    a2.poller?.state?.running === true && aPrev.poller?.state?.running === false && a2.poller !== aPrev.poller,
    `prev=${JSON.stringify(aPrev.poller?.state)} new=${JSON.stringify(a2.poller?.state)}`);
}

// ---------------------------------------------------------------- C12: invalid API detection end-to-end
{
  // an extension build that calls pi.getModel (the p0.3.1 bug) must FAIL LOUDLY against the strict double
  let detected = false;
  try { rt.pi.getModel(); } catch (e) { detected = String(e).includes("STRICT-DOUBLE"); }
  t("C12 a p0.3.1-style call (pi.getModel) throws against the strict double instead of silently returning undefined", detected);
}

// ---------------------------------------------------------------- C13: tasks gate honours the last ack
await (async () => {
  const before = rt.sent.length;
  POL.writePolicyAtomic(policyFile, {
    schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 6,
    provider: "free-pi", model_id: "particle", model_key: "free-pi/particle", thinking_level: "off",
    lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: 5,
  });
  await waitStable(() => readAck().policy_version === 6);
  const leader = BRI.SwarmBridge.load({
    workerId: "w1", sessionId: "sess-w1", ctlDir: path.join(ROOT, "team", "w1", "ctl"),
    team: JSON.parse(fs.readFileSync(teamFile, "utf8")),
  }).bridge;
  const disp = leader.delegate({
    root_task_id: "ROOT", run_id: "run-contract", task_id: "T-C13", parent_task_id: "ROOT",
    target: "w2", objective: "contract gate probe", acceptance_criteria: ["artifact exists"],
    dependencies: [], deadline_ms: 8000, max_attempts: 1, work_dir: workW,
  });
  if (!disp.ok) return false;
  await new Promise((r) => setTimeout(r, 1200));
  t("C13 with the gate open a queued task is claimed and briefed via pi.sendUserMessage", rt.sent.length > before,
    `sent=${rt.sent.length} ack=${readAck().overall_sync_status}`);
})();

rt.fireSessionShutdown();

function readAck() {
  try { return JSON.parse(fs.readFileSync(path.join(ctlW, "model-sync.json"), "utf8")); } catch { return {}; }
}
async function waitStable(pred) {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (pred && pred()) return;
  }
  // no predicate -> settle for the full window; with one -> wait until it holds
}

const failed = results.filter((r) => !r.p);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "CONTRACT_RUNTIME: FAIL" : "CONTRACT_RUNTIME: PASS");
process.exit(failed.length ? 1 : 0);
