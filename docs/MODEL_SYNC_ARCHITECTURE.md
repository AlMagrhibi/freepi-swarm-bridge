# MODEL_SYNC_ARCHITECTURE — Dynamic Model Inheritance (P0-08)

Goal: the Lead session is the **single source of truth** for the model. Any model change in the
Lead (`/model`, cycle, restore, or a programmatic `setModel`) propagates automatically to every
worker. No worker model is ever changed by hand.

Version: P0-08 · bridge `p0.2.0` · observer `p0.1.0` · FreePi CLI `0.6.25` ·
`@earendil-works/pi-coding-agent 1.2.0`.

---

## 1. API verification (installed files, not upstream docs)

Everything below was read from the installed package under
`~/.nvm/.../free-pi-cli/node_modules/@earendil-works/pi-coding-agent/dist/`.

| Capability | Symbol | Evidence |
|---|---|---|
| Model change event | `pi.on("model_select", handler)` | `core/extensions/types.d.ts:886` (event), `:1222` (registration) |
| Event payload | `{ model, previousModel, source: "set" \| "cycle" \| "restore" }` | `types.d.ts:884-888` |
| Active model | `ctx.model: Model<any> \| undefined` | `types.d.ts:227` |
| Model lookup | `ctx.modelRegistry.find(provider, modelId)` | `core/model-registry.d.ts:29` |
| Catalogue / auth | `getAvailable()`, `hasConfiguredAuth(model)` | `model-registry.d.ts:28,32` |
| Programmatic switch | `pi.setModel(model): Promise<boolean>` | `types.d.ts:1298` inside `interface ExtensionAPI` (starts `:1186`) |
| Idle check | `ctx.isIdle(): boolean` | `types.d.ts:236` |
| Session start | `pi.on("session_start", h)`, `reason: startup\|reload\|new\|resume\|fork` | `types.d.ts:576,1189` |
| Model identity | `BaseModel{ id, provider }` | `pi-ai/dist/types.d.ts:619-623` |
| Extension hot reload | `ctx.reload()` + built-in `/reload` | `types.d.ts:322,1711`; `core/slash-commands.js:25` |

Identity is always `provider/modelId` (e.g. `free-pi/particle`), never the display name.

**Constraint discovered here:** a *running* FreePi process cannot receive new extension code
except through `/reload` (or a restart). The four P0-06 workers still run bridge `p0.1.0` in
memory; the new controller only takes effect after one `/reload` per session. That is a
one-time bootstrap, not a per-change manual step, and it is why the live test needs an explicit
human action.

## 2. Components

```
Lead session (PID x)                       shared volume                    workers (PID y…)
┌───────────────────────┐                ┌────────────────────────┐      ┌──────────────────────────┐
│ lead-model-observer   │  model_select  │ model-policy.json      │ read │ swarm-bridge p0.2.0      │
│  session_start ───────┼───────────────►│  policy_version++      ├─────►│  sync loop (700 ms)      │
│  /model change        │  atomic write  │  provider + model_id   │      │  setModel when idle only │
│  never calls setModel │                │  lead_session_id       │      │  verify → ACK            │
└───────────────────────┘                └────────────────────────┘      └───────────┬──────────────┘
                                                                                     │ ACK (atomic)
                                              model-status.mjs  ◄────────────────────┤ ctl/model-sync.json
                                              (read-only table)                      │ ctl/model-sync.log
```

- **Lead observer** (`lead-model-observer.ts`, installed in the primary agent dir): publishes,
  never steers. Writes only the policy file (tmp → fsync → rename) and `lead-policy.log`.
- **Policy file**: the only channel between the Lead and the workers.
- **Worker sync controller** (`swarm-bridge.ts` p0.2.0): reads the policy, waits for idle,
  calls the official `pi.setModel`, re-reads the result, writes an ACK.
- **Status tool** (`model-status.mjs`): the table the operator reads. No model request.

## 3. Model Policy (schema `swarm.model-policy/v1`)

See `model-policy.schema.json`. Fields: `schema`, `policy_version` (monotonic int),
`provider`, `model_id`, `model_key` (`provider/model_id`, authoritative), `updated_at`,
`lead_session_id`, `lead_pid`, `thinking{inherited:false}` (reserved), `selector{by,source,previous_model_key}`.

Publishing rules:
- Version increases **only** when the model identity changes; re-publishing the same model
  rewrites nothing (verified offline, T3).
- On `session_start` the observer republishes the current model if the policy is missing/stale.
- `source` is kept for audit and for `restore` detection.

## 4. ACK protocol (schema `swarm.model-sync/v1`)

Written atomically to `<ctl>/model-sync.json`; append-only mirror in `<ctl>/model-sync.log`.

| status | detail codes | meaning | dispatch allowed |
|---|---|---|---|
| `applied` | `already_matches`, `switched` | effective == desired at the ACKed version | ✅ |
| `pending` | `busy_active_task`, `busy_claimed_task`, `not_idle`, `verify_mismatch` | will apply as soon as it is safe | ❌ |
| `unsupported` | `model_not_in_registry`, `no_auth_for_provider` | cannot apply; **no fallback** | ❌ |
| `failed` | `no_active_model`, `set_model_returned_false`, `set_model_error:<msg>` | attempt failed; model unchanged | ❌ |

`available_models` is attached on `unsupported`/`failed` so the Lead can see what the worker
actually has before choosing a model.

