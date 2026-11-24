#!/usr/bin/env node
/**
 * sync-unified.mjs — unified model+thinking policy: schema/migration, lead observer, worker sync.
 * Pure offline; the worker side uses a fake runtime context with controllable capabilities.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-run4");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);
const { LeadObserverV2 } = await import(pathToFileURL(path.join(SRC, "lead-observer-v2.ts")).href);
const { syncPolicy } = await import(pathToFileURL(path.join(SRC, "worker-sync-v2.ts")).href);

const results = [];
const t = (n, p, note = "") => { results.push({ n, p: !!p, note }); console.log(`${p ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.UTC(2026, 10, 23, 10, 0, 0);
const policyFile = path.join(ROOT, "model-policy.json");

// ---------------------------------------------------------------- policy schema v2
console.log("\n--- policy v2 schema & migration");
const v2seed = {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 7,
  provider: "free-pi", model_id: "deepseek-v4.1-flash", model_key: "free-pi/deepseek-v4.1-flash",
  thinking_level: "off", lead_session_id: "lead-sess", lead_pid: 4242,
  published_at: iso(T0), source: "set", previous_policy_version: 6,
};
const v2 = { ...v2seed, thinking_level: "high" };
t("S1 valid v2 policy passes validation", POL.validatePolicyV2(v2).ok);
t("S2 model_key mismatch is rejected", !POL.validatePolicyV2({ ...v2, model_key: "free-pi/other" }).ok);
t("S3 unknown thinking level is rejected", !POL.validatePolicyV2({ ...v2, thinking_level: "extreme" }).ok);
t("S4 non-monotonic previous_policy_version is rejected", !POL.validatePolicyV2({ ...v2, previous_policy_version: 9 }).ok);
const v1doc = {
  schema: POL.POLICY_SCHEMA_V1, policy_version: 6, provider: "free-pi", model_id: "particle",
  model_key: "free-pi/particle", updated_at: iso(T0 - 1000), lead_session_id: "lead-sess", lead_pid: 4242,
  thinking: { inherited: false }, selector: { by: "lead-model-observer/p0.1.0", source: "set" },
};
const migrated = POL.migrateV1toV2(v1doc, "high");
t("S5 v1 migrates to v2 keeping the version number", migrated.schema_version === 2 && migrated.policy_version === 6 && migrated.thinking_level === "high");
t("S6 migrated doc validates as v2", POL.validatePolicyV2(migrated).ok);
t("S7 v1 documents still read (p0.2.0 compatibility)", POL.readAnyPolicy.__nothing !== true && (() => {
  fs.writeFileSync(policyFile, JSON.stringify(v1doc));
  const r = POL.readAnyPolicy(policyFile);
  return r.ok && r.version === 6 && r.policy.schema === POL.POLICY_SCHEMA_V1;
})());
t("S8 v2 written atomically and read back", (() => {
  POL.writePolicyAtomic(policyFile, v2seed);
  const r = POL.readAnyPolicy(policyFile);
  return r.ok && r.version === 7 && r.policy.thinking_level === "off";
})());
t("S9 fingerprint dedupes identical states",
  POL.stateFingerprint({ model_key: "a/b", thinking_level: "high" }) === POL.stateFingerprint({ model_key: "a/b", thinking_level: "high" }) &&
  POL.stateFingerprint({ model_key: "a/b", thinking_level: "high" }) !== POL.stateFingerprint({ model_key: "a/b", thinking_level: "off" }));
t("S10 monotonic guard: same version is not newer", !POL.isNewerThan(7, 7) && POL.isNewerThan(7, 8));

// ---------------------------------------------------------------- lead observer v2
console.log("\n--- lead observer v2 (coalescing, dedupe, owner guard)");
let immediate = (fn) => fn(); // coalescing runs inline in tests
let clock = T0;
const snap = { provider: "free-pi", modelId: "deepseek-v4.1-flash", thinkingLevel: "high" };
const obs = new LeadObserverV2({
  policyFile, leadSessionId: "lead-sess", leadPid: 4242,
  snapshot: () => snap, now: () => clock, schedule: (fn) => immediate(fn),
  pidAlive: () => true, log: () => {},
});
const p1 = obs.publish();
t("O1 first publish writes v8 with model+thinking", p1.published && p1.policy.policy_version === 8 && p1.policy.thinking_level === "high");
t("O2 republishing the same state is suppressed", obs.publish().reason === "state_unchanged");
snap.thinkingLevel = "off";
const p3 = obs.publish();
t("O3 a thinking-only change publishes one new version with previous lineage",
  p3.published && p3.policy.policy_version === 9 && p3.policy.previous_policy_version === 8 && p3.policy.previous_thinking_level === "high" && p3.policy.model_key === "free-pi/deepseek-v4.1-flash");
snap.modelId = "particle";
const p4 = obs.publish();
t("O4 a model-only change carries both final values (no intermediate publish)",
  p4.published && p4.policy.policy_version === 10 && p4.policy.model_key === "free-pi/particle" && p4.policy.thinking_level === "off");
t("O5 onRuntimeChange coalesces bursts into one publish", (() => {
  const queue = [];
  const o2 = new LeadObserverV2({
    policyFile, leadSessionId: "lead-sess", leadPid: 4242, snapshot: () => ({ ...snap, thinkingLevel: "low" }),
    now: () => clock, schedule: (fn) => queue.push(fn), pidAlive: () => true, log: () => {},
  });
  o2.onRuntimeChange(); o2.onRuntimeChange(); o2.onRuntimeChange();
  const scheduled = queue.length;
  queue.forEach((fn) => fn());
  const file = JSON.parse(fs.readFileSync(policyFile, "utf8"));
  return scheduled === 1 && file.policy_version === 11 && file.thinking_level === "low";
})());
t("O6 a live foreign lead cannot be hijacked", (() => {
  const foreign = new LeadObserverV2({
    policyFile, leadSessionId: "other-lead", leadPid: 9999, snapshot: () => snap,
    now: () => clock, schedule: immediate, pidAlive: () => true, log: () => {},
  });
  return foreign.publish().reason === "policy_owner_mismatch:4242";
})());
t("O7 a dead foreign lead is taken over with a fresh version", (() => {
  const dead = new LeadObserverV2({
    policyFile, leadSessionId: "new-lead", leadPid: 9999, snapshot: () => snap,
    now: () => clock, schedule: immediate, pidAlive: () => false, log: () => {},
  });
  const r = dead.publish();
  return r.published && r.policy.lead_pid === 9999 && r.policy.policy_version === 12;
})());
t("O8 no snapshot (nothing selected) publishes nothing", (() => {
  const o3 = new LeadObserverV2({
    policyFile: path.join(ROOT, "empty.json"), leadSessionId: "l", leadPid: 1,
    snapshot: () => undefined, now: () => clock, schedule: immediate, log: () => {},
  });
  return o3.publish().reason === "no_snapshot";
})());

// ---------------------------------------------------------------- worker sync v2
console.log("\n--- worker sync v2 (apply, verify, defer, refuse)");
function makeCtx(over = {}) {
  const state = {
    model: { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    thinking: "off",
    idle: true,
    registry: {
      "free-pi/particle": { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
      "free-pi/deepseek-v4.1-flash": { provider: "free-pi", id: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
      "free-pi/glm-5.3-flash": { provider: "free-pi", id: "glm-5.3-flash", reasoning: false, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    },
    setModelCalls: 0, setThinkingCalls: 0,
    ...over,
  };
  return {
    state,
    ctx: {
      workerId: "w2", sessionId: "sess-w2",
      getModel: () => state.model,
      setModel: async (m) => { state.setModelCalls++; state.model = { ...state.registry[`${m.provider}/${m.id}`] }; return true; },
      getThinkingLevel: () => state.thinking,
      setThinkingLevel: (l) => { state.setThinkingCalls++; state.thinking = l; },
      isIdle: () => state.idle,
      findModel: (k) => state.registry[k],
      supportedThinkingLevels: (m) => (m.reasoning ? ["off", "low", "medium", "high"] : ["off"]),
      ...over.ctx,
    },
  };
}
const polV2 = (ver, model, thinking) => ({
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: ver,
  provider: "free-pi", model_id: model.split("/")[1], model_key: model,
  thinking_level: thinking, lead_session_id: "lead", lead_pid: 1,
  published_at: iso(clock), source: "set", previous_policy_version: ver - 1,
});

const a = makeCtx();
let st = { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 };
let r1 = await syncPolicy(a.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), st);
t("W1 fresh apply switches model and thinking with verified read-back",
  r1.ack.model_sync_status === "applied" && r1.ack.thinking_sync_status === "applied" && r1.ack.overall_sync_status === "synced" && r1.ack.tasks_allowed === true);
t("W2 ACK carries desired AND effective for both dimensions",
  r1.ack.desired_model === "free-pi/deepseek-v4.1-flash" && r1.ack.effective_model === "free-pi/deepseek-v4.1-flash" &&
  r1.ack.desired_thinking_level === "high" && r1.ack.effective_thinking_level === "high");
t("W3 effective values are re-read, not assumed from the setter", a.state.setModelCalls === 1 && a.state.setThinkingCalls === 1);
st = r1.state;
const r2 = await syncPolicy(a.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), st);
t("W4 the same policy version is not re-applied when effective state VERIFIABLY matches (no extra setters)",
  r2.changed === false && r2.ack.model_sync_status === "already_matches" && r2.ack.overall_sync_status === "synced" &&
  r2.ack.details.some((d) => d.startsWith("verified:")) && a.state.setModelCalls === 1 && a.state.setThinkingCalls === 1);

// drift: the effective runtime moved away from an already-applied policy -> reconcile (re-apply)
const aDrift = makeCtx();
let stD = { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 };
stD = (await syncPolicy(aDrift.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), stD)).state;
aDrift.state.model = { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"}; // operator drifts the model
const rDrift = await syncPolicy(aDrift.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), stD);
t("W4b drifted effective state on an applied version is RE-APPLIED (reconcile, never silent synced)",
  rDrift.changed === true && rDrift.ack.model_sync_status === "applied" && rDrift.ack.overall_sync_status === "synced" &&
  rDrift.ack.details.some((d) => d.startsWith("drift_detected:")) && aDrift.state.setModelCalls === 2);

// a policy OLDER than the newest ever seen is refused outright with the gate closed
const aOld = makeCtx();
const rOld = await syncPolicy(aOld.ctx, polV2(5, "free-pi/deepseek-v4.1-flash", "high"), { lastAppliedVersion: 3, lastSeenVersion: 9, attempts: 0 });
t("W4c a policy older than the newest seen is refused; with no newer verified state the gate closes",
  rOld.ack.overall_sync_status === "stale_policy" && rOld.ack.tasks_allowed === false &&
  rOld.ack.details.some((d) => d.startsWith("refused:policy_version")));

// a stale policy is refused, but a worker that already applied a NEWER policy keeps working:
// refusing an old version means "do not regress", not "state untrusted"
const aStaleOk = makeCtx();
const rStaleOk = await syncPolicy(aStaleOk.ctx, polV2(3, "free-pi/deepseek-v4.1-flash", "high"), { lastAppliedVersion: 5, lastSeenVersion: 5, attempts: 0 });
t("W4d a refused stale policy keeps the gate open when a newer policy was verified-applied",
  rStaleOk.ack.overall_sync_status === "stale_policy" && rStaleOk.ack.tasks_allowed === true &&
  rStaleOk.ack.details.some((d) => d.includes("tasks remain allowed")));
const r3 = await syncPolicy(a.ctx, polV2(12, "free-pi/deepseek-v4.1-flash", "high"), st);
t("W5 a newer version with identical state short-circuits to already_matches",
  r3.ack.model_sync_status === "already_matches" && r3.ack.thinking_sync_status === "already_matches" && r3.ack.overall_sync_status === "synced");

const b = makeCtx();
const rb = await syncPolicy(b.ctx, polV2(11, "free-pi/glm-5.3-flash", "high"), { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });
t("W6 unsupported thinking level is refused loudly (no silent clamp)",
  rb.ack.thinking_sync_status === "unsupported" && rb.ack.overall_sync_status === "error" && rb.ack.tasks_allowed === false &&
  rb.ack.details.some((d) => d.startsWith("unsupported_thinking:")));
t("W7 the model DID switch even though thinking was refused (partial state is reported)",
  rb.ack.model_sync_status === "applied" && rb.ack.effective_model === "free-pi/glm-5.3-flash");

const c = makeCtx();
c.state.idle = false;
const rc = await syncPolicy(c.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });
t("W8 a busy worker defers without touching anything",
  rc.ack.model_sync_status === "deferred_busy" && rc.ack.overall_sync_status === "deferred" && rc.ack.tasks_allowed === false && c.state.setModelCalls === 0);

const d = makeCtx({ ctx: { findModel: () => undefined } });
const rd = await syncPolicy(d.ctx, polV2(11, "free-pi/ghost", "high"), { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });
t("W9 an unknown model is refused before any setter call",
  rd.ack.model_sync_status === "unsupported" && rd.ack.overall_sync_status === "error" && rd.ack.tasks_allowed === false && d.state.setModelCalls === 0);

const e = makeCtx({ ctx: { getThinkingLevel: () => "low", setThinkingLevel: () => {} } });
const re = await syncPolicy(e.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });
t("W10 a setter that lies is caught by read-back (mismatch, blocked)",
  re.ack.thinking_sync_status === "mismatch" && re.ack.overall_sync_status === "error" && re.ack.tasks_allowed === false);

const f = makeCtx({ ctx: { setModel: async () => true } }); // setModel ok but model unchanged (lie)
const rf = await syncPolicy(f.ctx, polV2(11, "free-pi/deepseek-v4.1-flash", "high"), { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });
t("W11 a model setter that lies is caught by read-back (failed, blocked)",
  rf.ack.model_sync_status === "failed" && rf.ack.overall_sync_status === "error" && rf.ack.tasks_allowed === false);

// model change during busy: deferral keeps the newest policy and ignores older ones
const g = makeCtx();
let sg = { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 };
g.state.idle = false;
const rg1 = await syncPolicy(g.ctx, polV2(20, "free-pi/deepseek-v4.1-flash", "high"), sg);
g.state.idle = true;
const rg2 = await syncPolicy(g.ctx, polV2(19, "free-pi/particle", "off"), rg1.state); // stale arrives late
t("W12 a busy deferral keeps the newest policy and an older late arrival is ignored",
  rg2.changed === false && rg2.ack.model_sync_status === "stale_policy" && rg2.ack.policy_version === 19);
const rg3 = await syncPolicy(g.ctx, polV2(20, "free-pi/deepseek-v4.1-flash", "high"), rg2.state);
t("W13 after settling, the newest policy applies in one pass",
  rg3.ack.overall_sync_status === "synced" && rg3.ack.effective_model === "free-pi/deepseek-v4.1-flash" && rg3.ack.effective_thinking_level === "high");

// rapid consecutive policy changes: only the final state matters, versions stay monotonic
const h = makeCtx();
let sh = { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 };
const seq = [polV2(30, "free-pi/particle", "off"), polV2(31, "free-pi/deepseek-v4.1-flash", "low"), polV2(32, "free-pi/deepseek-v4.1-flash", "high")];
let last;
for (const p of seq) last = await syncPolicy(h.ctx, p, last ? last.state : sh);
t("W14 rapid consecutive changes converge on the final state",
  last.ack.overall_sync_status === "synced" && last.ack.effective_model === "free-pi/deepseek-v4.1-flash" && last.ack.effective_thinking_level === "high" && last.ack.policy_version === 32);
t("W15 attempts counted once per applied sync", last.ack.attempts === 3);

// non-reasoning model with desired off is trivially synced
const i = makeCtx();
const ri = await syncPolicy(i.ctx, polV2(40, "free-pi/glm-5.3-flash", "off"), { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 });
t("W16 desired 'off' on a non-reasoning model syncs cleanly",
  ri.ack.overall_sync_status === "synced" && ri.ack.effective_thinking_level === "off" && ri.ack.tasks_allowed === true);

const failed = results.filter((r) => !r.p).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
console.log(failed ? "SYNC_UNIFIED: FAIL" : "SYNC_UNIFIED: PASS");
fs.writeFileSync(path.join(HERE, "..", "sync-unified-results.json"), JSON.stringify({ total: results.length, failed, results }, null, 2));
process.exit(failed ? 1 : 0);
