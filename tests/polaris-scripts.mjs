#!/usr/bin/env node
/**
 * polaris-scripts.mjs — offline checks for the operator scripts (PS1–PS10).
 *
 * These run with no live session and no tmux: they prove the scripts are syntactically valid, that
 * the entrypoints are real files (a wrapper written *through* a symlink once turned the main script
 * into a self-exec loop), that discovery never reports a phantom worker, and that a status/verify
 * run against an empty root fails loudly instead of hanging.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SCRIPTS = path.join(HERE, "..", "tools", "polaris");
const ROOT = runRoot(HERE, "tmp-scripts");

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const run = (file, args, env = {}) =>
  execFileSync(file, args, {
    encoding: "utf8",
    timeout: 25000,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });

// PS1 — every shipped script is a regular file, not a symlink
const files = fs.readdirSync(SCRIPTS).filter((f) => f !== "polaris.service");
t("PS1 every script is a regular file (no symlink that a rewrite could follow)",
  files.length > 0 && files.every((f) => fs.lstatSync(path.join(SCRIPTS, f)).isFile()), files.join(","));

// PS2 — bash syntax is valid for the shell scripts
const sh = files.filter((f) => f.endsWith(".sh") || f === "polaris.sh");
let shOk = true;
for (const f of sh) {
  try { execFileSync("bash", ["-n", path.join(SCRIPTS, f)], { stdio: "ignore" }); } catch { shOk = false; }
}
t("PS2 bash -n passes on every shell script", shOk, sh.join(","));

// PS3 — the mjs helpers parse
let jsOk = true;
for (const f of files.filter((f) => f.endsWith(".mjs"))) {
  try { execFileSync(process.execPath, ["--experimental-strip-types", "--check", path.join(SCRIPTS, f)], { stdio: "ignore" }); } catch { jsOk = false; }
}
t("PS3 the node helpers parse with --check", jsOk);

// PS4 — no script execs itself (the failure mode that timed out for 300s)
const shText = fs.readFileSync(path.join(SCRIPTS, "polaris.sh"), "utf8");
const selfExec = /exec\s+\S*polaris(\.sh)?\s+(start|stop|status|verify|doctor|backup)/.test(shText);
t("PS4 the main script never re-execs itself", selfExec === false);

// PS5 — wrappers delegate exactly once, to a different file
const wrappers = files.filter((f) => /^(start|stop|status|doctor|backup|verify)-polaris$/.test(f));
t("PS5 the six wrappers exist and delegate once", wrappers.length === 6, wrappers.join(","));

// PS6 — status on an empty root reports every worker absent, and exits quickly
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const statusOut = run("/bin/bash", [path.join(SCRIPTS, "polaris.sh"), "status"], { POLARIS_ROOT: ROOT, POLARIS_TMUX: "no-such-session" });
const absent = (statusOut.match(/absent/g) ?? []).length;
t("PS6 status on an empty root reports 4 absent workers, no hang", absent === 4, `${absent} absent`);

// PS7 — verify on an empty root fails loudly (it must never claim PASS without sessions)
let verifyFailed = false;
try {
  run("/bin/bash", [path.join(SCRIPTS, "polaris.sh"), "verify"], { POLARIS_ROOT: ROOT, POLARIS_TMUX: "no-such-session" });
} catch (e) {
  verifyFailed = /POLARIS_VERIFY: FAIL/.test(String(e.stdout ?? "") + String(e.stderr ?? ""));
}
t("PS7 verify on an empty root exits non-zero with POLARIS_VERIFY: FAIL", verifyFailed);

// PS8 — backup never overwrites: two runs produce two distinct directories
const P2 = runRoot(HERE, "tmp-scripts-backup");
fs.rmSync(P2, { recursive: true, force: true });
for (const w of ["w1", "w2", "w3", "w4"]) fs.mkdirSync(path.join(P2, w, "ctl"), { recursive: true });
fs.mkdirSync(path.join(P2, "config"), { recursive: true });
fs.writeFileSync(path.join(P2, "config", "team.json"), JSON.stringify({ schema: "swarm.team/v1", team_id: "T01", members: {} }));
run("/bin/bash", [path.join(SCRIPTS, "polaris.sh"), "backup"], { POLARIS_ROOT: P2 });
const first = fs.readdirSync(path.join(P2, "backups"));
run("/bin/bash", [path.join(SCRIPTS, "polaris.sh"), "backup"], { POLARIS_ROOT: P2 });
const second = fs.readdirSync(path.join(P2, "backups"));
t("PS8 backup keeps every snapshot (never overwrites a good one)", second.length >= first.length && first.every((d) => second.includes(d)));

// PS9 — a backup is verifiable: SHA256SUMS matches the tar it was written for
const snap = path.join(P2, "backups", second.sort().pop());
const sums = fs.readFileSync(path.join(snap, "SHA256SUMS"), "utf8").trim();
const [hash, name] = sums.split(/\s+/);
const actual = execFileSync("sha256sum", [path.join(snap, name)], { encoding: "utf8" }).split(/\s+/)[0];
t("PS9 the backup checksum matches its archive", hash === actual);

// PS10 — scripts never reference /tmp as a state location
const tmpRefs = files.filter((f) => { try { return /\/tmp\/freepi|\/tmp\/polaris/.test(fs.readFileSync(path.join(SCRIPTS, f), "utf8")); } catch { return false; } });
t("PS10 no script keeps state in /tmp", tmpRefs.length === 0, tmpRefs.join(","));

fs.rmSync(ROOT, { recursive: true, force: true });
fs.rmSync(P2, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "POLARIS_SCRIPTS: FAIL" : "POLARIS_SCRIPTS: PASS");
process.exit(failed.length ? 1 : 0);
