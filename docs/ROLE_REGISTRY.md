# Role Registry v1 (p0.3.0)

Files: `src/roles.ts` · tests: `tests/offline.mjs` R1–R14, `tests/test-v030.mjs` B1–B6.

## Why not environment variables

A live FreePi process cannot change its own environment, and `tmux send-keys` is banned for
control. A role therefore has to be a durable file that both the supervisor and the worker read
at runtime. `<ctl>/role.json` is that file.

## Document

```json
{
  "schema": "swarm.role/v1",
  "worker_id": "w1",
  "session_id": "01a20479-5d75-77fa-8559-322712f19c03",
  "role": "TEAM_LEADER",
  "team_id": "team-alpha",
  "assigned_by": "PRIMARY_LEAD",
  "assigned_at": "2026-11-22T22:00:00.000Z",
  "version": 1
}
```

Rules enforced by `validateRoleDoc`:

| Rule | Failure reason |
|---|---|
| schema must be `swarm.role/v1` | `bad_schema` |
| role ∈ {TEAM_LEADER, EXECUTOR} | `unknown_role` |
| `PRIMARY_LEAD` never allowed in a worker CTL | `role_mismatch:...not_allowed_in_worker_registry` |
| `worker_id` must equal the loading worker | `role_mismatch:worker_id` |
| `session_id` must equal the loading session | `role_mismatch:session_id` |
| version must be a positive integer | `bad_version` |

Writes are atomic (`tmp → fsync → rename → dir fsync`, mode `0600`) and monotonic: a lower
`version` cannot change the role, so a stale process cannot demote a leader.

## Default when the file is missing

`w1 → TEAM_LEADER`, everyone else → `EXECUTOR`. Recovery must not strand a worker without a role.
The default is *reported* (`source: "default"`), never silent.

## role.json is not an authority

The bridge does not ask "what does role.json say?". It asks the authority matrix:

| Action | PRIMARY_LEAD | TEAM_LEADER | EXECUTOR |
|---|---|---|---|
| `execute_task` | – | ✅ | ✅ |
| `dispatch_child` | – | ✅ | ❌ |
| `collect_children` | – | ✅ | ❌ |
| `write_peer_ctl` | – | ✅ | ❌ |
| `change_role` | ❌ (operator only) | ❌ | ❌ |
| `publish_policy` | ✅ | ❌ | ❌ |

Three independent checks gate a privileged call:

1. `roles.authorize()` on the loaded role.
2. The operator-authored team document (`swarm.team/v1`) must place this worker in the team with
   a matching role — a `role.json` that disagrees is a **hard load failure** (`role_conflict`).
3. Task-level validation (assignee identity + role in the envelope).

Proof: test B5b constructs an in-memory `EXECUTOR` bridge holding no registry at all and its
`delegate()` is still refused with `role_forbidden`.

## Known limits

- An attacker who can write both `role.json` **and** the team document has operator rights by
  definition; that boundary is the filesystem, not the protocol.
- `version` monotonicity is checked against the file on disk, so a rolled-back directory snapshot
  restores an old role. Acceptable: snapshots are operator actions.
