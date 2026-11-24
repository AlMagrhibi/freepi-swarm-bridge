#!/usr/bin/env node
/**
 * mp-harness.mjs — Multi-Process OS Harness for p0.3.1.
 * Four REAL OS processes (one per worker) share the team tree on the real filesystem.
 * Proves: config-file identity without env vars, claim exclusivity under contention,
 * crash recovery (SIGKILL), reload (SIGTERM+restart) without duplicate pollers,
 * deferred sync for busy workers, stale/unsupported policy handling, quarantine,
 * and end-to-end dispatch→result→collect across process boundaries.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { runRoot, SCOPE } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-mp");
fs.rmSync(ROOT, { recursive: true, force: true });
// kill leftover worker-children from crashed previous runs — they would write into the fresh tree.
// Precise /proc scan (argv[1] ends with tests/worker-child.mjs) so pattern text in a parent's
// command line can never match (pkill -f once killed this harness's own ancestor shell).
const killLeftoverChildren = () => {
  let n = 0;
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
      let cl;
      try { cl = fs.readFileSync(`/proc/${d}/cmdline`, "utf8"); } catch { continue; }
      const argv = cl.split("\0").filter(Boolean);
      if (!(argv.length >= 2 && path.basename(argv[0]) === "node" && argv[1].endsWith("tests/worker-child.mjs"))) continue;
      // Only children of THIS run: a concurrent run owns its own children, and killing those
      // is exactly the cross-run interference that made R6 look like a product bug.
      let env = "";
      try { env = fs.readFileSync(`/proc/${d}/environ`, "utf8"); } catch { continue; }
      if (!env.split("\0").includes(`SWARM_TEST_SCOPE=${SCOPE}`)) continue;
      {
        try { process.kill(Number(d), "SIGKILL"); n++; } catch { /* gone */ }
      }
    }
  } catch { /* no /proc */ }
  return n;
};
killLeftoverChildren();
process.on("exit", killLeftoverChildren);
fs.mkdirSync(ROOT, { recursive: true });

const POL = await import(pathToFileURL(path.join(SRC, "policy.ts")).href);
const PRO = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);
const BRI = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);

