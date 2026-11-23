#!/usr/bin/env node
/**
 * provider-prepare-parity.mjs — does our readiness probe see what free-pi's guard sees?
 *
 * free-pi's guard wraps pi's own runtime.prepareRequest and then compares
 *   trimSlash(prepared.model.baseUrl) === trimSlash(freePi.baseUrl)
 * pi's prepareRequest replaces the model's baseUrl with resolution.auth.baseUrl *when present*:
 *   const requestModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;
 * So the guard's subject is (auth.baseUrl ?? model.baseUrl) — while an extension can only read model.baseUrl.
 * This harness reproduces pi's substitution in isolation and checks that for free-pi (JWT-only session auth,
 * no baseUrl in resolution) the two references provably coincide.
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WS = await import(pathToFileURL(path.join(HERE, "..", "src", "worker-sync-v2.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  results.push({ n, p: !!p, note });
  console.log(`${p ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const trimSlash = (u) => (u ?? "").replace(/\/+$/, "");
const FREE_PI_BASE = WS.freePiExpectedBaseUrl({});

/** pi's prepareRequest, reduced to the one line that matters. */
const simulatePrepare = (model, resolution) =>
  resolution?.auth?.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;

/** free-pi's installed guard. */
const guardRefuses = (model, prepared, ours = true) => ours && trimSlash(prepared.baseUrl) !== trimSlash(FREE_PI_BASE);

const freePiModel = (baseUrl) => ({ provider: "free-pi", id: "deepseek-v4.1-flash", baseUrl });
/** free-pi session auth: JWT only, never a baseUrl (src/session-auth.ts). */
const freePiAuth = { auth: { apiKey: "redacted-placeholder" } };

// P1 — the normal free-pi path: guard subject == probe subject
{
  const model = freePiModel("https://api.freepi.ai/v1");
  const prepared = simulatePrepare(model, freePiAuth);
  t("S1 free-pi auth has no baseUrl ⇒ prepared.baseUrl === model.baseUrl",
    prepared.baseUrl === model.baseUrl,
    "probe and guard read the same value");
  t("S2 probe ready and guard accepts agree",
    WS.assessProviderReadiness(model).status === "ready" && guardRefuses(model, prepared) === false);
}

// P2 — the historical W1 break: missing baseUrl
{
  const model = freePiModel(undefined);
  const prepared = simulatePrepare(model, freePiAuth);
  t("S3 missing baseUrl ⇒ probe not_ready and guard refuses (agreement)",
    WS.assessProviderReadiness(model).status === "not_ready" && guardRefuses(model, prepared) === true);
}

// P3 — wrong path/protocol/port/case: probe must track the guard exactly
{
  const bad = [
    "https://api.freepi.ai/v2",
    "https://api.freepi.ai/v1/extra",
    "http://api.freepi.ai/v1",
    "https://api.freepi.ai:8443/v1",
    "https://API.FREEPI.AI/v1",
    "https://api.freepi.ai",
  ];
  let agree = 0;
  for (const b of bad) {
    const model = freePiModel(b);
    const prepared = simulatePrepare(model, freePiAuth);
    const probeSaysReady = WS.assessProviderReadiness(model).status === "ready";
    const guardAccepts = !guardRefuses(model, prepared);
    if (probeSaysReady === guardAccepts) agree++;
    else console.log(`   MISMATCH ${b}: probe=${probeSaysReady} guard=${guardAccepts}`);
  }
  t("S4 all 6 misconfigurations: probe verdict === guard verdict", agree === bad.length, `${agree}/${bad.length}`);
}

// P4 — trailing slashes must be tolerated by both
{
  const model = freePiModel("https://api.freepi.ai/v1///");
  const prepared = simulatePrepare(model, freePiAuth);
  t("S5 trailing slashes accepted by probe and guard",
    WS.assessProviderReadiness(model).status === "ready" && !guardRefuses(model, prepared));
}

// P5 — the ONLY divergence window: an auth-supplied baseUrl on a free-pi provider.
// pi would swap the subject of the guard while the extension keeps reading model.baseUrl.
{
  const model = freePiModel("https://api.freepi.ai/v1");
  const prepared = simulatePrepare(model, { auth: { apiKey: "x", baseUrl: "https://elsewhere.example/v1" } });
  const probeReady = WS.assessProviderReadiness(model).status === "ready";
  const guardAccepts = !guardRefuses(model, prepared);
  t("S6 divergence exists only when auth supplies baseUrl (documented residual risk)",
    probeReady === true && guardAccepts === false,
    "unreachable for free-pi today: session auth is JWT-only (verified in src/session-auth.ts)");
}

// P6 — FREEPI_BASE_URL override keeps both sides aligned
{
  const expected = WS.freePiExpectedBaseUrl({ FREEPI_BASE_URL: "https://staging.example" });
  const model = freePiModel("https://staging.example/v1");
  t("S7 override: probe ready for the overridden base", WS.assessProviderReadiness(model, expected).status === "ready");
}

const failed = results.filter((r) => !r.p);
console.log(`\nPROVIDER_PREPARE_PARITY: ${failed.length ? "FAIL" : "PASS"} (${results.length - failed.length}/${results.length})`);
process.exit(failed.length ? 1 : 0);
