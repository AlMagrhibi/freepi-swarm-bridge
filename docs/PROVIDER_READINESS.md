# Provider Readiness — مطابقة حارس FreePi حرفيًا (p0.3.6)

## المشكلة

بعد `setModel` برمجي، لا يعيد FreePi تهيئة provider client. تصبح `model.baseUrl` غير معرّفة،
فيرفض الحارس كل إرسال:

```
Refused: free-pi's model is configured to send requests to undefined,
not https://api.freepi.ai/v1. Nothing was sent.
```

قبل p0.3.4 كان الامتداد يُعلن `synced` ويفتح بوابة المهام بينما الإرسال الفعلي مستحيل.

## شرط FreePi الحقيقي (من الكود المثبَّت)

```js
var trimSlash = (u) => (u ?? "").replace(/\/+$/, "");
// ...
if (ours && trimSlash(prepared.model.baseUrl) !== freePiBase)
  throw new Error(`Refused: ...`);
```

`freePiBase` = `trimSlash(FREEPI_BASE_URL || "https://api.freepi.ai")` مع إضافة `/v1` عند الحاجة.
⇒ **تساوي سلسلة كامل حرفي 100%**. لا URL parsing، لا lowercase، لا origin match.

## تطبيقنا

```ts
const trimSlash = (u?: string | null): string => (u ?? "").replace(/\/+$/, "");

export function freePiExpectedBaseUrl(env = process.env): string {
  const raw = trimSlash(env.FREEPI_BASE_URL || "https://api.freepi.ai");
  return raw.endsWith("/v1") ? raw : `${raw}/v1`;
}

// ready ⟺ trimSlash(model.baseUrl) === trimSlash(expectedBaseUrl)
```

تُطبَّق على **كل** مسار بناء ACK — التطبيق التلقائي والمسار اليدوي على السواء.

## نتائج مصفوفة الرفض

| `baseUrl` | حكم المسبار | حكم الحارس |
|---|---|---|
| `https://api.freepi.ai/v1` | ready | يقبل |
| `https://api.freepi.ai/v1/` | ready | يقبل (trimSlash) |
| `https://api.freepi.ai/v2` | **not_ready** | يرفض |
| `https://api.freepi.ai/v1/extra` | **not_ready** | يرفض |
| `https://API.FREEPI.AI/v1` | **not_ready** | يرفض |
| `undefined` | **not_ready** | يرفض |
| `http://...` · `:8443` | **not_ready** | يرفض |

## ثقب `prepareRequest` — ولماذا لا يُصيبنا

`pi-coding-agent/dist/core/model-runtime.js`:

```js
const requestModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;
```

الحارس يفحص `auth.baseUrl ?? model.baseUrl`، بينما الامتداد يرى `model.baseUrl` فقط.
لمزوّد `free-pi` لا تحمل `createSessionAuth` أي `baseUrl` (JWT/guest فقط)، و`baseUrl` يُحقن في
**provider config** ⇒ `resolution.auth.baseUrl === undefined` ⇒ المرجعان متطابقان.
يُوثَّق هذا كـ**مخاطرة نظرية (S6)** غير قابلة للوصول في التهيئة الحالية.

## ما لا تعنيه `ready`

`ready` **ليست شهادة إرسال**: لا تفحص الشبكة، ولا صلاحية JWT، ولا الحصص ولا الرصيد.
الحكم النهائي دائمًا هو استجابة نموذج حقيقية (Smoke).
