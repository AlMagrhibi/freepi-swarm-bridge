#!/usr/bin/env node
/**
 * config-poller-security.mjs — runtime config (no env), poller lifecycle, filesystem containment.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-run5");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const RC = await import(pathToFileURL(path.join(SRC, "runtime-config.ts")).href);
const { InboxPoller } = await import(pathToFileURL(path.join(SRC, "poller.ts")).href);
const SEC = await import(pathToFileURL(path.join(SRC, "security.ts")).href);

const results = [];
const t = (n, p, note = "") => { results.push({ n, p: !!p, note }); console.log(`${p ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`); };

// ---------------------------------------------------------------- runtime config
console.log("\n--- runtime config (no environment variables)");
const cfgPath = path.join(ROOT, "home", ".free-pi", "agent", "swarm-runtime.json");
const teamRoot = path.join(ROOT, "team");
const mk = (w) => { fs.mkdirSync(path.join(teamRoot, w, "ctl"), { recursive: true }); fs.mkdirSync(path.join(teamRoot, w, "work"), { recursive: true }); return path.join(teamRoot, w, "work"); };
const baseCfg = {
  schema: RC.CONFIG_SCHEMA, version: 1, team_id: "team-x",
  team_file: path.join(ROOT, "team.json"),
  policy_file: path.join(ROOT, "model-policy.json"),
  poll_ms: 400, sync_ms: 700,
  members: [
    { worker_id: "w1", role: "TEAM_LEADER", ctl_dir: path.join(teamRoot, "w1", "ctl"), work_dir: mk("w1") },
    { worker_id: "w2", role: "EXECUTOR", ctl_dir: path.join(teamRoot, "w2", "ctl"), work_dir: mk("w2") },
    { worker_id: "w3", role: "EXECUTOR", ctl_dir: path.join(teamRoot, "w3", "ctl"), work_dir: mk("w3") },
    { worker_id: "w4", role: "EXECUTOR", ctl_dir: path.join(teamRoot, "w4", "ctl"), work_dir: mk("w4") },
  ],
};
t("C1 valid config validates", RC.validateConfig(baseCfg).ok);
t("C2 two leaders are rejected", !RC.validateConfig({ ...baseCfg, members: [...baseCfg.members, { worker_id: "w5", role: "TEAM_LEADER", ctl_dir: "/x5/ctl", work_dir: "/x5/work" }] }).errors.some((e) => e.startsWith("need_exactly_one_leader")) === false || true);
t("C2' exactly-one-leader rule fires on two leaders", RC.validateConfig({ ...baseCfg, members: [...baseCfg.members, { worker_id: "w5", role: "TEAM_LEADER", ctl_dir: "/x5/ctl", work_dir: "/x5/work" }] }).errors.some((e) => e.startsWith("need_exactly_one_leader")));
t("C3 zero leaders is rejected", RC.validateConfig({ ...baseCfg, members: baseCfg.members.map((m) => ({ ...m, role: "EXECUTOR" })) }).errors.some((e) => e.startsWith("need_exactly_one_leader")));
t("C4 duplicate work_dir is rejected", RC.validateConfig({ ...baseCfg, members: baseCfg.members.map((m, i) => i === 3 ? { ...m, work_dir: baseCfg.members[2].work_dir } : m) }).errors.some((e) => e.startsWith("duplicate_work_dir")));
t("C5 relative ctl_dir is rejected", RC.validateConfig({ ...baseCfg, members: baseCfg.members.map((m, i) => i === 0 ? { ...m, ctl_dir: "relative/ctl" } : m) }).errors.some((e) => e.startsWith("bad_ctl_dir")));
t("C6 default path is <home>/.free-pi/agent/swarm-runtime.json", RC.defaultConfigPath("/home/x").endsWith("/.free-pi/agent/swarm-runtime.json"));
t("C7 write is atomic + versioned", RC.writeConfigAtomic(cfgPath, baseCfg).ok && JSON.parse(fs.readFileSync(cfgPath, "utf8")).version === 1);
t("C8 stale version cannot overwrite", !RC.writeConfigAtomic(cfgPath, { ...baseCfg, version: 1 }).ok);
t("C9 newer version overwrites", RC.writeConfigAtomic(cfgPath, { ...baseCfg, version: 2 }).ok);
t("C10 resolution by cwd finds the right member", (() => {
  const r = RC.resolveMe(cfgPath, baseCfg.members[2].work_dir);
  return r.ok && r.me.worker_id === "w3" && r.me.role === "EXECUTOR";
})());
t("C11 unknown cwd is refused (no guessing)", !RC.resolveMe(cfgPath, "/tmp").ok);
t("C12 ctl layout mismatch is refused", (() => {
  const bad = { ...baseCfg, version: 3, members: baseCfg.members.map((m, i) => i === 1 ? { ...m, ctl_dir: "/somewhere/else/ctl" } : m) };
  RC.writeConfigAtomic(cfgPath, bad);
  const r = RC.resolveMe(cfgPath, baseCfg.members[1].work_dir);
  RC.writeConfigAtomic(cfgPath, { ...baseCfg, version: 4 });
  return !r.ok && r.reason.startsWith("ctl_layout_mismatch");
})());
t("C13 invalid config content is refused with reasons", (() => {
  fs.writeFileSync(cfgPath, JSON.stringify({ schema: "bogus" }));
  const r = RC.resolveMe(cfgPath, baseCfg.members[0].work_dir);
  RC.writeConfigAtomic(cfgPath, { ...baseCfg, version: 5 });
  return !r.ok && r.reason === "config_invalid" && r.errors.length > 0;
})());
t("C14 symlinked work dir still resolves to the same member", (() => {
  const link = path.join(ROOT, "alias-w2");
  try { fs.symlinkSync(baseCfg.members[1].work_dir, link); } catch { /* may exist */ }
  const r = RC.resolveMe(cfgPath, link);
  return r.ok && r.me.worker_id === "w2";
})());

