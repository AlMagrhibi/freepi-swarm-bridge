#!/usr/bin/env node
/**
 * worker-child.mjs — one REAL OS process running the p0.3.1 unified wrapper against a
 * scripted pi runtime. Used by mp-harness.mjs to prove multi-process behaviour
 * (claim exclusivity, crash recovery, reload, deferred sync) on a real filesystem.
 *
 * Usage: node worker-child.mjs <configPath> <cwd> <flagsDir>
 *   - SIGTERM -> graceful stopAll + exit 0 (reload simulation)
 *   - <flagsDir>/busy existing -> agent counts as busy (isIdle false)
 *   - <flagsDir>/crash-arm + SIGKILL from the parent = hard crash test
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [configPath, cwd, flagsDir] = process.argv.slice(2);
const SRC = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src");
const { activate } = await import(pathToFileURL(path.join(SRC, "extension-unified.ts")).href);
const { makeStrictRuntime } = await import(new URL("./runtime-doubles.mjs", import.meta.url));

const briefs = [];
// session id must match the fixture role.json (sess-<worker>) — derive it from the config like the extension does
const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
const member = cfg.members.find((m) => path.resolve(m.work_dir) === path.resolve(cwd)) ?? { worker_id: "w2" };
const rt = makeStrictRuntime(`sess-${member.worker_id}`, {
  model: { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
  thinking: "off",
  idle: !fs.existsSync(path.join(flagsDir, "busy")),
  registry: {
    "free-pi/particle": { provider: "free-pi", id: "particle", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    "free-pi/deepseek-v4.1-flash": { provider: "free-pi", id: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
    "free-pi/glm-5.3-flash": { provider: "free-pi", id: "glm-5.3-flash", reasoning: false, thinkingLevelMap: null , baseUrl: "https://api.freepi.ai/v1"},
  },
  cwd,
});
// ONE state object: the heartbeat and busy tracking must observe the SAME state the extension mutates
const state = rt.state;
// the busy flag is a live filesystem signal (parent arms/disarms it mid-run)
setInterval(() => { state.idle = !fs.existsSync(path.join(flagsDir, "busy")); }, 50).unref();
const pi = rt.pi;
// briefs: mirror rt.sent; auto-complete simulated tasks unless the parent armed noauto
setInterval(() => {
  while (rt.sent.length > briefs.length) {
    const txt = rt.sent[briefs.length];
    briefs.push(txt);
    const id = /\[swarm task ([^\]]+)\]/.exec(txt)?.[1];
    if (id && !fs.existsSync(path.join(flagsDir, "noauto"))) {
      setTimeout(() => {
        try { rt.callCommand("task-done", `success|auto-completed ${id}|none`); } catch (e) { fs.appendFileSync(path.join(flagsDir, "stderr.log"), `task-done: ${e?.message ?? e}\n`); }
      }, 150);
    }
  }
}, 20).unref();
// bind this process's session id into role.json (what the operator does when starting a worker)
const roleFile = path.join(cwd, "..", "ctl", "role.json");
try {
  const role = JSON.parse(fs.readFileSync(roleFile, "utf8"));
  role.session_id = pi.sessionId;
  fs.writeFileSync(roleFile, JSON.stringify(role, null, 2));
} catch { /* no role registry in this fixture */ }

const a = activate({ pi, configPath, cwd });
rt.fireSessionStart();
fs.writeFileSync(path.join(flagsDir, "ready.json"), JSON.stringify({
  pid: process.pid, ok: a.errors.length === 0, errors: a.errors, briefs: () => briefs.length,
}));

process.on("SIGTERM", () => {
  const s = a.stopAll();
  fs.writeFileSync(path.join(flagsDir, "stopped.json"), JSON.stringify({
    pid: process.pid, pollerStopped: s.pollerStopped, hadActive: s.hadActive ?? null,
  }));
  process.exit(0);
});
process.on("SIGINT", () => process.exit(0));

// heartbeat so the parent can detect a hard-crashed child
const beat = () => fs.writeFileSync(path.join(flagsDir, "heartbeat.json"), JSON.stringify({ pid: process.pid, at: Date.now(), briefs: briefs.length, model: `${state.model.provider}/${state.model.id}`, thinking: state.thinking, modelCalls: rt.state.setModelCalls ?? 0, thinkingCalls: rt.state.setThinkingCalls ?? 0 }));
beat();
setInterval(beat, 200);
