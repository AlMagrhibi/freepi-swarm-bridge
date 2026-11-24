# Changelog

## [0.1.0-rc.5] — 2026-11-24

Final stability & security gates. The runtime surface is unchanged from p0.4.1 except one guard order;
everything else is test-harness, operator tooling and documentation.

### Fixed
- **Test isolation (R6).** Suites used fixed scratch directories inside the repo, so two concurrent
  runs deleted each other's state. Reproduced (same suite twice in parallel → `K4` failed in both),
  fixed with `tests/run-scope.mjs` (per-process tree at `.test-tmp/<pid>-<start>/<suite>`), then
  verified with three parallel full runs and five sequential full runs at 0 failures.
- **Cross-run process killing.** `mp-harness.mjs` SIGKILLed every leftover `worker-child` in `/proc`,
  including children of a concurrent run. Children now carry `SWARM_TEST_SCOPE` and only this run's
  are killed.
- **`commitResult` guard order.** A call without a task envelope returned `duplicate` when a matching
  result already existed, hiding a broken caller. The envelope check now runs first and always
  returns `missing_task_envelope`.
- **`backup` assumed exactly four workers** (`w1..w4/ctl` hard-coded) and produced a partial archive on
  any other team size. It now globs the workers that exist and fails loudly if `tar` fails.

### Added
- `tests/execution-guarantees.mjs` (G1–G9): no automatic retry, no retry of a completed task, retry
  stops at `max_attempts`, one completion record and one result file under replay, and no source or
  doc claiming "exactly-once execution".
- `tests/rebuild.mjs` (RB1–RB13): rebuild a team root from config, run a task, back it up, restore into
  a *different* path, re-point and verify, plus no `/tmp` in durable state and no symlinked scripts.
- `docs/ISOLATION_R1.md` — measured same-uid reality, cross-uid probe evidence, target topology,
  reversible migration and rollback.
- `docs/TEST_ISOLATION.md` — why runs are scoped and how to reproduce an isolation failure.

### Measured
- `451 PASS / 0 FAIL` across 26 suites, `tsc --strict` clean.
- Three concurrent full runs: `451/0` each. Five sequential full runs: `451/0` each.
- Cross-uid probe on the live tree: 5/5 denied for uid 65534, 5/5 allowed for uid 1000.

### Not changed
- Model policy, provider, credentials, live sessions. The live team stays on p0.4.1 until an operator
  republishes the bundle and reloads the sessions.

## [0.1.0-rc.4] — 2026-11-24

الإصدار الكودي: **p0.4.1**. **405 PASS / 0 FAIL · 22 مجموعة · 0 SKIPPED** · `tsc --strict` exit 0.

### أُصلح — نتيجة لم تكن مقبولة عبر البروتوكول (عطل حقيقي)
`commitResult` في rc.3 كان يكتب ملف نتيجة **لا يجتاز `validateResult`** (تنقصه `run_id`,
`team_id`, `parent_task_id`, `verification`). النتيجة: أي جامع — بما فيه قائد p0.3.7 — يرفض
نتيجة منفّذ p0.4.0، وتبقى المهمة `running` ظاهريًا إلى الأبد.
الإصلاح: تُبنى النتيجة عبر `P.makeResult(task)` من envelope المهمة المـclaimed، ويُرفض الـcommit
بـ`missing_task_envelope` بدل كتابة نتيجة كل قارئ يرفضها.

### أُضيف — بوابات توافق صارمة
- `tests/fixtures/p037/` — نسخة p0.3.7 المرجعية **مضمّنة في المستودع** (من `17a749a`).
  غيابها الآن **فشل** في بوابة التوافق، لا SKIP. لا تُعرض SKIPPED كأنها PASS.
- `tests/crash-windows.mjs` (K1–K10) — نوافذ الانهيار الأربعة + فقدان `run_key` بعد restart +
  replay + تعارض digest + أثر غير idempotent.
- `tests/mixed-version.mjs` (MX1–MX16) — قائد p0.3.7 مع منفّذ p0.4.1 في اتجاهين.
- `tests/mixed-version-mp.mjs` (MP1–MP9) — نفس العقد عبر **أربع عمليات OS منفصلة**
  (dispatch / claim / commit / collect)، لا ذاكرة مشتركة.

## [0.1.0-rc.3] — 2026-11-23

Sprint إغلاق حواجز Stable. النسخة الكودية: **p0.4.0**.
**370 PASS / 0 FAIL** · 20 مجموعة · `tsc --strict` exit 0.

### أُضيف — Durable Task Journal
- `src/journal.ts`: سجل JSONL append-only مع `fsync` لكل سجل. يعطي **Exactly-Once Result Commit**
  و**At-Least-Once Execution** — بالاسم الصحيح، دون ادعاء exactly-once execution.
- `src/commit.ts`: كتابة ذرّية للنتيجة (temp → fsync → rename) ثم تسجيل الـjournal، ثم إغلاق
  الحالة. `reconcile()` يُصلح شكلَي الانهيار بعد `session_start`، وهو idempotent ولا يخترع نتائج.
- `attempt_id` مستقر لكل محاولة + `idempotency_key = task|attempt|digest`.
- `interrupted` كحالة غير نهائية صريحة.

