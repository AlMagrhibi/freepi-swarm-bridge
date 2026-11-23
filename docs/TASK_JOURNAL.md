# Task Journal & Delivery Guarantees (p0.4.0)

This document states what the bridge **actually guarantees**, and what it does **not**. The
distinction matters: an overstated guarantee is worse than a documented limitation.

## 1. What a task transition is

| State | Written by | Durable in |
|---|---|---|
| `queued` | `delegate()` — the leader writes the task envelope | `<worker ctl>/inbox/<task>.json` |
| `claimed` | `claimNext()` — atomic rename, one winner | journal record `claimed`, `state/<task>.json` |
| `running` | the agent is executing the brief | journal record `started` |
| `completed` / `failed` | `commitResult()` | `result/<task>.json` + journal record |
| `interrupted` | recovery path when an attempt is known lost | journal record `interrupted` |

`ctl/journal.ndjson` is append-only. One `fsync` per record. A torn trailing line (power loss
mid-write) is ignored on read, so a crash can lose at most the last record — never earlier history.

## 2. Guarantees, named precisely

### 2.1 Exactly-once **result commit** — YES

A completion is identified by `idempotency_key = sha256-of(task|attempt|digest)`:

- the result is written to a temp file, `fsync`ed, then `rename`d (atomic visibility),
- the journal record is appended after the rename,
- replaying the same payload is detected and reported as `duplicate`, not written again,
- replaying a **different** payload for the same attempt is refused (`digest_conflict`).

Two processes committing the same result produce exactly one durable record (test `J17`); a
separate OS process reaches the same decision from the journal alone (test `F14`).

### 2.2 At-least-once **execution** — YES

The agent's side effects inside its `work_dir` are **not** rolled back and **not** deduplicated.
If a process dies after the agent acted but before the marker was consumed, the task is recovered
and the agent may act again. We therefore never call execution exactly-once.

### 2.3 Stable task id, owner and attempt id — YES

Every journal record carries `task_id`, `attempt_id` and `worker_id`. An attempt id is
`a<clock>-<pid>-<counter>-<random>`, regenerated on every claim, so the same task re-dispatched
twice has two distinguishable attempts.

### 2.4 Duplicate detection — YES (per attempt)

`view()` folds the journal into one view per task; the last attempt wins. A duplicate *dispatch*
is allowed (it is a new attempt by design); a duplicate *commit* of the same attempt is refused.

### 2.5 Crash-safe result commit — YES

Crash windows and their recovery:

| Crash point | Disk state | Recovery |
|---|---|---|
| before temp write | nothing | task stays `running`; re-dispatch is safe |
| after temp write, before rename | orphan `.tmp` | ignored; next commit writes a fresh temp |
| after rename, before journal append | result exists, journal silent | `reconcile()` records the missing completion (`J13`) |
| after journal append, before state close | journal terminal, state `running` | `reconcile()` closes the state file (`J15`) |
| after state close, before marker unlink | marker still on disk | next tick re-reads it; commit is a `duplicate` no-op |

### 2.6 Reconciliation after interruption — YES

`reconcile()` runs once on `session_start` and repairs the two crash shapes above. It never
deletes a result, never re-runs an agent, and never touches another worker's files. It is
idempotent (`J14`) and leaves genuinely unfinished tasks alone (`F13`).

### 2.7 Completion acknowledgment — PARTIAL, by design

A leader's `collect` observes results from disk; there is no separate ACK channel, and a lost ACK
cannot lose data (`F6`). What is *not* guaranteed is a bounded latency for the leader noticing a
completion — polling decides that.

## 3. What is explicitly NOT guaranteed

| Not guaranteed | Why | Mitigation |
|---|---|---|
| Exactly-once **execution** | Side effects are not journaled | Idempotent task briefs; at-least-once is stated, not hidden |
| Ordering across different tasks | Independent workers, no global clock | Per-task ordering *is* guaranteed by the journal sequence |
| Bounded completion latency | Poll interval + agent latency | Telemetry exposes `poller_tick_count` and `active_task` |
| Cross-machine safety | Filesystem `rename` is the atomicity primitive | Single host (documented boundary) |
| Protection against a malicious same-uid process | The journal is a plain file | See `SECURITY_ISOLATION.md` |
