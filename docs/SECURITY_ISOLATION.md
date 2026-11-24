# Security Isolation & Threat Model (p0.4.0)

## 1. Four different things that are often all called "isolation"

| Level | What it means | Status in POLARIS |
|---|---|---|
| **Workspace isolation** | Each worker writes only into its own `work_dir`/`ctl_dir` | **Yes** — per-worker paths, `security.ts` path checks, marker artifacts confined to `work_dir` |
| **Process isolation** | Each worker is its own OS process with its own timers | **Partial** — one pi process per pane, but shared uid and shared filesystem |
| **Account isolation** | Different OS account per worker | **No** — every worker runs as the same uid |
| **Security boundary** | A compromise of one worker cannot affect another | **No** |

**A path prefix is not a security boundary against a process running as the same uid.** Anyone who
can run code as this uid can read and write every worker's `ctl/` directory, forge a journal
record, or replace a result file. Nothing in this project prevents that, and this document does
not pretend otherwise.

## 2. What the p0.4.0 hardening *does* prevent

These are real properties, tested in `tests/marker-security.mjs`:

- A completion marker is accepted only when bound to the live `task_id` + `attempt_id` +
  `worker_id` + a per-attempt `run_key` (32 random bytes, issued at claim, never written to disk).
- Stale markers from an earlier attempt, a restart, or a replayed file are refused (`M3`, `M4`, `F9`).
- A marker naming another task or another worker is refused (`M5`, `M6`).
- Symlinked markers, directories at the marker path, and oversized markers are refused (`M9`, `M18`, `M13`).
- Artifacts that escape `work_dir` — `../` traversal, absolute paths, symlinks pointing out — are
  refused (`M10`, `M11`, `M12`).
- A result whose `task_id` disagrees with its filename is flagged, and a corrupted result is
  reported rather than trusted (`F7`, `F8`).

What this buys: an honest worker cannot be tricked into completing the wrong task by a stale file,
and a buggy agent cannot smuggle a path out of its workspace. What it does **not** buy: protection
against a *deliberately malicious* same-uid process, which can bypass any file check.

## 3. Threat model

| Threat | In scope? | Control |
|---|---|---|
| Remote attacker without an account | Yes | Nothing to reach: no network listener, no daemon port |
| Other local users (different uid) | Yes | Files created `0600`/`0700`; parent dirs `0700` |
| Same-uid malicious process | **No** (accepted risk R1) | None — documented |
| Compromised model output trying to escape its workspace | Yes | Marker binding + artifact containment |
| Agent accidentally completing a stale task | Yes | Attempt + run_key binding |
| Leaked credentials in the repository | Yes | CI secret scan over files **and** history; `.gitignore` |

## 4. Risk acceptance (this release)

| # | Accepted risk | Rationale | Residual impact |
|---|---|---|---|
| **R1** | Same-uid processes can read/forge `ctl/` state | Fixing it needs separate Linux users + `sudo`/ownership changes, which is an operational migration, not a code change | A local user already able to run code as this uid can already read the session files |
| **R2** | Execution is at-least-once, not exactly-once | True exactly-once needs a side-effect journal for arbitrary shell/agent actions, which does not exist | A task may run twice after a crash; result commits stay unique |
| **R3** | No cross-host guarantees | `rename` atomicity is per-filesystem | Single-host deployments only |
| **R4** | `ready` is not a delivery certificate | Provider readiness checks config shape, not network/JWT/quota | A live smoke test remains the final gate |

## 5. Migration plan for real account isolation (not executed)

Deliberately **not** applied to the live environment; it changes ownership and requires privileges.

1. Create one unix account per worker: `swarm-w1 … swarm-w4`.
2. `chown -R swarm-wN` each worker's `ctl/`+`work_dir`; `chmod 0700`.
3. Give the leader read-only ACLs on children's `result/` directories only.
4. Run each pi process as its worker account (`sudo -u swarm-wN`), with `HOME` per account.
5. Journal becomes per-worker; the leader reads it read-only for reconciliation.

Cost: one-shot migration of four directories, a sudoers rule or systemd unit per worker, and a
re-test of the E2E path. Benefit: real isolation between workers, turning R1 into a solved problem.

---

## Same-UID reality (see ISOLATION_R1.md)

Mode bits do not separate two processes of the same uid. Measured on the live tree: uid 1000 may read and
write every worker's `ctl/`; uid 65534 is denied on all five probes (config read, ctl list, journal read,
inbox write, work list). Path containment in the bridge is a correctness guard, not a security boundary.
Until workers run under distinct uids, treat every session as holding full trust over the team root and
treat the shared `~/.free-pi` as a shared credential store.

## Execution guarantees, named honestly

* Result commit: exactly-once per `(task_id, attempt_id, digest)` — replay is a no-op duplicate, a
  different digest for the same attempt is refused.
* Execution: **at-least-once**. A retried or crashed attempt can run its side effects twice.
* Therefore nothing is re-dispatched automatically: the poller has no retry path, and `/team-retry`
  refuses a task that already produced a result or exhausted `max_attempts`. A task that cannot tolerate
  a repeated side effect must be made idempotent by its owner.
