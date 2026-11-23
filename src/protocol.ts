/**
 * protocol.ts — Hierarchical Task Protocol v2 (offline prototype)
 *
 * Lineage: root_task_id (created by PRIMARY_LEAD) -> parent_task_id -> task_id.
 * Every hop is a file in a supervisor-approved directory, written atomically, claimed exactly once.
 *
 * Directory contract (per worker CTL):
 *   inbox/<task_id>.json    queued child task (written by the TEAM_LEADER, claimed by the executor)
 *   state/<task_id>.json    claimed/running/terminal state owned by the executor
 *   result/<task_id>.json   result envelope owned by the executor
 *   team/<root>/children.json, team/<root>/result.json  leader-owned registry and team result
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Role } from "./roles.js";

export const TASK_SCHEMA = "swarm.task/v2";
export const RESULT_SCHEMA = "swarm.result/v2";
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type TaskStatus =
  | "queued"
  | "dispatched"
  | "running"
  | "completed"
  | "failed"
  | "timeout"
  | "rejected"
  | "cancelled";

export const TERMINAL: TaskStatus[] = ["completed", "failed", "timeout", "rejected", "cancelled"];
export const isTerminal = (s: TaskStatus) => TERMINAL.includes(s);

export interface Actor {
  worker_id: string;
  role: Role;
  session_id?: string;
}

export interface TaskEnvelope {
  schema: typeof TASK_SCHEMA;
  task_id: string;
  parent_task_id: string | null;
  root_task_id: string;
  run_id: string;
  team_id: string;
  role: Role;
  assigned_by: Actor;
  assigned_to: Actor;
  objective: string;
  acceptance_criteria: string[];
  dependencies: string[];
  work_dir: string;
  status: TaskStatus;
  attempts: number;
  max_attempts: number;
  retry_of?: string;
  created_at: string;
  dispatched_at?: string;
  deadline_ms: number;
  artifacts: string[];
  notes?: string;
}

export interface ResultEnvelope {
  schema: typeof RESULT_SCHEMA;
  task_id: string;
  parent_task_id: string | null;
  root_task_id: string;
  run_id: string;
  team_id: string;
  worker_id: string;
  role: Role;
  status: "completed" | "failed";
  success: boolean;
  summary: string;
  artifacts: string[];
  verification: { verified: boolean; checks: string[]; detail: string };
  started_at?: string;
  finished_at: string;
  error?: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

const nowIso = () => new Date().toISOString();

export interface MakeTaskInput {
  task_id: string;
  parent_task_id: string | null;
  root_task_id: string;
  run_id: string;
  team_id: string;
  assigned_by: Actor;
  assigned_to: Actor;
  objective: string;
  acceptance_criteria: string[];
  dependencies?: string[];
  work_dir: string;
  deadline_ms?: number;
  retry_of?: string;
  max_attempts?: number;
}

export function makeTask(input: MakeTaskInput): TaskEnvelope {
  return {
    schema: TASK_SCHEMA,
    task_id: input.task_id,
    parent_task_id: input.parent_task_id,
    root_task_id: input.root_task_id,
    run_id: input.run_id,
    team_id: input.team_id,
    role: input.assigned_to.role,
    assigned_by: input.assigned_by,
    assigned_to: input.assigned_to,
    objective: input.objective,
    acceptance_criteria: input.acceptance_criteria,
    dependencies: input.dependencies ?? [],
    work_dir: input.work_dir,
    status: "queued",
    attempts: 0,
    max_attempts: input.max_attempts ?? 1,
    ...(input.retry_of ? { retry_of: input.retry_of } : {}),
    created_at: nowIso(),
    deadline_ms: input.deadline_ms ?? 10 * 60 * 1000,
    artifacts: [],
  };
}

const inside = (child: string, root: string): boolean => {
  const r = path.resolve(root);
  const c = path.resolve(child);
  return c === r || c.startsWith(r + path.sep);
};

export function validateTask(
  t: any,
  opts: { teamRoot: string; teamMembers?: Record<string, Role>; knownTasks?: string[] },
): ValidationResult {
  const e: string[] = [];
  if (!t || typeof t !== "object") return { ok: false, errors: ["not_an_object"] };
  if (t.schema !== TASK_SCHEMA) e.push(`bad_schema:${t.schema}`);
  if (!ID_RE.test(String(t.task_id ?? ""))) e.push("bad_task_id");
  if (!ID_RE.test(String(t.root_task_id ?? ""))) e.push("bad_root_task_id");
  if (!ID_RE.test(String(t.run_id ?? ""))) e.push("bad_run_id");
  if (t.parent_task_id !== null && !ID_RE.test(String(t.parent_task_id ?? ""))) e.push("bad_parent_task_id");
  if (t.parent_task_id === t.task_id) e.push("self_parent");
  if (t.parent_task_id === null && t.root_task_id !== t.task_id) e.push("root_must_equal_task_when_no_parent");
  if (t.parent_task_id !== null && t.root_task_id === t.task_id) e.push("child_cannot_be_its_own_root");

  const byRole = t.assigned_by?.role;
  if (!["PRIMARY_LEAD", "TEAM_LEADER"].includes(byRole)) e.push(`bad_assigner_role:${byRole}`);
  const toRole = t.assigned_to?.role ?? t.role;
  if (!["TEAM_LEADER", "EXECUTOR"].includes(toRole)) e.push(`bad_assignee_role:${toRole}`);

  if (opts.teamMembers) {
    const declared = opts.teamMembers[t.assigned_to?.worker_id];
    if (!declared) e.push(`unknown_assignee:${t.assigned_to?.worker_id}`);
    else if (declared !== toRole) e.push(`assignee_role_mismatch:${declared}!=${toRole}`);
  }
  if (!Array.isArray(t.acceptance_criteria) || t.acceptance_criteria.length === 0) e.push("missing_acceptance_criteria");
  if (!Array.isArray(t.dependencies)) e.push("bad_dependencies");
  else {
    if (t.dependencies.includes(t.task_id)) e.push("self_dependency");
    if (opts.knownTasks) {
      for (const d of t.dependencies) if (!opts.knownTasks.includes(d)) e.push(`unresolved_dependency:${d}`);
    }
  }
  if (!inside(t.work_dir ?? "", opts.teamRoot)) e.push("work_dir_outside_team_root");
  if (!Number.isInteger(t.max_attempts) || t.max_attempts < 1) e.push("bad_max_attempts");
  if (typeof t.objective !== "string" || t.objective.trim().length < 8) e.push("objective_too_short");
  if (t.retry_of && t.retry_of === t.task_id) e.push("retry_of_self");
  return { ok: e.length === 0, errors: e };
}

export function validateResult(r: any, t: TaskEnvelope): ValidationResult {
  const e: string[] = [];
  if (!r || typeof r !== "object") return { ok: false, errors: ["not_an_object"] };
  if (r.schema !== RESULT_SCHEMA) e.push(`bad_schema:${r.schema}`);
  if (r.task_id !== t.task_id) e.push(`task_id_mismatch:${r.task_id}!=${t.task_id}`);
  if (r.root_task_id !== t.root_task_id) e.push(`root_mismatch:${r.root_task_id}!=${t.root_task_id}`);
  if ((r.parent_task_id ?? null) !== (t.parent_task_id ?? null)) e.push("parent_mismatch");
  if (r.run_id !== t.run_id) e.push("run_mismatch");
  if (r.worker_id !== t.assigned_to.worker_id) e.push(`worker_mismatch:${r.worker_id}`);
  if (!["completed", "failed"].includes(r.status)) e.push(`bad_status:${r.status}`);
  if (typeof r.success !== "boolean") e.push("bad_success");
  if (!r.verification || typeof r.verification.verified !== "boolean") e.push("missing_verification");
  return { ok: e.length === 0, errors: e };
}

/** Stable key for dedupe: identical work in the same run is the same task. */
export function idempotencyKey(t: Pick<TaskEnvelope, "team_id" | "root_task_id" | "run_id" | "task_id">): string {
  return `${t.team_id}/${t.root_task_id}/${t.run_id}/${t.task_id}`;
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

export interface DispatchOutcome {
  ok: boolean;
  path?: string;
  reason?: string;
}

/** Leader -> executor hop. O_EXCL guarantees a task id can be dispatched at most once. */
export function dispatchChild(
  task: TaskEnvelope,
  ctx: { teamRoot: string; teamMembers: Record<string, Role>; knownTasks: string[] },
): DispatchOutcome {
  const v = validateTask(task, ctx);
  if (!v.ok) return { ok: false, reason: `invalid_task:${v.errors.join(",")}` };
  const inbox = path.join(task.work_dir, "..", "ctl", "inbox");
  const file = path.join(inbox, `${task.task_id}.json`);
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = fs.openSync(file, "wx", 0o600); // wx == O_EXCL
  } catch (e: any) {
    if (e?.code === "EEXIST") return { ok: false, path: file, reason: "duplicate_task_id" };
    throw e;
  }
  try {
    const body = { ...task, status: "dispatched" as TaskStatus, dispatched_at: nowIso() };
    fs.writeFileSync(fd, JSON.stringify(body, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, path: file };
}

/** Executor claims a queued task exactly once (atomic rename inbox -> state). */
export function claimTask(ctlDir: string, taskId: string): { ok: boolean; task?: TaskEnvelope; reason?: string } {
  if (!ID_RE.test(taskId)) return { ok: false, reason: "bad_task_id" };
  const inbox = path.join(ctlDir, "inbox", `${taskId}.json`);
  const state = path.join(ctlDir, "state", `${taskId}.json`);
  fs.mkdirSync(path.dirname(state), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(inbox, state);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { ok: false, reason: "not_in_inbox" };
    throw e;
  }
  const claimed = JSON.parse(fs.readFileSync(state, "utf8")) as TaskEnvelope;
  const running: TaskEnvelope = { ...claimed, status: "running", attempts: claimed.attempts + 1, started_at: nowIso() } as TaskEnvelope;
  writeJsonAtomic(state, running);
  return { ok: true, task: running };
}

export function writeResult(ctlDir: string, result: ResultEnvelope): { ok: boolean; path: string } {
  const file = path.join(ctlDir, "result", `${result.task_id}.json`);
  writeJsonAtomic(file, result);
  return { ok: true, path: file };
}

export function readJsonSafe<T>(file: string): { value?: T; error?: string } {
  try {
    return { value: JSON.parse(fs.readFileSync(file, "utf8")) as T };
  } catch (e: any) {
    return { error: e?.code === "ENOENT" ? "missing" : `invalid:${e?.message ?? e}` };
  }
}

export interface CollectOutcome {
  status: "complete" | "pending" | "timeout" | "failed";
  results: ResultEnvelope[];
  missing: string[];
  invalid: { task_id: string; error: string }[];
  rejected: { task_id: string; errors: string[] }[];
  duplicates: number;
}

/** Leader -> collect. Never treats the presence of files as success: lineage is re-verified. */
export function collect(
  tasks: TaskEnvelope[],
  resultFiles: Map<string, string>,
  opts: { now?: number } = {},
): CollectOutcome {
  const now = opts.now ?? Date.now();
  const results: ResultEnvelope[] = [];
  const missing: string[] = [];
  const invalid: { task_id: string; error: string }[] = [];
  const rejected: { task_id: string; errors: string[] }[] = [];
  let duplicates = 0;
  const seen = new Set<string>();

  for (const t of tasks) {
    const file = resultFiles.get(t.task_id);
    if (!file) {
      const started = t.dispatched_at ? Date.parse(t.dispatched_at) : now;
      if (now - started > t.deadline_ms) missing.push(t.task_id);
      else missing.push(t.task_id);
      continue;
    }
    const { value, error } = readJsonSafe<ResultEnvelope>(file);
    if (error || !value) {
      invalid.push({ task_id: t.task_id, error: error ?? "unreadable" });
      continue;
    }
    const v = validateResult(value, t);
    if (!v.ok) {
      rejected.push({ task_id: t.task_id, errors: v.errors });
      continue;
    }
    if (seen.has(value.task_id)) duplicates++;
    else seen.add(value.task_id);
    results.push(value);
  }

  const timedOut = tasks.filter((t) => {
    if (resultFiles.has(t.task_id)) return false;
    const started = t.dispatched_at ? Date.parse(t.dispatched_at) : now;
    return now - started > t.deadline_ms;
  });

  let status: CollectOutcome["status"];
  if (rejected.length || invalid.length) status = "failed";
  else if (results.length === tasks.length) status = "complete";
  else if (timedOut.length) status = "timeout";
  else status = "pending";

  return { status, results, missing, invalid, rejected, duplicates };
}

export interface TeamResultChild {
  task_id: string;
  worker_id: string;
  /** The executor actor this child was assigned to at dispatch time (p0.4.0). */
  target: string;
  status: string;
  success: boolean;
  summary: string;
  artifacts: string[];
  /** Flat list of artifact references for downstream tooling (same content as `artifacts`). */
  artifact_references: string[];
  started_at?: string;
  finished_at?: string;
}

export interface TeamResult {
  schema: "swarm.team-result/v1";
  root_task_id: string;
  run_id: string;
  team_id: string;
  /** Worker that ran the leader role (wrote this aggregate). */
  source_worker?: string;
  /** Where the aggregate is going: the primary orchestrator. */
  destination?: string;
  status: "complete" | "partial" | "pending" | "timeout" | "failed";
  child_tasks: number;
  /** Explicit id list, so a reader never has to re-derive it from files. */
  child_task_ids?: string[];
  completed: number;
  failed: number;
  rejected: { task_id: string; errors: string[] }[];
  invalid: { task_id: string; error: string }[];
  verification: { verified: boolean; detail: string };
  children: TeamResultChild[];
  artifact_references?: string[];
  started_at?: string;
  finished_at: string;
}

export interface TeamResultValidation {
  ok: boolean;
  errors: string[];
  /** Fields introduced in p0.4.0; absent in p0.3.7 payloads (backward compatible reads). */
  legacy: string[];
}

/**
 * Structural validation of an aggregate. Backward compatible on purpose: fields added in p0.4.0
 * are reported in `legacy` when missing rather than failing the payload, so a p0.3.7 result file
 * still validates. Everything that existed in v1 stays mandatory.
 */
export function validateTeamResult(body: any): TeamResultValidation {
  const errors: string[] = [];
  const legacy: string[] = [];
  if (!body || typeof body !== "object") return { ok: false, errors: ["not_an_object"], legacy };
  if (body.schema !== "swarm.team-result/v1") errors.push("schema");
  for (const k of ["root_task_id", "run_id", "team_id", "status", "finished_at"]) {
    if (typeof body[k] !== "string" || !body[k]) errors.push(`missing:${k}`);
  }
  for (const k of ["child_tasks", "completed", "failed"]) {
    if (typeof body[k] !== "number" || body[k] < 0) errors.push(`bad:${k}`);
  }
  if (!Array.isArray(body.children)) errors.push("children:not_array");
  for (const k of ["source_worker", "destination", "child_task_ids", "artifact_references", "started_at"]) {
    if (body[k] === undefined) legacy.push(k);
  }
  if (Array.isArray(body.children)) {
    for (const c of body.children) {
      if (!c || typeof c.task_id !== "string") errors.push("child:missing_task_id");
      if (c && typeof c.worker_id !== "string") errors.push(`child:${c.task_id}:missing_worker_id`);
      if (c && c.target === undefined) legacy.push(`child:${c.task_id}:target`);
      if (c && typeof c.success !== "boolean") errors.push(`child:${c.task_id}:bad_success`);
    }
    if (Array.isArray(body.child_task_ids)) {
      const declared = [...body.child_task_ids].sort().join("|");
      const actual = body.children.map((c: any) => String(c?.task_id)).sort().join("|");
      if (declared !== actual) errors.push("child_task_ids_mismatch");
    }
    if (typeof body.child_tasks === "number" && Array.isArray(body.collect?.missing)) {
      // `child_tasks` counts every expected child (delivered + missing + rejected + invalid),
      // so compare against that, never against children.length alone.
      const expected =
        body.children.length +
        body.collect.missing.length +
        (Array.isArray(body.rejected) ? body.rejected.length : 0) +
        (Array.isArray(body.invalid) ? body.invalid.length : 0);
      if (expected !== body.child_tasks) errors.push("child_count_mismatch");
    }
    const ids = new Set<string>();
    for (const c of body.children) {
      if (c && ids.has(c.task_id)) errors.push(`child:${c.task_id}:duplicate`);
      if (c) ids.add(c.task_id);
    }
  }
  if (body.verification?.verified === true && (body.failed > 0 || body.completed !== body.child_tasks)) {
    errors.push("verified_but_incomplete");
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], legacy: [...new Set(legacy)] };
}

/** Leader -> primary. Aggregates only verified lineage, and never claims success on gaps. */
export function aggregateTeamResult(
  root: TaskEnvelope,
  outcome: CollectOutcome,
  targets?: Map<string, string>,
): TeamResult {
  const completed = outcome.results.filter((r) => r.status === "completed" && r.success).length;
  const failed = outcome.results.filter((r) => r.status === "failed" || !r.success).length;
  const expected = outcome.results.length + outcome.missing.length + outcome.rejected.length + outcome.invalid.length;
  const complete = outcome.missing.length === 0 && outcome.rejected.length === 0 && outcome.invalid.length === 0;
  const status: TeamResult["status"] = complete
    ? failed === 0
      ? "complete"
      : "partial"
    : outcome.status === "timeout"
      ? "timeout"
      : outcome.status === "pending"
        ? "pending"
        : "failed";
  const children: TeamResultChild[] = outcome.results.map((r) => ({
    task_id: r.task_id,
    worker_id: r.worker_id,
    target: targets?.get(r.task_id) ?? r.worker_id,
    status: r.status,
    success: r.success,
    summary: r.summary,
    artifacts: r.artifacts,
    artifact_references: r.artifacts,
    started_at: (r as any).started_at,
    finished_at: (r as any).finished_at ?? (r as any).reported_at,
  }));
  return {
    schema: "swarm.team-result/v1",
    root_task_id: root.task_id,
    run_id: root.run_id,
    team_id: root.team_id,
    source_worker: root.assigned_by?.worker_id,
    destination: "primary",
    status,
    child_tasks: expected,
    child_task_ids: children.map((c) => c.task_id),
    completed,
    failed,
    rejected: outcome.rejected,
    invalid: outcome.invalid,
    verification: {
      verified: complete && failed === 0,
      detail: complete ? `${completed}/${expected} children verified` : `${outcome.missing.length} missing, ${outcome.rejected.length} rejected, ${outcome.invalid.length} invalid`,
    },
    children,
    artifact_references: children.flatMap((c) => c.artifact_references),
    started_at: root.created_at,
    finished_at: nowIso(),
  };
}

export function makeResult(input: {
  task: TaskEnvelope;
  worker_id: string;
  role: Role;
  success: boolean;
  summary: string;
  artifacts?: string[];
  verified?: boolean;
  checks?: string[];
  detail?: string;
  error?: string;
  started_at?: string;
}): ResultEnvelope {
  const t = input.task;
  return {
    schema: RESULT_SCHEMA,
    task_id: t.task_id,
    parent_task_id: t.parent_task_id,
    root_task_id: t.root_task_id,
    run_id: t.run_id,
    team_id: t.team_id,
    worker_id: input.worker_id,
    role: input.role,
    status: input.success ? "completed" : "failed",
    success: input.success,
    summary: input.summary,
    artifacts: input.artifacts ?? [],
    verification: {
      verified: input.verified ?? input.success,
      checks: input.checks ?? [],
      detail: input.detail ?? "",
    },
    started_at: input.started_at,
    finished_at: nowIso(),
    error: input.error,
  };
}
