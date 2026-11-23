# Changelog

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
