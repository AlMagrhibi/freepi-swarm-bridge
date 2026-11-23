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
tests/       247 اختبار Offline (strict runtime doubles — أي وصول لـAPI غير موجود يرمي)
schemas/     مخططات model-policy وmodel-sync
docs/        التوثيق (المعمارية، البروتوكول، التشغيل)
```

## الاختبارات

```bash
for t in tests/*.mjs; do node "$t"; done
```

مجموعات: loader-unified (15) · sync-unified (37) · contract-runtime (20) · inheritance-matrix (12) ·
loader-v030 (21) · test-v030 (41) · config-poller-security (33) · offline (47) · mp-harness (21).

## المبادئ الصلبة

1. **لا Silent Fallback**: فشل المزامنة ⇒ `tasks_allowed=false` (بوابة مغلقة fail-safe).
2. **الصمت ليس نجاحًا**: كل ACK يوثّق desired + effective للبُعدين (model + thinking).
3. **دلالة stale**: رفض سياسة أقدم يعني "لا تراجع" — البوابة تبقى مفتوحة فقط إذا الحالة المطبَّقة أحدث من السياسة المرفوضة.
4. **عقد دورة الحياة**: المصنع لا يبدأ مؤقتات؛ `session_start` يبدأ (idempotent) و`session_shutdown` يوقف — فشل أول مزامنة لا يترك العامل بلا مؤقتات.
5. **قيمة إرجاع معالج الأوامر تُهمَل** — العرض إجباري عبر `ctx.ui.notify`.
6. **ممنوع أي سلسلة اختيارية على API مثبت** (`pi.registerCommand?.()` يبتلع النداء بصمت).

## الحالة

- إصدار الكود: **p0.3.2** (235 اختبار أساس + 12 مصفوفة ميراث = 247).
- النشر: staged على W1 (بانتظار بوابة `/reload` بشرية) ثم W4→W3→W2 ببوابات منفصلة.
- القيود التشغيلية: same-uid ⇒ الأمان advisory؛ atomic claim ≠ exactly-once؛ `interrupted` يحتاج تأكيدًا.

## الرخصة

MIT
