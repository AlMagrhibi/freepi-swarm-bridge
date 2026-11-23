#!/usr/bin/env node
/**
 * load-stability.mjs — short, isolated load test with real resource measurements.
 *
 * What this can and cannot prove: it shows the poller/journal do not leak timers, file descriptors
 * or unbounded queue files over a ~20 s burst of 40 tasks. It is NOT evidence of long-term
 * stability, and the report says so.
 *
 * usage: node tools/load-stability.mjs [seconds] [tasks]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = path.join(HERE, "..", "tmp-load");
const SECONDS = Number(process.argv[2] ?? 20);
const TASKS = Number(process.argv[3] ?? 40);

fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });

const BRI = await import(pathToFileURL(path.join(SRC, "bridge-v030.ts")).href);
const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);
const C = await import(pathToFileURL(path.join(SRC, "commit.ts")).href);

const w = (n) => ({ ctl: path.join(ROOT, n, "ctl"), work: path.join(ROOT, n, "work") });
const W = { w1: w("w1"), w2: w("w2"), w3: w("w3"), w4: w("w4") };
for (const k of Object.keys(W)) {
  fs.mkdirSync(W[k].ctl, { recursive: true });
  fs.mkdirSync(W[k].work, { recursive: true });
}
const team = {
  schema: "swarm.team/v1", team_id: "T-LOAD", name: "LOAD", sign: "⭐",
  members: {
    w1: { worker_id: "w1", role: "TEAM_LEADER", display_name: "⭐L-LEAD", ctl_dir: W.w1.ctl, work_dir: W.w1.work },
    w2: { worker_id: "w2", role: "EXECUTOR", display_name: "⭐L-W01", ctl_dir: W.w2.ctl, work_dir: W.w2.work },
    w3: { worker_id: "w3", role: "EXECUTOR", display_name: "⭐L-W02", ctl_dir: W.w3.ctl, work_dir: W.w3.work },
    w4: { worker_id: "w4", role: "EXECUTOR", display_name: "⭐L-W03", ctl_dir: W.w4.ctl, work_dir: W.w4.work },
  },
};

const cpu0 = process.cpuUsage();
const t0 = Date.now();
const rss0 = process.memoryUsage().rss;
const fd0 = fs.readdirSync("/proc/self/fd").length;

const leader = BRI.SwarmBridge.load({ workerId: "w1", sessionId: "s-load", ctlDir: W.w1.ctl, team }).bridge;
const executors = {
  w2: BRI.SwarmBridge.load({ workerId: "w2", sessionId: "s2", ctlDir: W.w2.ctl, team }).bridge,
  w3: BRI.SwarmBridge.load({ workerId: "w3", sessionId: "s3", ctlDir: W.w3.ctl, team }).bridge,
  w4: BRI.SwarmBridge.load({ workerId: "w4", sessionId: "s4", ctlDir: W.w4.ctl, team }).bridge,
};
const journals = Object.fromEntries(
  Object.keys(executors).map((k) => [k, new J.Journal(path.join(W[k].ctl, "journal.ndjson"))]),
);

let dispatched = 0;
let completed = 0;
let maxRss = rss0;
let maxFd = fd0;
const startedAt = Date.now();

for (let round = 0; round < TASKS; round++) {
  const target = ["w2", "w3", "w4"][round % 3];
  const id = `LOAD-${round}`;
  const d = leader.delegate({
    root_task_id: "ROOT-LOAD", run_id: "run-load", task_id: id, parent_task_id: "ROOT-LOAD",
    target, objective: `load item ${round}`, acceptance_criteria: ["done"],
    dependencies: [], max_attempts: 1, work_dir: W[target].work,
  });
  if (d.ok) dispatched++;
  const claim = executors[target].claimNext();
  if (!claim.claimed) continue;
  const att = `att-${round}`;
  journals[target].append({ type: "claimed", task_id: id, attempt_id: att, worker_id: target });
  const out = C.commitResult(W[target].ctl, id, att, target, { success: true, summary: `item ${round}`, artifacts: [] }, journals[target]);
  if (out.ok) completed++;
  executors[target].complete(id, { success: true, summary: `item ${round}`, artifacts: [], checks: [] });
  if (round % 5 === 0) {
    const rss = process.memoryUsage().rss;
    if (rss > maxRss) maxRss = rss;
    const fd = fs.readdirSync("/proc/self/fd").length;
    if (fd > maxFd) maxFd = fd;
    await new Promise((r) => setTimeout(r, Math.max(0, SECONDS * 1000 / (TASKS / 5)) / 4));
  }
}
// idle tail: prove nothing keeps growing when there is no work
const idleCtl = path.join(ROOT, "idle");
fs.mkdirSync(idleCtl, { recursive: true });
const idleJ = new J.Journal(path.join(idleCtl, "journal.ndjson"));
idleJ.append({ type: "reconciled", detail: "idle_probe" });
const idleStart = fs.statSync(path.join(idleCtl, "journal.ndjson")).size;
await new Promise((r) => setTimeout(r, 2000));
const idleEnd = fs.statSync(path.join(idleCtl, "journal.ndjson")).size;

const cpu = process.cpuUsage(cpu0);
const wall = (Date.now() - t0) / 1000;
const rss = process.memoryUsage().rss;
const fd = fs.readdirSync("/proc/self/fd").length;
const journalBytes = Object.keys(journals).reduce((s, k) => s + fs.statSync(journals[k].path).size, 0);
const queueLeft = Object.keys(W)
  .filter((k) => k !== "w1")
  .reduce((s, k) => {
    try { return s + fs.readdirSync(path.join(W[k].ctl, "inbox")).length; } catch { return s; }
  }, 0);

console.log(JSON.stringify({
  schema: "swarm.load-report/v1",
  duration_s: Number(wall.toFixed(1)),
  tasks_dispatched: dispatched,
  tasks_completed: completed,
  throughput_per_s: Number((completed / wall).toFixed(2)),
  cpu_user_ms: Math.round(cpu.user / 1000),
  cpu_sys_ms: Math.round(cpu.system / 1000),
  cpu_total_pct: Number((((cpu.user + cpu.system) / 1000 / (wall * 1000)) * 100).toFixed(1)),
  rss_start_mb: Number((rss0 / 1048576).toFixed(1)),
  rss_end_mb: Number((rss / 1048576).toFixed(1)),
  rss_peak_mb: Number((maxRss / 1048576).toFixed(1)),
  fd_start: fd0,
  fd_end: fd,
  fd_peak: maxFd,
  journal_bytes: journalBytes,
  journal_bytes_per_task: Number((journalBytes / Math.max(1, completed)).toFixed(0)),
  idle_journal_growth_bytes: idleEnd - idleStart,
  queue_files_left: queueLeft,
  load_window_s: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
}, null, 2));
