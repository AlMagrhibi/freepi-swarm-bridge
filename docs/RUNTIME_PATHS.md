# Runtime Paths — permanent layout (p0.4.1)

Everything the team needs to survive a reboot lives under one operator-owned root. `/tmp` is for
scratch files that can be regenerated, never for identity, sessions, journals or credentials.

```
${POLARIS_ROOT}                     # default: /home/km/polaris   (mode 700)
├── config/
│   ├── team.json                   # team_id T01, four members, absolute ctl/work dirs
│   ├── model-policy.json           # provider/model/thinking, policy_version
│   └── swarm-runtime.json          # the file the extension reads (also linked into the agent dir)
├── runtime/                        # the approved release: *.ts + MANIFEST.sha256 + VERSION.txt
├── w1..w4/
│   ├── work/                       # the session's cwd — this is the identity key
│   └── ctl/                        # ctl_dir for that worker
│       ├── inbox/  state/  result/
│       ├── journal.ndjson          # durable, append-only
│       ├── poller-telemetry.json   # live proof the poller runs
│       ├── model-sync.json         # provider readiness + tasks_allowed
│       ├── bridge-loaded.json      # version, role, session_id of the live process
│       └── role.json               # swarm.role/v1
├── ctl/w1..w4 -> ../wN/ctl         # convenience index only
├── journal/  results/  reports/  logs/  backups/
└── scripts/                        # polaris, polaris-dispatch.mjs, polaris-collect.mjs
```

## The one layout rule that matters

`resolveMe()` matches a session by its resolved `process.cwd()`, and then requires:

```
ctl_dir === dirname(work_dir) + "/ctl"
```

Anything else returns `ctl_layout_mismatch:<worker>` and the extension stays inert — no poller,
no journal, no telemetry. This is deliberate: identity is derived from the filesystem alone, so it
survives `/reload` and cannot be spoofed by an env var. A first attempt at this restore used
`<root>/wN` as the work dir and a shared `<root>/ctl/wN` as ctl and silently did nothing until the
layout was fixed.

## Where the extension is loaded from

The loader reads `<cwd>/.pi/extensions/*.ts` (files) and `<cwd>/.pi/extensions/<dir>/index.ts`.
A subdirectory **without** `index.ts` is ignored silently, which is why `runtime/` ships an
`index.ts` that re-exports the real module.

## Reboot safety

- Nothing here is under `/tmp`.
- Every write that matters is atomic (temp → `fsync` → rename) and the journal is append-only.
- `polaris start` is idempotent: it inspects `/proc/<pid>/cwd` and never creates a second session
  for the same work dir.
- `polaris verify` is the gate; `polaris status` is the one-line view.
