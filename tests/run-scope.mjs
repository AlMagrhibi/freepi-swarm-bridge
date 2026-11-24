/**
 * run-scope.mjs — every test run gets its own temp tree.
 *
 * Why this exists: the suites used fixed directories (`tmp-crash`, `tmp-paths`, …) inside the repo.
 * Two concurrent runs then delete and rewrite each other's state, which showed up as sporadic,
 * non-reproducible failures while the live team was busy (R6). A test that passes only when it runs
 * alone is not a passing test.
 *
 * Scope = SWARM_TEST_SCOPE when set (CI can pin one per shard), otherwise <pid>-<start time>.
 */
import * as path from "node:path";

export const SCOPE = process.env.SWARM_TEST_SCOPE ?? `${process.pid}-${Date.now().toString(36)}`;

/** Directory for one suite's scratch data, unique to this process. */
export function runRoot(here, name) {
  return path.join(here, "..", ".test-tmp", SCOPE, name);
}