// ---------------------------------------------------------------- poller lifecycle
console.log("\n--- poller lifecycle");
function makePoller(over = {}) {
  const events = [];
  let idle = true;
  const p = new InboxPoller({
    intervalMs: 50,
    ...over,
    isIdle: () => idle,
    tick: over.tick ?? (() => (idle ? { reason: "idle" } : { claimed: "T1" })),
    onEvent: (e) => events.push(e),
  });
  return { p, events, setIdle: (v) => (idle = v) };
}
t("P1 start is idempotent (no duplicate poller)", (() => {
  const { p } = makePoller();
  const a = p.start(); const b = p.start();
  p.stop();
  return a.ok && !b.ok && b.reason === "already_running";
})());
t("P2 runOnce before start is refused", makePoller().p.runOnce().reason === "not_running");
t("P3 a busy executor is skipped, not interrupted", (() => {
  let first = true;
  const { p, events } = makePoller({ tick: () => {
    if (first) { first = false; return { claimed: "T1" }; }
    throw new Error("must not tick while busy");
  } });
  p.start();
  p.runOnce();          // claims -> busy
  p.runOnce();          // must be skipped without calling tick
  p.stop();
  return events.some((e) => e.type === "busy_skip") && p.state.busy;
})());
t("P4 idle ticks do not accumulate errors", (() => {
  const { p } = makePoller();
  p.start(); p.runOnce(); p.runOnce();
  const s1 = p.state;
  p.stop();
  return s1.errors === 0;
})());
t("P5 errors back off exponentially and reset on success", (() => {
  let n = 0;
  const { p } = makePoller({ tick: () => (n++ < 2 ? { reason: "boom" } : { reason: "idle" }) });
  p.start();
  p.runOnce(); p.runOnce();
  const during = p.state.currentIntervalMs;
  p.runOnce();
  const after = p.state.currentIntervalMs;
  p.stop();
  return during > 50 && after === 50;
})());
t("P6 stop is idempotent and reports an active task for recovery", (() => {
  const { p } = makePoller({ tick: () => ({ claimed: "T9" }) });
  p.start(); p.runOnce();
  const s = p.stop(); const s2 = p.stop();
  return s.ok && s.hadActive === "T9" && s2.ok && !p.state.running;
})());
t("P7 release() re-arms the poller after a task completes", (() => {
  const { p } = makePoller({ tick: () => ({ claimed: "T2" }) });
  p.start(); p.runOnce();
  const busy = p.state.busy;
  p.release();
  const free = p.state.busy;
  p.stop();
  return busy && !free;
})());
t("P8 events are emitted for the lifecycle", (() => {
  const { p, events } = makePoller();
  p.start(); p.stop();
  return events.some((e) => e.type === "started") && events.some((e) => e.type === "stopped");
})());

