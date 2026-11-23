/**
 * marker.ts — hardened completion marker (p0.4.0).
 *
 * An agent writes `<work_dir>/.swarm-done.json`. Before we act on it we require that it is bound
 * to the task AND to the exact attempt that is currently in flight. The binding is a per-attempt
 * `run_key` (random, issued at claim time and never written to disk), so:
 *
 *   - a marker left over from an earlier attempt  -> rejected (stale)
 *   - a marker for another task                   -> rejected (wrong task)
 *   - a marker naming another worker              -> rejected (wrong worker)
 *   - a replayed marker after a restart           -> rejected (unknown/retired run_key)
 *   - an oversized, non-regular, or symlinked file-> rejected (never followed)
 *   - an artifact path that escapes work_dir      -> rejected (path traversal / symlink)
 *
 * Rejections are reported, not fatal: the marker stays but is ignored until it is replaced, so a
 * half-written file never kills the poller and never completes the wrong task.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

export const MARKER_FILE = ".swarm-done.json";
export const MAX_MARKER_BYTES = 64 * 1024;

export interface AttemptBinding {
  task_id: string;
  attempt_id: string;
  worker_id: string;
  run_key: string;
  work_dir: string;
  started_at: number;
}

export const newRunKey = (): string => crypto.randomBytes(16).toString("hex");

export type MarkerReject =
  | "no_marker"
  | "not_regular_file"
  | "too_large"
  | "bad_json"
  | "missing_fields"
  | "wrong_task"
  | "wrong_attempt"
  | "wrong_worker"
  | "bad_run_key"
  | "bad_status"
  | "artifact_escape";

export interface MarkerRead {
  ok: boolean;
  reason?: MarkerReject;
  accepted?: { status: "success" | "failure"; summary: string; artifacts: string[] };
}

const reject = (reason: MarkerReject): MarkerRead => ({ ok: false, reason });

/** Resolve `p` and prove it stays inside `root` (after symlink resolution of both). */
export function isInside(root: string, p: string): boolean {
  let realRoot: string;
  let realP: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return false;
  }
  try {
    realP = fs.realpathSync(p);
  } catch {
    // Artifact declared but absent: fall back to lexical containment so a missing file is not
    // silently accepted as "safe by accident".
    const abs = path.resolve(root, p);
    return abs === realRoot || abs.startsWith(`${realRoot}${path.sep}`);
  }
  return realP === realRoot || realP.startsWith(`${realRoot}${path.sep}`);
}

export function readMarker(b: AttemptBinding): MarkerRead {
  const file = path.join(b.work_dir, MARKER_FILE);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return reject("no_marker");
  }
  // A symlink (even one pointing inside work_dir) is refused: the marker is the authorization
  // boundary, so it must be a regular file the agent created in place.
  if (!st.isFile()) return reject("not_regular_file");
  if (st.size > MAX_MARKER_BYTES) return reject("too_large");

  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return reject("bad_json");
  }
  if (!parsed || typeof parsed !== "object") return reject("bad_json");

  const taskId = String(parsed.task_id ?? "");
  const attemptId = String(parsed.attempt_id ?? "");
  const workerId = String(parsed.worker_id ?? "");
  const runKey = String(parsed.run_key ?? "");
  if (!taskId || !attemptId || !workerId || !runKey) return reject("missing_fields");
  if (taskId !== b.task_id) return reject("wrong_task");
  if (attemptId !== b.attempt_id) return reject("wrong_attempt");
  if (workerId !== b.worker_id) return reject("wrong_worker");
  if (runKey !== b.run_key) return reject("bad_run_key");

  const status = String(parsed.status ?? "").toLowerCase();
  if (status !== "success" && status !== "failure") return reject("bad_status");

  const rawArtifacts = Array.isArray(parsed.artifacts) ? parsed.artifacts.map(String) : [];
  const artifacts: string[] = [];
  for (const a of rawArtifacts) {
    const abs = path.isAbsolute(a) ? a : path.resolve(b.work_dir, a);
    if (!isInside(b.work_dir, abs)) return reject("artifact_escape");
    // Refuse a symlink that resolves outside; isInside already realpath-resolves, this is the
    // explicit check for a dangling symlink used as a traversal primitive.
    try {
      const ls = fs.lstatSync(abs);
      if (ls.isSymbolicLink() && !isInside(b.work_dir, fs.realpathSync(abs))) return reject("artifact_escape");
    } catch {
      /* absent artifact: containment already checked lexically */
    }
    artifacts.push(path.relative(fs.realpathSync(b.work_dir), abs));
  }

  return {
    ok: true,
    accepted: {
      status: status === "success" ? "success" : "failure",
      summary: String(parsed.summary ?? "").trim() || (status === "success" ? "done" : "failed"),
      artifacts,
    },
  };
}

/** Remove the marker only after its outcome has been durably committed. */
export function consumeMarker(workDir: string): void {
  try {
    fs.unlinkSync(path.join(workDir, MARKER_FILE));
  } catch {
    /* already gone */
  }
}
