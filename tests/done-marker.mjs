#!/usr/bin/env node
/**
 * done-marker.mjs — p0.4.0 completion protocol (attempt-bound markers).
 *
 * Why this exists: a live E2E showed agents cannot execute slash commands. The brief used to say
 * "reply with /task-done ...", which no runtime executes, so executors finished the work but the
 * task stayed `running` forever. Completion is now a FILE the agent writes into its work_dir,
 * bound to the in-flight task+attempt+worker+run_key (p0.4.0).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-donemarker");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const { activate, DONE_FILE } = await import(pathToFileURL(path.join(SRC, "extension-unified.ts")).href);
const { makeStrictRuntime } = await import(new URL("./runtime-doubles.mjs", import.meta.url));
const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);
const BRI = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const home = path.join(ROOT, "home", ".free-pi", "agent");
fs.mkdirSync(home, { recursive: true });
const ctlW = path.join(ROOT, "team", "w2", "ctl");
const workW = path.join(ROOT, "team", "w2", "work");
const ctlL = path.join(ROOT, "team", "w1", "ctl");
const workL = path.join(ROOT, "team", "w1", "work");
for (const d of [ctlW, workW, ctlL, workL]) fs.mkdirSync(d, { recursive: true });

const teamFile = path.join(ROOT, "team.json");
fs.writeFileSync(teamFile, JSON.stringify({
  schema: "swarm.team/v1", team_id: "team-dm", name: "DM", sign: "⭐",
  members: {
    w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "⭐DM-LEAD", ctl_dir: ctlL, work_dir: workL },
    w2: { worker_id: "w2", role: "EXECUTOR", display_name: "⭐DM-W01", ctl_dir: ctlW, work_dir: workW },
  },
}, null, 2));

const policyFile = path.join(ROOT, "policy.json");
const configPath = path.join(home, "swarm-runtime.json");
fs.writeFileSync(configPath, JSON.stringify({
  schema: "swarm.runtime-config/v1", version: 1, team_id: "team-dm",
  team_file: teamFile, policy_file: policyFile, poll_ms: 120, sync_ms: 200,
  members: [
    { worker_id: "w1", role: "TEAM_LEADER", ctl_dir: ctlL, work_dir: workL },
    { worker_id: "w2", role: "EXECUTOR", ctl_dir: ctlW, work_dir: workW },
  ],
}, null, 2));

POL.writePolicyAtomic(policyFile, {
  schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: 1,
  provider: "free-pi", model_id: "dm-model", model_key: "free-pi/dm-model", thinking_level: "off",
  lead_session_id: "lead", lead_pid: 1, published_at: new Date().toISOString(), source: "set", previous_policy_version: null,
});

const model = { provider: "free-pi", id: "dm-model", reasoning: true, thinkingLevelMap: null, baseUrl: "https://api.freepi.ai/v1" };
const rt = makeStrictRuntime("sess-w2", { model, thinking: "off", idle: true, registry: { "free-pi/dm-model": model }, cwd: workW });
const a = activate({ pi: rt.pi, configPath, cwd: workW });
rt.fireSessionStart();

const readState = (id) => {
  try { return JSON.parse(fs.readFileSync(path.join(ctlW, "state", `${id}.json`), "utf8")).status; } catch { return undefined; }
};
const readResult = (id) => {
  try { return JSON.parse(fs.readFileSync(path.join(ctlW, "result", `${id}.json`), "utf8")); } catch { return undefined; }
};
const settle = async (pred, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

await settle(() => { try { return JSON.parse(fs.readFileSync(path.join(ctlW, "model-sync.json"), "utf8")).tasks_allowed === true; } catch { return false; } });

const leader = BRI.SwarmBridge.load({ workerId: "w1", sessionId: "sess-w1", ctlDir: ctlL, team: JSON.parse(fs.readFileSync(teamFile, "utf8")) }).bridge;
const disp = leader.delegate({
  root_task_id: "ROOT-DM", run_id: "run-dm", task_id: "DM-1", parent_task_id: "ROOT-DM",
  target: "w2", objective: "write a marker", acceptance_criteria: ["marker written"],
  dependencies: [], max_attempts: 1, work_dir: workW,
});
t("D1 task dispatched and claimed", disp.ok && await settle(() => readState("DM-1") === "running"));

const brief = rt.sent.find((m) => m.includes("DM-1")) ?? "";
const attemptId = (brief.match(/"attempt_id":"([^"]+)"/) ?? [])[1];
const runKey = (brief.match(/"run_key":"([^"]+)"/) ?? [])[1];
t("D1b the brief carries a real attempt id and a per-attempt run_key",
  !!attemptId && !!runKey && runKey.length === 32, `${attemptId} / ${String(runKey).slice(0, 8)}…`);

const mkMarker = (over = {}) => ({
  task_id: "DM-1",
  attempt_id: attemptId,
  worker_id: "w2",
  run_key: runKey,
  status: "success",
  summary: "marker path verified",
  artifacts: ["stats.py", "cli.py"],
  ...over,
});

// ---- the brief must NOT tell agents to reply with a slash command, and must carry the binding
// (brief/attemptId/runKey are captured right after D1)
t("D2 brief names the marker file, drops 'reply with /task-done', and carries task/attempt/run_key",
  brief.includes(DONE_FILE) && !/reply with: \/task-done/.test(brief) &&
  brief.includes(attemptId) && brief.includes(runKey),
  JSON.stringify(brief.slice(-200)));

// ---- a malformed / incomplete marker must not complete anything and must not kill the timer
fs.writeFileSync(path.join(workW, DONE_FILE), "{not json");
await new Promise((r) => setTimeout(r, 500));
t("D3 malformed marker is ignored (task stays running, poller still alive)",
  readState("DM-1") === "running" && a.poller?.state?.running === true);

// ---- wrong status value is refused
fs.writeFileSync(path.join(workW, DONE_FILE), JSON.stringify(mkMarker({ status: "done-ish" })));
await new Promise((r) => setTimeout(r, 500));
t("D4 marker with an unknown status is refused", readState("DM-1") === "running");

// ---- a legacy p0.3.7 marker (no binding at all) is now refused, by design
fs.writeFileSync(path.join(workW, DONE_FILE), JSON.stringify({ status: "success", summary: "legacy", artifacts: [] }));
await new Promise((r) => setTimeout(r, 500));
t("D4b legacy unbound marker (p0.3.7 shape) is refused instead of completing the task",
  readState("DM-1") === "running" && (a.pollerEvents ?? []).some((e) => e.type === "marker_rejected"));

// ---- a valid, fully bound marker completes the task with lineage and artifacts
fs.writeFileSync(path.join(workW, DONE_FILE), JSON.stringify(mkMarker()));
const completed = await settle(() => readResult("DM-1") !== undefined);
const res = readResult("DM-1") ?? {};
t("D5 valid bound marker auto-completes the task within one poll interval", completed && readState("DM-1") === "completed",
  `state=${readState("DM-1")}`);
t("D6 the recorded result carries summary, artifacts, lineage, attempt and digest",
  res.success === true && res.summary === "marker path verified" &&
  Array.isArray(res.artifacts) && res.artifacts.join(",") === "stats.py,cli.py" &&
  res.task_id === "DM-1" && res.root_task_id === "ROOT-DM" &&
  res.attempt_id === attemptId && typeof res.digest === "string",
  JSON.stringify({ tid: res.task_id, root: res.root_task_id, att: res.attempt_id, dig: res.digest?.slice(0, 8) }));
t("D7 the marker file is removed after it is consumed", !fs.existsSync(path.join(workW, DONE_FILE)));
t("D8 an auto_complete lifecycle event is recorded", (a.pollerEvents ?? []).some((e) => e.type === "auto_complete" && String(e.detail).startsWith("DM-1")));
t("D9 the poller keeps running afterwards (no duplicate, no death)", a.poller?.state?.running === true);

// ---- the poller stays a singleton after the whole cycle
const p1 = a.poller;
rt.fireSessionStart();
await new Promise((r) => setTimeout(r, 300));
t("D10 repeated session_start after an auto-completion still yields exactly one poller", a.poller === p1 && a.poller?.state?.running === true);

// ---- the status line must report the TIMER state, not the in-flight-task state
const st = String(rt.handlers.get("cmd:swarm-status")?.handler?.("") ?? "");
t("D11 /swarm-status reports the real timer state and the claimed-task state separately",
  /^poller: running$/m.test(st) && /^poller_task: none$/m.test(st),
  JSON.stringify(st.split("\n").filter((l) => l.startsWith("poller")).join(" | ")));

rt.fireSessionShutdown();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "DONE_MARKER: FAIL" : "DONE_MARKER: PASS");
process.exit(failed.length ? 1 : 0);
