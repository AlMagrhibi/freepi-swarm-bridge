#!/usr/bin/env node
/**
 * polaris-collect — aggregate a finished root task from the leader's point of view.
 *
 * Agents cannot run slash commands (proved in p0.3.7), so the leader needs a plain command for
 * /team-collect. This is it: it loads the bridge as w1, calls collectRoot, and prints the
 * aggregated team result. It refuses to run as anything but the TEAM_LEADER.
 *
 * usage: polaris-collect.mjs --root ROOT-E2E-1
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const P = process.env.POLARIS_ROOT ?? "/home/km/polaris";
const team = JSON.parse(fs.readFileSync(path.join(P, "config", "team.json"), "utf8"));
const argv = process.argv.slice(2);
const i = argv.indexOf("--root");
const root = i >= 0 ? argv[i + 1] : undefined;
if (!root) {
  console.error("usage: polaris-collect.mjs --root <ROOT_TASK_ID>");
  process.exit(2);
}
if (team.members.w1.role !== "TEAM_LEADER") {
  console.error("collect: w1 is not TEAM_LEADER");
  process.exit(2);
}

const { SwarmBridge } = await import(pathToFileURL(path.join(P, "runtime", "bridge-v030.ts")).href);
const loaded = SwarmBridge.load({
  workerId: "w1",
  sessionId: `collector-${process.pid}`,
  ctlDir: team.members.w1.ctl_dir,
  team,
});
if (!loaded.ok) {
  console.error(`collect: bridge load failed: ${(loaded.errors ?? []).join(",")}`);
  process.exit(2);
}

const agg = loaded.bridge.collectRoot(root);
const outDir = path.join(P, "results");
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(outDir, `${root}.team-result.json`), JSON.stringify(agg, null, 2), { mode: 0o600 });
console.log(JSON.stringify({
  root_task_id: agg.root_task_id ?? root,
  status: agg.status,
  completed: agg.completed,
  total: agg.total ?? agg.children?.length,
  children: (agg.children ?? []).map((c) => ({ task_id: c.task_id, worker_id: c.worker_id ?? c.target, status: c.status, success: c.success })),
}, null, 2));
