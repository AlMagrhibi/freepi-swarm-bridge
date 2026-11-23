/**
 * extension-v030.ts — runtime wrapper that exposes the p0.3.0 core to the agent as slash commands.
 * OFFLINE PREPARED ONLY: not installed in any live extension directory.
 *
 * Design note: the wrapper owns no protocol logic. Every decision lives in bridge-v030.ts, so the
 * live wrapper can only do what the tested core allows. Its whole job is to map:
 *   leader AI  -> /delegate, /team-collect, /team-retry
 *   executor AI-> /task-done
 *   both       -> /team-status
 * into core calls, and to brief executors via pi.sendUserMessage() when a task is claimed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SwarmBridge, BRIDGE_VERSION, parseTeamDoc } from "./bridge-v030.ts";

export interface RuntimeDeps {
  pi: any;
  env?: Record<string, string | undefined>;
  now?: () => number;
  writeBrief?: (text: string) => void;
}

export interface Activation {
  bridge?: SwarmBridge;
  errors: string[];
  commands: string[];
  tick: () => { claimed?: string; reason?: string };
  settled: () => { completed?: string; reason?: string };
}

const readJson = (f: string): any | undefined => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
};

export function activate(deps: RuntimeDeps): Activation {
  const { pi } = deps;
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const errors: string[] = [];
  const commands: string[] = [];

  const ctlDir = env.SWARM_CTL_DIR;
  const teamFile = env.SWARM_TEAM_FILE;
  const workerId = env.SWARM_WORKER_ID ?? "w1";
  const sessionId = env.SWARM_SESSION_ID ?? String(pi?.sessionId ?? "unknown");

  let bridge: SwarmBridge | undefined;
  let currentTask: { task_id: string; started_at: number } | undefined;

  const publish = (extra: Record<string, unknown> = {}) => {
    if (!ctlDir) return;
    const d = bridge?.descriptor();
    try {
      fs.mkdirSync(ctlDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(ctlDir, "bridge-loaded.json"),
        JSON.stringify(
          {
            bridge_version: BRIDGE_VERSION,
            worker_id: workerId,
            session_id: sessionId,
            policy_file: env.SWARM_POLICY_FILE ?? null,
            team_file: teamFile ?? null,
            loaded_at: new Date(now()).toISOString(),
            role: d?.role ?? null,
            role_source: d?.role_source ?? null,
            ok: !!bridge,
            errors,
            ...extra,
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
    } catch {
      /* never let bookkeeping break the session */
    }
  };

  if (!ctlDir || !teamFile) {
    errors.push("missing_env:SWARM_CTL_DIR/SWARM_TEAM_FILE");
  } else {
    const team = parseTeamDoc(readJson(teamFile));
    if (!team.ok) errors.push(`team_invalid:${team.errors.join(",")}`);
    else {
      const outcome = SwarmBridge.load({ workerId, sessionId, ctlDir, team: team.team!, now });
      if (!outcome.ok) errors.push(...outcome.errors);
      else bridge = outcome.bridge;
    }
  }

  const cmd = (name: string, handler: (args: string) => string) => {
    commands.push(name);
    try {
      pi.registerCommand?.(name, { handler: (args: any) => handler(String(args?.args ?? args ?? "")) });
    } catch (e: any) {
      errors.push(`command_failed:${name}:${e?.message ?? e}`);
    }
  };

  cmd("team-status", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    return bridge.teamStatus(args.trim() || undefined);
  });

  cmd("delegate", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    const gate = bridge.descriptor().capabilities.dispatch_child;
    if (!gate) return "refused: role_forbidden:dispatch_child";
    const raw = args.trim();
    let payload: any;
    if (raw.startsWith("{")) {
      try {
        payload = JSON.parse(raw);
      } catch {
        return "invalid json payload";
      }
    } else {
      const [target, task_id, objective, criteria] = raw.split("|").map((x) => x.trim());
      if (!target || !task_id || !objective) return "usage: /delegate target|task_id|objective|crit1;crit2";
      payload = {
        target,
        task_id,
        objective,
        acceptance_criteria: (criteria ?? "objective met").split(";").filter(Boolean),
        root_task_id: env.SWARM_ROOT_TASK_ID ?? task_id,
      };
    }
    const rootId = payload.root_task_id ?? env.SWARM_ROOT_TASK_ID ?? payload.task_id;
    const r = bridge.delegate({
      root_task_id: rootId,
      run_id: payload.run_id ?? env.SWARM_RUN_ID ?? "run-1",
      task_id: payload.task_id,
      parent_task_id: payload.parent_task_id ?? rootId,
      target: payload.target,
      objective: payload.objective,
      acceptance_criteria: payload.acceptance_criteria ?? ["objective met"],
      dependencies: payload.dependencies ?? [],
      deadline_ms: payload.deadline_ms,
      max_attempts: payload.max_attempts,
      retry_of: payload.retry_of,
    });
    return r.ok ? `delegated ${payload.task_id} -> ${payload.target} (root ${rootId})` : `refused: ${r.reason}`;
  });

  cmd("team-collect", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    const gate = bridge.descriptor().capabilities.collect_children;
    if (!gate) return "refused: role_forbidden:collect_children";
    const rootId = args.trim() || env.SWARM_ROOT_TASK_ID;
    if (!rootId) return "usage: /team-collect <root_task_id>";
    try {
      const a = bridge.collectRoot(rootId);
      return `root=${rootId} status=${a.status} completed=${a.completed} failed=${a.failed} verified=${a.verification.verified} (${a.verification.detail})`;
    } catch (e: any) {
      return `collect failed: ${e?.message ?? e}`;
    }
  });

  cmd("team-retry", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    const rootId = args.trim() || env.SWARM_ROOT_TASK_ID;
    if (!rootId) return "usage: /team-retry <root_task_id>";
    try {
      const r = bridge.retryTimedOut(rootId);
      return `retried=${r.created.join(",") || "none"} skipped=${r.skipped.map((s) => `${s.task_id}:${s.reason}`).join(",") || "none"}`;
    } catch (e: any) {
      return `retry failed: ${e?.message ?? e}`;
    }
  });

  cmd("task-done", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    if (!currentTask) return "no task in progress";
    const [verdict, ...rest] = args.trim().split("|").map((x) => x.trim());
    const success = verdict === "success";
    const summary = rest[0] || (success ? "done" : "failed");
    const artifacts = (rest[1] ?? "").split(",").filter(Boolean);
    const r = bridge.complete(currentTask.task_id, { success, summary, artifacts, checks: ["agent reported"] });
    if (!r.ok) return `complete refused: ${r.reason}`;
    const id = currentTask.task_id;
    currentTask = undefined;
    return `${r.duplicate ? "already recorded" : "result written"}: ${id} success=${success}`;
  });

  /** Executor side: deliver one queued task to the agent as its next instruction. */
  const tick = () => {
    if (!bridge) return { reason: "no_bridge" };
    if (currentTask) return { reason: "busy" };
    const r = bridge.claimNext();
    if (!r.claimed) return { reason: r.rejected?.join(",") ?? "idle" };
    currentTask = { task_id: r.claimed.task_id, started_at: now() };
    const brief = [
      `[swarm task ${r.claimed.task_id}] root=${r.claimed.root_task_id} from=${r.claimed.assigned_by.worker_id}`,
      `objective: ${r.claimed.objective}`,
      `acceptance: ${r.claimed.acceptance_criteria.join("; ")}`,
      `work_dir: ${r.claimed.work_dir}`,
      `when finished reply with: /task-done success|<summary>|<artifacts,comma,separated>`,
    ].join("\n");
    try {
      if (deps.writeBrief) deps.writeBrief(brief);
      pi.sendUserMessage?.(brief);
    } catch (e: any) {
      return { reason: `send_failed:${e?.message ?? e}` };
    }
    return { claimed: r.claimed.task_id };
  };

  /** If the agent settles without reporting, the task stays claimed: leader sees timeout, not success. */
  const settled = () => {
    if (!currentTask) return {};
    return { reason: `unreported:${currentTask.task_id}` };
  };

  publish();
  return { bridge, errors, commands, tick, settled };
}

export default activate;
