# Deployment, Restore, and the /tmp Incident

## 1. What happened (2026-11-23)

The host rebooted at 18:02 UTC. `/tmp` was cleared. The whole live team — four FreePi sessions,
their `ctl/` trees, journals, results, `team.json`, the release bundles and every prior report —
was gone, while the code and the GitHub repository were untouched.

**Lessons that became requirements:**

1. Runtime state, identity and sessions must live on a permanent path (`/tmp` is scratch only).
2. A restore must be a single idempotent command, not four hand-started shells.
3. Identity must come from the filesystem layout, so it survives `/reload` and a fresh process.
4. `Process alive` is never proof of health: `provider_readiness`, `tasks_allowed`, a running
   poller and a writable journal are.

## 2. Deploy (or restore) from scratch

```bash
# 0. an approved release bundle (never rc.3 — it wrote protocol-invalid results)
ls /home/km/releases/p041/swarm-team/           # 14 *.ts + MANIFEST.sha256 + VERSION.txt
(cd /home/km/releases/p041/swarm-team && sha256sum -c MANIFEST.sha256 --quiet)

# 1. permanent root
mkdir -p /home/km/polaris/{config,runtime,ctl,journal,logs,backups,reports,scripts,results}
chmod 700 /home/km/polaris
cp /home/km/releases/p041/swarm-team/*.ts /home/km/polaris/runtime/

# 2. one workspace + one ctl dir per worker (the sibling rule from RUNTIME_PATHS.md)
for w in w1 w2 w3 w4; do
  mkdir -p /home/km/polaris/$w/work /home/km/polaris/$w/ctl/{inbox,state,result}
  mkdir -p /home/km/polaris/$w/work/.pi/extensions/swarm-team
  cp /home/km/polaris/runtime/*.ts /home/km/polaris/$w/work/.pi/extensions/swarm-team/
  printf 'export { default } from "./extension-unified.ts";\nexport * from "./extension-unified.ts";\n' \
    > /home/km/polaris/$w/work/.pi/extensions/swarm-team/index.ts
done

# 3. team.json + model-policy.json + swarm-runtime.json (absolute paths, ctl next to work)
#    config/swarm-runtime.json must also be readable at <home>/.free-pi/agent/swarm-runtime.json

# 4. sessions (see scripts/polaris.sh start)
/home/km/polaris/scripts/polaris start
/home/km/polaris/scripts/polaris verify
```

Expected after a good start: every worker reports `bridge p0.4.1`, its correct role,
`provider_readiness: ready`, `tasks_allowed: true`, a running poller, and a journal file.

## 3. Model and thinking policy

The leader publishes the policy; workers converge on it and report `overall_sync_status: synced`.
`thinking_level` must be one the model actually supports — `deepseek-v4.1-flash` reports
`supported=[off]`, so `high` produced `thinking_sync_status: unsupported` and
`tasks_allowed: false` for all four workers until the policy was corrected to `off` and each
session was reloaded once.

## 4. Upgrade order and compatibility

p0.4.1 markers are attempt-bound (`task_id` + `attempt_id` + `worker_id` + `run_key`), so a worker
on p0.3.7 will write an unbound marker and be refused (`missing_fields`). Upgrade **all executors
before** dispatching new work, and prove interoperability first:

```
node tests/mixed-version.mjs      # MX1–MX16, p0.3.7 leader ⇄ p0.4.1 executor (+ reverse)
node tests/mixed-version-mp.mjs   # MP1–MP9, same contract across four separate OS processes
node tests/crash-windows.mjs      # K1–K10, the four crash windows + replay + digest conflict
```

The old build is committed at `tests/fixtures/p037/`; a missing fixture is a failure, never a skip.

## 5. Rollback

Each worker keeps byte-identical files, so a rollback is a copy, not a rebuild:

```bash
/home/km/polaris/scripts/polaris backup          # tar + SHA256SUMS outside the tree
cp -r /home/km/releases/p037-old/swarm-team/*.ts /home/km/polaris/wN/work/.pi/extensions/swarm-team/
# then exactly one /reload in that session, and re-run polaris verify
```

Never reload two workers "together" as one blind step, and never restart the process to pick up a
file change — `/reload` is enough and preserves the session.

## 6. Persistence readiness

- `polaris start` is idempotent and refuses to duplicate a live session.
- `polaris stop` sends `/quit` and refuses to `kill` anything it did not start.
- `polaris doctor` fails on a manifest mismatch, wrong permissions, a stale `/tmp` reference, or a
  worker that is alive but not ready.
- `tools/polaris/polaris.service` is provided but **not enabled**; enabling automatic start is a
  separate operator decision.
