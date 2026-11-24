/**
 * extension-unified.ts — p0.3.2 runtime wrapper: roles + tasks + unified policy sync + polling.
 *
 * p0.3.2 corrects the p0.3.1 runtime-API port against the PROVEN FreePi surface:
 *   - Identity and model state come from the session_start EVENT CONTEXT (ctx), exactly like the
 *     live-proven p0.2.0 bridge and lead-model-observer:
 *       ctx.sessionManager.getSessionId(), ctx.model, ctx.modelRegistry.find(provider, id),
 *       ctx.isIdle(), ctx.ui.notify(...)
 *   - Thinking level uses the typed ExtensionAPI methods pi.getThinkingLevel(): ThinkingLevel and
 *     pi.setThinkingLevel(level): void (verified in dist/core/extensions/types.d.ts).
 *   - The extension NEVER touches pi.sessionId / pi.getModel / pi.findModel / pi.isIdle — those do
 *     not exist on ExtensionAPI and contract tests enforce that with strict recording doubles.
 *
 * Lifecycle contract: the factory registers commands and event handlers only; long-lived resources
 * (poller, sync timer) start on session_start and are torn down on session_shutdown, idempotently.
 *
 * Identity comes from the runtime config FILE (never env vars), resolved by process.cwd().
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SwarmBridge, parseTeamDoc } from "./bridge-v030.ts";
import { InboxPoller } from "./poller.ts";
import { Journal, newAttemptId } from "./journal.ts";
import { commitResult, closeState, reconcile } from "./commit.ts";
import {
  MARKER_FILE,
  newRunKey,
  readMarker,
  consumeMarker,
  type AttemptBinding,
} from "./marker.ts";
import { resolveMe, defaultConfigPath, type RuntimeConfig } from "./runtime-config.ts";
import { readAnyPolicy, type AnyPolicy } from "./policy.ts";
import { syncPolicy, type SyncAck, type SyncState, type WorkerSyncCtx, type WorkerModelView } from "./worker-sync-v2.ts";
import type { ThinkingLevel } from "./policy.ts";

export const UNIFIED_VERSION = "p0.4.2";
/** Completion marker the agent writes into its work_dir (agents cannot run slash commands). */
export const DONE_FILE = MARKER_FILE;

export interface RuntimeDeps {
  pi: any;
  configPath?: string;
  cwd?: string;
  now?: () => number;
  writeBrief?: (text: string) => void;
  supportedThinkingLevels?: (m: WorkerModelView) => ThinkingLevel[];
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

export interface Activation {
  bridge?: SwarmBridge;
  config?: RuntimeConfig;
  errors: string[];
  commands: string[];
  readonly poller?: InboxPoller;
  readonly lastAck?: SyncAck;
  readonly pollerEvents: { type: string; at: number; detail?: string }[];
  startPolling: () => { ok: boolean; reason?: string };
  stopAll: () => { pollerStopped: boolean; hadActive?: boolean; syncTimerCleared: boolean };
  runSyncOnce: () => Promise<SyncAck | undefined>;
  tick: () => { claimed?: string; reason?: string };
  settled: () => { reason?: string };
}

const readJson = (f: string): any | undefined => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
};


const asView = (m: any): WorkerModelView | undefined =>
  m
    ? {
        provider: typeof m.provider === "string" ? m.provider : m.provider?.id,
        id: m.id,
        reasoning: m.reasoning,
        thinkingLevelMap: m.thinkingLevelMap,
        // Kept so readiness can be judged locally: a model object without baseUrl
        // is refused by FreePi before any request leaves the process.
        baseUrl: typeof m.baseUrl === "string" ? m.baseUrl : undefined,
      }
    : undefined;