### أُصلح — Completion Marker Security (p0.4.0)
- الماركر مربوط الآن بـ`task_id` + `attempt_id` + `worker_id` + `run_key` (32 بايت عشوائية
  تُصدر عند الـclaim ولا تُكتب على القرص).
- مرفوض: ماركر قديم، مهمة أخرى، عامل آخر، إعادة لعب بعد restart، ملف كبير، symlink،
  دليل مكان الملف، ومسار أثر يخرج من `work_dir` (traversal/absolute/symlink).
- **Breaking:** ماركر p0.3.7 غير المربوط لم يعد يُقبل (مقصود).

### أُصلح — Team Result Protocol
- كل طفل يحمل `worker_id` **و**`target`، وأُضيف `source_worker`, `destination`,
  `child_task_ids`, `artifact_references`, `started_at`.
- `validateTeamResult()` يتحقق من الهوية والتناسق ويرفض `verified_but_incomplete`،
  `child_task_ids_mismatch`، التكرار. **متوافق رجعيًا** مع ملفات p0.3.7 (تُصنَّف كـlegacy لا كخطأ).

### أُضيف — Poller Telemetry
- `ctl/poller-telemetry.json`: `poller_running`, `poller_tick_count`, `active_task`,
  `agent_busy`, `model_ready`, `tasks_allowed`, `last_successful_request`, `last_error`.
  الـpoller العام لا يتوقف — هو مستقبل المهام القادمة.

### أُضيف — الوثائق
- `docs/TASK_JOURNAL.md` — الضمانات الحقيقية والقيود.
- `docs/SECURITY_ISOLATION.md` — أربعة مستويات عزل، نموذج التهديد، Risk Acceptance، وخطة
  ترحيل لعزل حسابات Linux (غير منفَّذة).
- `tools/load-stability.mjs` — قياس CPU/RAM/FD/Queue على نافذة قصيرة.

## [0.1.0-rc.2] — 2026-11-23

### أُصلح — أهم تغيير وظيفي
- **إنهاء المهام عبر ملف (completion marker) بدل slash command.** E2E حي أثبت أن الوكلاء لا
  يستطيعون تنفيذ أوامر `/task-done`؛ فكان المنفذون ينهون العمل وتبقى المهمة `running` للأبد.
  البروتوكول الآن: يكتب الوكيل `<work_dir>/.swarm-done.json` =
  `{"status":"success"|"failure","summary":"...","artifacts":[...]}`، ويلتقطه الـpoller في
  الدورة التالية (قبل فحص busy) ويسجّل النتيجة ويحذف الملف.
- **عرض Poller مضلِّل:** كان `poller: stopped` يعني «لا مهمة نشطة» لا «المؤقت متوقف».
  صار `/swarm-status` يعرض `poller: running|stopped` (حالة المؤقت الحقيقية) +
  `poller_task: claimed|none` + `poller_events: N`.

### أُضيف
- `tests/done-marker.mjs` — 11 اختبارًا: marker تالف/غير صالح يُتجاهل، marker صحيح يُكمل
  مع lineage وartifacts، حذف الملف بعد الاستهلاك، حدث `auto_complete`، بقاء الـpoller singleton.
- خطاف `autoComplete` في `InboxPoller`.

### الاختبارات
**297 PASS / 0 FAIL** · 12 مجموعة · `tsc --strict` exit 0.


## [0.1.0-rc.1] — 2026-11-23

أول Release Candidate لفريق ⭐ POLARIS (T01). **ليس Stable**: لم يُنجَز بعد E2E هرمي حقيقي.

### أُضيف
- `extension-unified.ts` v**p0.3.6**: نقطة دخول موحدة، slash commands، دورة حياة idempotent.
- `bridge-v030.ts`: claims ذرّية، dispatch، results، team doc، child cancel.
- `worker-sync-v2.ts`: مزامنة model/thinking مع read-back إجباري وبوابة `tasks_allowed`.
- `poller.ts`: poller واحد لكل عملية، backoff أُسّي، idle gate، claim بالـrename.
- Provider Readiness Gate: مطابقة **حرفية** لشرط حارس FreePi (`trimSlash(baseUrl)`).
- Global timer takeover عبر `globalThis.__swarmTeamLiveTimers` (مؤقت واحد عبر أي reload).
- وثائق: البروتوكول الهرمي، سياسة التشغيل الموحدة، سجل الأدوار، معمارية المزامنة، Provider Readiness.
- CI: اختبارات Offline + `tsc --strict` + فحص أسرار الملفات والتاريخ.

### أُصلح
- **إعادة Ready خاطئة**: كان `already_matches` المبكر يتجاوز فحص الجاهزية (أُصلح p0.3.5/6).
- **فحص Origin فقط**: كان `https://api.freepi.ai/v2` يُصنَّف `ready`؛ الآن مطابقة سلسلة كاملة.
- **مسار ACK اليدوي** كان يتجاوز `baseAck`؛ وُحِّد.

### الاختبارات
286 PASS / 0 FAIL · 11 مجموعة · `tsc --strict` exit 0.

### قيود معروفة
- `/swarm-status` يعرض `poller: stopped` بمعنى «لا مهمة نشطة» لا «المؤقت متوقف» (mislabel، يُصحَّح لاحقًا).
- `free-pi-defense` يُصنَّف `unknown`.
- same-uid ⇒ الأمان advisory.
- atomic claim ≠ exactly-once بعد حدوث الآثار الجانبية.
