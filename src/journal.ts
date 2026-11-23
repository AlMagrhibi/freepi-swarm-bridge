/**
 * journal.ts — durable task journal (p0.4.0).
 *
 * What this buys us, stated honestly:
 *   - **Exactly-once RESULT COMMIT.** A result is written to `<ctl>/result/<id>.json` by an
 *     atomic temp-file fsync + rename, and the journal records the idempotency key *before* the
 *     rename becomes reachable. A replay of the same (task, attempt, digest) is a no-op; a replay
 *     with a different digest for an already-terminal attempt is refused as a conflict.
 *   - **At-least-once EXECUTION.** Side effects an agent performs inside its work_dir are NOT
 *     rolled back or deduplicated. If a process dies after the agent acted but before the marker
 *     was consumed, the task is recovered and the agent may act again. So we never claim
 *     at-least-once execution to be anything more: only result commits are exactly-once.
 *
 * Append-only JSONL, one fsync per record. A torn last line (crash mid-write) is ignored on read,
 * so a crash can lose at most one trailing record, never corrupt earlier history.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

export const JOURNAL_SCHEMA = "swarm.journal/v1";

export type JournalType =
  | "claimed"
  | "started"
  | "reported"      // agent wrote a marker we accepted
  | "completed"
  | "failed"
  | "interrupted"
  | "reconciled"
  | "duplicate"     // a repeated idempotency key was ignored
  | "conflict";     // same attempt, different digest

export interface JournalEvent {
  schema: typeof JOURNAL_SCHEMA;
  seq: number;
  at: string;
  type: JournalType;
  task_id?: string;
  attempt_id?: string;
  worker_id?: string;
  root_task_id?: string;
  idempotency_key?: string;
  digest?: string;
  detail?: string;
}

export const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");

/**
 * Canonical digest of a completion payload. Order-independent for artifacts so that a retry that
 * lists the same files in another order is recognised as the same completion, not a conflict.
 */
export function resultDigest(r: { success: boolean; summary: string; artifacts?: string[] }): string {
  const arts = [...(r.artifacts ?? [])].map(String).sort();
  return sha256(JSON.stringify({ success: !!r.success, summary: String(r.summary ?? ""), artifacts: arts }));
}

export const completionKey = (taskId: string, attemptId: string, digest: string): string =>
  `${taskId}|${attemptId}|${digest}`;

let attemptCounter = 0;
/** Stable, unique attempt id: monotonic counter + clock + pid + random suffix. */
export function newAttemptId(now: number = Date.now()): string {
  attemptCounter += 1;
  const rnd = crypto.randomBytes(4).toString("hex");
  return `a${now.toString(36)}-${process.pid.toString(36)}-${attemptCounter.toString(36)}-${rnd}`;
}

export interface TaskView {
  task_id: string;
  attempt_id?: string;
  worker_id?: string;
  root_task_id?: string;
  claimed_at?: string;
  status: "claimed" | "running" | "completed" | "failed" | "interrupted" | "unknown";
  terminal: boolean;
  digest?: string;
  events: number;
}

export class Journal {
  private readonly file: string;
  private seq = 0;
  private cachedView: Map<string, TaskView> | undefined;

  constructor(file: string) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.seq = this.readAll().reduce((m, e) => (e.seq > m ? e.seq : m), 0);
  }

  get path(): string {
    return this.file;
  }

  /** Append one record. Throws only on real I/O failure; never silently drops. */
  append(e: Omit<JournalEvent, "schema" | "seq" | "at"> & { at?: string }): JournalEvent {
    const rec: JournalEvent = { schema: JOURNAL_SCHEMA, seq: ++this.seq, at: e.at ?? new Date().toISOString(), ...e };
    const fd = fs.openSync(this.file, "a", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(rec)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.cachedView = undefined;
    return rec;
  }

  /** Read every well-formed record; a torn trailing line is skipped, never fatal. */
  readAll(): JournalEvent[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch {
      return [];
    }
    const out: JournalEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.schema === JOURNAL_SCHEMA && typeof r.seq === "number") out.push(r);
      } catch {
        /* torn or foreign line: ignore */
      }
    }
    return out;
  }

  /** Fold the journal into a per-task view (last attempt wins). */
  view(): Map<string, TaskView> {
    if (this.cachedView) return this.cachedView;
    const m = new Map<string, TaskView>();
    for (const e of this.readAll()) {
      if (!e.task_id) continue;
      const cur: TaskView =
        m.get(e.task_id) ?? { task_id: e.task_id, status: "unknown", terminal: false, events: 0 };
      cur.events += 1;
      if (e.attempt_id) cur.attempt_id = e.attempt_id;
      if (e.worker_id) cur.worker_id = e.worker_id;
      if (e.root_task_id) cur.root_task_id = e.root_task_id;
      switch (e.type) {
        case "claimed":
          cur.status = "claimed";
          cur.claimed_at = e.at;
          cur.terminal = false;
          break;
        case "started":
          cur.status = "running";
          cur.terminal = false;
          break;
        case "completed":
          cur.status = "completed";
          cur.terminal = true;
          cur.digest = e.digest ?? cur.digest;
          break;
        case "failed":
          cur.status = "failed";
          cur.terminal = true;
          cur.digest = e.digest ?? cur.digest;
          break;
        case "interrupted":
          cur.status = "interrupted";
          cur.terminal = false;
          break;
        case "reconciled":
          if (!cur.terminal && e.detail === "completed") cur.terminal = true;
          break;
        default:
          break;
      }
      m.set(e.task_id, cur);
    }
    this.cachedView = m;
    return m;
  }

  /** Has this exact completion (task|attempt|digest) already been recorded as terminal? */
  hasCompletion(taskId: string, attemptId: string, digest: string): boolean {
    const key = completionKey(taskId, attemptId, digest);
    return this.readAll().some(
      (e) =>
        ((e.type === "completed" || e.type === "failed") && e.idempotency_key === key) ||
        (e.type === "reconciled" && e.task_id === taskId && e.digest === digest && e.detail === "completed"),
    );
  }

  /** Is there a terminal record for this attempt with a DIFFERENT digest? */
  conflictingDigest(taskId: string, attemptId: string, digest: string): boolean {
    const want = completionKey(taskId, attemptId, digest);
    return this.readAll().some(
      (e) =>
        (e.type === "completed" || e.type === "failed") &&
        e.task_id === taskId &&
        e.attempt_id === attemptId &&
        e.idempotency_key !== want,
    );
  }

  /** Last recorded attempt for a task (used to bind a marker to one attempt). */
  attemptOf(taskId: string): string | undefined {
    let found: string | undefined;
    for (const e of this.readAll()) if (e.task_id === taskId && e.attempt_id) found = e.attempt_id;
    return found;
  }
}
