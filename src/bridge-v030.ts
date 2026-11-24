/**
 * bridge-v030.ts — Swarm Bridge p0.3.0 core (OFFLINE PROTOTYPE, not deployed)
 *
 * Composes roles.ts (Role Registry) + protocol.ts (Hierarchical Task Protocol) into one
 * supervisor-side object. Deliberately has NO dependency on the pi runtime: every capability
 * takes injected paths/time so the whole thing is testable without a live session.
 *
 * Authority model (defence in depth — role.json is NOT trusted on its own):
 *   1. roles.authorize() gates every privileged call.
 *   2. The team document (`swarm.team/v1`) is authored by the operator and lists ctl paths;
 *      a worker may only write into paths that appear there, and only for its own children.
 *   3. Task envelopes are validated (lineage, assignee identity, accept criteria, work_dir)
 *      before any file is created; dispatch uses O_EXCL so a task id exists at most once.
 *   4. Results are re-validated against the parent task on collection; mismatch is rejected.
 *
 * Known, documented gap: atomic claim prevents concurrent double-claim, but a crash *after*
 * claim and *after* side effects cannot be made exactly-once without a side-effect journal.
 * Such tasks are marked `interrupted` and are never auto-retried.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { authorize, readRole, type Role } from "./roles.ts";
import * as P from "./protocol.ts";

export const BRIDGE_VERSION = "p0.4.2";
export const TEAM_SCHEMA = "swarm.team/v1";

export interface TeamMember {
  role: Role;
  ctl_dir: string;
}
export interface TeamDoc {
  schema: typeof TEAM_SCHEMA;
  team_id: string;
  root_worker: string;
  members: Record<string, TeamMember>;
}

export interface BridgeConfig {
  workerId: string;
  sessionId: string;
  ctlDir: string;
  team: TeamDoc;
  now?: () => number;
}

export interface LoadOutcome {
  ok: boolean;
  bridge?: SwarmBridge;
  errors: string[];
}

const iso = (ms: number) => new Date(ms).toISOString();

export function parseTeamDoc(raw: any): { ok: boolean; team?: TeamDoc; errors: string[] } {
  const e: string[] = [];
  if (!raw || typeof raw !== "object") return { ok: false, errors: ["team_not_object"] };
  if (raw.schema !== TEAM_SCHEMA) e.push(`bad_team_schema:${raw.schema}`);
  if (!raw.members || typeof raw.members !== "object") e.push("missing_members");
  else {
    const entries = Object.entries(raw.members) as [string, any][];
    if (entries.length === 0) e.push("empty_team");
    const leaders = entries.filter(([, m]) => m?.role === "TEAM_LEADER");
    if (leaders.length !== 1) e.push(`need_exactly_one_leader:${leaders.length}`);
    for (const [id, m] of entries) {
      if (!P.ID_RE.test(id)) e.push(`bad_member_id:${id}`);
      if (!["TEAM_LEADER", "EXECUTOR"].includes(m?.role)) e.push(`bad_member_role:${id}:${m?.role}`);
      if (typeof m?.ctl_dir !== "string" || !path.isAbsolute(m.ctl_dir)) e.push(`bad_member_ctl:${id}`);
    }
    const seen = new Set<string>();
    for (const [, m] of entries) {
      const abs = path.resolve(String(m?.ctl_dir));
      if (seen.has(abs)) e.push(`duplicate_ctl_dir:${abs}`);
      seen.add(abs);
    }
    if (raw.root_worker && !raw.members[raw.root_worker]) e.push(`root_worker_not_member:${raw.root_worker}`);
  }
  if (!P.ID_RE.test(String(raw.team_id ?? ""))) e.push("bad_team_id");
  return { ok: e.length === 0, team: e.length === 0 ? (raw as TeamDoc) : undefined, errors: e };
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function childPath(ctlDir: string, kind: "inbox" | "state" | "result" | "outbox" | "quarantine" | "blocked", id: string): string {
  return path.join(ctlDir, kind, `${id}.json`);
}
export const teamDir = (leaderCtl: string, rootId: string) => path.join(leaderCtl, "team", rootId);

export class SwarmBridge {
  readonly workerId: string;
  readonly sessionId: string;
  readonly ctlDir: string;
  readonly team: TeamDoc;
  readonly role: Role | undefined;
  readonly roleSource: "file" | "default" | "invalid";
  readonly roleError?: string;
  private readonly now: () => number;

  constructor(cfg: BridgeConfig, role: Role | undefined, roleSource: SwarmBridge["roleSource"], roleError?: string) {
    this.workerId = cfg.workerId;
    this.sessionId = cfg.sessionId;
    this.ctlDir = path.resolve(cfg.ctlDir);
    this.team = cfg.team;
    this.role = role;
    this.roleSource = roleSource;
    this.roleError = roleError;
    this.now = cfg.now ?? Date.now;
  }

  /** Load-time identity: role comes from the registry, but is validated by authorize() later. */
  static load(cfg: BridgeConfig): LoadOutcome {
    const errors: string[] = [];
    const tv = parseTeamDoc(cfg.team);
    if (!tv.ok) return { ok: false, errors: tv.errors };
    const team = tv.team!;
    const member = team.members[cfg.workerId];
    if (!member) return { ok: false, errors: [`worker_not_in_team:${cfg.workerId}`] };
    if (path.resolve(member.ctl_dir) !== path.resolve(cfg.ctlDir)) {
      return { ok: false, errors: [`ctl_dir_mismatch:${path.resolve(member.ctl_dir)}`] };
    }
    const r = readRole(cfg.ctlDir, { workerId: cfg.workerId, sessionId: cfg.sessionId });
    if (!r.ok) {
      errors.push(`role_invalid:${r.reason}`);
      return { ok: false, errors };
    }
    // A stale role.json that disagrees with the operator-authored team doc is a hard stop:
    // the team doc is the supervisor's authority, role.json only carries it.
    if (r.role !== member.role) {
      return { ok: false, errors: [`role_conflict:role.json=${r.role} team=${member.role}`] };
    }
    return { ok: true, bridge: new SwarmBridge(cfg, r.role, r.source as any), errors };
  }

  descriptor() {
    return {
      bridge_version: BRIDGE_VERSION,
      worker_id: this.workerId,
      session_id: this.sessionId,
      role: this.role ?? null,
      role_source: this.roleSource,
      team_id: this.team.team_id,
      ctl_dir: this.ctlDir,
      is_leader: this.role === "TEAM_LEADER",
      capabilities: {
        dispatch_child: authorize(this.role, "dispatch_child").ok,
        collect_children: authorize(this.role, "collect_children").ok,
        execute_task: authorize(this.role, "execute_task").ok,
      },
    };
  }

  private executorCtl(workerId: string): { ok: boolean; ctl?: string; reason?: string } {
    const m = this.team.members[workerId];
    if (!m) return { ok: false, reason: `unknown_member:${workerId}` };
    if (m.role !== "EXECUTOR" && workerId !== this.workerId) {
      return { ok: false, reason: `not_an_executor:${workerId}:${m.role}` };
    }
    return { ok: true, ctl: m.ctl_dir };
  }

  // ------------------------------------------------------------------ leader side

  /** Leader -> one executor. Outbox is the leader's durable intent; inbox is the delivery. */
  delegate(input: {
    root_task_id: string;
    run_id: string;
    task_id: string;
    parent_task_id?: string | null;
    target: string;
    objective: string;
    acceptance_criteria: string[];
    dependencies?: string[];
    deadline_ms?: number;
    max_attempts?: number;
    work_dir?: string;
    retry_of?: string;
  }): P.DispatchOutcome & { task?: P.TaskEnvelope } {
    const gate = authorize(this.role, "dispatch_child");
    if (!gate.ok) return { ok: false, reason: gate.reason };
    const ex = this.executorCtl(input.target);
    if (!ex.ok) return { ok: false, reason: ex.reason };

    const root = teamDir(this.ctlDir, input.root_task_id);
    const registryFile = path.join(root, "children.json");
    const registry: P.TaskEnvelope[] = fs.existsSync(registryFile)
      ? JSON.parse(fs.readFileSync(registryFile, "utf8")).children ?? []
      : [];

    const task = P.makeTask({
      task_id: input.task_id,
      parent_task_id: input.parent_task_id ?? null,
      root_task_id: input.root_task_id,
      run_id: input.run_id,
      team_id: this.team.team_id,
      assigned_by: { worker_id: this.workerId, role: this.role!, session_id: this.sessionId },
      assigned_to: { worker_id: input.target, role: "EXECUTOR" },
      objective: input.objective,
      acceptance_criteria: input.acceptance_criteria,
      dependencies: input.dependencies ?? [],
      work_dir: input.work_dir ?? path.join(ex.ctl!, "..", "work"),
      deadline_ms: input.deadline_ms,
      max_attempts: input.max_attempts,
      retry_of: input.retry_of,
    });

    const v = P.validateTask(task, {
      teamRoot: commonRoot(Object.values(this.team.members).map((m) => m.ctl_dir)),
      teamMembers: Object.fromEntries(Object.entries(this.team.members).map(([k, m]) => [k, m.role])),
      knownTasks: [...registry.map((t) => t.task_id), task.task_id],
    });
    if (!v.ok) return { ok: false, reason: `invalid_task:${v.errors.join(",")}` };

    // Durable intent first (so a crash never loses the decision), then atomic delivery.
    writeJsonAtomic(childPath(this.ctlDir, "outbox", task.task_id), {
      ...task,
      intent: "delegate",
      written_at: iso(this.now()),
    });
    // O_EXCL alone only protects the window while the file still sits in the inbox. Once a worker
    // claims it (rename inbox→state), a second dispatch of the same id would succeed and create a
    // duplicate task — observed as a real, load-dependent failure in mp-harness M4. So a task id that
    // is already known by registry, state or result is refused before delivery, and re-checked after
    // delivery in case a claimant moved the file while we were writing.
    const alreadyKnown = () =>
      registry.some((k) => k.task_id === task.task_id) ||
      fs.existsSync(path.join(ex.ctl!, "state", `${task.task_id}.json`)) ||
      fs.existsSync(path.join(ex.ctl!, "result", `${task.task_id}.json`));
    if (alreadyKnown()) return { ok: false, reason: "duplicate_task_id", task };
    const inboxTarget = path.join(ex.ctl!, "inbox", `${task.task_id}.json`);
    fs.mkdirSync(path.dirname(inboxTarget), { recursive: true, mode: 0o700 });
    let fd: number;
    try {
      fd = fs.openSync(inboxTarget, "wx", 0o600);
    } catch (e: any) {
      if (e?.code === "EEXIST") return { ok: false, reason: "duplicate_task_id", task };
      throw e;
    }
    try {
      const body = { ...task, status: "dispatched", dispatched_at: iso(this.now()) };
      fs.writeFileSync(fd, JSON.stringify(body, null, 2) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (alreadyKnown() && !registry.some((k) => k.task_id === task.task_id)) {
      // The envelope we just wrote is the duplicate: a claimant had already moved the first copy.
      try { fs.unlinkSync(inboxTarget); } catch { /* claimant owns it now */ }
      return { ok: false, reason: "duplicate_task_id", task };
    }
    registry.push({ ...task, status: "dispatched", dispatched_at: iso(this.now()) });
    writeJsonAtomic(registryFile, { schema: "swarm.children/v1", root_task_id: input.root_task_id, children: registry });
    return { ok: true, task, path: inboxTarget };
  }

  children(rootId: string): P.TaskEnvelope[] {
    const f = path.join(teamDir(this.ctlDir, rootId), "children.json");
    if (!fs.existsSync(f)) return [];
    return JSON.parse(fs.readFileSync(f, "utf8")).children ?? [];
  }

  /** Collect every child of a root; lineage is re-validated, never assumed. */
  collectRoot(rootId: string): P.TeamResult {
    const gate = authorize(this.role, "collect_children");
    if (!gate.ok) throw new Error(`forbidden:${gate.reason}`);
    const all = this.children(rootId);
    const superseded = new Set(
      all
        .filter((k) => k.retry_of && all.some((c) => c.task_id === k.task_id && this.hasResult(c)))
        .map((k) => k.retry_of as string),
    );
    const kids = all.filter((k) => !superseded.has(k.task_id));
    const files = new Map<string, string>();
    for (const k of kids) {
      const ex = this.team.members[k.assigned_to.worker_id];
      if (!ex) continue;
      const p = childPath(ex.ctl_dir, "result", k.task_id);
      if (fs.existsSync(p)) files.set(k.task_id, p);
    }
    const outcome = P.collect(kids, files, { now: this.now() });
    if (superseded.size) (outcome as any).superseded = [...superseded];
    const rootTask: P.TaskEnvelope = {
      ...(kids[0] ?? P.makeTask({
        task_id: rootId, parent_task_id: null, root_task_id: rootId, run_id: "unknown",
        team_id: this.team.team_id, assigned_by: { worker_id: this.workerId, role: this.role! },
        assigned_to: { worker_id: this.workerId, role: this.role! }, objective: "root",
        acceptance_criteria: ["x"], work_dir: this.ctlDir,
      })),
      task_id: rootId,
      root_task_id: rootId,
      parent_task_id: null,
    };
    const agg = P.aggregateTeamResult(
      rootTask,
      outcome,
      new Map(kids.map((k) => [k.task_id, k.assigned_to.worker_id])),
    );
    const body = {
      ...agg,
      collect: { missing: outcome.missing, duplicates: outcome.duplicates },
      collected_at: iso(this.now()),
    };
    const validation = P.validateTeamResult(body);
    if (!validation.ok) {
      throw new Error(`team_result_invalid:${validation.errors.join(",")}`);
    }
    writeJsonAtomic(path.join(teamDir(this.ctlDir, rootId), "result.json"), body);
    return agg;
  }

  /** Retry only child tasks that provably have no result and still have budget. */
  retryTimedOut(rootId: string): { created: string[]; skipped: { task_id: string; reason: string }[] } {
    const gate = authorize(this.role, "dispatch_child");
    if (!gate.ok) throw new Error(`forbidden:${gate.reason}`);
    const created: string[] = [];
    const skipped: { task_id: string; reason: string }[] = [];
    for (const kid of this.children(rootId)) {
      const ex = this.team.members[kid.assigned_to.worker_id];
      if (!ex) continue;
      if (fs.existsSync(childPath(ex.ctl_dir, "result", kid.task_id))) continue;
      const started = kid.dispatched_at ? Date.parse(kid.dispatched_at) : this.now();
      if (this.now() - started <= kid.deadline_ms) {
        skipped.push({ task_id: kid.task_id, reason: "not_expired" });
        continue;
      }
      const retries = this.children(rootId).filter((c) => new RegExp(`^${kid.task_id}_r\\d+$`).test(c.task_id)).length;
      const effectiveAttempts = Math.max(1, kid.attempts) + retries;
      if (effectiveAttempts >= kid.max_attempts) {
        skipped.push({ task_id: kid.task_id, reason: `attempts_exhausted:${effectiveAttempts}/${kid.max_attempts}` });
        continue;
      }
      const retryId = `${kid.task_id}_r${effectiveAttempts + 1}`;
      const r = this.delegate({
        root_task_id: rootId,
        run_id: kid.run_id,
        task_id: retryId,
        parent_task_id: kid.parent_task_id,
        target: kid.assigned_to.worker_id,
        objective: kid.objective,
        acceptance_criteria: kid.acceptance_criteria,
        dependencies: kid.dependencies,
        deadline_ms: kid.deadline_ms,
        max_attempts: kid.max_attempts,
        work_dir: kid.work_dir,
        retry_of: kid.task_id,
      });
      if (r.ok) created.push(retryId);
      else skipped.push({ task_id: kid.task_id, reason: r.reason ?? "retry_failed" });
    }
    return { created, skipped };
  }

  // ------------------------------------------------------------------ executor side

  /** Claim at most one queued task. Rejects anything not addressed to this worker. */
  claimNext(): { claimed?: P.TaskEnvelope; rejected?: string[]; reason?: string } {
    const gate = authorize(this.role, "execute_task");
    if (!gate.ok) return { reason: gate.reason };
    const inbox = path.join(this.ctlDir, "inbox");
    if (!fs.existsSync(inbox)) return {};
    const ids = fs
      .readdirSync(inbox)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.replace(/\.json$/, ""))
      .sort();
    const rejected: string[] = [];
    for (const id of ids) {
      const file = childPath(this.ctlDir, "inbox", id);
      let task: P.TaskEnvelope;
      try {
        task = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        fs.renameSync(file, childPath(this.ctlDir, "state", `${id}.corrupt`));
        rejected.push(`${id}:invalid_json`);
        continue;
      }
      if (task.assigned_to?.worker_id !== this.workerId) {
        // Quarantine, never delete: an audit trail of misrouted work is worth more than a clean dir.
        writeJsonAtomic(childPath(this.ctlDir, "quarantine", id), {
          ...task,
          status: "rejected",
          rejection: `not_addressed_to_me:${task.assigned_to?.worker_id}`,
          rejected_at: iso(this.now()),
        });
        fs.rmSync(file, { force: true });
        rejected.push(`${id}:not_addressed_to_me`);
        continue;
      }
      const deps = (task.dependencies ?? []).filter((d) => d !== id);
      const unmet = deps.filter((d) => !this.dependencySatisfied(task.root_task_id, d));
      if (unmet.length) {
        // Stay in the inbox: a blocked task is still pending work, not a rejected one.
        writeJsonAtomic(childPath(this.ctlDir, "blocked", id), {
          task_id: id,
          blocked_on: unmet,
          checked_at: iso(this.now()),
        });
        rejected.push(`${id}:dependencies_unmet:${unmet.join("|")}`);
        continue;
      }
      const age = task.dispatched_at ? this.now() - Date.parse(task.dispatched_at) : 0;
      if (age > task.deadline_ms) {
        // Never start work whose deadline already passed; surface it as a timeout instead.
        writeJsonAtomic(childPath(this.ctlDir, "state", id), {
          ...task,
          status: "timeout",
          timed_out_at: iso(this.now()),
          recovery_note: "expired_before_claim",
        });
        fs.rmSync(file, { force: true });
        rejected.push(`${id}:expired_before_claim`);
        continue;
      }
      const claimed = P.claimTask(this.ctlDir, id);
      if (!claimed.ok) {
        rejected.push(`${id}:${claimed.reason}`);
        continue;
      }
      return { claimed: claimed.task, rejected: rejected.length ? rejected : undefined };
    }
    return { rejected: rejected.length ? rejected : undefined };
  }

  private hasResult(task: P.TaskEnvelope): boolean {
    const ex = this.team.members[task.assigned_to?.worker_id];
    return !!ex && fs.existsSync(childPath(ex.ctl_dir, "result", task.task_id));
  }

  private dependencySatisfied(rootId: string, depId: string): boolean {
    const leader = Object.entries(this.team.members).find(([, m]) => m.role === "TEAM_LEADER");
    if (!leader) return false;
    const reg = path.join(teamDir(leader[1].ctl_dir, rootId), "children.json");
    if (!fs.existsSync(reg)) return false;
    const kids: P.TaskEnvelope[] = JSON.parse(fs.readFileSync(reg, "utf8")).children ?? [];
    const dep = kids.find((k) => k.task_id === depId);
    if (!dep) return false;
    const ex = this.team.members[dep.assigned_to.worker_id];
    if (!ex) return false;
    const rf = childPath(ex.ctl_dir, "result", depId);
    if (!fs.existsSync(rf)) return false;
    const { value } = P.readJsonSafe<P.ResultEnvelope>(rf);
    return !!value && value.success === true;
  }

  /** Complete a claimed task. Writing the result is the commit point. */
  complete(taskId: string, input: {
    success: boolean;
    summary: string;
    artifacts?: string[];
    checks?: string[];
    verified?: boolean;
    detail?: string;
    error?: string;
  }): { ok: boolean; duplicate?: boolean; reason?: string; path?: string } {
    const stateFile = childPath(this.ctlDir, "state", taskId);
    const { value: task, error } = P.readJsonSafe<P.TaskEnvelope>(stateFile);
    if (!task) return { ok: false, reason: `no_claimed_task:${error}` };
    if (task.assigned_to?.worker_id !== this.workerId) return { ok: false, reason: "not_my_task" };
    const resultFile = childPath(this.ctlDir, "result", taskId);
    if (fs.existsSync(resultFile)) return { ok: true, duplicate: true, reason: "result_exists", path: resultFile };

    const result = P.makeResult({
      task,
      worker_id: this.workerId,
      role: this.role!,
      success: input.success,
      summary: input.summary,
      artifacts: input.artifacts,
      verified: input.verified,
      checks: input.checks,
      detail: input.detail,
      error: input.error,
      started_at: (task as any).started_at,
    });
    const v = P.validateResult(result, task);
    if (!v.ok) return { ok: false, reason: `invalid_result:${v.errors.join(",")}` };
    const w = P.writeResult(this.ctlDir, result);
    writeJsonAtomic(stateFile, { ...task, status: result.status, finished_at: result.finished_at });
    return { ok: true, path: w.path };
  }

  /**
   * Crash recovery. Two laws:
   *   - a result on disk always wins over an unfinished state file;
   *   - a claimed task that expired without a result is `interrupted`, never auto-retried,
   *     because side effects may already have happened.
   */
  recover(): { finalized: string[]; interrupted: string[]; expired: string[]; corrupt: string[] } {
    const finalized: string[] = [];
    const interrupted: string[] = [];
    const expired: string[] = [];
    const corrupt: string[] = [];
    const stateDir = path.join(this.ctlDir, "state");
    if (!fs.existsSync(stateDir)) return { finalized, interrupted, expired, corrupt };
    for (const f of fs.readdirSync(stateDir)) {
      const id = f.replace(/\.json$/, "");
      const stateFile = path.join(stateDir, f);
      const { value: st } = P.readJsonSafe<any>(stateFile);
      if (!st) {
        corrupt.push(id);
        continue;
      }
      const resultFile = childPath(this.ctlDir, "result", id);
      if (fs.existsSync(resultFile)) {
        const { value: res } = P.readJsonSafe<P.ResultEnvelope>(resultFile);
        if (res && st.status !== res.status) {
          writeJsonAtomic(stateFile, { ...st, status: res.status, finished_at: res.finished_at, recovered: "result_wins" });
          finalized.push(id);
        }
        continue;
      }
      if (st.status !== "running") continue;
      const started = Date.parse(st.started_at ?? st.dispatched_at ?? iso(this.now()));
      if (this.now() - started <= (st.deadline_ms ?? 0)) continue;
      const exhausted = (st.attempts ?? 0) >= (st.max_attempts ?? 1);
      const next = exhausted ? "timeout" : "interrupted";
      writeJsonAtomic(stateFile, {
        ...st,
        status: next,
        recovered_at: iso(this.now()),
        recovery_note: exhausted ? "deadline_expired_no_budget" : "claimed_then_lost_side_effects_unknown",
      });
      (exhausted ? expired : interrupted).push(id);
    }
    return { finalized, interrupted, expired, corrupt };
  }

  /** Explicit, human-approved retry of an interrupted task (duplicate side effects possible). */
  retryInterrupted(rootId: string, taskId: string, confirm: boolean): { ok: boolean; new_task?: string; reason?: string } {
    if (!confirm) return { ok: false, reason: "not_confirmed" };
    const gate = authorize(this.role, "dispatch_child");
    if (!gate.ok) return { ok: false, reason: gate.reason };
    const kids = this.children(rootId);
    const kid = kids.find((k) => k.task_id === taskId);
    if (!kid) return { ok: false, reason: "unknown_task" };
    const newId = `${taskId}_i${this.now()}`;
    const r = this.delegate({
      root_task_id: rootId,
      run_id: kid.run_id,
      task_id: newId,
      parent_task_id: kid.parent_task_id,
      target: kid.assigned_to.worker_id,
      objective: kid.objective,
      acceptance_criteria: kid.acceptance_criteria,
      dependencies: kid.dependencies,
      deadline_ms: kid.deadline_ms,
      max_attempts: 1,
      work_dir: kid.work_dir,
      retry_of: taskId,
    });
    return r.ok ? { ok: true, new_task: newId } : { ok: false, reason: r.reason };
  }

  // ------------------------------------------------------------------ reporting

  teamStatus(rootId?: string): string {
    const lines: string[] = [];
    const d = this.descriptor();
    lines.push(`team=${d.team_id} worker=${d.worker_id} role=${d.role} bridge=${d.bridge_version} source=${d.role_source}`);
    for (const [wid, m] of Object.entries(this.team.members)) {
      const mine = wid === this.workerId ? " (me)" : "";
      lines.push(`  ${wid.padEnd(3)} ${m.role.padEnd(12)} ${mine}`);
    }
    if (!rootId) return lines.join("\n");
    const kids = this.children(rootId);
    if (!kids.length) {
      lines.push(`root=${rootId} children=0`);
      return lines.join("\n");
    }
    lines.push(`root=${rootId} children=${kids.length}`);
    let done = 0;
    let failed = 0;
    let pending = 0;
    for (const k of kids) {
      const ex = this.team.members[k.assigned_to.worker_id];
      const rf = ex ? childPath(ex.ctl_dir, "result", k.task_id) : "";
      const exists = !!rf && fs.existsSync(rf);
      const { value: res } = exists ? P.readJsonSafe<P.ResultEnvelope>(rf) : { value: undefined };
      const state = exists ? (res!.success ? "completed" : "failed") : k.dispatched_at ? "dispatched" : "queued";
      if (state === "completed") done++;
      else if (state === "failed") failed++;
      else pending++;
      lines.push(`  ${k.task_id.padEnd(22)} -> ${k.assigned_to.worker_id.padEnd(3)} ${state.padEnd(11)} attempts=${k.attempts}/${k.max_attempts}${res ? ` "${res.summary.slice(0, 40)}"` : ""}`);
    }
    lines.push(`summary: completed=${done} failed=${failed} pending=${pending}`);
    return lines.join("\n");
  }
}

/** Team root = deepest shared ancestor of all ctl dirs (used for work_dir containment). */
export function commonRoot(dirs: string[]): string {
  if (!dirs.length) return "/";
  const split = dirs.map((d) => path.resolve(d).split(path.sep));
  const out: string[] = [];
  for (let i = 0; i < Math.min(...split.map((s) => s.length)); i++) {
    const seg = split[0][i];
    if (split.every((s) => s[i] === seg)) out.push(seg);
    else break;
  }
  return out.join(path.sep) || path.sep;
}