/** Default capability probe: mirrors pi-ai's getSupportedThinkingLevels. */
const defaultSupported = (m: WorkerModelView): ThinkingLevel[] => {
  const all: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!m.reasoning) return ["off"];
  return all.filter((level) => {
    const mapped = m.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
};

export function activate(deps: RuntimeDeps): Activation {
  const { pi } = deps;
  const now = deps.now ?? Date.now;
  const errors: string[] = [];
  const commands: string[] = [];
  const cwd = deps.cwd ?? process.cwd();
  const configPath = deps.configPath ?? defaultConfigPath();

  let bridge: SwarmBridge | undefined;
  let config: RuntimeConfig | undefined;
  let me: { worker_id: string; ctl_dir: string; role: string } | undefined;
  let poller: InboxPoller | undefined;
  let syncTimer: ReturnType<typeof setInterval> | undefined;
  let currentTask: (AttemptBinding & { root_task_id?: string }) | undefined;
  let journal: Journal | undefined;
  const markerRejects = new Map<string, string>();
  let lastAck: SyncAck | undefined;
  const pollerEvents: { type: string; at: number; detail?: string }[] = [];
  let lastAckSig = "";
  const syncState: SyncState = { lastAppliedVersion: 0, lastSeenVersion: 0, attempts: 0 };

  // ---- runtime state captured from the session_start event context (p0.2.0 pattern) ----
  let lastCtx: any = undefined;
  let sessionId = "unknown";
  let started = false;

  // ---- identity from the config file (cwd-keyed, reload-stable, no env) ----
  const r = resolveMe(configPath, cwd);
  if (!r.ok || !r.me || !r.config) {
    errors.push(`config:${r.reason ?? "unresolved"}${r.errors ? ":" + r.errors.join(",") : ""}`);
  } else {
    config = r.config;
    me = r.me;
  }

  const loadBridge = (): boolean => {
    if (!config || !me || bridge) return !!bridge;
    const team = parseTeamDoc(readJson(config.team_file));
    if (!team.ok) {
      errors.push(`team_invalid:${team.errors.join(",")}`);
      return false;
    }
    const outcome = SwarmBridge.load({
      workerId: me.worker_id,
      sessionId,
      ctlDir: me.ctl_dir,
      team: team.team!,
      now,
    });
    if (!outcome.ok) {
      errors.push(...outcome.errors);
      return false;
    }
    bridge = outcome.bridge;
    return true;
  };

  const publish = () => {
    if (!me) return;
    try {
      fs.mkdirSync(me.ctl_dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(me.ctl_dir, "bridge-loaded.json"),
        JSON.stringify(
          {
            bridge_version: UNIFIED_VERSION,
            worker_id: me.worker_id,
            session_id: sessionId,
            role: bridge?.role ?? me.role,
            role_source: bridge?.roleSource ?? "config",
            team_id: config?.team_id ?? null,
            config_file: configPath,
            team_file: config?.team_file ?? null,
            policy_file: config?.policy_file ?? null,
            loaded_at: new Date(now()).toISOString(),
            ok: !!bridge,
            errors,
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
    } catch {
      /* bookkeeping must never break the session */
    }
  };

  const writeAck = (ack: SyncAck) => {
    if (!me) return;
    try {
      fs.mkdirSync(me.ctl_dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(me.ctl_dir, "model-sync.json"), JSON.stringify(ack, null, 2) + "\n", { mode: 0o600 });
      fs.appendFileSync(
        path.join(me.ctl_dir, "model-sync.log"),
        `${ack.updated_at} ack worker_id=${ack.worker_id} status=${ack.model_sync_status} detail=${ack.overall_sync_status} policy_version=${ack.policy_version} effective_model=${ack.effective_model} thinking=${ack.effective_thinking_level} thinking_status=${ack.thinking_sync_status} tasks_allowed=${ack.tasks_allowed}\n`,
      );
    } catch {
      /* ignore */
    }
  };

  /** Semantic ACK signature — updated_at excluded so identical states do not rewrite files. */
  const ackSig = (ack: SyncAck): string =>
    JSON.stringify([
      ack.policy_version, ack.effective_model, ack.effective_thinking_level,
      ack.model_sync_status, ack.thinking_sync_status, ack.overall_sync_status,
      ack.tasks_allowed, ack.attempts, ack.details,
    ]);

  // ---- unified policy sync (model + thinking), poll-based, idle-gated ----
  let syncInFlight = false;
  const runSyncOnce = async (): Promise<SyncAck | undefined> => {
    if (!me || !config) return undefined;
    if (syncInFlight) return undefined; // never two concurrent sync passes (initial + timer overlap)
    syncInFlight = true;
    try {
      return await runSyncOnceInner();
    } finally {
      syncInFlight = false;
    }
  };
  const runSyncOnceInner = async (): Promise<SyncAck | undefined> => {
    if (!me || !config) return undefined;
    const read = readAnyPolicy(config.policy_file);
    if (!read.ok || !read.policy) return undefined;
    const policy: AnyPolicy = read.policy;

    const ctx: WorkerSyncCtx = {
      workerId: me.worker_id,
      sessionId,
      getModel: () => asView(lastCtx?.getModel?.() ?? lastCtx?.model),
      setModel: async (m) => !!(await pi.setModel(m as any)),
      getThinkingLevel: () => pi.getThinkingLevel(),
      setThinkingLevel: (l) => pi.setThinkingLevel(l),
      isIdle: () => !currentTask && (lastCtx?.isIdle?.() ?? true),
      findModel: (key) => {
        const slash = key.indexOf("/");
        if (slash <= 0) return undefined;
        const found = lastCtx?.modelRegistry?.find?.(key.slice(0, slash), key.slice(slash + 1));
        return asView(found);
      },
      supportedThinkingLevels: deps.supportedThinkingLevels ?? defaultSupported,
    };
    let res;
    try {
      res = await syncPolicy(ctx, policy, syncState);
    } catch (e: any) {
      // A runtime API failure (e.g. setModel/getThinkingLevel throwing) is an ERROR, not a skip:
      // synthesize a failed ack so the gate stays closed and the failure is visible on disk.
      res = {
        changed: true,
        state: { ...syncState, attempts: syncState.attempts + 1 },
        ack: {
          policy_version: policy.policy_version,
          worker_id: me.worker_id,
          session_id: sessionId,
          desired_model: policy.model_key,
          effective_model: null,
          desired_thinking_level: (policy as any).thinking_level ?? "off",
          effective_thinking_level: null,
          model_sync_status: "failed",
          thinking_sync_status: "failed",
          overall_sync_status: "error",
          tasks_allowed: false,
          attempts: syncState.attempts + 1,
          updated_at: new Date(now()).toISOString(),
          details: [`sync_api_error:${e?.message ?? e}`],
        },
      } as { changed: boolean; state: SyncState; ack: SyncAck };
    }
    Object.assign(syncState, res.state);
    // The gate must act on the LATEST evaluation, including error/deferral acks —
    // a stale "synced" ack must never authorise work after a failed sync.
    lastAck = res.ack;
    const sig = ackSig(res.ack);
    if (sig !== lastAckSig) {
      lastAckSig = sig;
      writeAck(res.ack);
    }
    return res.ack;
  };

  /** Every command displays through ctx.ui.notify (the documented surface) AND returns the text. */
  const cmd = (name: string, description: string, handler: (args: string) => string) => {
    commands.push(name);
    try {
      pi.registerCommand(name, {
        description,
        handler: (args: any, cmdCtx: any) => {
          const text = handler(String(args?.args ?? args ?? ""));
          try {
            cmdCtx?.ui?.notify?.(text, "info");
          } catch {
            /* display is best-effort; the text is also returned */
          }
          return text;
        },
      });
    } catch (e: any) {
      errors.push(`command_failed:${name}:${e?.message ?? e}`);
    }
  };

  const syncSummary = (): string => {
    const ack = lastAck;
    if (!ack) return "sync: no ack yet";
    return [
      `sync: policy=v${ack.policy_version} model=${ack.model_sync_status} thinking=${ack.thinking_sync_status} overall=${ack.overall_sync_status} tasks_allowed=${ack.tasks_allowed}`,
      `  desired=${ack.desired_model}/${ack.desired_thinking_level} effective=${ack.effective_model ?? "unknown"}/${ack.effective_thinking_level ?? "unknown"}`,
      ...(ack.details.length ? [`  details: ${ack.details.join("; ")}`] : []),
    ].join("\n");
  };

  cmd("team-status", "Show swarm team state and unified sync state (no model request)", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}\n${syncSummary()}`;
    return bridge.teamStatus(args.trim() || undefined) + "\n" + syncSummary();
  });

  cmd("delegate", "Delegate a task to a team member (TEAM_LEADER only)", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    if (!bridge.descriptor().capabilities.dispatch_child) return "refused: role_forbidden:dispatch_child";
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
      payload = { target, task_id, objective, acceptance_criteria: (criteria ?? "objective met").split(";").filter(Boolean) };
    }
    const rootId = payload.root_task_id ?? config?.team_id ?? payload.task_id;
    const rr = bridge.delegate({
      root_task_id: rootId,
      run_id: payload.run_id ?? "run-1",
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
    return rr.ok ? `delegated ${payload.task_id} -> ${payload.target} (root ${rootId})` : `refused: ${rr.reason}`;
  });

  cmd("team-collect", "Collect and aggregate a root task's results", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    if (!bridge.descriptor().capabilities.collect_children) return "refused: role_forbidden:collect_children";
    const rootId = args.trim();
    if (!rootId) return "usage: /team-collect <root_task_id>";
    try {
      const a = bridge.collectRoot(rootId);
      return `root=${rootId} status=${a.status} completed=${a.completed} failed=${a.failed} verified=${a.verification.verified} (${a.verification.detail})`;
    } catch (e: any) {
      return `collect failed: ${e?.message ?? e}`;
    }
  });

  cmd("team-retry", "Re-dispatch timed-out children of a root task", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    const rootId = args.trim();
    if (!rootId) return "usage: /team-retry <root_task_id>";
    try {
      const rr = bridge.retryTimedOut(rootId);
      return `retried=${rr.created.join(",") || "none"} skipped=${rr.skipped.map((s) => `${s.task_id}:${s.reason}`).join(",") || "none"}`;
    } catch (e: any) {
      return `retry failed: ${e?.message ?? e}`;
    }
  });

  cmd("task-done", "Report the current task's outcome: success|<summary>|<artifacts>", (args) => {
    if (!bridge) return `bridge unavailable: ${errors.join("; ")}`;
    if (!currentTask) return "no task in progress";
    const [verdict, ...rest] = args.trim().split("|").map((x) => x.trim());
    const success = verdict === "success";
    const summary = rest[0] || (success ? "done" : "failed");
    const artifacts = (rest[1] ?? "").split(",").filter(Boolean);
    const rr = bridge.complete(currentTask.task_id, { success, summary, artifacts, checks: ["agent reported"] });
    if (!rr.ok) return `complete refused: ${rr.reason}`;
    const id = currentTask.task_id;
    currentTask = undefined;
    poller?.release();
    return `${rr.duplicate ? "already recorded" : "result written"}: ${id} success=${success}`;
  });

  // p0.2.0 command compatibility: the operator-facing introspection commands keep their names.
  cmd("model-sync", "Show this worker's unified model+thinking sync state (no model request)", () => {
    const lines = [
      `bridge_version: ${UNIFIED_VERSION}`,
      `worker_id: ${me?.worker_id ?? "unknown"}`,
      `session_id: ${sessionId}`,
      ...(lastAck
        ? [
            `desired_model: ${lastAck.desired_model}`,
            `effective_model: ${lastAck.effective_model ?? "unknown"}`,
            `desired_thinking_level: ${lastAck.desired_thinking_level}`,
            `effective_thinking_level: ${lastAck.effective_thinking_level ?? "unknown"}`,
            `policy_version: ${lastAck.policy_version}`,
            `model_sync_status: ${lastAck.model_sync_status}`,
            `thinking_sync_status: ${lastAck.thinking_sync_status}`,
            `overall_sync_status: ${lastAck.overall_sync_status}`,
            `tasks_allowed: ${lastAck.tasks_allowed}`,
            `attempts: ${lastAck.attempts}`,
          ]
        : ["sync: no ack yet"]),
      ...(errors.length ? [`errors: ${errors.join("; ")}`] : []),
    ];
    return lines.join("\n");
  });

  cmd("swarm-status", "Show the swarm bridge state (no model request)", () => {
    const d = bridge?.descriptor();
    return [
      `bridge: swarm-team ${UNIFIED_VERSION}`,
      `worker_id: ${me?.worker_id ?? "unknown"}`,
      `role: ${d?.role ?? me?.role ?? "unknown"}`,
      `session_id: ${sessionId}`,
      `ctl_dir: ${me?.ctl_dir ?? "unknown"}`,
      `idle: ${lastCtx ? String(!currentTask && (lastCtx.isIdle?.() ?? true)) : "no ctx"}`,
      `active_task: ${currentTask?.task_id ?? "none"}`,
      `poller: ${poller ? (poller.state.running ? "running" : "stopped") : "not started"}`,
      `poller_task: ${poller ? (poller.hadActive ? "claimed" : "none") : "not started"}`,
      `poller_events: ${pollerEvents.length}`,
      syncSummary(),
    ].join("\n");
  });

  // ---- telemetry: a stable file a future dashboard can read without touching the runtime ----
  let telemetryTicks = 0;
  let lastTelemetryAt = 0;
  let lastBriefAt: string | undefined;
  const writeTelemetry = (force = false) => {
    const t = now();
    if (!force && t - lastTelemetryAt < 2000) return;
    lastTelemetryAt = t;
    if (!me?.ctl_dir) return;
    const ready = !!lastAck && lastAck.provider_readiness === "ready";
    const body = {
      schema: "swarm.poller-telemetry/v1",
      at: new Date(t).toISOString(),
      worker_id: me.worker_id,
      session_id: sessionId,
      bridge_version: UNIFIED_VERSION,
      poller_running: poller ? poller.state.running : false,
      poller_tick_count: telemetryTicks,
      active_task: currentTask?.task_id ?? null,
      active_attempt: currentTask?.attempt_id ?? null,
      agent_busy: !(lastCtx?.isIdle?.() ?? true),
      model_ready: ready && (lastAck?.overall_sync_status === "synced" || lastAck?.model_sync_status === "applied"),
      tasks_allowed: lastAck?.tasks_allowed ?? false,
      last_successful_request: lastBriefAt ?? null,
      last_error: errors.length ? errors[errors.length - 1] : null,
      poller_events: pollerEvents.length,
      marker_rejections: markerRejects.size,
    };
    try {
      const f = path.join(me.ctl_dir, "poller-telemetry.json");
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, f);
    } catch {
      /* telemetry must never break the runtime */
    }
  };

  // ---- executor tick: claim one task, brief the agent ----
  const tick = () => {
    if (!bridge) return { reason: "no_bridge" };
    if (currentTask) return { reason: "busy" };
    // Gate: never start work while the runtime policy is unsynced.
    if (lastAck && !lastAck.tasks_allowed) return { reason: `sync_blocked:${lastAck.overall_sync_status}` };
    const rr = bridge.claimNext();
    if (!rr.claimed) return { reason: rr.rejected?.join(",") ?? "idle" };
    const attemptId = newAttemptId(now());
    const runKey = newRunKey();
    const binding: AttemptBinding = {
      task_id: rr.claimed.task_id,
      attempt_id: attemptId,
      worker_id: me?.worker_id ?? "unknown",
      run_key: runKey,
      work_dir: rr.claimed.work_dir,
      started_at: now(),
    };
    currentTask = { ...binding, root_task_id: rr.claimed.root_task_id };
    try {
      journal?.append({
        type: "claimed",
        task_id: binding.task_id,
        attempt_id: attemptId,
        worker_id: binding.worker_id,
        root_task_id: rr.claimed.root_task_id,
        detail: rr.claimed.assigned_to?.worker_id,
      });
      journal?.append({ type: "started", task_id: binding.task_id, attempt_id: attemptId, worker_id: binding.worker_id });
    } catch (e: any) {
      errors.push(`journal_claim:${e?.message ?? e}`);
    }
    const brief = [
      `[swarm task ${rr.claimed.task_id}] root=${rr.claimed.root_task_id} from=${rr.claimed.assigned_by.worker_id}`,
      `objective: ${rr.claimed.objective}`,
      `acceptance: ${rr.claimed.acceptance_criteria.join("; ")}`,
      `work_dir: ${rr.claimed.work_dir}`,
      `when finished WRITE THIS FILE (agents cannot execute slash commands):`,
      `${rr.claimed.work_dir}/${DONE_FILE}`,
      `its content MUST be exactly these keys: ${JSON.stringify({
        task_id: binding.task_id,
        attempt_id: attemptId,
        worker_id: binding.worker_id,
        run_key: runKey,
        status: "success",
        summary: "what you did",
        artifacts: ["relative/path"],
      })}`,
      `the runner verifies task, attempt, worker and run_key, records the result, then deletes the file.`,
    ].join("\n");
    try {
      if (deps.writeBrief) deps.writeBrief(brief);
      pi.sendUserMessage(brief);
      lastBriefAt = new Date(now()).toISOString();
      writeTelemetry(true);
    } catch (e: any) {
      return { reason: `send_failed:${e?.message ?? e}` };
    }
    return { claimed: rr.claimed.task_id };
  };

  const settled = () => {
    if (currentTask) return { reason: `unreported:${currentTask.task_id}` };
    return {};
  };

  // ---- completion marker: agents cannot execute slash commands, so the runner watches a file ----
  // The marker must be bound to the in-flight task AND attempt AND worker AND run_key, so a stale,
  // forged or replayed marker is refused instead of completing the wrong task.
  const autoComplete = () => {
    telemetryTicks += 1;
    writeTelemetry();
    if (!bridge || !currentTask) return;
    const binding = currentTask;
    const r = readMarker(binding);
    if (!r.ok) {
      if (r.reason && r.reason !== "no_marker") {
        const last = markerRejects.get(binding.task_id);
        if (last !== r.reason) {
          markerRejects.set(binding.task_id, r.reason);
          pollerEvents.push({ type: "marker_rejected", at: now(), detail: `${binding.task_id}:${r.reason}` });
        }
      }
      return;
    }
    const payload = {
      success: r.accepted!.status === "success",
      summary: r.accepted!.summary,
      artifacts: r.accepted!.artifacts,
      checks: ["marker", `run_key:${binding.run_key.slice(0, 6)}`],
    };
    // The committed result must satisfy the wire protocol (a p0.3.7 leader may be collecting it),
    // so the claimed task envelope is required; without it we refuse instead of writing a result
    // every reader would reject.
    let taskEnv: any;
    try {
      taskEnv = JSON.parse(fs.readFileSync(path.join(me!.ctl_dir, "state", `${binding.task_id}.json`), "utf8"));
    } catch (e: any) {
      pollerEvents.push({ type: "commit_refused", at: now(), detail: `${binding.task_id}:no_task_envelope` });
      errors.push(`commit_refused:${binding.task_id}:no_task_envelope`);
      return;
    }
    // Result commit is exactly-once per (task, attempt, digest); execution is at-least-once.
    const outcome = commitResult(
      me!.ctl_dir,
      binding.task_id,
      binding.attempt_id,
      binding.worker_id,
      payload,
      journal!,
      { task: taskEnv },
    );
    if (!outcome.ok) {
      pollerEvents.push({ type: "commit_refused", at: now(), detail: `${binding.task_id}:${outcome.reason}` });
      errors.push(`commit_refused:${binding.task_id}:${outcome.reason}`);
      return;
    }
    // Keep the bridge's own bookkeeping in step (state file, protocol result shape).
    const rr = bridge.complete(binding.task_id, {
      success: payload.success,
      summary: payload.summary,
      artifacts: payload.artifacts,
      checks: payload.checks,
    });
    if (!rr?.ok) {
      pollerEvents.push({ type: "commit_refused", at: now(), detail: `${binding.task_id}:bridge:${rr?.reason}` });
      return;
    }
    if (outcome.duplicate) pollerEvents.push({ type: "duplicate_completion", at: now(), detail: binding.task_id });
    closeState(me!.ctl_dir, binding.task_id, payload.success);
    currentTask = undefined;
    markerRejects.delete(binding.task_id);
    poller?.release();
    pollerEvents.push({ type: "auto_complete", at: now(), detail: `${binding.task_id}:${r.accepted!.status}` });
    consumeMarker(binding.work_dir);
    writeTelemetry(true);
  };

  // ---- lifecycle: poller + sync timer with error backoff, single instance, deterministic teardown ----
  let errorStreak = 0;
  let skipTicks = 0;
  let lastPolicySig = "";
  const policySig = (): string => {
    try {
      const st = fs.statSync(config!.policy_file);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return "";
    }
  };

  // Global takeover: FreePi can fire session_start on a NEW activation object while a previous
  // activation's process-scoped timers are still alive (reload, session replacement). Exactly one
  // live timer set per process is enforced by taking over (stopping) the previous one first.
  const GLOBAL_TIMERS = "__swarmTeamLiveTimers";
  const stopPreviousActivationTimers = () => {
    const prev = (globalThis as Record<string, unknown>)[GLOBAL_TIMERS] as
      | { stop: () => void; tag: object }
      | undefined;
    if (prev && prev.tag !== timersTag) {
      try { prev.stop(); } catch { /* already gone */ }
    }
  };
  const timersTag = {};
  const startPolling = () => {
    if (!bridge || !config) return { ok: false, reason: "no_bridge" };
    stopPreviousActivationTimers();
    if (!poller) {
      poller = new InboxPoller({
        intervalMs: config.poll_ms,
        isIdle: () => !currentTask && (lastCtx?.isIdle?.() ?? true),
        tick,
        autoComplete,
        onEvent: (e) => pollerEvents.push(e),
      });
    }
    const r = poller.start();
    (globalThis as Record<string, unknown>)[GLOBAL_TIMERS] = {
      tag: timersTag,
      stop: () => { try { poller?.stop(); } catch {} if (syncTimer) { (deps.clearIntervalFn ?? clearInterval)(syncTimer); syncTimer = undefined; } },
    };
    return r;
  };

  const startSyncTimer = () => {
    if (!config) return;
    if (syncTimer) return; // never two sync timers
    lastPolicySig = policySig();
    syncTimer = (deps.setIntervalFn ?? setInterval)(() => {
      // A policy file change resets backoff immediately: new policy beats error backoff.
      const sig = policySig();
      if (sig && sig !== lastPolicySig) {
        lastPolicySig = sig;
        errorStreak = 0;
        skipTicks = 0;
      }
      if (skipTicks > 0) {
        skipTicks -= 1;
        return;
      }
      void runSyncOnce()
        .then((ack) => {
          if (!ack) return;
          if (ack.overall_sync_status === "error") {
            errorStreak = Math.min(errorStreak + 1, 4);
            skipTicks = Math.pow(2, errorStreak) - 1; // 1,3,7,15 skipped ticks (cap ~16x base)
          } else {
            errorStreak = 0;
            skipTicks = 0;
          }
        })
        .catch(() => {});
    }, config.sync_ms);
  };

  const stopAll = () => {
    const p = poller?.stop();
    if (syncTimer) {
      (deps.clearIntervalFn ?? clearInterval)(syncTimer);
      syncTimer = undefined;
    }
    return { pollerStopped: !!p, hadActive: !!p?.hadActive, syncTimerCleared: true };
  };

  // Lifecycle contract: a factory must not start timers. Long-lived resources start on
  // session_start and are torn down on session_shutdown (idempotent on both sides).
  try {
    pi.on("session_start", (_event: any, ctx: any) => {
      // Capture the event context FIRST — every later read uses the proven ctx surface.
      lastCtx = ctx;
      sessionId = ctx?.sessionManager?.getSessionId?.() ?? "unknown";
      if (started) return; // never two pollers/sync timers per activation
      started = true;
      loadBridge();
      publish();
      // Durable journal + crash recovery: replay transitions and repair the two shapes a crash
      // can leave behind (result without journal record, open state for a terminal task).
      if (me?.ctl_dir) {
        try {
          journal = new Journal(path.join(me.ctl_dir, "journal.ndjson"));
          const actions = reconcile(me.ctl_dir, journal).filter((a) => a.action !== "noop");
          if (actions.length) {
            for (const a of actions) {
              pollerEvents.push({ type: `reconciled_${a.action}`, at: now(), detail: `${a.task_id}` });
            }
            journal.append({ type: "reconciled", worker_id: me.worker_id, detail: `${actions.length} repaired` });
          }
        } catch (e: any) {
          errors.push(`journal_init:${e?.message ?? e}`);
          journal = undefined;
        }
      }
      // Timers start IMMEDIATELY: a rejected initial sync must never leave the worker with no
      // poller and no sync timer (the p0.3.1-style silent death). The initial sync runs on its own.
      startPolling();
      startSyncTimer();
      void runSyncOnce().catch(() => {});
    });
  } catch {
    /* optional */
  }

  try {
    pi.on("session_shutdown", () => {
      // FreePi fires session_shutdown for session replacement and internal reloads too
      // ("cancellation, reload, session replacement, and process exit can converge on the
      // same path" — extensions.md). Our timers are PROCESS-scoped (they serve a fixed ctl
      // dir, not a session object): they must survive session replacement and reload, and
      // they die with the process itself. So shutdown must NOT stop them. p0.3.3 finding.
      lastCtx = undefined;
    });
  } catch {
    /* optional */
  }

  return { bridge, config, errors, commands, get poller() { return poller; }, get lastAck() { return lastAck; }, get pollerEvents() { return pollerEvents; }, startPolling, stopAll, runSyncOnce, tick, settled };
}

/** Default factory shape required by the pi extension loader: receives ExtensionAPI. */
export default function (pi: any) {
  return activate({ pi });
}
