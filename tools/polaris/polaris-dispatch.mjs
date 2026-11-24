#!/usr/bin/env node
/**
 * polaris-dispatch — operator/leader tool that writes a task envelope into a worker's inbox.
 *
 * It never runs an agent and never touches a live session: it only writes files under the ctl
 * directory, exactly like the bridge does. The poller inside the target session picks it up.
 *
 * usage:
 *   polaris-dispatch mjs --from w1 --to w2 --root ROOT-1 --task SUB-1 \
 *       --objective "..." [--criteria "a;b"] [--work-dir DIR] [--parent ROOT-1] [--attempts 1]
 *
 * Authority: --from must be a member of the team. When --from is w1 (TEAM_LEADER) it may address
 * any executor. Any other worker may only be used as the operator identity "primary".
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const P = process.env.POLARIS_ROOT ?? "/home/km/polaris";
const RUNTIME = path.join(P, "runtime");
const TEAM_FILE = path.join(P, "config", "team.json");

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
};

const from = arg("from", "w1");
const to = arg("to");
const root = arg("root");
const task = arg("task");
const objective = arg("objective");
const criteria = (arg("criteria", "") || "").split(";").map((s) => s.trim()).filter(Boolean);
const attempts = Number(arg("attempts", "1"));

const die = (m) => {
  console.error(`dispatch: ${m}`);
  process.exit(2);
};

if (!to || !root || !task || !objective) die("--to, --root, --task and --objective are required");

const team = JSON.parse(fs.readFileSync(TEAM_FILE, "utf8"));
if (!team.members?.[to]) die(`unknown target ${to}`);
if (!team.members?.[from]) die(`unknown sender ${from}`);
if (team.members[from].role !== "TEAM_LEADER" && from !== "primary") die(`sender ${from} cannot dispatch`);

const { SwarmBridge } = await import(pathToFileURL(path.join(RUNTIME, "bridge-v030.ts")).href);
const loaded = SwarmBridge.load({
  workerId: from === "primary" ? "w1" : from,
  sessionId: `operator-${process.pid}`,
  ctlDir: team.members[from === "primary" ? "w1" : from].ctl_dir,
  team,
});
if (!loaded.ok) die(`bridge load failed: ${(loaded.errors ?? []).join(",")}`);

const res = loaded.bridge.delegate({
  root_task_id: root,
  run_id: arg("run", `run-${Date.now()}`),
  task_id: task,
  parent_task_id: arg("parent", root),
  target: to,
  objective,
  acceptance_criteria: criteria.length ? criteria : ["the objective is met and the artifacts exist"],
  dependencies: [],
  max_attempts: attempts,
  work_dir: arg("work-dir", team.members[to].work_dir),
});

if (!res.ok) die(`delegate refused: ${res.errors?.join(",") ?? res.reason ?? "unknown"}`);
console.log(JSON.stringify({ ok: true, to, task, root, inbox: path.join(team.members[to].ctl_dir, "inbox") }));
