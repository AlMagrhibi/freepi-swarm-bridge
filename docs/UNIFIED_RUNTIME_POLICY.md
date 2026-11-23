# Unified Runtime Policy — Model + Thinking Level (p0.3.1)

Status: offline-complete (all suites green, `tsc --strict` clean). Live deployment gates A1–A6 await separate human approval.

## What this adds over p0.3.0

p0.3.0 shipped the hierarchical task plane (roles, protocol, bridge). p0.3.1 unifies the
**runtime plane**: one policy file drives both the model and the thinking level of every
worker, with verified application and honest ACKs.

| Layer | File | Responsibility |
|---|---|---|
| Policy schema | `src/policy.ts` | `swarm.model-policy/v2` — model **and** thinking level, lineage fields, atomic writes, v1→v2 migration |
| Lead observer | `src/lead-observer-v2.ts` | Coalesces `model_select` + `thinking_level_select` bursts, dedupes by state fingerprint, owner guard, monotonic publish |
| Worker sync | `src/worker-sync-v2.ts` | Ordered apply (model → thinking validated against the NEW model), **verify by read-back**, per-dimension statuses |
| Runtime config | `src/runtime-config.ts` | `swarm.runtime-config/v1` — identity without environment variables |
| Poller | `src/poller.ts` | Single-instance inbox polling, busy gating, error backoff, deterministic teardown |
| Containment | `src/security.ts` | Symlink-resolving path containment, traversal rejection, role write-scope matrix |
| Wrapper | `src/extension-unified.ts` | Wires everything; task claims are gated on a verified sync (`tasks_allowed`) |

## Policy v2 (schema `swarm.model-policy/v2`)

Keeps every v1 field and adds:

- `thinking_level` — `off | minimal | low | medium | high | xhigh | max`
- `previous_model_key`, `previous_thinking_level` — lineage for audits
- `state_fingerprint = model_key + "#" + thinking_level` — one publish per real state change

Publishing is **monotonic** (`policy_version` strictly increases) and **atomic**
(temp file + rename + dir fsync).

## The one rule that matters: never trust the setter

FreePi **silently clamps** `setThinkingLevel` to the model's supported levels, and a model
switch can itself move the thinking level. Therefore the worker sync:

1. applies the model, then validates the thinking level against the **new** model's
   capabilities (injected `supportedThinkingLevels` — the on-disk model store carries no
   per-model reasoning metadata);
2. reads the effective values back and compares them to the desired ones;
3. reports `applied` only when the read-back matches; otherwise `unsupported` / `failed`.

The ACK file (`model-sync.json` per worker ctl dir) always reflects the **latest**
evaluation — including errors and deferrals — so the task gate can never act on a stale
"synced" ACK. `tasks_allowed` is true only when **both** dimensions verified.

## Runtime config file (no environment variables)

`<home>/.free-pi/agent/swarm-runtime.json` (`swarm.runtime-config/v1`) declares the team
file, policy file, poll/sync intervals, and every member's `worker_id`, `role`, `ctl_dir`,
`work_dir`. Identity is resolved by `process.cwd()` — stable across `/reload`, which env
vars cannot provide for a running process. Validation enforces exactly one `TEAM_LEADER`,
unique work dirs, absolute ctl dirs, and `ctl_dir` = `../ctl` relative to `work_dir`.
Writes are versioned and refuse stale overwrites.

## Poller lifecycle

One poller per process (a second `start()` is a no-op), idle/busy gating (a busy agent is
skipped, never interrupted), exponential error backoff reset on success, `release()` after
`/task-done`, idempotent `stop()`, and full teardown on `session_shutdown` so `/reload`
cannot double-poll. Claiming is an atomic rename: an unpolled inbox survives any crash.

## Security model — and its honest boundary

- Path containment resolves symlinks and rejects anything escaping the team root,
  including sibling-prefix confusions (`/teamA` vs `/teamB`) and dangling-suffix tricks.
- Write scopes are separated by role (executors never write the leader's outbox).
- **Trust boundary, stated plainly:** all processes run as the same Linux user. Every
  guarantee above is *advisory* against a malicious process with the same uid; it protects
  against bugs, races, and misrouting — not against a hostile peer. OS-level isolation
  (separate users/containers) is future work and is NOT claimed here.

## Failure semantics (unchanged from p0.3.0, still enforced)

- Atomic claim ≠ exactly-once. A worker killed mid-task leaves `running` on disk;
  `recover()` later marks it `interrupted` (or `timeout` when the retry budget is spent).
- `interrupted` is **never** auto-retried: `retryInterrupted(rootId, taskId, confirm=true)`
  is a human-approved, side-effect-duplicating operation.
- Silence is not success: an unreported task is surfaced, not papered over.

## Test matrix (all green)

| Suite | Count | Covers |
|---|---|---|
| `tests/offline.mjs` | 47 | roles, protocol v2 invariants |
| `tests/test-v030.mjs` | 41 | bridge: dispatch/claim/complete/collect/recover/retry |
| `tests/loader-v030.mjs` | 21 | wrapper commands, role conflict hard-stop |
| `tests/sync-unified.mjs` | 34 | policy v2 schema, observer v2, worker sync v2 (S/O/W) |
| `tests/config-poller-security.mjs` | 33 | config file, poller lifecycle, containment |
| `tests/loader-unified.mjs` | 15 | wiring: config identity, gated ticks, poller claim→brief→done, reload |
| `tests/mp-harness.mjs` | 21 | **four real OS processes**: claim exclusivity, SIGKILL recovery, SIGTERM reload, cross-process propagation, quarantine |
| **Total** | **212** | |

`tsc -p tsconfig.check.json` (strict, `noUnusedLocals`) passes with zero errors.

## Deployment gates (each needs its own human approval)

- **A1** — deploy the p0.3.1 extension to W1 only; observe one sync cycle.
- **A2** — W4 (canary) → W3 → W2.
- **A3** — root smoke test: dispatch → claim → brief → `/task-done` → collect.
- **A4** — first real TEAM_LEADER E2E per `FIRST_TEAM_E2E_PLAN.md`.
- **A5** — fault injection: SIGKILL mid-task, reload storm, stale/unsupported policy.
- **A6** — unified propagation drill: model-only, thinking-only, and combined changes.

Until A1 is approved, the live environment keeps running p0.2.0 untouched.
