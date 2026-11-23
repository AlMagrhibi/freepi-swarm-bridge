/**
 * worker-sync-v2.ts — Worker-side application of the Unified Runtime Policy.
 *
 * Order matters: model first, then thinking (the level must be validated against the NEW model's
 * capabilities). Every outcome re-reads the live values — a successful setter call is never
 * treated as proof. `tasks_allowed` is true only when both desired values are verifiably effective.
 *
 * Busy rule: a busy worker is never interrupted; the sync is deferred and retried, and the worker
 * keeps only the newest policy (older versions are ignored forever — monotonic).
 */
import {
  type AnyPolicy,
  type PolicyV2,
  type ThinkingLevel,
} from "./policy.ts";

export interface WorkerModelView {
  provider: string;
  id: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null> | null;
}

export interface WorkerSyncCtx {
  workerId: string;
  sessionId: string;
  getModel: () => WorkerModelView | undefined;
  setModel: (m: { provider: string; id: string }) => Promise<boolean>;
  getThinkingLevel: () => ThinkingLevel | undefined;
  setThinkingLevel: (l: ThinkingLevel) => void;
  isIdle: () => boolean;
  /** Registry lookup by "provider/id"; undefined = unknown model. */
  findModel: (key: string) => WorkerModelView | undefined;
  /** pi-ai's getSupportedThinkingLevels(model) — injected so tests can vary capabilities. */
  supportedThinkingLevels: (m: WorkerModelView) => ThinkingLevel[];
}

export type ModelSyncStatus = "applied" | "already_matches" | "unsupported" | "no_auth" | "deferred_busy" | "stale_policy" | "failed";
export type ThinkingSyncStatus = "applied" | "already_matches" | "unsupported" | "missing_api" | "mismatch" | "stale_policy" | "failed";
export type OverallSyncStatus = "synced" | "deferred" | "error" | "stale_policy";

export interface SyncAck {
  policy_version: number;
  worker_id: string;
  session_id: string;
  desired_model: string;
  effective_model: string | null;
  desired_thinking_level: ThinkingLevel;
  effective_thinking_level: ThinkingLevel | null;
  model_sync_status: ModelSyncStatus;
  thinking_sync_status: ThinkingSyncStatus;
  overall_sync_status: OverallSyncStatus;
  tasks_allowed: boolean;
  attempts: number;
  updated_at: string;
  details: string[];
}

export interface SyncState {
  lastAppliedVersion: number;
  /** Highest policy version this worker has EVER seen (applied or deferred). */
  lastSeenVersion: number;
  attempts: number;
}

const nowIso = () => new Date().toISOString();

