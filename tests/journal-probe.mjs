#!/usr/bin/env node
/**
 * journal-probe.mjs — a separate OS process used by failure-injection F14 to prove that the
 * idempotency decision survives a process boundary (same journal, fresh memory).
 *
 * argv: <ctlDir> <taskId> <attemptId> <digest>
 * prints: "duplicate" | "fresh"
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const { Journal } = await import(pathToFileURL(path.join(HERE, "..", "src", "journal.ts")).href);

const [, , ctlDir, taskId, attemptId, digest] = process.argv;
const j = new Journal(path.join(ctlDir, "journal.ndjson"));
process.stdout.write(j.hasCompletion(taskId, attemptId, digest) ? "duplicate" : "fresh");