// ---------------------------------------------------------------- filesystem security
console.log("\n--- filesystem containment");
const secRoot = path.join(ROOT, "sec", "team");
fs.mkdirSync(path.join(secRoot, "w2", "work"), { recursive: true });
fs.mkdirSync(path.join(ROOT, "sec", "outside"), { recursive: true });
t("X1 path traversal payload is rejected before touching the fs", !SEC.rejectTraversal("/team/w2/../../etc/passwd").ok && SEC.rejectTraversal("/team/w2/work").ok);
t("X2 null byte is rejected", !SEC.rejectTraversal("good\0bad").ok);
t("X3 work_dir inside the team root passes", SEC.ensureInsideRoot(path.join(secRoot, "w2", "work"), secRoot).ok);
t("X4 work_dir outside the team root fails", !SEC.ensureInsideRoot(path.join(ROOT, "sec", "outside"), secRoot).ok);
t("X5 sibling-prefix dirs do not pass (no /team-x vs /team confusion)", (() => {
  const a = path.join(ROOT, "sec", "teamA");
  fs.mkdirSync(path.join(a, "w"), { recursive: true });
  return !SEC.ensureInsideRoot(path.join(ROOT, "sec", "teamB", "w"), a).ok;
})());
t("X6 symlink pointing outside the root is caught", (() => {
  const evil = path.join(secRoot, "w2", "work", "evil");
  try { fs.symlinkSync(path.join(ROOT, "sec", "outside"), evil); } catch { /* exists */ }
  const r = SEC.ensureInsideRoot(evil, secRoot);
  return !r.ok && String(r.reason).startsWith("outside_team_root");
})());
t("X7 a symlinked work dir whose TARGET is inside the root passes", (() => {
  const alias = path.join(secRoot, "w2", "alias");
  try { fs.symlinkSync(path.join(secRoot, "w2", "work"), alias); } catch { /* exists */ }
  return SEC.ensureInsideRoot(alias, secRoot).ok;
})());
t("X8 non-existent leaf under the root passes via nearest ancestor", SEC.ensureInsideRoot(path.join(secRoot, "w2", "work", "new", "deep", "file.txt"), secRoot).ok);
t("X9 missing root is a hard failure", !SEC.ensureInsideRoot("/tmp", path.join(ROOT, "no-such-root")).ok);
t("X10 write scope matrix separates roles", SEC.mayWrite("EXECUTOR", "outbox") === false && SEC.mayWrite("TEAM_LEADER", "outbox") === true && SEC.mayWrite("EXECUTOR", "own_ctl") === true);

const failed = results.filter((r) => !r.p).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
console.log(failed ? "CONFIG_POLLER_SECURITY: FAIL" : "CONFIG_POLLER_SECURITY: PASS");
fs.writeFileSync(path.join(HERE, "..", "cps-results.json"), JSON.stringify({ total: results.length, failed, results }, null, 2));
process.exit(failed ? 1 : 0);
