/**
 * runtime-config.ts — Well-known runtime configuration file (no environment variables).
 *
 * Problem it fixes: a live FreePi process never inherits env vars exported *after* it started,
 * so `SWARM_TEAM_FILE` had to be set before `/reload` — fragile and unreproducible.
 * Fix: a fixed, discoverable JSON file. The extension resolves its own identity from
 * `process.cwd()` (stable across `/reload`, unique per worker work dir).
 *
 * Default location: `<home>/.free-pi/agent/swarm-runtime.json` where <home> is the process HOME.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Role } from "./roles.ts";

export const CONFIG_SCHEMA = "swarm.runtime-config/v1";

export interface MemberConfig {
  worker_id: string;
  role: Role;
  ctl_dir: string;
  work_dir: string;
}
export interface RuntimeConfig {
  schema: typeof CONFIG_SCHEMA;
  version: number;
  team_id: string;
  team_file: string;
  policy_file: string;
  poll_ms: number;
  sync_ms: number;
  members: MemberConfig[]; // matched by work_dir (== process.cwd() of the session)
}

export interface ResolveResult {
  ok: boolean;
  me?: MemberConfig;
  config?: RuntimeConfig;
  reason?: string;
  errors?: string[];
}

export function defaultConfigPath(home = os.homedir()): string {
  return path.join(home, ".free-pi", "agent", "swarm-runtime.json");
}

export function validateConfig(raw: any): { ok: boolean; errors: string[]; config?: RuntimeConfig } {
  const e: string[] = [];
  if (!raw || typeof raw !== "object") return { ok: false, errors: ["not_an_object"] };
  if (raw.schema !== CONFIG_SCHEMA) e.push(`bad_schema:${raw.schema}`);
  if (!Number.isInteger(raw.version) || raw.version < 1) e.push("bad_version");
  if (typeof raw.team_id !== "string" || !raw.team_id) e.push("bad_team_id");
  if (typeof raw.team_file !== "string" || !path.isAbsolute(raw.team_file)) e.push("bad_team_file");
  if (typeof raw.policy_file !== "string" || !path.isAbsolute(raw.policy_file)) e.push("bad_policy_file");
  if (!Number.isInteger(raw.poll_ms) || raw.poll_ms < 100) e.push("bad_poll_ms");
  if (!Array.isArray(raw.members) || raw.members.length === 0) e.push("bad_members");
  else {
    const seenWork = new Set<string>();
    const seenCtl = new Set<string>();
    const seenIds = new Set<string>();
    for (const m of raw.members) {
      if (typeof m?.worker_id !== "string" || !m.worker_id) e.push("bad_member_worker_id");
      else if (seenIds.has(m.worker_id)) e.push(`duplicate_worker_id:${m.worker_id}`);
      else seenIds.add(m.worker_id);
      if (typeof m?.work_dir !== "string" || !path.isAbsolute(m.work_dir)) e.push(`bad_work_dir:${m?.worker_id}`);
      else if (seenWork.has(path.resolve(m.work_dir))) e.push(`duplicate_work_dir:${m.work_dir}`);
      else seenWork.add(path.resolve(m.work_dir));
      if (typeof m?.ctl_dir !== "string" || !path.isAbsolute(m.ctl_dir)) e.push(`bad_ctl_dir:${m?.worker_id}`);
      else if (seenCtl.has(path.resolve(m.ctl_dir))) e.push(`duplicate_ctl_dir:${m.ctl_dir}`);
      else seenCtl.add(path.resolve(m.ctl_dir));
      if (!["TEAM_LEADER", "EXECUTOR"].includes(m?.role)) e.push(`bad_role:${m?.worker_id}:${m?.role}`);
    }
    const leaders = (raw.members ?? []).filter((m: any) => m.role === "TEAM_LEADER");
    if (leaders.length !== 1) e.push(`need_exactly_one_leader:${leaders.length}`);
  }
  return { ok: e.length === 0, errors: e, config: e.length === 0 ? (raw as RuntimeConfig) : undefined };
}

/**
 * Resolve the caller's own member entry. Matching key is the resolved cwd — the only identity a
 * live process can know without env vars, and one that survives `/reload`.
 */
export function resolveMe(configPath: string, cwd: string): ResolveResult {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (e: any) {
    return { ok: false, reason: `unreadable:${e?.code ?? e?.message ?? e}` };
  }
  const v = validateConfig(raw);
  if (!v.ok) return { ok: false, reason: "config_invalid", errors: v.errors };
  const cfg = v.config!;
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    realCwd = path.resolve(cwd);
  }
  for (const m of cfg.members) {
    let realWork: string;
    try {
      realWork = fs.realpathSync(path.resolve(m.work_dir));
    } catch {
      realWork = path.resolve(m.work_dir);
    }
    if (realWork === realCwd) {
      // Identity must be internally consistent: the ctl dir must sit next to the work dir.
      const expectedCtl = path.join(path.dirname(path.resolve(m.work_dir)), "ctl");
      if (path.resolve(m.ctl_dir) !== expectedCtl) {
        return { ok: false, reason: `ctl_layout_mismatch:${m.worker_id}`, config: cfg };
      }
      return { ok: true, me: m, config: cfg };
    }
  }
  return { ok: false, reason: `no_member_for_cwd:${realCwd}`, config: cfg };
}

/** Atomic config update with monotonic version (operator/supervisor writes this, never agents). */
export function writeConfigAtomic(configPath: string, cfg: RuntimeConfig): { ok: boolean; reason?: string } {
  const v = validateConfig(cfg);
  if (!v.ok) return { ok: false, reason: `invalid:${v.errors.join(",")}` };
  try {
    const prev = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (cfg.version <= prev.version) return { ok: false, reason: `stale_version:${cfg.version}<=${prev.version}` };
  } catch {
    /* first write */
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(cfg, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, configPath);
  return { ok: true };
}
