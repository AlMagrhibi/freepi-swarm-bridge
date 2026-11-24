/**
 * commit.ts — crash-safe result commit + post-interruption reconciliation (p0.4.0).
 *
 * Commit order is deliberate:
 *   1. write `result/<id>.json` to a temp file, fsync, then rename  (atomic visibility)
 *   2. append the journal record (completed|failed) with the idempotency key
 *   3. update `state/<id>.json`, remove the marker
 *
 * A crash between (1) and (2) leaves a result the journal does not know about; `reconcile()`
 * detects exactly that shape and records the missing transition. A crash before (1) leaves no
 * result, so nothing is claimed as done. Result commit is therefore exactly-once; side effects
 * the agent performed in its work_dir are at-least-once (documented, never called exactly-once).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Journal, resultDigest, completionKey } from "./journal.ts";
import * as P from "./protocol.ts";

export interface CompletionPayload {
  success: boolean;
  summary: string;
  artifacts?: string[];
  checks?: string[];
}

export interface CommitOutcome {
  ok: boolean;
  duplicate?: boolean;
  reason?: string;
}

const writeJsonAtomic = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
};

export const resultPath = (ctlDir: string, taskId: string): string => path.join(ctlDir, "result", `${taskId}.json`);
export const statePath = (ctlDir: string, taskId: string): string => path.join(ctlDir, "state", `${taskId}.json`);

/**
 * Idempotent, crash-safe completion. Re-running with the same payload is a no-op that reports
 * `duplicate`. Re-running with a different payload for the same attempt is refused.
 */
export function commitResult(
  ctlDir: string,
  taskId: string,
  attemptId: string,
  workerId: string,
  payload: CompletionPayload,
  journal: Journal,
  extra: Record<string, unknown> = {},
): CommitOutcome {
  const digest = resultDigest(payload);
  // The committed file must be a PROTOCOL-VALID result, not a private shape: a p0.3.7 leader
  // collecting from a p0.4.0 executor validates it with its own rules. So we derive the body from
  // the claimed task envelope when the caller supplies one, and refuse to write an incomplete
  // result otherwise (a result every reader rejects is worse than no result). This check runs
  // before the duplicate short-circuit: a caller with no envelope is broken even when a matching
  // result happens to exist, and answering `duplicate` would hide that.
  const task = extra.task as P.TaskEnvelope | undefined;
  if (!task) return { ok: false, reason: "missing_task_envelope" };
  if (journal.hasCompletion(taskId, attemptId, digest)) return { ok: true, duplicate: true };
  if (journal.conflictingDigest(taskId, attemptId, digest)) return { ok: false, reason: "digest_conflict" };
  let base: any;
  if (task) {
    base = P.makeResult({
      task,
      worker_id: workerId,
      role: (task.assigned_to?.role ?? "EXECUTOR") as any,
      success: !!payload.success,
      summary: String(payload.summary ?? ""),
      artifacts: payload.artifacts ?? [],
      checks: payload.checks ?? [],
      verified: !!payload.success,
    });
  }

  const body = {
    ...base,
    attempt_id: attemptId,
    digest,
    committed_at: new Date().toISOString(),
  };
  const v = P.validateResult(body, task);
  if (!v.ok) return { ok: false, reason: `invalid_result:${v.errors.join(",")}` };

  writeJsonAtomic(resultPath(ctlDir, taskId), body); // (1) atomic visibility
  journal.append({
    type: payload.success ? "completed" : "failed",
    task_id: taskId,
    attempt_id: attemptId,
    worker_id: workerId,
    idempotency_key: completionKey(taskId, attemptId, digest),
    digest,
    root_task_id: task.root_task_id,
  }); // (2) durable transition
  return { ok: true, duplicate: false };
}

/** Mark a task closed in state/ (step 3). Tolerant: a missing state file is not an error. */
export function closeState(ctlDir: string, taskId: string, success: boolean): void {
  const f = statePath(ctlDir, taskId);
  let cur: any;
  try {
    cur = JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return;
  }
  writeJsonAtomic(f, { ...cur, status: success ? "completed" : "failed", closed_at: new Date().toISOString() });
}

export interface ReconcileAction {
  task_id: string;
  action: "record_missing_completion" | "close_state" | "noop" | "journal_only";
  detail?: string;
}

/**
 * Compare state/, result/ and the journal, then repair the two shapes a crash can leave behind.
 * Never deletes a result, never re-runs an agent, never touches other workers.
 */
export function reconcile(ctlDir: string, journal: Journal): ReconcileAction[] {
  const out: ReconcileAction[] = [];
  const view = journal.view();

  const listDir = (sub: string): string[] => {
    try {
      return fs.readdirSync(path.join(ctlDir, sub)).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
  };

  // Shape A: a committed result the journal never recorded (crash between rename and append).
  for (const f of listDir("result")) {
    const taskId = f.slice(0, -5);
    let body: any;
    try {
      body = JSON.parse(fs.readFileSync(resultPath(ctlDir, taskId), "utf8"));
    } catch {
      out.push({ task_id: taskId, action: "journal_only", detail: "unreadable_result" });
      continue;
    }
    if (body.schema !== "swarm.result/v2" || body.task_id !== taskId) {
      out.push({ task_id: taskId, action: "journal_only", detail: "result_identity_mismatch" });
      continue;
    }
    const attempt = body.attempt_id ?? journal.attemptOf(taskId) ?? "unknown";
    const digest = body.digest ?? resultDigest(body);
    if (!journal.hasCompletion(taskId, attempt, digest)) {
      journal.append({
        type: "reconciled",
        task_id: taskId,
        attempt_id: attempt,
        worker_id: body.worker_id,
        digest,
        detail: "completed",
      });
      out.push({ task_id: taskId, action: "record_missing_completion", detail: body.worker_id });
    } else {
      out.push({ task_id: taskId, action: "noop" });
    }
  }

  // Shape B: a state file still open although the journal (or a result) says terminal.
  for (const f of listDir("state")) {
    if (f.startsWith("consumed.") || f.startsWith("rejected.")) continue;
    const taskId = f.slice(0, -5);
    let st: any;
    try {
      st = JSON.parse(fs.readFileSync(statePath(ctlDir, taskId), "utf8"));
    } catch {
      continue;
    }
    if (!st || (st.status !== "running" && st.status !== "claimed")) continue;
    const v = view.get(taskId);
    if (v?.terminal || fs.existsSync(resultPath(ctlDir, taskId))) {
      closeState(ctlDir, taskId, true);
      out.push({ task_id: taskId, action: "close_state", detail: `journal=${v?.status ?? "none"},result=yes` });
    }
  }
  return out;
}
