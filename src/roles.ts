/**
 * roles.ts — Role Registry v1 (offline prototype, NOT yet deployed to live sessions)
 *
 * A worker's role is a durable fact, not an environment variable (live processes cannot change env).
 * Source of truth: <ctl>/role.json, written atomically by the operator/supervisor only.
 *
 * Security posture: role.json never grants authority by itself. `authorize()` is the supervisor-side
 * policy matrix; the bridge must call it before any privileged file operation (dispatch, peer writes).
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type Role = "PRIMARY_LEAD" | "TEAM_LEADER" | "EXECUTOR";

/** Roles that may appear inside a worker CTL. PRIMARY_LEAD lives on the primary account only. */
export const WORKER_ROLES: Role[] = ["TEAM_LEADER", "EXECUTOR"];

export type Action =
  | "execute_task"
  | "dispatch_child"
  | "collect_children"
  | "write_peer_ctl"
  | "change_role"
  | "publish_policy";

const MATRIX: Record<Action, Role[]> = {
  execute_task: ["EXECUTOR", "TEAM_LEADER"], // the leader may execute too, but never as a bulk worker
  dispatch_child: ["TEAM_LEADER"],
  collect_children: ["TEAM_LEADER"],
  write_peer_ctl: ["TEAM_LEADER"],
  change_role: [], // operator/supervisor only — never an agent
  publish_policy: ["PRIMARY_LEAD"],
};

export interface RoleDoc {
  schema: "swarm.role/v1";
  worker_id: string;
  session_id: string;
  role: Role;
  team_id: string;
  assigned_by: string;
  assigned_at: string;
  version: number;
}

export interface ReadRoleResult {
  ok: boolean;
  role?: Role;
  source: "file" | "default";
  reason?: string;
  doc?: RoleDoc;
}

export const rolePath = (ctlDir: string) => path.join(ctlDir, "role.json");

export function isRole(v: unknown): v is Role {
  return v === "PRIMARY_LEAD" || v === "TEAM_LEADER" || v === "EXECUTOR";
}

/** Deterministic default: the first worker leads, the rest execute. */
export function defaultRole(workerId: string): Role {
  return workerId === "w1" ? "TEAM_LEADER" : "EXECUTOR";
}

export function authorize(role: Role | undefined, action: Action): { ok: boolean; reason?: string } {
  if (!role) return { ok: false, reason: "no_role" };
  if (!MATRIX[action]) return { ok: false, reason: `unknown_action:${action}` };
  return MATRIX[action].includes(role) ? { ok: true } : { ok: false, reason: `role_forbidden:${role}:${action}` };
}

function writeJsonAtomic(file: string, value: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dfd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    /* directory fsync is best-effort */
  }
}

export function validateRoleDoc(doc: any, ctx: { workerId: string; sessionId?: string }): { ok: boolean; reason?: string } {
  if (!doc || typeof doc !== "object") return { ok: false, reason: "not_an_object" };
  if (doc.schema !== "swarm.role/v1") return { ok: false, reason: `bad_schema:${doc.schema}` };
  if (!isRole(doc.role)) return { ok: false, reason: `unknown_role:${doc.role}` };
  if (!WORKER_ROLES.includes(doc.role)) return { ok: false, reason: `role_mismatch:${doc.role}_not_allowed_in_worker_registry` };
  if (doc.worker_id !== ctx.workerId) return { ok: false, reason: `role_mismatch:worker_id ${doc.worker_id} != ${ctx.workerId}` };
  if (ctx.sessionId && doc.session_id && doc.session_id !== ctx.sessionId) {
    return { ok: false, reason: `role_mismatch:session_id ${doc.session_id} != ${ctx.sessionId}` };
  }
  if (typeof doc.team_id !== "string" || !doc.team_id) return { ok: false, reason: "missing_team_id" };
  if (!Number.isInteger(doc.version) || doc.version < 1) return { ok: false, reason: "bad_version" };
  return { ok: true };
}

export function writeRole(ctlDir: string, doc: RoleDoc): { ok: boolean; path: string; reason?: string } {
  const file = rolePath(ctlDir);
  if (!WORKER_ROLES.includes(doc.role)) return { ok: false, path: file, reason: "refused:worker_cts_accept_only_team_leader_or_executor" };
  // Monotonic version: never silently roll back an assignment.
  try {
    const prev = JSON.parse(fs.readFileSync(file, "utf8"));
    if (doc.version <= prev.version && doc.role !== prev.role) {
      return { ok: false, path: file, reason: `stale_version:${doc.version}<=${prev.version}` };
    }
  } catch {
    /* first write */
  }
  writeJsonAtomic(file, doc);
  return { ok: true, path: file };
}

/**
 * Read + validate. A missing file is not a failure: it yields the deterministic default,
 * so a restart cannot strand a worker without a role.
 */
export function readRole(ctlDir: string, ctx: { workerId: string; sessionId?: string }): ReadRoleResult {
  const file = rolePath(ctlDir);
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e: any) {
    if (e?.code === "ENOENT") return { ok: true, role: defaultRole(ctx.workerId), source: "default" };
    return { ok: false, source: "file", reason: `unreadable:${e?.message ?? e}` };
  }
  const v = validateRoleDoc(raw, ctx);
  if (!v.ok) return { ok: false, source: "file", reason: v.reason, doc: raw };
  return { ok: true, role: raw.role, source: "file", doc: raw };
}