ACK is de-duplicated: an unchanged signature never rewrites the file (T8, T23).

## 5. Propagation algorithm (worker)

```
every SYNC_MS (700 ms) and on every session_start:
  policy ← read model-policy.json            (missing/invalid ⇒ nothing to inherit)
  effective ← ctx.model.provider + "/" + ctx.model.id
  if effective == desired: ACK applied(already_matches) if version unseen; return
  if active task or claimed task:            ACK pending(busy_*) ; return   ← never interrupt
  if !ctx.isIdle():                          ACK pending(not_idle) ; return
  model ← ctx.modelRegistry.find(provider, model_id)
  if !model:                                 ACK unsupported(model_not_in_registry) ; return
  if !hasConfiguredAuth(model):              ACK unsupported(no_auth_for_provider) ; return
  suppressModelEvents(2s)                    ← loop guard
  ok ← pi.setModel(model)
  re-read ctx.model
  ok && match        → ACK applied(switched)
  ok && !match       → ACK pending(verify_mismatch)   (ctx snapshot; next tick confirms)
  !ok / throw        → ACK failed(...)                (model unchanged)
```

Gradual propagation falls out of the "wait for idle" rule:

| time | event | W1 (idle) | W2 (busy) | W3 (idle) | W4 (busy) |
|---|---|---|---|---|---|
| t0 | Lead → model B | applied | pending | applied | pending |
| t1 | W2 finishes | — | applied | — | pending |
| t2 | Lead → model C while W4 still busy | applied | applied | applied | pending |
| t3 | W4 finishes | — | — | — | applied **C** (latest only) |

If the Lead changes the model twice while a worker is busy, only the final policy version is
applied (T11→T13: exactly one `setModel`, for the newest model).

## 6. Consistency and recovery

- **Monotonic versions**: `policy_version` increases one step per real change. A worker's ACK
  carries the version it applied, so the Lead can always tell staleness
  (`ack.policy_version < policy.policy_version` ⇒ PENDING).
- **Restart resync**: on `session_start` the worker clears its in-memory version, re-reads the
  policy, and applies it if needed (T22: zero `setModel` calls when it already matches).
- **New worker detection**: the same `session_start` path runs for a session started later;
  nothing extra is needed. A worker with no ACK shows `NO_POLICY`/`no ACK yet` in the status tool.
- **Pre-task verification**: before consuming any `task.json`, the worker evaluates the model
  gate; if unsynced it logs `dispatch_blocked_model_unsync` and refuses (T18/T19). A worker is
  therefore never given new work on the wrong model.
- **No silent fallback**: an unavailable or unauthorized model yields `unsupported`; the worker
  keeps its old model and refuses work. The Lead must choose a model the worker actually has.
- **Loop prevention**: workers never publish a policy, and the observer never calls `setModel`.
  Additionally the worker suppresses `model_select` handling for 2 s around its own switch and
  de-duplicates ACKs, so programmatic switches cannot cascade (T23).

## 7. Thinking level (future)

`policy.thinking` exists and is `{inherited:false}`; the ACK schema has no thinking field yet.
Adding it later means: observer publishes `thinking.level` from `ctx.thinkingLevel` /
`pi.getThinkingLevel()`, worker calls `pi.setThinkingLevel(clamped)` and adds
`effective_thinking` to the ACK. No protocol redesign needed — that is why both schemas are
versioned.

## 8. Failure matrix

| Situation | Worker ACK | Worker model | Tasks |
|---|---|---|---|
| Lead model already in force | `applied/already_matches` | unchanged | allowed |
| Worker busy | `pending/busy_active_task` | unchanged until settle | blocked |
| Lead switches twice while busy | `applied/switched` (latest version) | latest | allowed after |
| Model absent from worker catalogue | `unsupported/model_not_in_registry` | unchanged | blocked |
| Provider auth missing on worker | `unsupported/no_auth_for_provider` | unchanged | blocked |
| `setModel` returns false / throws | `failed/...` | unchanged | blocked |
| Session restarted | `applied/already_matches` | re-verified | allowed |
| Policy file unreadable | no ACK update | unchanged | **allowed** (no policy = no constraint) |

## 9. Bootstrap (the one manual step) and rollback

The four live workers run bridge `p0.1.0` in memory. New extension code reaches a live session
only via the built-in command:

```
/reload      # typed once in each worker pane and in the Lead pane
```

This reloads extensions, skills, prompts and themes; it does not change the session, the model,
or the transcript. After that, model changes propagate with zero manual intervention.

Rollback: `/reload` after restoring `modelsync/src/swarm-bridge.p0.1.0.ts.bak` over the installed
bridge, and delete `lead-model-observer.ts` from the primary agent dir.

## 10. What is proven and what is not

Proven offline (24/24, `offline-results.json`): change detection, version monotonicity,
busy-worker protection, latest-version-only application, ACK payloads, unsupported/no-auth
rejection without fallback, `setModel` failure handling, task gating, stale-ctx verification,
restart resync, ACK idempotency/loop prevention.

Verified statically: the new bridge loads through FreePi's real loader with 0 errors and
registers `swarm-status` + `model-sync`.

Not yet proven (needs the live run and human approval):
- that `ctx.model` in a real session updates after `pi.setModel` within one tick,
- that the reload path keeps each worker's model and session id,
- that the Lead's `/model` reaches workers end-to-end,
- which models the worker account can actually use (needs its real catalogue).
