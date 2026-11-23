# Hierarchical Task Protocol v2 (p0.3.0)

Files: `src/protocol.ts` · tests: `tests/offline.mjs` P1–P33, `tests/test-v030.mjs` C1–G4.


## Completion protocol (p0.3.7) — agents cannot run slash commands

A live E2E proved that an agent's own `/task-done` text is never executed: executors finished the
work and the task stayed `running` forever. Completion is a **file** the agent writes:

```json
// <work_dir>/.swarm-done.json
{ "status": "success", "summary": "what was done", "artifacts": ["path/a.py", "path/b.py"] }
```

- The poller checks the marker on every tick, **before** its own busy gate.
- Malformed JSON or an unknown `status` is ignored (retried next tick; the timer never dies).
- A valid marker calls `bridge.complete(...)` with `checks: ["done-marker"]`, records lineage
  (`task_id`, `root_task_id`), emits an `auto_complete` poller event, and deletes the marker.
- `/task-done` still exists for a human operator at the keyboard; it is no longer what the
  brief asks for.

### p0.4.0 — the marker is attempt-bound (breaking change)

The marker above is **no longer sufficient**. Since p0.4.0 the runner issues, at claim time, a
random `run_key` and an `attempt_id`, and the marker must echo them:

```json
// <work_dir>/.swarm-done.json — p0.4.0
{
  "task_id": "SUB-1",
  "attempt_id": "a1x2y3-4f5-1-9ab7c6d5",
  "worker_id": "w2",
  "run_key": "<32 hex chars, printed in the brief>",
  "status": "success",
  "summary": "what was done",
  "artifacts": ["relative/path"]
}
```

The brief prints an exact template with the four binding values filled in. A marker that does not
match all four is refused, with a `marker_rejected` poller event naming the reason
(`wrong_task`, `wrong_attempt`, `wrong_worker`, `bad_run_key`, `artifact_escape`, …).

**Compatibility note:** markers written by an old (p0.3.7) agent — with no binding fields — are
rejected (`missing_fields`). This is deliberate: an unbound marker cannot be distinguished from a
stale or forged one. Upgrade the extension on every worker before dispatching new work.

When the marker is accepted: the result is committed atomically (temp → fsync → rename), the
journal records `completed`/`failed` with an idempotency key, the state file is closed, the marker
is deleted. Replaying the same marker after a crash is a `duplicate` no-op, never a second result.

## Lineage

```
PRIMARY_LEAD
  └─ ROOT            root_task_id = ROOT   parent = null
       ├─ SUB-1      root_task_id = ROOT   parent = ROOT
       └─ SUB-2      root_task_id = ROOT   parent = ROOT
```

Every envelope carries `root_task_id`, `parent_task_id`, `run_id`, `team_id`. `validateTask`
rejects: a child whose `root_task_id` equals its own id, a self parent, a self dependency, an
id with characters outside `[A-Za-z0-9_-]`, an empty `acceptance_criteria`, and a `work_dir`
that escapes the team root.

## Envelope (`swarm.task/v2`)

```json
{
  "schema": "swarm.task/v2",
  "task_id": "SUB-1", "parent_task_id": "ROOT", "root_task_id": "ROOT",
  "run_id": "run-1", "team_id": "team-alpha", "role": "EXECUTOR",
  "assigned_by": { "worker_id": "w1", "role": "TEAM_LEADER" },
  "assigned_to": { "worker_id": "w2", "role": "EXECUTOR" },
  "objective": "...", "acceptance_criteria": ["..."], "dependencies": ["SUB-0"],
  "work_dir": "/team/w2/work", "status": "dispatched",
  "attempts": 0, "max_attempts": 2, "retry_of": "SUB-1",
  "created_at": "...", "dispatched_at": "...", "deadline_ms": 600000,
  "artifacts": []
}
```

## Transport

| Hop | Mechanism | Guarantee |
|---|---|---|
| leader → executor | `ctl/outbox/<id>.json` (intent) then `executor/inbox/<id>.json` via `O_EXCL` | a task id exists at most once |
| executor claim | `rename(inbox/<id>, state/<id>)` + status `running`, `attempts+1` | one winner among concurrent claimers |
| executor → leader | `result/<id>.json` (`swarm.result/v2`) written atomically | file is the commit point |
| leader collect | re-validate every result against its task | tampered/foreign results rejected |

`status` values: `queued, dispatched, running, completed, failed, timeout, rejected, cancelled`
plus `interrupted` (see recovery).

## Dependencies

`dependencySatisfied()` resolves the dependency through the leader's children registry, finds the
executor that owned it and requires a **successful** result. A blocked task is *not* rejected: it
stays in the inbox and a `ctl/blocked/<id>.json` marker records what it waits for. When the
dependency completes, the next claim succeeds (D2 → D4).

A failed dependency never releases dependents (D5) — the leader must decide: retry, re-scope, or fail the branch.

## Collection

`collect()` never infers success from a file's existence:

| Situation | Outcome |
|---|---|
| all results present and valid | `complete` |
| a result is present but lineage is wrong | `failed`, listed in `rejected[]` |
| a result file is not valid JSON | `failed` (reported, never dropped) |
| a result is missing | `pending` (or `timeout` past the deadline) |
| duplicate completion events | counted in `duplicates`, not double-counted |

`aggregateTeamResult()` maps that to `complete | partial | pending | timeout | failed` and only sets
`verification.verified=true` when every child is present **and** successful.

A child superseded by a successful retry is excluded from the outstanding set (`superseded[]`), so a
recovered retry can still yield `complete` (E6).

## Timeout & retry

- `deadline_ms` runs from `dispatched_at`. A task whose deadline has already passed is never
  claimed; `claimNext()` writes `status=timeout` with `recovery_note=expired_before_claim`.
- `retryTimedOut()` retries only tasks with **no result** and remaining budget, computing
  `effectiveAttempts = max(1, attempts) + retriesAlreadyCreated` against `max_attempts`, so a task
  dispatched but never claimed still consumes one attempt (E7).
- Retries get a fresh id (`SUB-1_r2`), the original lineage, and `retry_of`.

## Exactly-once: what is actually guaranteed

| Failure | Behaviour |
|---|---|
| two workers claim the same file | exactly one rename wins (`rename` is atomic) |
| crash before claim | task still in inbox → claimed later |
| crash after claim, before side effects | `interrupted` (no result, expired) — **not** auto-retried |
| crash after claim, after side effects | also `interrupted` — a human must confirm the retry |
| crash after result write | result wins; state is finalized from it on load (F1) |
| agent settles without reporting | task stays claimed; leader sees timeout, never success (L17) |

So: **atomic claim prevents concurrent double-execution, not crash-induced duplicate side effects.**
The protocol therefore refuses to auto-retry anything that was claimed, and exposes
`retryInterrupted(root, id, confirm=true)` as an explicit, human-approved action.
Making this truly exactly-once needs a side-effect journal in the executor (idempotency keys per
external action), which is out of scope for p0.3.0 and listed as a gap.
