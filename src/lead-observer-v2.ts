/**
 * lead-observer-v2.ts — Lead-side publisher for the Unified Runtime Policy (model + thinking).
 *
 * Behaviour:
 *  - listens to model_select AND thinking_level_select, then publishes the FINAL consistent state
 *    (coalesced), never an intermediate one: a model switch that also changes the thinking level
 *    results in ONE publish describing both.
 *  - never publishes the same state twice (fingerprint dedupe), never rolls versions back.
 *  - owner guard: a second live lead session cannot hijack a fresh policy (same rule as p0.1.0).
 *  - workers cannot publish: the observer is the only writer and it stamps lead identity.
 */
import * as fs from "node:fs";
import {
  POLICY_SCHEMA_V2,
  readAnyPolicy,
  stateFingerprint,
  writePolicyAtomic,
  type PolicyV2,
  type ThinkingLevel,
} from "./policy.ts";

export interface LeadSnapshot {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

export interface LeadObserverDeps {
  policyFile: string;
  leadSessionId: string;
  leadPid: number;
  snapshot: () => LeadSnapshot | undefined; // undefined = nothing selected yet
  now?: () => number;
  /** Injectable timer for coalescing; defaults to setTimeout. Tests pass an immediate runner. */
  schedule?: (fn: () => void, ms: number) => void;
  ownerStaleMs?: number;
  pidAlive?: (pid: number) => boolean;
  log?: (line: string) => void;
}

export interface PublishOutcome {
  published: boolean;
  policy?: PolicyV2;
  reason?: string;
}

const DEFAULT_SCHEDULE: NonNullable<LeadObserverDeps["schedule"]> = (fn, ms) => setTimeout(fn, ms);

export class LeadObserverV2 {
  private deps: LeadObserverDeps;
  private pending = false;
  private lastFingerprint = "";
  private stopped = false;

  constructor(deps: LeadObserverDeps) {
    this.deps = deps;
    // Seed the fingerprint from what is already on disk so a reload does not re-publish.
    const cur = readAnyPolicy(deps.policyFile);
    if (cur.ok && cur.policy?.schema === POLICY_SCHEMA_V2) {
      this.lastFingerprint = stateFingerprint(cur.policy);
    }
  }

  private log(line: string) {
    this.deps.log?.(`${new Date((this.deps.now ?? Date.now)()).toISOString()} ${line}`);
  }

  private pidAlive(pid: number): boolean {
    if (this.deps.pidAlive) return this.deps.pidAlive(pid);
    try {
      fs.existsSync(`/proc/${pid}`);
      return true;
    } catch {
      return false;
    }
  }

  /** Called for both `model_select` and `thinking_level_select`. Coalesces bursts. */
  onRuntimeChange(): void {
    if (this.stopped) return;
    if (this.pending) return;
    this.pending = true;
    (this.deps.schedule ?? DEFAULT_SCHEDULE)(() => {
      this.pending = false;
      if (!this.stopped) this.publish();
    }, 50);
  }

  publish(): PublishOutcome {
    const snap = this.deps.snapshot();
    if (!snap) return { published: false, reason: "no_snapshot" };
    const fp = stateFingerprint({ model_key: `${snap.provider}/${snap.modelId}`, thinking_level: snap.thinkingLevel });

    const cur = readAnyPolicy(this.deps.policyFile);
    if (cur.ok && cur.policy?.schema === POLICY_SCHEMA_V2) {
      const p = cur.policy;
      // Owner guard: never hijack a policy owned by a live, different lead session.
      if (p.lead_pid !== this.deps.leadPid && this.pidAlive(p.lead_pid)) {
        const age = (this.deps.now ?? Date.now)() - Date.parse(p.published_at);
        if (age < (this.deps.ownerStaleMs ?? 60_000)) {
          return { published: false, reason: `policy_owner_mismatch:${p.lead_pid}` };
        }
      }
      if (fp === this.lastFingerprint) {
        return { published: false, reason: "state_unchanged" };
      }
    }

    const nextVersion = (cur.version ?? 0) + 1;
    const prev = cur.ok && cur.policy?.schema === POLICY_SCHEMA_V2 ? cur.policy : undefined;
    const policy: PolicyV2 = {
      schema: POLICY_SCHEMA_V2,
      schema_version: 2,
      policy_version: nextVersion,
      provider: snap.provider,
      model_id: snap.modelId,
      model_key: `${snap.provider}/${snap.modelId}`,
      thinking_level: snap.thinkingLevel,
      lead_session_id: this.deps.leadSessionId,
      lead_pid: this.deps.leadPid,
      published_at: new Date((this.deps.now ?? Date.now)()).toISOString(),
      source: "set",
      previous_policy_version: prev ? prev.policy_version : null,
      previous_model_key: prev?.model_key,
      previous_thinking_level: prev?.thinking_level,
    };
    writePolicyAtomic(this.deps.policyFile, policy);
    this.lastFingerprint = fp;
    this.log(`policy_published policy_version=${policy.policy_version} model_key=${policy.model_key} thinking=${policy.thinking_level} source=${policy.source}`);
    return { published: true, policy };
  }

  stop(): void {
    this.stopped = true;
  }
}
