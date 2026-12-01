import { createHmac, timingSafeEqual } from "node:crypto";
import { CONSENT_CHANNELS, CONSENT_SOURCE, PRIVACY_VERSION } from "@/lib/consent";
import { utcStamp } from "@/lib/leadBackend";

// לידים מטופס המטא (Instant Form) — קוד צד-שרת בלבד, משמש את app/api/meta-lead.

/** גרסת Graph API — מקובעת, כמו ב-lib/metaCapi.ts. */
export const GRAPH_VERSION = "v23.0";

// ── שמות המפתחות בטופס המטא ──
// אומת מליד אמיתי (Lead Ads Testing Tool, 1.12.2026): הטופס בעברית, ולכן המפתחות בעברית.
// לכל שדה — קודם המפתח העברי, ואחריו המפתחות הסטנדרטיים באנגלית (למקרה שהשפה של הטופס תשתנה).
// ההשוואה מנורמלת (ראו normalizeKey): בלי רווחים/קווים תחתונים/מרכאות, כך ש-דוא"ל = דואל = דוא״ל.
export const FIELD_FULL_NAME = ["שם_מלא", "full_name"];
export const FIELD_FIRST_NAME = ["שם_פרטי", "first_name"]; // גיבוי, אם הטופס מבקש שם פרטי+משפחה
export const FIELD_LAST_NAME = ["שם_משפחה", "last_name"];
export const FIELD_PHONE = ["מספר_טלפון", "phone_number"];
export const FIELD_EMAIL = ['דוא"ל', "email"];
export const FIELD_AGE = ["גיל", "age"];
// אין בטופס הנוכחי שאלת "זמן מועדף" — העמודה בגיליון קיימת, ותישאר ריקה.
export const FIELD_PREFERRED_TIME = ["זמן_מועדף", "preferred_time"];
// תיבת ההסכמה לדיוור: ה-checkbox_key של מטא הוא כל משפט ההסכמה (משתנה אם הנוסח משתנה),
// ולכן מזהים לפי תחילתו. אם בטופס יש תיבה אחת בלבד — היא תיבת ההסכמה.
export const CONSENT_CHECKBOX_PREFIX = "עדכנו_אותי";

/** מנרמל מפתח להשוואה: NFC, אותיות קטנות, בלי רווחים, קווים תחתונים, מקפים ומרכאות/גרשיים. */
export function normalizeKey(key: string): string {
  return key
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s_\-"'\u05F3\u05F4\u2018\u2019\u201C\u201D`]/g, "");
}

/** מקור הליד בגיליון ובמייל. */
export const META_SOURCE_LABEL = "מטופס מטא";

// ── חתימה ──

/** בודק X-Hub-Signature-256 ("sha256=<hex>") מול גוף הבקשה הגולמי. */
export function verifySignature(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!appSecret || !header || !header.startsWith("sha256=")) return false;
  const got = Buffer.from(header.slice("sha256=".length), "utf8");
  const want = Buffer.from(createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex"), "utf8");
  return got.length === want.length && timingSafeEqual(got, want);
}

// ── גוף ה-Webhook ──

export type LeadRef = { leadgenId: string; formId: string; adId: string; pageId: string };

const ID_RE = /^\d{1,30}$/;
const idOf = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");

/** מחלץ את כל אירועי ה-leadgen מגוף ה-Webhook. מזהה לא מספרי — מדולג. */
export function extractLeadRefs(body: unknown): LeadRef[] {
  const refs: LeadRef[] = [];
  const entries = (body as { entry?: unknown })?.entry;
  if (!Array.isArray(entries)) return refs;
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const ch of changes) {
      const c = ch as { field?: unknown; value?: Record<string, unknown> };
      if (c?.field !== "leadgen" || !c.value) continue;
      const leadgenId = idOf(c.value.leadgen_id);
      if (!ID_RE.test(leadgenId)) continue;
      refs.push({
        leadgenId,
        formId: idOf(c.value.form_id),
        adId: idOf(c.value.ad_id),
        pageId: idOf(c.value.page_id),
      });
    }
  }
  return refs;
}

// ── Graph API ──