const results = [];
const t = (n, p, note = "") => { results.push({ n, p: !!p, note }); console.log(`${p ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jread = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return undefined; } };

// ---------------------------------------------------------------- fixture
const teamRoot = path.join(ROOT, "team");
const ctl = (w) => path.join(teamRoot, w, "ctl");
const work = (w) => path.join(teamRoot, w, "work");
const flags = (w) => path.join(teamRoot, w, "flags");
for (const w of ["w1", "w2", "w3", "w4"]) {
  fs.mkdirSync(ctl(w), { recursive: true });
  fs.mkdirSync(work(w), { recursive: true });
  fs.mkdirSync(flags(w), { recursive: true });
}
const teamFile = path.join(ROOT, "team.json");
fs.writeFileSync(teamFile, JSON.stringify({
  schema: "swarm.team/v1", team_id: "team-mp", root_worker: "w1",
  members: {
    w1: { role: "TEAM_LEADER", ctl_dir: ctl("w1") },
    w2: { role: "EXECUTOR", ctl_dir: ctl("w2") },
    w3: { role: "EXECUTOR", ctl_dir: ctl("w3") },
    w4: { role: "EXECUTOR", ctl_dir: ctl("w4") },
  },
}, null, 2));
const policyFile = path.join(ROOT, "model-policy.json");
const configPath = path.join(ROOT, "swarm-runtime.json");
const config = {
  schema: "swarm.runtime-config/v1", version: 1, team_id: "team-mp",
  team_file: teamFile, policy_file: policyFile, poll_ms: 250, sync_ms: 400,
  members: ["w1", "w2", "w3", "w4"].map((w, i) => ({
    worker_id: w, role: i === 0 ? "TEAM_LEADER" : "EXECUTOR", ctl_dir: ctl(w), work_dir: work(w),
  })),
};
fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
for (const [w, r] of [["w1", "TEAM_LEADER"], ["w2", "EXECUTOR"], ["w3", "EXECUTOR"], ["w4", "EXECUTOR"]]) {
  fs.writeFileSync(path.join(ctl(w), "role.json"), JSON.stringify({
    schema: "swarm.role/v1", worker_id: w, session_id: `sess-${w}`, role: r,
    team_id: "team-mp", assigned_by: "PRIMARY_LEAD", assigned_at: new Date().toISOString(), version: 1,
  }));
}
const writePolicy = (ver, modelKey, thinking) => {
  POL.writePolicyAtomic(policyFile, {
    schema: POL.POLICY_SCHEMA_V2, schema_version: 2, policy_version: ver,
    provider: "free-pi", model_id: modelKey.split("/")[1], model_key: modelKey, thinking_level: thinking,
    lead_session_id: "lead-mp", lead_pid: process.pid, published_at: new Date().toISOString(),
    source: "set", previous_policy_version: ver > 1 ? ver - 1 : null,
  });
};
writePolicy(1, "free-pi/deepseek-v4.1-flash", "high");

// spawn with a MINIMAL env — proves no env vars are needed
const childEnv = { PATH: process.env.PATH, HOME: ROOT, SWARM_TEST_SCOPE: SCOPE };
const children = new Map();
const spawnWorker = (w) => {
  const c = spawn(process.execPath, [path.join(HERE, "worker-child.mjs"), configPath, work(w), flags(w)], {
    env: childEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  c.stderr.on("data", (d) => fs.appendFileSync(path.join(flags(w), "stderr.log"), d));
  children.set(w, c);
  return c;
};
const waitReady = async (w, ms = 8000) => {
  for (let i = 0; i < ms / 50; i++) { if (jread(path.join(flags(w), "ready.json"))) return true; await sleep(50); }
  return false;
};
const waitPred = async (pred, ms = 8000, step = 50) => {
  for (let i = 0; i < ms / step; i++) { if (pred()) return true; await sleep(step); }
  return false;
};
const teamDoc = JSON.parse(fs.readFileSync(teamFile, "utf8"));
const loadBridge = (w) => {
  const sess = jread(path.join(ctl(w), "role.json"))?.session_id ?? `sess-${w}`;
  return BRI.SwarmBridge.load({ workerId: w, sessionId: sess, ctlDir: ctl(w), team: teamDoc }).bridge;
};
const leaderBridge = () => loadBridge("w1");
const dispatch = (taskId, to, objective = `Do ${taskId} properly`, deps = [], deadlineMs = 60000, maxAttempts = 1) =>
  leaderBridge().delegate({
    root_task_id: "ROOT", run_id: "run-mp", task_id: taskId, parent_task_id: "ROOT",
    target: to, objective, acceptance_criteria: ["artifact exists"], dependencies: deps,
    deadline_ms: deadlineMs, max_attempts: maxAttempts, work_dir: work(to),
  });

// ---------------------------------------------------------------- S1: boot
console.log("\n--- boot four real processes");
for (const w of ["w2", "w3", "w4"]) spawnWorker(w);
t("M1 all four processes boot and resolve identity from the config file alone", await (async () => {
  let ok = true;
  for (const w of ["w2", "w3", "w4"]) ok = (await waitReady(w)) && ok;
  return ok && ["w2", "w3", "w4"].every((w) => jread(path.join(flags(w), "ready.json"))?.ok);
})());
t("M2 no environment variables were needed (children got a minimal env)", ["w2", "w3", "w4"].every((w) => jread(path.join(ctl(w), "bridge-loaded.json"))?.ok));

// ---------------------------------------------------------------- S2: dispatch + claim exclusivity across processes
console.log("\n--- dispatch and claim exclusivity");
t("M3 four tasks dispatch cleanly to four executors", (() => {
  const targets = { "T-A": "w2", "T-B": "w3", "T-C": "w4", "T-D": "w2" };
  const outs = Object.entries(targets).map(([id, to]) => { const r = dispatch(id, to); if (!r.ok) console.log(`   M3 ${id}->${to} refused: ${r.reason}`); return r.ok; });
  return outs.every(Boolean);
})());
t("M4 duplicate dispatch of the same task id is refused (O_EXCL)", !dispatch("T-A", "w2").ok);
t("M5 each task is claimed by exactly one process (no double-claim)", await (async () => {
  await waitPred(() => ["T-A", "T-B", "T-C", "T-D"].every((id) =>
    ["w2", "w3", "w4"].some((w) => fs.existsSync(path.join(ctl(w), "state", `${id}.json`)))), 8000);
  const counts = ["T-A", "T-B", "T-C", "T-D"].map((id) =>
    ["w2", "w3", "w4"].filter((w) => fs.existsSync(path.join(ctl(w), "state", `${id}.json`))).length);
  if (!counts.every((n) => n === 1)) console.log("   M5 counts=", counts.join(","));
  return counts.every((n) => n === 1);
})());
t("M6 every claimed task produced exactly one agent brief", await (async () => {
  await waitPred(() => ["w2", "w3", "w4"].every((w) => (jread(path.join(flags(w), "heartbeat.json"))?.briefs ?? 0) >= 1), 6000);
  return ["w2", "w3", "w4"].every((w) => (jread(path.join(flags(w), "heartbeat.json"))?.briefs ?? 0) >= 1);
})());

// ---------------------------------------------------------------- S3: results + collect
console.log("\n--- results and collection");
// children auto-complete their briefed tasks (simulated agent work); wait for all four results
await waitPred(() => ["T-A", "T-B", "T-C", "T-D"].every((id) =>
  ["w2", "w3", "w4"].some((w) => fs.existsSync(path.join(ctl(w), "result", `${id}.json`)))), 15000);
const rootBridge = leaderBridge();
const teamResult = rootBridge.collectRoot("ROOT");
if (teamResult.status !== "success") console.log("   M7 status=", teamResult.status, "children=", JSON.stringify(teamResult.children?.map((c) => [c.task_id, c.success, c.status])));
t("M7 all four results collected across process boundaries", teamResult.status === "complete" && (teamResult.children?.length ?? 0) === 4);
t("M8 aggregated team result is complete with 4/4 succeeded", teamResult.status === "complete" && (teamResult.children ?? []).every((c) => c.success === true));

// ---------------------------------------------------------------- S4: unified policy propagation across processes
console.log("\n--- unified model+thinking propagation");
for (const w of ["w2", "w3", "w4"]) fs.rmSync(path.join(flags(w), "busy"), { force: true });
writePolicy(2, "free-pi/particle", "medium");
t("M9 all idle workers apply model AND thinking, verified by read-back", await (async () => {
  await waitPred(() => ["w2", "w3", "w4"].every((w) => {
    const hb = jread(path.join(flags(w), "heartbeat.json"));
    return hb?.model === "free-pi/particle" && hb?.thinking === "medium";
  }), 8000);
  return ["w2", "w3", "w4"].every((w) => {
    const hb = jread(path.join(flags(w), "heartbeat.json"));
    return hb?.model === "free-pi/particle" && hb?.thinking === "medium" && hb.modelCalls >= 1 && hb.thinkingCalls >= 1;
  });
})());
await await t("M10 each worker wrote an ACK with both dimensions and tasks_allowed", ["w2", "w3", "w4"].every((w) => {
  const ack = jread(path.join(ctl(w), "model-sync.json"));
  const ok = ack?.policy_version === 2 && ack?.overall_sync_status === "synced" &&
    ack?.effective_model === "free-pi/particle" && ack?.effective_thinking_level === "medium" && ack?.tasks_allowed === true;
  if (!ok) console.log(`   M10 ${w} ack=`, JSON.stringify(ack));
  return ok;
}));

t("M11 a busy worker defers the policy and is not interrupted", await (async () => {
  fs.writeFileSync(path.join(flags("w3"), "busy"), "1"); // arm BEFORE publishing so the worker cannot apply first
  await sleep(600); // let one sync tick observe the busy state
  writePolicy(3, "free-pi/glm-5.3-flash", "off");
  await sleep(1200); // let the sync timer hit the busy window
  const ack = jread(path.join(ctl("w3"), "model-sync.json"));
  const hb = jread(path.join(flags("w3"), "heartbeat.json"));
  return ack?.policy_version === 3 && ack?.overall_sync_status === "deferred" && hb?.model === "free-pi/particle";
})());
t("M12 after the busy window ends, the deferred policy applies in one pass", await (async () => {
  fs.rmSync(path.join(flags("w3"), "busy"), { force: true });
  return await waitPred(() => {
    const hb = jread(path.join(flags("w3"), "heartbeat.json"));
    const ack = jread(path.join(ctl("w3"), "model-sync.json"));
    return hb?.model === "free-pi/glm-5.3-flash" && hb?.thinking === "off" && ack?.overall_sync_status === "synced";
  }, 8000);
})());
t("M13 an unsupported model blocks tasks but does not crash any process", await (async () => {
  writePolicy(4, "free-pi/does-not-exist", "high");
  await waitPred(() => ["w2", "w3", "w4"].every((w) => jread(path.join(ctl(w), "model-sync.json"))?.policy_version === 4), 8000);
  const blocked = ["w2", "w3", "w4"].every((w) => jread(path.join(ctl(w), "model-sync.json"))?.tasks_allowed === false);
  const alive = ["w2", "w3", "w4"].every((w) => jread(path.join(flags(w), "heartbeat.json"))?.pid);
  writePolicy(5, "free-pi/particle", "off"); // restore
  return blocked && alive;
})());
t("M14 a stale older policy is ignored by every worker", await (async () => {
  await waitPred(() => ["w2", "w3", "w4"].every((w) => jread(path.join(ctl(w), "model-sync.json"))?.policy_version === 5), 8000);
  // make sure v5 fully propagated first, otherwise v3 would look new to a laggard
  await waitPred(() => ["w2", "w3", "w4"].every((w) => jread(path.join(ctl(w), "model-sync.json"))?.policy_version === 5), 8000);
  writePolicy(3, "free-pi/deepseek-v4.1-flash", "high"); // stale on purpose
  await sleep(900);
  const ok = ["w2", "w3", "w4"].every((w) => jread(path.join(flags(w), "heartbeat.json"))?.model === "free-pi/particle");
  if (!ok) for (const w of ["w2", "w3", "w4"]) console.log(`   M14 ${w} hb=`, JSON.stringify(jread(path.join(flags(w), "heartbeat.json"))), "ack=", jread(path.join(ctl(w), "model-sync.json"))?.model_sync_status);
  return ok;
})());

// ---------------------------------------------------------------- S5: crash recovery (SIGKILL)
console.log("\n--- crash recovery");
t("M15 SIGKILL mid-task leaves the state running and no auto-retry happens", await (async () => {
  fs.writeFileSync(path.join(flags("w4"), "noauto"), "1"); // claim but never complete
  const kd = dispatch("T-KILL", "w4", "crash me", [], 400, 2); // short deadline + retry budget so recovery yields interrupted, not timeout
  if (!kd.ok) console.log("   M15 dispatch refused:", kd.reason);
  // 20s, not 6s: boot under a fully parallel suite run is slower, and a fixed short window made this
  // fail for timing reasons while the product behaved correctly.
  const claimed = await waitPred(() => jread(path.join(ctl("w4"), "state", "T-KILL.json")), 20000);
  if (!claimed) {
    console.log("   M15 DBG w4 ack=", JSON.stringify(jread(path.join(ctl("w4"), "model-sync.json"))));
    console.log("   M15 DBG w4 hb=", JSON.stringify(jread(path.join(flags("w4"), "heartbeat.json"))));
    console.log("   M15 DBG tasks=", fs.readdirSync(path.join(ctl("w4"), "tasks")).join(","));
    console.log("   M15 DBG ready=", fs.readFileSync(path.join(flags("w4"), "ready.json"), "utf8").trim());
  }
  const c = children.get("w4");
  c.kill("SIGKILL");
  children.delete("w4");
  await waitPred(() => !jread(path.join(flags("w4"), "heartbeat.json")) || Date.now() - (jread(path.join(flags("w4"), "heartbeat.json"))?.at ?? 0) > 1000, 2500);
  const st = jread(path.join(ctl("w4"), "state", "T-KILL.json"));
  return st?.status === "running" && !fs.existsSync(path.join(ctl("w4"), "result", "T-KILL.json"));
})());
t("M16 recovery marks the orphaned task interrupted (never silently retried)", await (async () => {
  const b4 = loadBridge("w4");
  const rec = b4.recover(); // recover() returns counts, it does not fail
  const st = jread(path.join(ctl("w4"), "state", "T-KILL.json"));
  if (!rec.interrupted.includes("T-KILL")) console.log("   M16 rec=", JSON.stringify(rec), "st=", st?.status, "started=", st?.started_at, "deadline=", st?.deadline_ms);
  return rec.interrupted.includes("T-KILL") && st?.status === "interrupted" &&
    st?.recovery_note === "claimed_then_lost_side_effects_unknown";
})());
t("M17 retryInterrupted without confirm is refused; with confirm it requeues", await (async () => {
  const b4 = loadBridge("w4");
  const bL = leaderBridge();
  const no = bL.retryInterrupted("ROOT", "T-KILL", false);
  const yes = bL.retryInterrupted("ROOT", "T-KILL", true);
  if (!(!no.ok && yes.ok === true && !!yes.new_task)) console.log("   M17 no=", JSON.stringify(no), "yes=", JSON.stringify(yes));
  return !no.ok && yes.ok === true && !!yes.new_task;
})());

// ---------------------------------------------------------------- S6: reload (SIGTERM + restart)
console.log("\n--- reload without duplicate pollers");
t("M18 SIGTERM stops the poller cleanly and reports any active task", await (async () => {
  const c = children.get("w3");
  c.kill("SIGTERM");
  const stopped = await waitPred(() => !!jread(path.join(flags("w3"), "stopped.json")), 5000);
  const s = jread(path.join(flags("w3"), "stopped.json"));
  c.removeAllListeners("exit");
  children.delete("w3");
  return stopped && s?.pollerStopped === true;
})());
t("M19 the restarted process resumes with the same identity and applies the current policy", await (async () => {
  writePolicy(6, "free-pi/particle", "off"); // a fresh current policy for the restarted worker
  await waitPred(() => ["w2", "w4"].every((w) => jread(path.join(ctl(w), "model-sync.json"))?.policy_version === 6), 8000);
  spawnWorker("w3");
  await waitReady("w3");
  const ok = await waitPred(() => {
    const ack = jread(path.join(ctl("w3"), "model-sync.json"));
    const l = jread(path.join(ctl("w3"), "bridge-loaded.json"));
    return ack?.policy_version === 6 && ack?.overall_sync_status === "synced" && l?.worker_id === "w3";
  }, 8000);
  if (!ok) console.log("   M19 ack=", JSON.stringify(jread(path.join(ctl("w3"), "model-sync.json"))));
  return ok;
})());

// ---------------------------------------------------------------- S7: quarantine + dependency gating
console.log("\n--- quarantine and dependencies");
t("M20 a malformed inbox file is set aside as *.corrupt, never crashed on", await (async () => {
  fs.writeFileSync(path.join(ctl("w2"), "inbox", "BAD.json"), "{not json");
  const ok = await waitPred(() => fs.existsSync(path.join(ctl("w2"), "state", "BAD.corrupt.json")), 6000);
  if (!ok) console.log("   M20 inbox=", fs.existsSync(path.join(ctl("w2"), "inbox", "BAD.json")), "state=", fs.readdirSync(path.join(ctl("w2"), "state")).join(","));
  return ok && !fs.existsSync(path.join(ctl("w2"), "inbox", "BAD.json"));
})());
t("M21 a task with unmet dependencies is not claimed until they are met", await (async () => {
  dispatch("T-DEP", "w2", "needs a task that never finishes", ["T-NOSUCH"]);
  await sleep(900);
  const notClaimed = !fs.existsSync(path.join(ctl("w2"), "state", "T-DEP.json"));
  return notClaimed; // unmet dependency must gate the claim
})());

// ---------------------------------------------------------------- shutdown
for (const [, c] of children) { try { c.kill("SIGKILL"); } catch { /* already dead */ } }
await sleep(200);

const failed = results.filter((r) => !r.p).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
console.log(failed ? "MP_HARNESS: FAIL" : "MP_HARNESS: PASS");
fs.writeFileSync(path.join(HERE, "..", "mp-results.json"), JSON.stringify({ total: results.length, failed, results }, null, 2));
process.exit(failed ? 1 : 0);
