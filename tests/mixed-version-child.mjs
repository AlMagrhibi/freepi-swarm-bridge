#!/usr/bin/env node
/**
 * mixed-version-child.mjs — one step of the multi-process compatibility test, run as its own OS
 * process so the two protocol versions never share memory.
 *
 * usage: mixed-version-child.mjs <mode> <root> [args...]
 *   delegate <root>  — p0.3.7 leader dispatches MX-MP-1 to w2
 *   claim    <root>  — p0.4.2 executor claims it, writes the attempt binding to binding.json
 *   finish   <root>  — p0.4.2 executor reads binding.json, accepts the marker, commits once
 *   collect  <root>  — p0.3.7 leader collects the root
 * Each mode prints a single JSON line on stdout.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const NEW = path.join(HERE, "..", "src");
const OLD = path.join(HERE, "fixtures", "p037");

const [, , mode, root] = process.argv;
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const team = read(path.join(root, "team.json"));
const w = (n) => ({ ctl: path.join(root, n, "ctl"), work: path.join(root, n, "work") });
const W = { w1: w("w1"), w2: w("w2") };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (mode === "delegate") {
  const { SwarmBridge } = await import(pathToFileURL(path.join(OLD, "bridge-v030.ts")).href);
  const leader = SwarmBridge.load({ workerId: "w1", sessionId: "mp-leader", ctlDir: W.w1.ctl, team }).bridge;
  const r = leader.delegate({
    root_task_id: "ROOT-MP", run_id: "run-mp", task_id: "MX-MP-1", parent_task_id: "ROOT-MP",
    target: "w2", objective: "multi-process mixed version", acceptance_criteria: ["file exists"],
    dependencies: [], max_attempts: 1, work_dir: W.w2.work,
  });
  out({ ok: r.ok, version: SwarmBridge.load({ workerId: "w1", sessionId: "mp-leader", ctlDir: W.w1.ctl, team }).bridge ? "p0.3.7" : "?" });
} else if (mode === "claim") {
  const { SwarmBridge } = await import(pathToFileURL(path.join(NEW, "bridge-v030.ts")).href);
  const J = await import(pathToFileURL(path.join(NEW, "journal.ts")).href);
  const M = await import(pathToFileURL(path.join(NEW, "marker.ts")).href);
  const exec = SwarmBridge.load({ workerId: "w2", sessionId: "mp-exec", ctlDir: W.w2.ctl, team }).bridge;
  const c = exec.claimNext();
  if (!c.claimed) {
    out({ ok: false, reason: c.rejected ?? "no_task" });
  } else {
    const binding = {
      task_id: c.claimed.task_id,
      attempt_id: J.newAttemptId(),
      worker_id: "w2",
      run_key: M.newRunKey(),
      work_dir: W.w2.work,
      started_at: Date.now(),
    };
    const j = new J.Journal(path.join(W.w2.ctl, "journal.ndjson"));
    j.append({ type: "claimed", task_id: binding.task_id, attempt_id: binding.attempt_id, worker_id: "w2", root_task_id: c.claimed.root_task_id });
    j.append({ type: "started", task_id: binding.task_id, attempt_id: binding.attempt_id, worker_id: "w2" });
    fs.writeFileSync(path.join(root, "binding.json"), JSON.stringify(binding));
    out({ ok: true, task_id: binding.task_id, attempt_id: binding.attempt_id, run_key: binding.run_key.slice(0, 6), version: c.claimed.schema });
  }
} else if (mode === "finish") {
  const { SwarmBridge } = await import(pathToFileURL(path.join(NEW, "bridge-v030.ts")).href);
  const J = await import(pathToFileURL(path.join(NEW, "journal.ts")).href);
  const M = await import(pathToFileURL(path.join(NEW, "marker.ts")).href);
  const C = await import(pathToFileURL(path.join(NEW, "commit.ts")).href);
  const binding = read(path.join(root, "binding.json"));
  fs.mkdirSync(binding.work_dir, { recursive: true });
  fs.writeFileSync(path.join(binding.work_dir, "value.txt"), "MP-VALUE-8812\n");
  fs.writeFileSync(path.join(binding.work_dir, M.MARKER_FILE), JSON.stringify({
    task_id: binding.task_id, attempt_id: binding.attempt_id, worker_id: binding.worker_id,
    run_key: binding.run_key, status: "success", summary: "wrote value.txt", artifacts: ["value.txt"],
  }));
  const r = M.readMarker(binding);
  if (!r.ok) {
    out({ ok: false, reason: `marker:${r.reason}` });
  } else {
    const taskEnv = JSON.parse(fs.readFileSync(path.join(W.w2.ctl, "state", `${binding.task_id}.json`), "utf8"));
    const j = new J.Journal(path.join(W.w2.ctl, "journal.ndjson"));
    const payload = { success: r.accepted.status === "success", summary: r.accepted.summary, artifacts: r.accepted.artifacts };
    const a = C.commitResult(W.w2.ctl, binding.task_id, binding.attempt_id, "w2", payload, j, { task: taskEnv });
    const b = C.commitResult(W.w2.ctl, binding.task_id, binding.attempt_id, "w2", payload, j, { task: taskEnv });
    const exec = SwarmBridge.load({ workerId: "w2", sessionId: "mp-exec", ctlDir: W.w2.ctl, team }).bridge;
    exec.complete(binding.task_id, { success: true, summary: payload.summary, artifacts: payload.artifacts, checks: [] });
    C.closeState(W.w2.ctl, binding.task_id, true);
    M.consumeMarker(binding.work_dir);
    out({ ok: a.ok && !a.duplicate, second_is_duplicate: b.duplicate === true, reason: a.reason ?? null });
  }
} else if (mode === "collect") {
  const { SwarmBridge } = await import(pathToFileURL(path.join(OLD, "bridge-v030.ts")).href);
  const leader = SwarmBridge.load({ workerId: "w1", sessionId: "mp-leader", ctlDir: W.w1.ctl, team }).bridge;
  let agg;
  try {
    agg = leader.collectRoot("ROOT-MP");
  } catch (e) {
    agg = { error: String(e.message ?? e) };
  }
  const rf = path.join(W.w2.ctl, "result", "MX-MP-1.json");
  const onDisk = fs.existsSync(rf) ? read(rf) : null;
  out({
    status: agg.status, completed: agg.completed, child: agg.children?.[0]?.task_id ?? null,
    result_schema: onDisk?.schema ?? null, result_success: onDisk?.success ?? null,
    state: JSON.parse(fs.readFileSync(path.join(W.w2.ctl, "state", "MX-MP-1.json"), "utf8")).status,
  });
} else {
  out({ ok: false, reason: `unknown mode ${mode}` });
  process.exit(2);
}
