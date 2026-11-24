#!/usr/bin/env node
/**
 * durable-paths.mjs — proves the runtime can live on a permanent path, and refuses to pretend
 * it does when the layout is wrong (DP1–DP14).
 *
 * Why: after a host reboot wiped /tmp, the whole live team was gone while the code was fine.
 * The fix is not "be careful" — it is that the identity resolution only accepts a stable
 * sibling layout, that paths in the config must be absolute, and that on-disk state survives a
 * process restart because it is journalled and re-readable, not held in memory.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const R = await import(pathToFileURL(path.join(SRC, "runtime-config.ts")).href);
const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);

const ROOT = runRoot(HERE, "tmp-paths");
fs.rmSync(ROOT, { recursive: true, force: true });

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const mk = (root) => {
  const members = ["w1", "w2", "w3", "w4"].map((w, i) => ({
    worker_id: w,
    role: i === 0 ? "TEAM_LEADER" : "EXECUTOR",
    work_dir: path.join(root, w, "work"),
    ctl_dir: path.join(root, w, "ctl"),
  }));
  for (const m of members) {
    fs.mkdirSync(m.work_dir, { recursive: true });
    for (const d of ["inbox", "state", "result"]) fs.mkdirSync(path.join(m.ctl_dir, d), { recursive: true });
  }
  const cfg = {
    schema: "swarm.runtime-config/v1",
    version: 1,
    team_id: "T01",
    team_file: path.join(root, "team.json"),
    policy_file: path.join(root, "model-policy.json"),
    poll_ms: 2000,
    sync_ms: 30000,
    members,
  };
  fs.writeFileSync(path.join(root, "team.json"), JSON.stringify({ schema: "swarm.team/v1", team_id: "T01", members: {} }));
  fs.writeFileSync(path.join(root, "model-policy.json"), "{}");
  const cfgPath = path.join(root, "swarm-runtime.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return { cfg, cfgPath, members };
};

// DP1 — the config path is derived from HOME, so a permanent runtime keeps a permanent config
const home = path.join(ROOT, "home");
t("DP1 defaultConfigPath is <home>/.free-pi/agent/swarm-runtime.json",
  R.defaultConfigPath(home) === path.join(home, ".free-pi", "agent", "swarm-runtime.json"));

// DP2 — a permanent absolute layout resolves to the right member
const a = mk(path.join(ROOT, "a"));
const r1 = R.resolveMe(a.cfgPath, a.members[1].work_dir);
t("DP2 resolveMe matches the member by its absolute work dir", r1.ok && r1.me.worker_id === "w2");

// DP3 — identity survives a symlinked workspace (realpath is used, not the raw string)
const link = path.join(ROOT, "link-w3");
fs.symlinkSync(a.members[2].work_dir, link);
const r2 = R.resolveMe(a.cfgPath, link);
t("DP3 resolveMe resolves symlinked work dirs (realpath, reload-stable)", r2.ok && r2.me.worker_id === "w3");

// DP4 — a ctl dir anywhere else is refused, not silently accepted
const b = mk(path.join(ROOT, "b"));
b.cfg.members[0].ctl_dir = path.join(ROOT, "somewhere-else");
fs.writeFileSync(b.cfgPath, JSON.stringify(b.cfg));
const r3 = R.resolveMe(b.cfgPath, b.members[0].work_dir);
t("DP4 a ctl dir that is not <worker>/ctl is refused", r3.ok === false && /ctl_layout_mismatch/.test(r3.reason ?? ""), r3.reason);

// DP5 — relative paths are rejected outright: they are how state ends up in /tmp
const c = structuredClone(a.cfg);
c.members[1].work_dir = "relative/work";
fs.writeFileSync(a.cfgPath, JSON.stringify(c));
const r4 = R.resolveMe(a.cfgPath, a.members[1].work_dir);
t("DP5 a relative work_dir is refused (bad_work_dir)", r4.ok === false && (r4.errors ?? []).some((e) => e.startsWith("bad_work_dir")), (r4.errors ?? []).join(","));

// DP6 — duplicate work dirs would make identity ambiguous
const d = structuredClone(a.cfg);
d.members[2].work_dir = d.members[1].work_dir;
fs.writeFileSync(a.cfgPath, JSON.stringify(d));
const r5 = R.resolveMe(a.cfgPath, a.members[1].work_dir);
t("DP6 duplicate work dirs are refused", r5.ok === false && (r5.errors ?? []).some((e) => e.startsWith("duplicate_work_dir")));

// DP7 — exactly one leader
const e = structuredClone(a.cfg);
e.members[1].role = "TEAM_LEADER";
fs.writeFileSync(a.cfgPath, JSON.stringify(e));
const r6 = R.resolveMe(a.cfgPath, a.members[1].work_dir);
t("DP7 two leaders are refused", r6.ok === false && (r6.errors ?? []).some((x) => x.startsWith("need_exactly_one_leader")));

// DP8 — restore the good config, then check atomic writes refuse a stale version
fs.writeFileSync(a.cfgPath, JSON.stringify(a.cfg, null, 2));
const w1 = R.writeConfigAtomic(a.cfgPath, { ...a.cfg, version: 2, poll_ms: 2500 });
const w2 = R.writeConfigAtomic(a.cfgPath, { ...a.cfg, version: 2, poll_ms: 2600 });
t("DP8 config updates are atomic and monotonic (stale version refused)",
  w1.ok === true && w2.ok === false && /stale_version/.test(w2.reason ?? ""), w2.reason);

// DP9 — the written file is valid JSON and keeps 0600
const st = fs.statSync(a.cfgPath);
t("DP9 the config file stays 0600 and parses", (st.mode & 0o777) === 0o600 && JSON.parse(fs.readFileSync(a.cfgPath, "utf8")).version === 2);

// DP10 — state on disk survives a "restart": a second Journal instance sees every record
const jf = path.join(a.members[1].ctl_dir, "journal.ndjson");
const j1 = new J.Journal(jf);
const attempt = J.newAttemptId();
j1.append({ type: "claimed", task_id: "T-A", attempt_id: attempt, worker_id: "w2" });
j1.append({ type: "started", task_id: "T-A", attempt_id: attempt, worker_id: "w2" });
j1.append({ type: "completed", task_id: "T-A", attempt_id: attempt, worker_id: "w2", idempotency_key: J.completionKey("T-A", attempt, "abcdef12"), digest: "abcdef12" });
const j2 = new J.Journal(jf);
t("DP10 a fresh process re-reads the same durable journal", j2.readAll().length === 3 && j2.view().size === 1 && j2.attemptOf("T-A") === attempt);

// DP11 — the completion key survives as one record, so a replay after restart is a no-op
const j3 = new J.Journal(jf);
t("DP11 the completion key is durable across restarts", j3.hasCompletion("T-A", attempt, "abcdef12") === true);

// DP12 — no runtime path points into /tmp
const bad = a.cfg.members.filter((m) => m.work_dir.startsWith("/tmp") || m.ctl_dir.startsWith("/tmp"));
t("DP12 the permanent layout never points into /tmp", bad.length === 0);

// DP13 — the journal file is append-only on disk (no rewrite of prior lines)
const before = fs.readFileSync(jf, "utf8");
j1.append({ type: "noted", task_id: "T-A", attempt_id: attempt, worker_id: "w2" });
const after = fs.readFileSync(jf, "utf8");
t("DP13 appending never rewrites existing journal lines", after.startsWith(before) && after.length > before.length);

// DP14 — a corrupt trailing line does not destroy earlier records (crash mid-write)
fs.appendFileSync(jf, '{"type":"completed","task_id":"T-A"');
const j4 = new J.Journal(jf);
t("DP14 a torn final line is skipped, earlier records are kept", j4.readAll().length === 4);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "DURABLE_PATHS: FAIL" : "DURABLE_PATHS: PASS");
process.exit(failed.length ? 1 : 0);
