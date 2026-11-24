#!/usr/bin/env node
/**
 * rebuild.mjs — persistence / disaster recovery, proven offline (RB1–RB11).
 *
 * Rebuilds a whole team root from nothing but its config + packaged runtime, runs a task through it,
 * backs it up, restores into a *different* root, and proves the restored copy is byte-identical where
 * it matters and still resolves identities. Also proves nothing permanent lives in /tmp.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.join(HERE, "..");
const SRC = path.join(REPO, "src");
const BASE = path.dirname(runRoot(HERE, "tmp-rebuild"));
const ROOT = path.join(BASE, "root-a");
const ROOT2 = path.join(BASE, "root-b");
fs.rmSync(BASE, { recursive: true, force: true });

const P = await import(pathToFileURL(path.join(SRC, "protocol.ts")).href);
const R = await import(pathToFileURL(path.join(SRC, "runtime-config.ts")).href);
const J = await import(pathToFileURL(path.join(SRC, "journal.ts")).href);
const C = await import(pathToFileURL(path.join(SRC, "commit.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};
const sha = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const script = (n) => path.join(REPO, "tools", "polaris", n);

// RB1 — build a root from config only
const w = (n) => path.join(ROOT, `w${n}`);
const members = {};
for (const [id, role, name] of [["w1", "TEAM_LEADER", "lead"], ["w2", "EXECUTOR", "x2"], ["w3", "EXECUTOR", "x3"]]) {
  const n = id.slice(1);
  for (const d of ["inbox", "state", "result"]) fs.mkdirSync(path.join(w(n), "ctl", d), { recursive: true });
  fs.mkdirSync(path.join(w(n), "work"), { recursive: true });
  fs.writeFileSync(path.join(w(n), "ctl", "role.json"), JSON.stringify({ worker_id: id, role }));
  members[id] = { worker_id: id, role, display_name: `⭐${name}`, ctl_dir: path.join(w(n), "ctl"), work_dir: path.join(w(n), "work") };
}
const teamPath = path.join(ROOT, "config", "team.json");
fs.mkdirSync(path.dirname(teamPath), { recursive: true });
fs.writeFileSync(teamPath, JSON.stringify({ schema: "swarm.team/v1", team_id: "T-RB", name: "RB", sign: "⭐", members }, null, 2));
const cfgr = R.validateConfig({
  schema: "swarm.runtime-config/v1", version: 1, team_id: "T-RB",
  team_file: path.join(ROOT, "config", "team.json"),
  policy_file: path.join(ROOT, "config", "model-policy.json"),
  poll_ms: 500, sync_ms: 1000, members: Object.values(members),
});
R.writeConfigAtomic(path.join(ROOT, "config", "swarm-runtime.json"), { ...cfgr.config, members: Object.values(members) });
t("RB1 a team root is reproducible from config alone", cfgr.ok === true && !!cfgr.config, (cfgr.errors ?? []).join(","));

// RB2 — identity resolves from the filesystem, per worker, without env vars
let ids = 0;
for (const id of ["w1", "w2", "w3"]) {
  const r = R.resolveMe(path.join(ROOT, "config", "swarm-runtime.json"), members[id].work_dir);
  if (r.ok && r.me.worker_id === id && r.me.role === members[id].role) ids++;
}
t("RB2 every worker resolves its own identity from its work dir", ids === 3, `${ids}/3`);

// RB3 — a run written into the root leaves durable state (no /tmp)
const journal = new J.Journal(path.join(members.w2.ctl_dir, "journal.ndjson"));
const at = J.newAttemptId();
const task = P.makeTask({
  task_id: "RB-T1", parent_task_id: "RB-ROOT", root_task_id: "RB-ROOT", run_id: "rb", team_id: "T-RB",
  assigned_by: { worker_id: "w1", role: "TEAM_LEADER" }, assigned_to: { worker_id: "w2", role: "EXECUTOR" },
  objective: "persist", acceptance_criteria: ["x"], work_dir: members.w2.work_dir,
});
journal.append({ type: "claimed", task_id: "RB-T1", attempt_id: at, worker_id: "w2" });
const c = C.commitResult(members.w2.ctl_dir, "RB-T1", at, "w2", { success: true, summary: "ok", artifacts: [] }, journal, { task });
t("RB3 a completion is committed durably inside the root", c.ok === true && fs.existsSync(C.resultPath(members.w2.ctl_dir, "RB-T1")));

// RB4 — packaged scripts exist and are real files (no symlink indirection anywhere)
const wanted = ["polaris.sh", "start-polaris", "stop-polaris", "status-polaris", "verify-polaris", "doctor-polaris", "backup-polaris"];
const missing = wanted.filter((n) => !fs.existsSync(script(n)));
const links = wanted.filter((n) => fs.existsSync(script(n)) && fs.lstatSync(script(n)).isSymbolicLink());
t("RB4 every operator script is present and a regular file", missing.length === 0 && links.length === 0, `missing=${missing.join(",") || "-"} links=${links.join(",") || "-"}`);

// RB5 — the scripts reject a root that has never been started, without crashing
const run = (n, root, args = []) => {
  try {
    return { code: 0, out: execFileSync("bash", [script(n), ...args], { encoding: "utf8", env: { ...process.env, POLARIS_ROOT: root }, timeout: 60000 }) };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};
const v = run("verify-polaris", ROOT);
t("RB5 verify fails cleanly on a root with no live sessions", v.code !== 0 && !/Traceback|Cannot find module|command not found/.test(v.out), `exit=${v.code}`);

// RB6 — backup produces a restorable archive plus a checksum manifest
const b = run("backup-polaris", ROOT);
const bdir = (b.out.match(/backup: (\S+)/) ?? [])[1];
t("RB6 backup writes a dated copy with a checksum manifest", !!bdir && fs.existsSync(path.join(bdir, "SHA256SUMS")), bdir ?? b.out.slice(0, 80));

// RB7 — restore into a DIFFERENT root and verify the checksums
fs.mkdirSync(ROOT2, { recursive: true });
const sums = fs.readFileSync(path.join(bdir, "SHA256SUMS"), "utf8").trim().split("\n");
let okSum = 0;
for (const line of sums) {
  const [h, rel] = line.trim().split(/\s+/);
  const f = path.join(bdir, rel.replace(/^\.\//, ""));
  if (fs.existsSync(f) && sha(f) === h) okSum++;
}
const archive = (sums[0] ?? "").trim().split(/\s+/).pop();
execFileSync("tar", ["-xzf", path.join(bdir, archive), "-C", ROOT2]);
execFileSync("cp", ["-a", path.join(bdir, "team.json"), path.join(ROOT2, "config", "team.json")]);
execFileSync("cp", ["-a", path.join(ROOT, "config", "swarm-runtime.json"), path.join(ROOT2, "config", "swarm-runtime.json")]);
t("RB7 the archive matches its checksum and restores a full tree", sums.length > 0 && okSum === sums.length && fs.existsSync(path.join(ROOT2, "w2", "ctl", "result", "RB-T1.json")), `${okSum}/${sums.length}`);

// RB8 — the restored copy still resolves identity and can read its own journal/result
// Restoring to a different path is supported, but the runtime config carries absolute paths, so the
// operator must repoint it. The test does exactly that and then proves the tree is usable.
const cfgA = JSON.parse(fs.readFileSync(path.join(ROOT2, "config", "swarm-runtime.json"), "utf8"));
const remap = (p) => p.replace(ROOT, ROOT2);
const wc = R.writeConfigAtomic(path.join(ROOT2, "config", "swarm-runtime.json"), {
  ...cfgA, version: cfgA.version + 1, // the writer only moves a config forward; a same-version write is refused
 team_file: remap(cfgA.team_file), policy_file: remap(cfgA.policy_file),
  members: cfgA.members.map((m) => ({ ...m, ctl_dir: remap(m.ctl_dir), work_dir: remap(m.work_dir) })),
});
const restored2 = R.resolveMe(path.join(ROOT2, "config", "swarm-runtime.json"), path.join(ROOT2, "w2", "work"));
t("RB8a repointing a restored root is an explicit, accepted write", wc.ok === true, wc.reason ?? "");
const j2 = new J.Journal(path.join(ROOT2, "w2", "ctl", "journal.ndjson")).readAll();
const r2 = JSON.parse(fs.readFileSync(C.resultPath(path.join(ROOT2, "w2", "ctl"), "RB-T1"), "utf8"));
t("RB8 the restored root resolves identity, journal and result", restored2.ok && j2.length >= 1 && r2.task_id === "RB-T1", `journal=${j2.length} ${restored2.ok ? "" : restored2.reason + " " + (restored2.errors ?? []).join(",")}`);

// RB8b — an archive covers every worker that exists, not a hard-coded four
execFileSync("tar", ["-tzf", path.join(bdir, archive)], { encoding: "utf8" }).split("\n").filter(Boolean);
const listing = execFileSync("tar", ["-tzf", path.join(bdir, archive)], { encoding: "utf8" });
t("RB8b the archive covers every member present", ["w1", "w2", "w3"].every((x) => listing.includes(`${x}/ctl/`)) && !listing.includes("w4/"), `${listing.split("\n").length} entries`);

// RB9 — a second restore onto the same root is additive, never destructive
const before = sha(C.resultPath(path.join(ROOT2, "w2", "ctl"), "RB-T1"));
execFileSync("tar", ["-xzf", path.join(bdir, archive), "-C", ROOT2]);
t("RB9 restoring twice does not alter an existing result", sha(C.resultPath(path.join(ROOT2, "w2", "ctl"), "RB-T1")) === before);

// RB10 — no durable state points at /tmp
const offenders = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f);
    else if (/\.(json|ndjson)$/.test(e.name)) {
      let s = "";
      try { s = fs.readFileSync(f, "utf8"); } catch { continue; }
      if (/\/tmp\//.test(s)) offenders.push(path.relative(ROOT, f));
    }
  }
};
walk(ROOT);
t("RB10 no durable file references /tmp", offenders.length === 0, offenders.slice(0, 3).join(","));

// RB11 — the model policy survives the round trip unchanged
const pol = { schema: "swarm.model-policy/v2", policy_version: 10, provider: "free-pi", model: "deepseek-v4.1-flash", thinking_level: "off", source: "set" };
fs.writeFileSync(path.join(ROOT, "config", "model-policy.json"), JSON.stringify(pol, null, 2));
const b2 = (run("backup-polaris", ROOT).out.match(/backup: (\S+)/) ?? [])[1];
const ex2 = path.join(BASE, "extract-policy");
fs.mkdirSync(ex2, { recursive: true });
const arc2 = fs.readdirSync(b2).find((f) => f.endsWith(".tar.gz"));
execFileSync("tar", ["-xzf", path.join(b2, arc2), "-C", ex2]);
const pol2 = JSON.parse(fs.readFileSync(path.join(ex2, "config", "model-policy.json"), "utf8"));
t("RB11 the model policy round-trips without drift", pol2.policy_version === 10 && pol2.thinking_level === "off" && pol2.model === pol.model);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "REBUILD: FAIL" : "REBUILD: PASS");
process.exit(failed.length ? 1 : 0);
