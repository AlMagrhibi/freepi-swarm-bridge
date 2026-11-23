#!/usr/bin/env node
/**
 * provider-readiness.mjs — MODEL_SYNCED vs PROVIDER_READY vs TASKS_ALLOWED.
 *
 * Root cause this locks down (P012, W1): a programmatic setModel can leave the
 * session holding a registry model object with no baseUrl. desired===effective
 * then looks "synced" while FreePi refuses every request locally with
 * "configured to send requests to undefined". Sync must therefore judge provider
 * readiness separately and must never open the task gate on an unverified client.
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const WS = await import(pathToFileURL(path.join(SRC, "worker-sync-v2.ts")).href);

const BASE = "https://api.freepi.ai/v1";
const results = [];
const t = (n, p, note = "") => {
  results.push({ n, p: !!p, note });
  console.log(`${p ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const pol = (ver, modelKey, thinking = "off") => {
  const cut = modelKey.indexOf("/");
  return {
    schema: "swarm.model-policy.v2",
    schema_version: 2,
    policy_version: ver,
    provider: modelKey.slice(0, cut),
    model_id: modelKey.slice(cut + 1),
    model_key: modelKey,
    thinking_level: thinking,
    lead_session_id: "lead",
    lead_pid: 1,
    published_at: new Date(0).toISOString(),
    source: "set",
  };
};

function mk({ model, registry, thinking = "off", idle = true, auth = true, withBaseUrl = true }) {
  const reg = {};
  for (const [k, v] of Object.entries(registry)) reg[k] = withBaseUrl ? { ...v, baseUrl: v.baseUrl ?? BASE } : { ...v };
  const state = { model: model ? { ...model, ...(withBaseUrl ? { baseUrl: BASE } : {}) } : undefined, thinking, idle, registry: reg };
  const ctx = {
    workerId: "w2",
    sessionId: "s1",
    getModel: () => (state.model ? { ...state.model } : undefined),
    setModel: async (m) => {
      const found = state.registry[`${m.provider}/${m.id}`];
      if (!found) return false;
      state.model = { ...found };
      return true;
    },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (l) => { state.thinking = l; },
    isIdle: () => state.idle,
    findModel: (k) => state.registry[k],
    supportedThinkingLevels: (m) => (m.reasoning ? ["off", "low", "medium", "high"] : ["off"]),
    hasConfiguredAuth: () => auth,
  };
  return { state, ctx };
}

const Z = { schema_version: 0, attempts: 0, lastAppliedVersion: 0, lastSeenVersion: 0 };
const mkState = (o = {}) => ({ ...Z, ...o });
const models = {
  a: { provider: "free-pi", id: "particle", reasoning: true },
  b: { provider: "free-pi", id: "deepseek-v4.1-flash", reasoning: true },
  c: { provider: "free-pi", id: "glm-5.3-flash", reasoning: false },
  x: { provider: "nvidia", id: "deepseek-ai/deepseek-v4.1-flash", reasoning: true },
};

// 1) switch within one provider
{
  const { ctx, state } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b } });
  const r = await WS.syncPolicy(ctx, pol(10, "free-pi/deepseek-v4.1-flash"), mkState());
  t("R1 switch within provider → synced + tasks allowed", r.ack.overall_sync_status === "synced" && r.ack.tasks_allowed === true && state.model.id === "deepseek-v4.1-flash");
}

// 2) switch across providers
{
  const { ctx } = mk({ model: models.b, registry: { "free-pi/deepseek-v4.1-flash": models.b, "nvidia/deepseek-ai/deepseek-v4.1-flash": models.x } });
  const r = await WS.syncPolicy(ctx, pol(11, "nvidia/deepseek-ai/deepseek-v4.1-flash"), mkState());
  t("R2 switch across providers applies (non-free-pi readiness=unknown, gate open)", r.ack.effective_model === "nvidia/deepseek-ai/deepseek-v4.1-flash" && r.ack.tasks_allowed === true);
}

// 3) model + thinking change together
{
  const { ctx } = mk({ model: models.c, thinking: "off", registry: { "free-pi/glm-5.3-flash": models.c, "free-pi/deepseek-v4.1-flash": models.b } });
  const r = await WS.syncPolicy(ctx, pol(12, "free-pi/deepseek-v4.1-flash", "high"), mkState());
  t("R3 model+thinking change → both applied", r.ack.model_sync_status === "applied" && r.ack.thinking_sync_status === "applied" && r.ack.tasks_allowed === true);
}

// 4) setModel succeeds but provider client not initialized (THE PRODUCTION BUG)
{
  const { ctx, state } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b }, withBaseUrl: false });
  const r = await WS.syncPolicy(ctx, pol(13, "free-pi/deepseek-v4.1-flash"), mkState());
  t("R4 applied but baseUrl undefined → recovery_required, gate CLOSED",
    r.ack.model_sync_status === "applied" && r.ack.overall_sync_status === "recovery_required" && r.ack.tasks_allowed === false && r.ack.provider_readiness === "not_ready",
    "desired===effective yet no request can leave the process");
}

// 5) provider undefined entirely
{
  const { ctx } = mk({ model: models.a, registry: { "free-pi/particle": models.a } });
  const r = await WS.syncPolicy(ctx, pol(14, "free-pi/does-not-exist"), mkState());
  t("R5 unknown provider → unsupported/error, gate closed", r.ack.model_sync_status === "unsupported" && r.ack.tasks_allowed === false);
}

// 6) authentication unavailable (no model in registry after auth resolution)
{
  const { ctx } = mk({ model: undefined, registry: {}, auth: false });
  const r = await WS.syncPolicy(ctx, pol(15, "free-pi/deepseek-v4.1-flash"), mkState());
  t("R6 auth unavailable → closed gate, no silent success", r.ack.tasks_allowed === false && r.ack.overall_sync_status !== "synced");
}

// 7) reload / session replacement: same policy re-verified, no duplicate work
{
  const { ctx } = mk({ model: models.b, registry: { "free-pi/deepseek-v4.1-flash": models.b } });
  const st = mkState({ lastAppliedVersion: 16, lastSeenVersion: 16 });
  const r = await WS.syncPolicy(ctx, pol(16, "free-pi/deepseek-v4.1-flash"), st);
  t("R7 reload path (already applied, client healthy) → synced, no re-apply", r.ack.model_sync_status === "already_matches" && r.ack.tasks_allowed === true && r.changed === false);
}

// 8) busy worker → deferred, gate closed, version remembered
{
  const { ctx, state } = mk({ model: models.a, idle: false, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b } });
  const r = await WS.syncPolicy(ctx, pol(17, "free-pi/deepseek-v4.1-flash"), mkState({ lastAppliedVersion: 16, lastSeenVersion: 16 }));
  t("R8 busy worker → deferred_busy, gate closed, lastSeen remembered", r.ack.model_sync_status === "deferred_busy" && r.ack.tasks_allowed === false && r.state.lastSeenVersion === 17);
}

// 9) rapid policy changes: newest wins, stale refused
{
  const { ctx } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b, "free-pi/glm-5.3-flash": models.c } });
  const r1 = await WS.syncPolicy(ctx, pol(18, "free-pi/deepseek-v4.1-flash"), mkState({ lastAppliedVersion: 17, lastSeenVersion: 17 }));
  const r2 = await WS.syncPolicy(ctx, pol(19, "free-pi/glm-5.3-flash"), r1.state);
  const r3 = await WS.syncPolicy(ctx, pol(18, "free-pi/deepseek-v4.1-flash"), r2.state);
  t("R9 rapid changes → newest applied, older refused", r2.ack.effective_model === "free-pi/glm-5.3-flash" && r3.ack.overall_sync_status === "stale_policy" && r3.ack.tasks_allowed === true);
}

// 10) stale policy with nothing newer applied → fail-safe closed gate
{
  const { ctx } = mk({ model: models.a, registry: { "free-pi/particle": models.a } });
  const r = await WS.syncPolicy(ctx, pol(5, "free-pi/particle"), mkState({ lastAppliedVersion: 0, lastSeenVersion: 9 }));
  t("R10 stale with no verified state → gate CLOSED", r.ack.overall_sync_status === "stale_policy" && r.ack.tasks_allowed === false);
}

// 11) recovery after a failed model request: policy unchanged, readiness re-probed per tick
{
  const { ctx, state } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b } });
  const r = await WS.syncPolicy(ctx, pol(20, "free-pi/deepseek-v4.1-flash"), mkState());
  // simulate the reload fix: the session object now carries the provider origin
  state.model = { ...state.registry["free-pi/deepseek-v4.1-flash"], baseUrl: BASE };
  const r2 = await WS.syncPolicy(ctx, pol(20, "free-pi/deepseek-v4.1-flash"), r.state);
  t("R11 recovery after reload → recovery_required clears to synced", r.ack.tasks_allowed === true && r2.ack.overall_sync_status === "synced" && r2.ack.tasks_allowed === true);
}

// 12) no task may start while readiness is unproven (gate is the only开关)
{
  const { ctx } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b }, withBaseUrl: false });
  const a = await WS.syncPolicy(ctx, pol(21, "free-pi/deepseek-v4.1-flash"), mkState());
  const b = await WS.syncPolicy(ctx, pol(21, "free-pi/deepseek-v4.1-flash"), a.state);
  t("R12 unproven readiness stays closed across ticks", a.ack.tasks_allowed === false && b.ack.tasks_allowed === false && b.ack.overall_sync_status === "recovery_required");
}

// 13) direct probe semantics
{
  t("P1 probe: free-pi + baseUrl → ready", WS.assessProviderReadiness({ provider: "free-pi", id: "m", baseUrl: BASE }).status === "ready");
  t("P2 probe: free-pi without baseUrl → not_ready", WS.assessProviderReadiness({ provider: "free-pi", id: "m" }).status === "not_ready");
  t("P3 probe: other provider → unknown", WS.assessProviderReadiness({ provider: "nvidia", id: "m" }).status === "unknown");
  t("P4 probe: no model → unknown", WS.assessProviderReadiness(undefined).status === "unknown");
}

// ---------- FreePi guard parity: literal full-baseUrl equality after trimSlash ----------
// The installed prepare() refuses unless trimSlash(model.baseUrl) === trimSlash(freePi.baseUrl).
// No origin/URL normalization is applied there, so the probe must not normalize either.
const probe = (baseUrl) => WS.assessProviderReadiness({ provider: "free-pi", id: "m", baseUrl });
{
  t("Q1 correct trusted baseUrl → ready", probe(BASE).status === "ready");
  t("Q2 missing baseUrl → not_ready", probe(undefined).status === "not_ready");
  t("Q3 wrong origin → not_ready", probe("https://evil.example/v1").status === "not_ready");
  t("Q4 same origin / wrong path → not_ready", probe("https://api.freepi.ai/v2").status === "not_ready",
    "origin match is NOT enough — guard compares the full URL");
  t("Q5 same origin / extra path → not_ready", probe("https://api.freepi.ai/v1/extra").status === "not_ready");
  t("Q6 wrong protocol → not_ready", probe("http://api.freepi.ai/v1").status === "not_ready");
  t("Q7 wrong port → not_ready", probe("https://api.freepi.ai:8443/v1").status === "not_ready");
  t("Q8 trailing slashes → ready (trimSlash)", probe("https://api.freepi.ai/v1///").status === "ready");
  t("Q9 malformed URL (no scheme) → not_ready", probe("api.freepi.ai/v1").status === "not_ready");
  t("Q10 case-different host → not_ready (comparison is literal)", probe("https://API.FREEPI.AI/v1").status === "not_ready");
  t("Q11 bare host without /v1 → not_ready", probe("https://api.freepi.ai").status === "not_ready");
  t("Q12 FREEPI_BASE_URL override is honoured", WS.assessProviderReadiness(
    { provider: "free-pi", id: "m", baseUrl: "https://staging.example/v1" },
    WS.freePiExpectedBaseUrl({ FREEPI_BASE_URL: "https://staging.example" }),
  ).status === "ready");
}

// 16) a stale-looking already_matches entry must not launder a bad configuration
{
  const { ctx, state } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b }, withBaseUrl: false });
  state.model = { ...models.b, baseUrl: "https://api.freepi.ai/v2" };
  state.registry["free-pi/deepseek-v4.1-flash"].baseUrl = "https://api.freepi.ai/v2";
  const r = await WS.syncPolicy(ctx, pol(23, "free-pi/deepseek-v4.1-flash"), mkState({ lastAppliedVersion: 23, lastSeenVersion: 23 }));
  t("R13 already_matches + bad path → recovery_required, gate closed",
    r.ack.model_sync_status === "already_matches" && r.ack.overall_sync_status === "recovery_required" && r.ack.tasks_allowed === false);
}

// 17) recovery after the configuration is corrected
{
  const { ctx, state } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b }, withBaseUrl: false });
  state.model = { ...models.b, baseUrl: "https://api.freepi.ai/v2" };
  state.registry["free-pi/deepseek-v4.1-flash"].baseUrl = "https://api.freepi.ai/v2";
  const bad = await WS.syncPolicy(ctx, pol(24, "free-pi/deepseek-v4.1-flash"), mkState());
  state.model = { ...models.b, baseUrl: BASE };
  state.registry["free-pi/deepseek-v4.1-flash"].baseUrl = BASE;
  const good = await WS.syncPolicy(ctx, pol(24, "free-pi/deepseek-v4.1-flash"), bad.state);
  t("R14 recovery_required clears once configuration is corrected",
    bad.ack.tasks_allowed === false && good.ack.overall_sync_status === "synced" && good.ack.tasks_allowed === true);
}

// 18) readiness failure propagates to the task gate on every path
{
  const { ctx } = mk({ model: models.a, registry: { "free-pi/particle": models.a, "free-pi/deepseek-v4.1-flash": models.b }, withBaseUrl: false });
  ctx.getModel = () => ({ provider: "free-pi", id: "deepseek-v4.1-flash", baseUrl: "https://api.freepi.ai/v1/extra" });
  const a = await WS.syncPolicy(ctx, pol(25, "free-pi/deepseek-v4.1-flash"), mkState());
  t("R15 readiness failure ⇒ tasks_allowed=false", a.ack.tasks_allowed === false && a.ack.provider_readiness === "not_ready");
}

const failed = results.filter((r) => !r.p);
console.log(`\nPROVIDER_READINESS: ${failed.length ? "FAIL" : "PASS"} (${results.length - failed.length}/${results.length})`);
process.exit(failed.length ? 1 : 0);
