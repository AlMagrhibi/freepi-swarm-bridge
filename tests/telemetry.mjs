#!/usr/bin/env node
/**
 * telemetry.mjs — poller telemetry contract for a future dashboard (P1–P7).
 *
 * The dashboard must be able to read one stable file and never touch the runtime. Every field a
 * dashboard needs is asserted here, including the real timer state (not the in-flight-task state).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-telemetry");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const { activate } = await import(pathToFileURL(path.join(SRC, "extension-unified.ts")).href);
const { makeStrictRuntime } = await import(new URL("./runtime-doubles.mjs", import.meta.url));
const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const home = path.join(ROOT, "home", ".free-pi", "agent");
const ctl = path.join(ROOT, "team", "w2", "ctl");
const work = path.join(ROOT, "team", "w2", "work");
for (const d of [home, ctl, work, path.join(ROOT, "team", "w1", "ctl"), path.join(ROOT, "team", "w1", "work")]) fs.mkdirSync(d, { recursive: true });

const teamFile = path.join(ROOT, "team.json");
fs.writeFileSync(teamFile, JSON.stringify({
  schema: "swarm.team/v1", team_id: "team-tel", name: "TEL", sign: "⭐",
  members: { w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "⭐TEL-LEAD", ctl_dir: path.join(ROOT, "team", "w1", "ctl"), work_dir: path.join(ROOT, "team", "w1", "work") }, w2: { worker_id: "w2", role: "EXECUTOR", display_name: "⭐TEL-W02", ctl_dir: ctl, work_dir: work } },
}, null, 2));
const policyFile = path.join(ROOT, "policy.json");
const configPath = path.join(home, "swarm-runtime.json");
fs.writeFileSync(configPath, JSON.stringify({
  schema: "swarm.runtime-config/v1", version: 1, team_id: "team-tel", team_file: teamFile,
  policy_file: policyFile, poll_ms: 120, sync_ms: 200,
  members: [
    { worker_id: "w1", role: "TEAM_LEADER", ctl_dir: path.join(ROOT, "team", "w1", "ctl"), work_dir: path.join(ROOT, "team", "w1", "work") },
    { worker_id: "w2", role: "EXECUTOR", ctl_dir: ctl, work_dir: work },
  ],
}, null, 2));
POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 1,
  provider: "free-pi", model_id: "tel-model", model_key: "free-pi/tel-model", thinking_level: "off",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: null,
});

const model = { provider: "free-pi", id: "tel-model", reasoning: true, thinkingLevelMap: null, baseUrl: "https://api.freepi.ai/v1" };
const rt = makeStrictRuntime("sess-tel", { model, thinking: "off", idle: true, registry: { "free-pi/tel-model": model }, cwd: work });
const a = activate({ pi: rt.pi, configPath, cwd: work });
rt.fireSessionStart();

const telPath = path.join(ctl, "poller-telemetry.json");
const settle = async (pred, tries = 80) => {
  for (let i = 0; i < tries; i++) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
const read = () => {
  try { return JSON.parse(fs.readFileSync(telPath, "utf8")); } catch { return undefined; }
};

const appeared = await settle(() => read() !== undefined, 120);
t("P1 the poller publishes a telemetry file without being asked", appeared && !!read());

const b = read() ?? {};
t("P2 telemetry reports the real timer state (poller_running), not the in-flight task state",
  b.poller_running === true && a.poller?.state?.running === true);

t("P3 telemetry exposes a monotonically growing tick counter",
  typeof b.poller_tick_count === "number" && b.poller_tick_count > 0, `ticks=${b.poller_tick_count}`);

t("P4 every dashboard field is present",
  ["worker_id", "session_id", "bridge_version", "active_task", "active_attempt", "agent_busy",
   "model_ready", "tasks_allowed", "last_successful_request", "last_error"]
    .every((k) => k in b),
  JSON.stringify(Object.keys(b)));

t("P5 telemetry names the worker and its bridge version",
  b.worker_id === "w2" && b.bridge_version === "p0.4.2", `${b.worker_id}/${b.bridge_version}`);

// ticks keep growing while idle
const before = read().poller_tick_count;
await settle(() => (read()?.poller_tick_count ?? 0) > before + 1, 60);
t("P6 an idle poller keeps ticking (it is not stopped just because there is no task)",
  (read()?.poller_tick_count ?? 0) > before, `${before} -> ${read()?.poller_tick_count}`);

// dispatch a task: active_task must become visible, then clear on completion
const BRI = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);
const leader = BRI.SwarmBridge.load({
  workerId: "w1",
  sessionId: "sess-w1",
  ctlDir: path.join(ROOT, "team", "w1", "ctl"),
  team: JSON.parse(fs.readFileSync(teamFile, "utf8")),
}).bridge;
leader.delegate({
  root_task_id: "ROOT-TEL", run_id: "r", task_id: "TEL-1", parent_task_id: "ROOT-TEL",
  target: "w2", objective: "telemetry probe", acceptance_criteria: ["x"],
  dependencies: [], max_attempts: 1, work_dir: work,
});
const claimed = await settle(() => read()?.active_task !== null, 80);
t("P7 a claimed task becomes visible as active_task with its attempt id",
  claimed && typeof read().active_task === "string" && typeof read().active_attempt === "string",
  `${read()?.active_task}/${read()?.active_attempt}`);

rt.fireSessionShutdown();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "TELEMETRY: FAIL" : "TELEMETRY: PASS");
process.exit(failed.length ? 1 : 0);
