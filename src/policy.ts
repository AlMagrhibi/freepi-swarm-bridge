/**
 * policy.ts — Unified Runtime Policy v2 (model + thinking level)
 *
 * The Primary Lead is the ONLY publisher. Workers never publish; they only acknowledge.
 *
 * Backwards compatibility: v2 keeps every v1 field and adds thinking + lineage fields, so a
 * p0.2.0 worker reading the same file keeps working (it ignores unknown fields) while a p0.3.0
 * worker gets the full document. `policy_version` stays monotonic across the migration.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const POLICY_SCHEMA_V1 = "swarm.model-policy/v1";
export const POLICY_SCHEMA_V2 = "swarm.model-policy/v2";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface PolicyV2 {
  schema: typeof POLICY_SCHEMA_V2;
  schema_version: 2;
  policy_version: number;
  provider: string;
  model_id: string;
  model_key: string;
  thinking_level: ThinkingLevel;
  lead_session_id: string;
  lead_pid: number;
  published_at: string;
  source: "session_start" | "set" | "reconcile";
  previous_policy_version: number | null;
  previous_model_key?: string;
  previous_thinking_level?: ThinkingLevel;
}

export interface PolicyV1 {
  schema: typeof POLICY_SCHEMA_V1;
  policy_version: number;
  provider: string;
  model_id: string;
  model_key: string;
  updated_at: string;
  lead_session_id: string;
  lead_pid: number;
  thinking: { inherited: boolean };
  selector: { by: string; source: string; previous_model_key?: string };
}

export type AnyPolicy = PolicyV1 | PolicyV2;

export function isThinkingLevel(v: unknown): v is ThinkingLevel {
  return typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
}

export function validatePolicyV2(p: any): { ok: boolean; errors: string[] } {
  const e: string[] = [];
  if (!p || typeof p !== "object") return { ok: false, errors: ["not_an_object"] };
  if (p.schema !== POLICY_SCHEMA_V2) e.push(`bad_schema:${p.schema}`);
  if (p.schema_version !== 2) e.push(`bad_schema_version:${p.schema_version}`);
  if (!Number.isInteger(p.policy_version) || p.policy_version < 1) e.push("bad_policy_version");
  if (typeof p.provider !== "string" || !p.provider) e.push("bad_provider");
  if (typeof p.model_id !== "string" || !p.model_id) e.push("bad_model_id");
  if (p.model_key !== `${p.provider}/${p.model_id}`) e.push("model_key_mismatch");
  if (!isThinkingLevel(p.thinking_level)) e.push(`bad_thinking_level:${p.thinking_level}`);
  if (typeof p.lead_session_id !== "string" || !p.lead_session_id) e.push("bad_lead_session_id");
  if (!Number.isInteger(p.lead_pid) || p.lead_pid <= 0) e.push("bad_lead_pid");
  if (typeof p.published_at !== "string" || Number.isNaN(Date.parse(p.published_at))) e.push("bad_published_at");
  if (!["session_start", "set", "reconcile"].includes(p.source)) e.push(`bad_source:${p.source}`);
  if (p.previous_policy_version !== null && (!Number.isInteger(p.previous_policy_version) || p.previous_policy_version >= p.policy_version)) {
    e.push("bad_previous_policy_version");
  }
  return { ok: e.length === 0, errors: e };
}

/** Upgrade a v1 document in place: same version number, new schema, thinking preserved as-is. */
export function migrateV1toV2(v1: PolicyV1, thinkingLevel: ThinkingLevel = "off"): PolicyV2 {
  return {
    schema: POLICY_SCHEMA_V2,
    schema_version: 2,
    policy_version: v1.policy_version,
    provider: v1.provider,
    model_id: v1.model_id,
    model_key: v1.model_key,
    thinking_level: thinkingLevel,
    lead_session_id: v1.lead_session_id,
    lead_pid: v1.lead_pid,
    published_at: v1.updated_at,
    source: (v1.selector?.source as PolicyV2["source"]) ?? "reconcile",
    previous_policy_version: v1.policy_version > 1 ? v1.policy_version - 1 : null,
    previous_model_key: v1.selector?.previous_model_key,
  };
}

export function readAnyPolicy(file: string): { ok: boolean; policy?: AnyPolicy; version: number; errors: string[] } {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e: any) {
    return { ok: false, version: 0, errors: [`unreadable:${e?.message ?? e}`] };
  }
  if (raw?.schema === POLICY_SCHEMA_V2) {
    const v = validatePolicyV2(raw);
    return { ok: v.ok, policy: raw, version: raw.policy_version, errors: v.errors };
  }
  if (raw?.schema === POLICY_SCHEMA_V1) {
    return { ok: true, policy: raw, version: raw.policy_version, errors: [] };
  }
  return { ok: false, version: 0, errors: [`unknown_schema:${raw?.schema}`] };
}

/** A worker may only accept strictly newer policies (no rollback, no replay). */
export function isNewerThan(currentVersion: number, candidateVersion: number): boolean {
  return candidateVersion > currentVersion;
}

export function writePolicyAtomic(file: string, policy: PolicyV2): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(policy, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dfd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    /* best effort */
  }
}

/** Identity of a policy state, used to suppress duplicate publishes of the same state. */
export function stateFingerprint(p: Pick<PolicyV2, "model_key" | "thinking_level">): string {
  return `${p.model_key}#${p.thinking_level}`;
}
