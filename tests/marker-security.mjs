#!/usr/bin/env node
/**
 * marker-security.mjs — p0.4.0 marker attack matrix (M1–M14).
 *
 * Every case here is a way an unprivileged process (or a stale agent) could try to complete a
 * task it does not own. The marker is only honoured when it is bound to the live task+attempt+
 * worker+run_key and when every declared artifact stays inside the work_dir.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { runRoot } from "./run-scope.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, "..", "src");
const ROOT = runRoot(HERE, "tmp-marker");
fs.rmSync(ROOT, { recursive: true, force: true });

const M = await import(pathToFileURL(path.join(SRC, "marker.ts")).href);

const results = [];
const t = (n, p, note = "") => {
  const ok = !!p;
  results.push({ n, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${note ? "  — " + note : ""}`);
};

const make = (name) => {
  const work = path.join(ROOT, name, "work");
  fs.mkdirSync(work, { recursive: true });
  return work;
};
const write = (work, obj) => fs.writeFileSync(path.join(work, M.MARKER_FILE), typeof obj === "string" ? obj : JSON.stringify(obj));
const bind = (work, over = {}) => ({
  task_id: "T-1", attempt_id: "att-1", worker_id: "w2",
  run_key: "f".repeat(32), work_dir: work, started_at: Date.now(), ...over,
});
const good = (over = {}) => ({
  task_id: "T-1", attempt_id: "att-1", worker_id: "w2", run_key: "f".repeat(32),
  status: "success", summary: "ok", artifacts: [], ...over,
});

// M1 happy path
let work = make("m1");
write(work, good());
t("M1 a fully bound marker is accepted", M.readMarker(bind(work)).ok === true);

// M2 missing marker
work = make("m2");
t("M2 no marker -> no_marker (never an error)", M.readMarker(bind(work)).reason === "no_marker");

// M3 stale marker from an earlier attempt (old attempt id)
work = make("m3");
write(work, good({ attempt_id: "att-0" }));
t("M3 a marker from an earlier attempt is rejected (wrong_attempt)", M.readMarker(bind(work)).reason === "wrong_attempt");

// M4 stale marker with an old run_key but current attempt id
work = make("m4");
write(work, good({ run_key: "a".repeat(32) }));
t("M4 a stale run_key is rejected even if the attempt id matches", M.readMarker(bind(work)).reason === "bad_run_key");

// M5 forged task id
work = make("m5");
write(work, good({ task_id: "T-EVIL" }));
t("M5 a marker for another task is rejected (wrong_task)", M.readMarker(bind(work)).reason === "wrong_task");

// M6 wrong worker id
work = make("m6");
write(work, good({ worker_id: "w4" }));
t("M6 a marker claiming another worker is rejected (wrong_worker)", M.readMarker(bind(work)).reason === "wrong_worker");

// M7 invalid JSON
work = make("m7");
write(work, "{ not json");
t("M7 invalid JSON is rejected without throwing", M.readMarker(bind(work)).reason === "bad_json");

// M8 duplicate marker after a consumed outcome
work = make("m8");
write(work, good());
const firstRead = M.readMarker(bind(work)).ok;
M.consumeMarker(work);
const secondRead = M.readMarker(bind(work)).reason;
t("M8 a replayed marker after consumption reads as no_marker", firstRead && secondRead === "no_marker");

// M9 symlinked marker is refused even when it points inside the work_dir
work = make("m9");
const inner = path.join(work, "real.json");
fs.writeFileSync(inner, JSON.stringify(good()));
fs.symlinkSync(inner, path.join(work, M.MARKER_FILE));
t("M9 a symlinked marker file is refused (not_regular_file)", M.readMarker(bind(work)).reason === "not_regular_file");

// M10 path traversal in artifacts
work = make("m10");
write(work, good({ artifacts: ["../../etc/passwd"] }));
t("M10 an artifact escaping the work_dir is rejected (artifact_escape)", M.readMarker(bind(work)).reason === "artifact_escape");

// M11 absolute path outside work_dir
work = make("m11");
write(work, good({ artifacts: ["/etc/hosts"] }));
t("M11 an absolute artifact outside the work_dir is rejected", M.readMarker(bind(work)).reason === "artifact_escape");

// M12 symlink artifact pointing outside
work = make("m12");
fs.writeFileSync(path.join(ROOT, "outside-secret.txt"), "x");
fs.symlinkSync(path.join(ROOT, "outside-secret.txt"), path.join(work, "leak.txt"));
write(work, good({ artifacts: ["leak.txt"] }));
t("M12 an artifact symlink pointing outside the work_dir is rejected", M.readMarker(bind(work)).reason === "artifact_escape");

// M13 oversized marker
work = make("m13");
fs.writeFileSync(path.join(work, M.MARKER_FILE), "x".repeat(M.MAX_MARKER_BYTES + 10));
t("M13 an oversized marker is rejected (too_large)", M.readMarker(bind(work)).reason === "too_large");

// M14 missing binding fields
work = make("m14");
write(work, { status: "success", summary: "no ids" });
t("M14 a marker with no binding fields is rejected (missing_fields)", M.readMarker(bind(work)).reason === "missing_fields");

// M15 legitimate artifact inside work_dir is accepted and normalised to a relative path
work = make("m15");
fs.writeFileSync(path.join(work, "out.py"), "print(1)");
write(work, good({ artifacts: ["out.py"] }));
const okRead = M.readMarker(bind(work));
t("M15 a real artifact inside the work_dir is accepted and returned relative",
  okRead.ok === true && okRead.accepted.artifacts.join(",") === "out.py", JSON.stringify(okRead.accepted?.artifacts));

// M16 failure status is honoured as a real failure, not a success
work = make("m16");
write(work, good({ status: "failure", summary: "could not build" }));
const fRead = M.readMarker(bind(work));
t("M16 status=failure is accepted and reported as failure (not coerced to success)",
  fRead.ok && fRead.accepted.status === "failure" && fRead.accepted.summary === "could not build");

// M17 unknown status
work = make("m17");
write(work, good({ status: "partial" }));
t("M17 an unknown status is rejected (bad_status)", M.readMarker(bind(work)).reason === "bad_status");

// M18 a directory named like the marker is refused
work = make("m18");
fs.mkdirSync(path.join(work, M.MARKER_FILE));
t("M18 a directory at the marker path is refused", M.readMarker(bind(work)).reason === "not_regular_file");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
console.log(failed.length ? "MARKER_SECURITY: FAIL" : "MARKER_SECURITY: PASS");
process.exit(failed.length ? 1 : 0);
