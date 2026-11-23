/**
 * security.ts — Filesystem containment for the swarm bridge.
 *
 * TRUST BOUNDARY (documented, not oversold): every worker runs as the same Linux user as the
 * leader. Nothing here is OS-level isolation. These checks stop *accidental* escapes and make
 * misuse loud, they do not stop a determined process from writing anywhere its user can write.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface ContainmentResult {
  ok: boolean;
  reason?: string;
  real?: string;
  realRoot?: string;
}

/** Resolve symlinks for both sides, then require containment. Catches `../`, symlinked dirs and
 *  symlinked parents. A non-existent leaf is checked against its nearest existing ancestor. */
export function ensureInsideRoot(candidate: string, root: string): ContainmentResult {
  const absRoot = path.resolve(root);
  const abs = path.resolve(candidate);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch (e: any) {
    return { ok: false, reason: `root_unresolvable:${e?.message ?? e}` };
  }
  let target = abs;
  let missing = "";
  for (;;) {
    try {
      target = fs.realpathSync(target);
      break;
    } catch (e: any) {
      if (e?.code !== "ENOENT") return { ok: false, reason: `unresolvable:${e?.message ?? e}` };
      missing = path.basename(target) + (missing ? "/" + missing : "");
      const parent = path.dirname(target);
      if (parent === target) return { ok: false, reason: "unresolvable:reached_root" };
      target = parent;
    }
  }
  if (missing) target = path.join(target, missing);
  const normRoot = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  const normTarget = target.endsWith(path.sep) ? target : target + path.sep;
  if (target !== realRoot && !normTarget.startsWith(normRoot)) {
    return { ok: false, reason: `outside_team_root:${target}`, real: target, realRoot };
  }
  return { ok: true, real: target, realRoot };
}

/** Reject path-traversal payloads before they ever reach the filesystem layer. */
export function rejectTraversal(p: string): ContainmentResult {
  if (p.includes("\0")) return { ok: false, reason: "null_byte" };
  const parts = p.split(path.sep);
  if (parts.includes("..")) return { ok: false, reason: "path_traversal" };
  return { ok: true };
}

/**
 * What each role may touch. This is advisory + enforced at the bridge layer; it is NOT an
 * operating-system boundary (same uid).
 */
export const WRITE_SCOPE: Record<string, string[]> = {
  TEAM_LEADER: ["outbox", "team", "own_ctl"],
  EXECUTOR: ["own_ctl"],
  PRIMARY_LEAD: ["policy", "own_ctl"],
};

export function mayWrite(role: string | undefined, area: string): boolean {
  if (!role) return false;
  return (WRITE_SCOPE[role] ?? []).includes(area);
}