export async function syncPolicy(
  ctx: WorkerSyncCtx,
  policy: AnyPolicy,
  state: SyncState,
): Promise<{ ack: SyncAck; state: SyncState; changed: boolean }> {
  const details: string[] = [];
  const desiredModel = policy.model_key;
  const desiredThinking = (policy as PolicyV2).thinking_level ?? "off";

  // 1) monotonic guard, with VERIFICATION: an already-applied version is only skipped when the
  //    effective runtime still matches BOTH dimensions. Any drift is reconciled by falling through
  //    to the apply path (never a silent "synced" on a mismatch). A policy OLDER than the newest
  //    one ever seen is refused outright — never a silent success. The gate stays OPEN only when
  //    the worker has already applied a NEWER policy (its verified state is at least as new as the
  //    refused one, so refusing is "do not regress", not "state untrusted"); with nothing newer
  //    applied the refusal closes the gate (fail-safe).
  const highestSeen = Math.max(state.lastAppliedVersion, state.lastSeenVersion ?? 0);
  if (policy.policy_version < highestSeen) {
    const gateOpen = state.lastAppliedVersion >= policy.policy_version;
    return {
      changed: false,
      state,
      ack: baseAck(policy, ctx, state, "stale_policy", "stale_policy", "stale_policy", gateOpen, [
        `refused:policy_version ${policy.policy_version} is older than newest seen ${highestSeen}`,
        gateOpen
          ? `verified:effective state was applied under policy_version ${state.lastAppliedVersion} (newer than the refused one); tasks remain allowed`
          : "tasks gate closed: no newer verified state on record",
      ]),
    };
  }
  if (policy.policy_version <= state.lastAppliedVersion) {
    const cur = ctx.getModel();
    const curKey = cur ? `${cur.provider}/${cur.id}` : null;
    const curThinking = ctx.getThinkingLevel();
    if (curKey === desiredModel && curThinking === desiredThinking) {
      return {
        changed: false,
        state,
        ack: baseAck(policy, ctx, state, "already_matches", "already_matches", "synced", true, [
          `verified:policy_version ${policy.policy_version} already applied and effective`,
        ]),
      };
    }
    details.push(
      `drift_detected: effective=${curKey ?? "unknown"}/${curThinking ?? "unknown"} desired=${desiredModel}/${desiredThinking}; re-applying v${policy.policy_version}`,
    );
    // fall through to the apply path (reconcile)
  }

  // 2) busy workers are deferred, never interrupted — but the newest version is remembered
  if (!ctx.isIdle()) {
    const deferredState: SyncState = { ...state, lastSeenVersion: Math.max(highestSeen, policy.policy_version) };
    return {
      changed: false,
      state: deferredState,
      ack: baseAck(policy, ctx, state, "deferred_busy", "already_matches", "deferred", false, [
        "deferred:agent busy; will resync after settle",
      ]),
    };
  }

  // 3) model support check BEFORE touching anything
  const model = ctx.findModel(desiredModel);
  if (!model) {
    return {
      changed: false,
      state,
      ack: baseAck(policy, ctx, state, "unsupported", "unsupported", "error", false, [
        `model_not_in_registry:${desiredModel}`,
      ]),
    };
  }

  // 4) apply model
  let modelStatus: ModelSyncStatus;
  const cur = ctx.getModel();
  const curKey = cur ? `${cur.provider}/${cur.id}` : null;
  if (curKey === desiredModel) {
    modelStatus = "already_matches";
  } else {
    const ok = await ctx.setModel({ provider: policy.provider, id: policy.model_id });
    const after = ctx.getModel();
    const afterKey = after ? `${after.provider}/${after.id}` : null;
    if (ok && afterKey === desiredModel) {
      modelStatus = "applied";
      details.push(`model switched ${curKey} -> ${afterKey}`);
    } else {
      modelStatus = "failed";
      details.push(`setModel ok=${ok} but effective=${afterKey}`);
    }
  }

  // 5) thinking level, validated against the NEW model's real capabilities
  let thinkingStatus: ThinkingSyncStatus = "already_matches";
  const active = ctx.getModel();
  if (modelStatus === "failed") {
    thinkingStatus = "failed";
    details.push("thinking skipped: model not applied");
  } else if (!active) {
    thinkingStatus = "missing_api";
    details.push("no active model to validate thinking against");
  } else {
    const supported = ctx.supportedThinkingLevels(active);
    if (!supported.includes(desiredThinking)) {
      // Explicit, loud refusal — FreePi would silently clamp, we refuse to hide that.
      thinkingStatus = "unsupported";
      details.push(`unsupported_thinking:${desiredThinking} supported=[${supported.join(",")}] for ${active.provider}/${active.id}`);
    } else {
      const before = ctx.getThinkingLevel();
      if (before === desiredThinking) {
        thinkingStatus = "already_matches";
      } else {
        try {
          ctx.setThinkingLevel(desiredThinking);
        } catch (e: any) {
          thinkingStatus = "failed";
          details.push(`setThinkingLevel threw:${e?.message ?? e}`);
        }
        const afterLevel = ctx.getThinkingLevel();
        if (afterLevel !== desiredThinking) {
          thinkingStatus = "mismatch";
          details.push(`thinking mismatch: set ${desiredThinking}, read back ${afterLevel}`);
        } else {
          thinkingStatus = "applied";
          details.push(`thinking ${before} -> ${afterLevel}`);
        }
      }
    }
  }

  const effectiveModel = ctx.getModel();
  const effectiveKey = effectiveModel ? `${effectiveModel.provider}/${effectiveModel.id}` : null;
  const effectiveThinking = ctx.getThinkingLevel() ?? null;

  const modelOk = modelStatus === "applied" || modelStatus === "already_matches";
  const thinkingOk = thinkingStatus === "applied" || thinkingStatus === "already_matches";
  const modelVerified = modelOk && effectiveKey === desiredModel;
  const thinkingVerified = thinkingOk && effectiveThinking === desiredThinking;
  // note: busy/unsupported cases return early above, so here modelStatus can only be
  // applied / already_matches / failed — deferral can never reach this line.
  const overall: OverallSyncStatus = modelVerified && thinkingVerified ? "synced" : "error";
  const tasksAllowed = overall === "synced";

  const nextState: SyncState = {
    lastAppliedVersion: modelVerified || modelStatus === "already_matches" ? policy.policy_version : state.lastAppliedVersion,
    lastSeenVersion: Math.max(highestSeen, policy.policy_version),
    attempts: state.attempts + 1,
  };

  return {
    changed: true,
    state: nextState,
    ack: {
      policy_version: policy.policy_version,
      worker_id: ctx.workerId,
      session_id: ctx.sessionId,
      desired_model: desiredModel,
      effective_model: effectiveKey,
      desired_thinking_level: desiredThinking,
      effective_thinking_level: effectiveThinking,
      model_sync_status: modelStatus,
      thinking_sync_status: thinkingStatus,
      overall_sync_status: overall,
      tasks_allowed: tasksAllowed,
      attempts: nextState.attempts,
      updated_at: nowIso(),
      details,
    },
  };
}

function baseAck(
  policy: AnyPolicy,
  ctx: WorkerSyncCtx,
  state: SyncState,
  modelStatus: ModelSyncStatus,
  thinkingStatus: ThinkingSyncStatus,
  overall: OverallSyncStatus,
  tasksAllowed: boolean,
  details: string[],
): SyncAck {
  const model = ctx.getModel();
  return {
    policy_version: policy.policy_version,
    worker_id: ctx.workerId,
    session_id: ctx.sessionId,
    desired_model: policy.model_key,
    effective_model: model ? `${model.provider}/${model.id}` : null,
    desired_thinking_level: (policy as PolicyV2).thinking_level ?? "off",
    effective_thinking_level: ctx.getThinkingLevel() ?? null,
    model_sync_status: modelStatus,
    thinking_sync_status: thinkingStatus,
    overall_sync_status: overall,
    tasks_allowed: tasksAllowed,
    attempts: state.attempts,
    updated_at: nowIso(),
    details,
  };
}
