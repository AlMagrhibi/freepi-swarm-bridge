# freepi-swarm-bridge

سدّ إدارة فرق وكلاء متعددين فوق FreePi (pi coding agent) — إصدار أول فريق: **⭐ POLARIS** (Team T01).

## ما هذا؟

امتداد FreePi يحوّل جلسات الوكلاء إلى فريق هرمي موحّد:

```
Primary Lead (orchestrator)
  └─ ⭐ POLARIS-LEADER  (w1, TEAM_LEADER)
       ├─ ⭐ POLARIS-W01 (w2, EXECUTOR)
       ├─ ⭐ POLARIS-W02 (w3, EXECUTOR)
       └─ ⭐ POLARIS-W03 (w4, EXECUTOR)
```

- **نقل المهام** عبر ملفات claim ذرّية (atomic claim) في `ctl/` — بلا RPC ولا شبكة.
- **سياسة Runtime موحّدة**: الموديل ومستوى التفكير يُدار من Primary Lead فقط، تُطبَّق على كل عامل مع **read-back إجباري** (لا Silent Fallback أبدًا).
- **بوابة مهام**: `tasks_allowed = true` فقط عند تطابق فعلي (verified) مع أحدث سياسة.
- **تحكّم صلاحيات ثلاثي الطبقات** + حارس أسبقية للامتدادات المشتركة.
- **Slash commands**: `/model-sync` `/team-status` `/swarm-status` `/swarm-plan` `/swarm-dispatch` `/swarm-merge` `/swarm-report`.

## البنية

```
src/         كود الامتداد (TypeScript، يُحمَّل عبر jiti)
  extension-unified.ts   نقطة الدخول: activate({ pi, configPath, cwd })
  bridge-v030.ts         SwarmBridge: team doc, claims, dispatch, results
  worker-sync-v2.ts      مزامنة سياسة الموديل/التفكير + بوابة المهام
  poller.ts              poller واحد لكل جلسة (idempotent)
  roles.ts / protocol.ts / policy.ts / runtime-config.ts / security.ts
tests/       451 اختبار Offline (strict runtime doubles — أي وصول لـAPI غير موجود يرمي)
schemas/     مخططات model-policy وmodel-sync
docs/        التوثيق (المعمارية، البروتوكول، التشغيل)
```

## الاختبارات

```bash
npm ci
npm run typecheck   # tsc --strict --noEmit
npm test            # كل المجموعات Offline + تجميع العدّادات
```

**451 اختبارًا PASS / 0 FAIL** · `tsc --strict` exit 0.

| المجموعة | العدد | يغطي |
|---|---|---|
| provider-readiness | 31 | مطابقة `baseUrl` الحرفية لحارس FreePi (السلبيات Q1–Q12، R13–R15) |
| provider-prepare-parity | 7 | تطابق المسبار مع `prepare()` بعد استبدال `auth.baseUrl` |
| sync-unified | 37 | مزامنة السياسة، ACK، البوابة، backoff |
| test-v030 | 41 | البروتوكول الهرمي، claims، merge |
| config-poller-security | 33 | عزل ctl، poller singleton، صلاحيات الملفات |
| offline | 47 | دورة حياة الامتداد والتحميل |
| contract-runtime | 21 | عقد التشغيل مقابل runtime doubles |
| mp-harness | 21 | تعدد العمليات وعزل الجلسات |
| loader-unified / loader-v030 | 15 / 21 | التحميل عبر jiti والـfactory |
| inheritance-matrix | 12 | وراثة الموديل/التفكير |

## المبادئ الصلبة

1. **لا Silent Fallback**: فشل المزامنة ⇒ `tasks_allowed=false` (بوابة مغلقة fail-safe).
2. **الصمت ليس نجاحًا**: كل ACK يوثّق desired + effective للبُعدين (model + thinking).
3. **دلالة stale**: رفض سياسة أقدم يعني "لا تراجع" — البوابة تبقى مفتوحة فقط إذا الحالة المطبَّقة أحدث من السياسة المرفوضة.
4. **عقد دورة الحياة**: المصنع لا يبدأ مؤقتات؛ `session_start` يبدأ (idempotent) و`session_shutdown` يوقف — فشل أول مزامنة لا يترك العامل بلا مؤقتات.
5. **قيمة إرجاع معالج الأوامر تُهمَل** — العرض إجباري عبر `ctx.ui.notify`.
6. **ممنوع أي سلسلة اختيارية على API مثبت** (`pi.registerCommand?.()` يبتلع النداء بصمت).

## الحالة

- إصدار الكود: **p0.4.2** — 451 اختبارًا PASS، `tsc --strict` نظيف.
- النشر الحي المُتحقَّق منه: **W1 · W3 · W4 = p0.3.6**، كلٌّ بـ`provider_readiness=ready` و`tasks_allowed=true` (W2 في الطريق).
- **لم يُنجَز بعد**: E2E هرمي حقيقي · أول Task Root بين Lead → W1 → W2/W3/W4 → Review/Merge.
- القيود التشغيلية: same-uid ⇒ الأمان advisory؛ atomic claim ≠ exactly-once؛ `interrupted` يحتاج تأكيدًا؛
  `/swarm-status` يعرض `poller: stopped` بمعنى «لا مهمة نشطة» لا «المؤقت متوقف» (يُصحَّح في إصدار لاحق).

## الرخصة

MIT