export type GraphLead = {
  id?: string;
  created_time?: string;
  field_data?: { name?: string; values?: unknown[] }[];
  custom_disclaimer_responses?: { checkbox_key?: string; is_checked?: unknown }[];
  ad_id?: string;
  ad_name?: string;
  adset_name?: string;
  campaign_name?: string;
  form_id?: string;
  platform?: string;
};

const LEAD_FIELDS =
  "created_time,field_data,custom_disclaimer_responses,ad_id,ad_name,adset_name,campaign_name,form_id,platform";

export type FetchLeadResult = { ok: true; lead: GraphLead } | { ok: false; error: string };

/** מושך ליד מ-Graph API. השגיאה מכילה רק סטטוס וקוד שגיאה — בלי פרטים אישיים. */
export async function fetchLead(leadgenId: string, pageToken: string, appSecret: string): Promise<FetchLeadResult> {
  if (!pageToken) return { ok: false, error: "no_page_token" };
  const params = new URLSearchParams({ fields: LEAD_FIELDS });
  // appsecret_proof — נדרש אם באפליקציה מופעל "Require App Secret"; לא מזיק אם לא.
  if (appSecret) params.set("appsecret_proof", createHmac("sha256", appSecret).update(pageToken).digest("hex"));
  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${leadgenId}?${params}`, {
      headers: { Authorization: `Bearer ${pageToken}` },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, error: `graph ${res.status} non-json` };
    }
    if (!res.ok) {
      const err = (body as { error?: { code?: unknown; error_subcode?: unknown; type?: unknown } })?.error;
      return { ok: false, error: `graph ${res.status} code=${String(err?.code ?? "?")}/${String(err?.error_subcode ?? "-")}` };
    }
    if (!body || typeof body !== "object" || !Array.isArray((body as GraphLead).field_data)) {
      return { ok: false, error: "graph bad_shape" };
    }
    return { ok: true, lead: body as GraphLead };
  } catch (e) {
    return { ok: false, error: `graph fetch failed: ${(e as Error).name}` };
  }
}

// ── מיפוי לשדות הגיליון ──

/** הערך הראשון של השדה — לפי סדר המפתחות האפשריים; מפתח שלא נמצא או ריק → המפתח הבא. */
function fieldValue(lead: GraphLead, keys: string[]): string {
  const data = Array.isArray(lead.field_data) ? lead.field_data : [];
  for (const key of keys) {
    const want = normalizeKey(key);
    const f = data.find((x) => typeof x?.name === "string" && normalizeKey(x.name) === want);
    const v = Array.isArray(f?.values) ? f.values[0] : undefined;
    const out = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
    if (out) return out;
  }
  return "";
}

/** +972-50-123-4567 / 972501234567 → 0501234567. מספר שלא זוהה נשמר כמו שהוא. */
export function normalizeIsraeliPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (/^972[1-9]\d{7,8}$/.test(digits)) return "0" + digits.slice(3);
  if (/^0[1-9]\d{7,8}$/.test(digits)) return digits;
  return raw.trim();
}

type DisclaimerResponse = NonNullable<GraphLead["custom_disclaimer_responses"]>[number];

/** תיבת ההסכמה: זו שה-checkbox_key שלה מתחיל ב"עדכנו_אותי"; אם אין כזו ויש בטופס תיבה אחת בלבד — היא. */
function consentBox(lead: GraphLead): DisclaimerResponse | undefined {
  const all = Array.isArray(lead.custom_disclaimer_responses)
    ? lead.custom_disclaimer_responses.filter((x) => x && typeof x === "object")
    : [];
  const prefix = normalizeKey(CONSENT_CHECKBOX_PREFIX);
  return (
    all.find((x) => typeof x.checkbox_key === "string" && normalizeKey(x.checkbox_key).startsWith(prefix)) ??
    (all.length === 1 ? all[0] : undefined)
  );
}

/** הסכמה רק מסימון מפורש של התיבה (is_checked = "1" / "true" / true / 1). כל ערך אחר או חסר = אין הסכמה. */
export function consentChecked(lead: GraphLead): boolean {
  const v = consentBox(lead)?.is_checked;
  return v === true || v === 1 || (typeof v === "string" && ["1", "true"].includes(v.trim().toLowerCase()));
}

/** גרסה שנרשמת כשנוסח התיבה לא מזוהה. לעולם לא מנחשים גרסה. */
export const UNKNOWN_CONSENT_VERSION = "unknown";

/**
 * גרסת נוסח ההסכמה לפי הנוסח עצמו (ה-checkbox_key = משפט ההסכמה, עם קווים תחתונים במקום רווחים).
 * לא לפי מזהה הטופס. הנוסחים המלאים: lib/consent.ts → META_CONSENT_TEXTS.
 *  - "בהודעות טקסט" → v5 (טופס v3 במטא)
 *  - "sms" (כל רישיות) → v2
 *  - אחרת → "unknown"
 */
export function metaConsentVersion(checkboxKey: unknown): string {
  const k = typeof checkboxKey === "string" ? normalizeKey(checkboxKey) : "";
  if (k.includes(normalizeKey("בהודעות טקסט"))) return "v5";
  if (k.includes("sms")) return "v2";
  return UNKNOWN_CONSENT_VERSION;
}

const PLATFORMS: Record<string, string> = { fb: "פייסבוק", facebook: "פייסבוק", ig: "אינסטגרם", instagram: "אינסטגרם" };

/** ממיר ליד מ-Graph לשדות הגיליון — אותו מבנה כמו ליד מהאתר, ועוד שדות המטא. */
export function mapLead(lead: GraphLead, ref: LeadRef, now = new Date()): Record<string, string> {
  const clip = (v: string, n: number) => v.slice(0, n);
  const name =
    fieldValue(lead, FIELD_FULL_NAME) ||
    [fieldValue(lead, FIELD_FIRST_NAME), fieldValue(lead, FIELD_LAST_NAME)].filter(Boolean).join(" ");
  const consent = consentChecked(lead);
  const consentVersion = consent ? metaConsentVersion(consentBox(lead)?.checkbox_key) : "";
  if (consentVersion === UNKNOWN_CONSENT_VERSION) {
    // נוסח שלא מוכר — ההסכמה נשמרת, אבל הגרסה "unknown". נוסח ההסכמה אינו מידע אישי.
    const key = String(consentBox(lead)?.checkbox_key ?? "").slice(0, 80);
    console.warn(`[meta-lead ${ref.leadgenId}] unknown consent text version — recorded as "unknown" (key starts: ${key})`);
  }
  const created = lead.created_time ? new Date(lead.created_time) : now;
  const createdAt = isNaN(created.getTime()) ? now : created;
  const platformRaw = String(lead.platform ?? "").toLowerCase();
  const formId = lead.form_id || ref.formId;

  return {
    name: clip(name, 200),
    phone: clip(normalizeIsraeliPhone(fieldValue(lead, FIELD_PHONE)), 40),
    email: clip(fieldValue(lead, FIELD_EMAIL), 320),
    page: formId ? `טופס מטא ${formId}` : "טופס מטא",
    landing_page: "",
    referrer: "",
    utm_source: "",
    utm_medium: "",
    utm_campaign: "",
    utm_term: "",
    utm_content: "",
    gclid: "",
    gbraid: "",
    wbraid: "",
    fbclid: "",
    msclkid: "",
    ttclid: "",
    last_utm_source: "",
    last_utm_medium: "",
    last_utm_campaign: "",
    marketing_consent: consent ? "כן" : "לא",
    preferred_time: clip(fieldValue(lead, FIELD_PREFERRED_TIME), 200),
    privacy_version: PRIVACY_VERSION,
    consent_source: consent ? CONSENT_SOURCE.meta : "",
    // מועד ההסכמה = מועד שליחת הטופס במטא.
    consent_at_utc: consent ? utcStamp(createdAt) : "",
    consent_version: consentVersion,
    consent_channels: consent ? CONSENT_CHANNELS : "",
    lead_id: `meta-${ref.leadgenId}`,
    consent_at: createdAt.toISOString(),
    ip: "",
    user_agent: "",
    // ── שדות טופס המטא ──
    lead_source: "טופס מטא",
    meta_lead_id: ref.leadgenId,
    meta_campaign: clip(lead.campaign_name ?? "", 300),
    meta_adset: clip(lead.adset_name ?? "", 300),
    meta_ad: clip(lead.ad_name ?? "", 300),
    meta_platform: PLATFORMS[platformRaw] ?? clip(platformRaw, 50),
    age: clip(fieldValue(lead, FIELD_AGE), 50),
  };
}
