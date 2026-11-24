# R1 — Same-UID Isolation: Design, Evidence, Migration

## 1. The problem stated precisely

All four POLARIS sessions run as **uid 1000 (km), gid 1000 (km)**, with supplementary groups
`wheel, kvm, vboxusers`. On Linux the kernel decides file access from **effective uid/gid + mode
bits**, not from a directory path or a scheduler role. Therefore:

* `chmod 700` on `/home/km/polaris/config` does **not** isolate w2 from w3. Both are uid 1000 ⇒ both
  may read `team.json` and every worker's journal.
* The bridge's own path containment (`childPath`, marker `isInside`) prevents *accidental* cross-writes.
  It is **not** a security boundary: any same-uid process can ignore the bridge and write directly.
* The four sessions share `~/.free-pi` — one credential store, one usage pool, one provider identity.

Measured, not assumed:

```
id            → uid=1000(km) gid=1000(km) groups=…,10(wheel),36(kvm),962(vboxusers)
writable=YES  → the same uid can append to /home/km/polaris/w2/ctl/journal.ndjson
```

## 2. What a different uid actually buys (measured)

A real cross-uid probe (`sudo -n -u nobody`, uid 65534) against the live tree:

| Operation on the live tree | uid 1000 (km) | uid 65534 (nobody) |
|---|---|---|
| read `config/team.json` (600) | ALLOWED | **DENIED** |
| list `w2/ctl` (700) | ALLOWED | **DENIED** |
| read `w2/ctl/journal.ndjson` (600) | ALLOWED | **DENIED** |
| write into `w2/ctl/inbox` | ALLOWED | **DENIED** |
| list `w2/work` (700) | ALLOWED | **DENIED** |

Conclusion: **mode bits plus distinct uids are a real boundary; mode bits alone are not.**

A note on a tempting shortcut: a user namespace (`unshare --map-user=1001`) reports uid 1001 inside the
namespace but maps it back to uid 1000 on the host, so it keeps full access. It proves nothing about
isolation and must not be cited as evidence.

## 3. Cross-uid exchange, proven offline

Handoff needs one shared channel and nothing else. The model below was executed and then removed:

```
bus/  (one dir, mode 750, ACL: u:<peer>:rwx)      ctl/ (mode 700, owner only)
```

| Step | Result |
|---|---|
| worker (nobody) writes `bus/out-w2.json` | OK |
| primary (km) reads it | OK — `{"result":"from-w2"}` |
| primary writes `bus/in-w2.json`, worker reads | OK — `{"task":"T1"}` |
| worker writes into another worker's `ctl/` | **Permission denied** |

So the design needs: **per-worker uid + private `ctl/` 700 + one ACL'd `bus/` per direction.** No shared
group, no 777, no loosening of `ctl/`.

## 4. Target topology (not applied — needs approval)

| Subject | uid | Home | Writes |
|---|---|---|---|
| primary lead (this operator session) | 1000 km | `/home/km` | `bus/in`, own root |
| `polaris-lead` (w1) | 2101 | `/home/polaris-lead` | own `ctl/`, `bus/out` |
| `polaris-w01..w03` | 2102–2104 | `/home/polaris-w0N` | own `ctl/`, `bus/out` |

`bus/in/<root>/` — 750, ACL `u:<worker>:r-x` (read the task, cannot rewrite it).
`bus/out/<root>/` — 750, ACL `u:polaris-lead:rwx`, `u:km:r-x`.
Each worker's `~/.free-pi` holds **only that worker's** provider identity ⇒ R1 also fixes the shared
usage pool, if and only if separate accounts are provisioned.

## 5. Migration plan (per-worker, reversible, no team downtime)

1. Create the four system users **after approval** (`useradd --system --create-home`), no shell login.
2. `chown -R` the matching `wN/ctl` and `wN/work` to its uid; `chmod 700/600` stays as-is.
3. Provision `wN/.free-pi` per worker (provider auth by the operator, never copied between workers).
4. Create `bus/in|out` with the ACLs from §4; verify with a `sudo -u <uid>` probe (5 operations).
5. Start **one** worker under its uid (`sudo -u polaris-w01 …`) and run a smoke task: dispatch by lead →
   claim → result → collect. Keep the other three on uid 1000.
6. Repeat per worker. Rollback for a single worker = `chown -R km:km wN` + restart that one session.
7. Full rollback to the single-uid model: restore `wN` ownership, drop the bus ACLs, restart sessions.
   Data is unchanged in every step, so rollback is a permission change, not a migration.

Gate before step 5: the offline probe must show 5/5 DENIED for a non-owner uid. If any probe is ALLOWED,
the topology is wrong and must not be deployed.

## 6. Residual risk while uid isolation is not applied

* Any session can read every other session's journal, results and config, plus `~/.free-pi`.
* A malicious or buggy agent could rewrite another worker's state directly.
* All four sessions share one provider identity and one usage pool.
* `sudo -n` without a password is available to uid 1000 (observed). This is a host-level exposure that
  makes "same-uid isolation" unattainable by construction, and it is independent of POLARIS.

These are stated as risks. They are **not** downgraded to "future features".
