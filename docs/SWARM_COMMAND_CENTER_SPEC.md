# SWARM COMMAND CENTER — مواصفة (لا تنفيذ الآن — بعد Team 2)

**الحالة:** مواصفة معتمدة من P0-12 §9 · **التنفيذ:** مؤجل بعد إطلاق Team 2 (THUNDER)

## الهدف
لوحة تحكم حية لفرق FreePi Swarm: رؤية كاملة للحالة، المهام، سياسات الموديل، والأحداث — بلا تدخل في الجلسات.

## المكونات

### 1. Backend (Go — swarmd المخطط له في P1)
- يقرأ `ctl/` dirs (read-only): `model-sync.json`، `bridge-loaded.json`، `state/*.json`، `result/*.json`، `team.json`، `role.json`.
- inotify/FSEvents watchers + snapshot كل 500ms.
- WebSocket push للواجهة + REST snapshot واحد.
- ممنوع: كتابة أي ملف ctl، قراءة credentials، تنفيذ أوامر في الجلسات.

### 2. الواجهة (خريطة الشاشات)
| الشاشة | المحتوى |
|---|---|
| **Fleet** | شجرة الفرق: ⭐POLARIS (T01) → LEADER → W01..W03 — حالة كل عامل (idle/busy/synced/error) مع model+thinking الفعلي |
| **Tasks** | جدول المهام: claim/owner/state/elapsed/result — فلترة حسب الفريق والعامل |
| **Policy** | timeline لسياسات الموديل (v1..vN): من نشر، ما تغير، ACK لكل عامل، تناقضات |
| **Events** | سجل أحداث موحد: reload، sync، claims، failures — مع ربط session_id |
| **Health** | ACKs متأخرة، pollers مكررة، drift، جلسات بلا امتداد |

### 3. عقود البيانات (من الملفات الموجودة فعلاً)
- `WorkerSnapshot { worker_id, session_id, role, team_id, display_name, bridge_version, ok, model, thinking, tasks_allowed, ack_age_ms, state }`
- `TaskSnapshot { task_id, worker_id, state: pending|claimed|done|failed|interrupted|consumed, claimed_at, result? }`
- `PolicyEvent { policy_version, model_key, thinking_level, published_at, acks: [{worker_id, status, effective_*}] }`
- المصدر الوحيد للحقيقة: ملفات ctl — لا state في الذاكرة عبر restarts.

### 4. حدود صريحة
- عرض فقط (read-only) في v1 — لا أزرار تحكم.
- التحقق الحي: كل snapshot يحمل mtime الملفات المصدرية؛ stale > 5s يظهر تحذير.
- دعم عدة فرق من اليوم الأول (T01 POLARIS، T02 THUNDER لاحقًا).
