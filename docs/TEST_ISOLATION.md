# Test Isolation — why runs are scoped, and how to reproduce a failure

## The defect this replaced

Every suite kept its scratch data in a fixed directory inside the repo (`tmp-crash`, `tmp-mp`,
`tmp-paths`, …). A suite starts by deleting that directory. Two runs at the same time therefore erase
each other's state. It surfaced once as an unexplained `417 PASS / 2 FAIL` while the live team was
working, and could not be reproduced afterwards because nothing was recorded about *which* runs
overlapped.

Reproduced deliberately, same suite twice in parallel:

```
before: CRASH_WINDOWS 8/10 FAIL (both runs, same K4 assertion)
after:  CRASH_WINDOWS PASS    (3 parallel runs, all PASS)
```

Two independent causes, both fixed:

1. **Fixed scratch paths.** `tests/run-scope.mjs` gives every process its own tree at
   `.test-tmp/<pid>-<start>/<suite>` (`SWARM_TEST_SCOPE` overrides it, e.g. one value per CI shard).
   The whole `.test-tmp/` tree is git-ignored.
2. **Cross-run process killing.** `mp-harness.mjs` sweeps `/proc` and SIGKILLs leftover
   `worker-child.mjs` processes before starting. Unscoped, that sweep killed the children of a
   *concurrent* run — a real cross-run interference bug, not a product bug. Children now carry
   `SWARM_TEST_SCOPE`, and the sweep only kills children whose `/proc/<pid>/environ` matches this run.

## Rules for new tests

* Never write outside `.test-tmp/<scope>`; never use a fixed path under the repo root.
* Use `runRoot(HERE, "<name>")` from `run-scope.mjs` for anything a suite creates.
* Any subprocess you spawn must inherit `SWARM_TEST_SCOPE`, and any cleanup that scans `/proc` must
  filter by it. Never kill by name alone.
* A helper that is not a standalone suite belongs in `HELPERS` in `tools/run-tests.mjs`.

## Reproducing R6 locally (do this before blaming the product)

```bash
cd /home/km/freepi-swarm-bridge
for i in 1 2 3; do (node tools/run-tests.mjs > /tmp/stress-$i.txt 2>&1) & done; wait
grep TOTAL /tmp/stress-*.txt
```

Expected on a healthy tree: three identical `TOTAL pass=<n> fail=0 suites_failed=0` lines. Any FAIL
here is a test-isolation defect first, a product defect second.

## What "stable" means for the suite

Passing alone proves nothing. The suite is considered stable when the recorded evidence is:
three concurrent full runs at 0 failures **and** five sequential full runs at 0 failures, on the same
commit, with `tsc --strict` clean. That evidence is what `POLARIS_FINAL_STABLE_GATE_REPORT.md` records.
