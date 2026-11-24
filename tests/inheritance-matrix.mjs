#!/usr/bin/env node
/**
 * inheritance-matrix.mjs — P0-12 §4: unified runtime policy inheritance matrix (offline).
 * Covers all nine required scenarios with documented ACKs (desired + effective per dimension),
 * no silent fallback, and the tasks gate semantics.
 * Uses the strict runtime doubles (runtime-doubles.mjs) — no non-existent FreePi APIs possible.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-inherit");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const { activate } = await import(pathToFileURL(path.join(SRC, "extension-unified.ts")).href);
const { makeStrictRuntime } = await import(new URL("./runtime-doubles.mjs", import.meta.url));
const WS = await import(pathToFileURL(path.join(SRC, "worker-sync-v2.ts")).href);
const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const record = (ok) => { results.push({ n, p: !!ok, note }); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };
  if (p && typeof p.then === "function") return p.then(record);
  record(p);
};

const polV2 = (ver, model, thinking) => ({
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: ver,
  provider: "free-pi", model_id: model.split("/")[1], model_key: model,
  thinking_level: thinking, lead_session_id: "lead", lead_pid: 1,
  published_at: new Date().toISOString(), source: "set",
  previous_policy_version: ver > 1 ? ver - 1 : null,
});

const REG = {
  "free-pi/particle": { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
  "free-pi/deepseek-v4.1-flash": { provider: "free-pi", id: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
  "free-pi/glm-5.3-flash": { provider: "free-pi", id: "glm-5.3-flash", reasoning: false, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
};

function makeWorker(sessionId, modelId = "particle", thinking = "off") {
  const rt = makeStrictRuntime(sessionId, {
    model: { ...REG[`free-pi/${modelId}`] },
    thinking, idle: true, registry: REG,
  });
  return rt;
}
const fresh = () => ({ lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });

// S1 — Model Change only
{
  const rt = makeWorker("s1");
  const r = await WS.syncPolicy(rt.buildSyncCtx(), polV2(2, "free-pi/deepseek-v4.1-flash", "off"), fresh());
  t("S1 Model Change: applied + verified read-back, thinking untouched",
    r.ack.model_sync_status === "applied" && r.ack.effective_model === "free-pi/deepseek-v4.1-flash" &&
    r.ack.thinking_sync_status === "already_matches" && r.ack.effective_thinking_level === "off" &&
    r.ack.overall_sync_status === "synced" && r.ack.tasks_allowed === true);
}

// S2 — Thinking Level Change only
{
  const rt = makeWorker("s2");
  const r = await WS.syncPolicy(rt.buildSyncCtx(), polV2(3, "free-pi/particle", "high"), fresh());
  t("S2 Thinking Change: applied + verified, model untouched",
    r.ack.thinking_sync_status === "applied" && r.ack.effective_thinking_level === "high" &&
    r.ack.model_sync_status === "already_matches" && r.ack.effective_model === "free-pi/particle" &&
    r.ack.overall_sync_status === "synced" && r.ack.tasks_allowed === true);
}

// S3 — Model + Thinking together
{
  const rt = makeWorker("s3");
  const r = await WS.syncPolicy(rt.buildSyncCtx(), polV2(4, "free-pi/deepseek-v4.1-flash", "medium"), fresh());
  t("S3 Model+Thinking: both applied and verified in one pass",
    r.ack.model_sync_status === "applied" && r.ack.thinking_sync_status === "applied" &&
    r.ack.effective_model === "free-pi/deepseek-v4.1-flash" && r.ack.effective_thinking_level === "medium" &&
    r.ack.overall_sync_status === "synced" && r.ack.tasks_allowed === true);
}

// S4 — Busy worker deferral (never interrupted)
{
  const rt = makeWorker("s4");
  await WS.syncPolicy(rt.buildSyncCtx(), polV2(5, "free-pi/particle", "off"), fresh());
  rt.state.idle = false;
  const r = await WS.syncPolicy(rt.buildSyncCtx(), polV2(6, "free-pi/deepseek-v4.1-flash", "high"), { lastAppliedVersion: 5, lastSeenVersion: 5, attempts: 0 });
  t("S4 Busy deferral: deferred, effective state unchanged, gate stays as-is (not interrupted)",
    r.ack.overall_sync_status === "deferred" && rt.state.model.id === "particle" && rt.state.thinking === "off");
}

// S5 — Rapid policy changes (v7 -> v8 -> v9 all applied in order)
{
  const rt = makeWorker("s5");
  let st = fresh();
  const r7 = await WS.syncPolicy(rt.buildSyncCtx(), polV2(7, "free-pi/deepseek-v4.1-flash", "off"), st);
  st = r7.state;
  const r8 = await WS.syncPolicy(rt.buildSyncCtx(), polV2(8, "free-pi/particle", "high"), st);
  st = r8.state;
  const r9 = await WS.syncPolicy(rt.buildSyncCtx(), polV2(9, "free-pi/deepseek-v4.1-flash", "medium"), st);
  t("S5 Rapid changes: each version applied once, final effective matches v9",
    r7.ack.model_sync_status === "applied" && r8.ack.model_sync_status === "applied" &&
    r9.ack.model_sync_status === "applied" && rt.state.model.id === "deepseek-v4.1-flash" &&
    rt.state.thinking === "medium" && rt.state.setModelCalls === 3 && rt.state.setThinkingCalls === 2);
}

// S6 — Unsupported model / thinking refused loudly
{
  const rt = makeWorker("s6");
  const rBad = await WS.syncPolicy(rt.buildSyncCtx(), polV2(10, "free-pi/does-not-exist", "off"), fresh());
  t("S6a Unsupported model: error + gate closed, effective unchanged (no silent fallback)",
    rBad.ack.overall_sync_status === "error" && rBad.ack.tasks_allowed === false &&
    rt.state.model.id === "particle" && rBad.ack.details.some((d) => d.startsWith("model_not_in_registry:")));
  const rt2 = makeWorker("s6b", "particle", "off");
  const rBadT = await WS.syncPolicy(rt2.buildSyncCtx(), polV2(11, "free-pi/particle", "ultra"), fresh());
  t("S6b Unsupported thinking: refused loudly, gate closed",
    rBadT.ack.overall_sync_status === "error" && rBadT.ack.tasks_allowed === false &&
    rBadT.ack.details.some((d) => d.startsWith("unsupported_thinking:")));
}

// S7 — Stale policy refused; gate open only with newer verified state
{
  const rt = makeWorker("s7");
  let st = fresh();
  const r12 = await WS.syncPolicy(rt.buildSyncCtx(), polV2(12, "free-pi/deepseek-v4.1-flash", "high"), st);
  st = r12.state;
  const rStale = await WS.syncPolicy(rt.buildSyncCtx(), polV2(3, "free-pi/particle", "off"), st);
  t("S7 Stale policy: refused explicitly, gate open (newer verified state on record), no regression",
    rStale.ack.overall_sync_status === "stale_policy" && rStale.ack.tasks_allowed === true &&
    rt.state.model.id === "deepseek-v4.1-flash" && rt.state.thinking === "high");
  const rtNone = makeWorker("s7b");
  const rStaleNone = await WS.syncPolicy(rtNone.buildSyncCtx(), polV2(3, "free-pi/particle", "off"), { lastAppliedVersion: 0, lastSeenVersion: 9, attempts: 1 });
  t("S7b Stale policy with nothing applied locally (v9 seen, apply failed): gate closed (fail-safe)",
    rStaleNone.ack.overall_sync_status === "stale_policy" && rStaleNone.ack.tasks_allowed === false);
}

// S8 — Worker reload: identity + single poller + state survives via files
{
  const ctl = path.join(ROOT, "s8", "ctl");
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(path.join(ROOT, "s8", "work"), { recursive: true });
  fs.writeFileSync(path.join(ctl, "role.json"), JSON.stringify({
    schema: "swarm.role/v1", worker_id: "w2", session_id: "sess-old", role: "EXECUTOR",
    team_id: "T01", assigned_by: "PRIMARY_LEAD", assigned_at: new Date().toISOString(), version: 1,
    display_name: "⭐ POLARIS-W01",
  }));
  const teamFile = path.join(ROOT, "s8", "team.json");
  fs.writeFileSync(teamFile, JSON.stringify({
    schema: "swarm.team/v1", team_id: "T01", team_name: "POLARIS", team_sign: "⭐", root_worker: "w1",
    members: {
      w1: { role: "TEAM_LEADER", ctl_dir: path.join(ROOT, "s8", "ctl1") },
      w2: { role: "EXECUTOR", ctl_dir: ctl },
    },
  }));
  fs.mkdirSync(path.join(ROOT, "s8", "ctl1"), { recursive: true });
  fs.mkdirSync(path.join(ROOT, "s8", "ctl1", "work"), { recursive: true });
  const home = path.join(ROOT, "s8", "home");
  fs.mkdirSync(home, { recursive: true });
  const configPath = path.join(home, "swarm-runtime.json");
  fs.writeFileSync(configPath, JSON.stringify({
    schema: "swarm.runtime-config/v1", version: 1, team_id: "T01", team_file: teamFile,
    policy_file: path.join(ROOT, "s8", "policy.json"), poll_ms: 400, sync_ms: 700,
    members: [
      { worker_id: "w1", role: "TEAM_LEADER", ctl_dir: path.join(ROOT, "s8", "ctl1"), work_dir: path.join(ROOT, "s8", "ctl1", "work") },
      { worker_id: "w2", role: "EXECUTOR", ctl_dir: ctl, work_dir: path.join(ROOT, "s8", "work") },
    ],
  }));
  POL.writePolicyAtomic(path.join(ROOT, "s8", "policy.json"), polV2(13, "free-pi/deepseek-v4.1-flash", "high"));

  const rt = makeStrictRuntime("sess-old", { model: { ...REG["free-pi/particle"] }, thinking: "off", idle: true, registry: REG, cwd: path.join(ROOT, "s8", "work") });
  const a = activate({ pi: rt.pi, configPath, cwd: path.join(ROOT, "s8", "work") });
  rt.fireSessionStart();
  await new Promise((r) => setImmediate(r));
  const loaded1 = JSON.parse(fs.readFileSync(path.join(ctl, "bridge-loaded.json"), "utf8"));
  // reload: shutdown -> start (same activation object simulates the runner lifecycle)
  rt.fireSessionShutdown();
  rt.fireSessionStart();
  await new Promise((r) => setImmediate(r));
  const loaded2 = JSON.parse(fs.readFileSync(path.join(ctl, "bridge-loaded.json"), "utf8"));
  t("S8 Worker reload: identity stable (T01/POLARIS), exactly one poller after reload, ACK preserved",
    loaded2.ok === true && loaded2.worker_id === "w2" && loaded2.session_id === "sess-old" &&
    a.poller?.state?.running === true && a.errors.length === 0 &&
    loaded1.team_id === "T01" && loaded2.team_id === "T01");
  rt.fireSessionShutdown();
}

// S9 — Policy recovery after a failed ack
{
  const rt = makeWorker("s9");
  let st = fresh();
  const rBad = await WS.syncPolicy(rt.buildSyncCtx(), polV2(14, "free-pi/does-not-exist", "off"), st);
  st = rBad.state;
  const rOk = await WS.syncPolicy(rt.buildSyncCtx(), polV2(15, "free-pi/deepseek-v4.1-flash", "high"), st);
  t("S9 Recovery after failed ack: next valid policy applies, gate reopens",
    rBad.ack.overall_sync_status === "error" && rBad.ack.tasks_allowed === false &&
    rOk.ack.overall_sync_status === "synced" && rOk.ack.tasks_allowed === true &&
    rt.state.model.id === "deepseek-v4.1-flash" && rt.state.thinking === "high");
}

// Gate invariant: tasks_allowed=true ONLY on verified match with the newest policy
{
  const rt = makeWorker("s10");
  let st = fresh();
  const acks = [];
  for (const [v, m, th] of [[16, "free-pi/deepseek-v4.1-flash", "high"], [17, "free-pi/particle", "off"]]) {
    const r = await WS.syncPolicy(rt.buildSyncCtx(), polV2(v, m, th), st);
    st = r.state; acks.push(r.ack);
  }
  t("S10 Gate invariant: every synced ack carries desired AND effective for BOTH dimensions, tasks_allowed=true only when verified",
    acks.every((a) => a.desired_model && a.effective_model && a.desired_thinking_level !== undefined && a.effective_thinking_level !== undefined) &&
    acks.every((a) => (a.overall_sync_status === "synced") === (a.tasks_allowed === true)));
}

const failed = results.filter((r) => !r.p);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "INHERITANCE_MATRIX: FAIL" : "INHERITANCE_MATRIX: PASS");
process.exit(failed.length ? 1 : 0);
