import { createHmac, timingSafeEqual } from "node:crypto";
import { CONSENT_CHANNELS, CONSENT_SOURCE, CONSENT_VERSION, PRIVACY_VERSION } from "@/lib/consent";
import { utcStamp } from "@/lib/leadBackend";

// לידים מטופס המטא (Instant Form) — קוד צד-שרת בלבד, משמש את app/api/meta-lead.

/** גרסת Graph API — מקובעת, כמו ב-lib/metaCapi.ts. */
export const GRAPH_VERSION = "v23.0";

// ── שמות המפתחות בטופס המטא ──
// ⚠️ זמני: המפתחות המדויקים יאומתו מליד ניסיון (Lead Ads Testing Tool) ויעודכנו כאן.
// שדות מובנים של מטא — אלה השמות הסטנדרטיים שלהם.
export const FIELD_FULL_NAME = "full_name";
export const FIELD_FIRST_NAME = "first_name"; // גיבוי, אם הטופס מבקש שם פרטי+משפחה
export const FIELD_LAST_NAME = "last_name";
export const FIELD_PHONE = "phone_number";
export const FIELD_EMAIL = "email";
// שאלות מותאמות — המפתח נקבע ביצירת הטופס. לעדכן אחרי ליד הניסיון.
export const FIELD_AGE = "age";
export const FIELD_PREFERRED_TIME = "preferred_time";
// תיבת ההסכמה לדיוור (custom disclaimer) — checkbox_key שנקבע בטופס. לעדכן אחרי ליד הניסיון.
export const CONSENT_CHECKBOX_KEY = "marketing_consent";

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

function fieldValue(lead: GraphLead, key: string): string {
  const f = lead.field_data?.find((x) => x?.name === key);
  const v = Array.isArray(f?.values) ? f.values[0] : undefined;
  return typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
}

/** +972-50-123-4567 / 972501234567 → 0501234567. מספר שלא זוהה נשמר כמו שהוא. */
export function normalizeIsraeliPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (/^972[1-9]\d{7,8}$/.test(digits)) return "0" + digits.slice(3);
  if (/^0[1-9]\d{7,8}$/.test(digits)) return digits;
  return raw.trim();
}

/** הסכמה רק מסימון מפורש של התיבה. כל ערך אחר (חסר, "0", false) = אין הסכמה. */
export function consentChecked(lead: GraphLead): boolean {
  const r = lead.custom_disclaimer_responses?.find((x) => x?.checkbox_key === CONSENT_CHECKBOX_KEY);
  return r?.is_checked === "1" || r?.is_checked === true || r?.is_checked === 1;
}

const PLATFORMS: Record<string, string> = { fb: "פייסבוק", facebook: "פייסבוק", ig: "אינסטגרם", instagram: "אינסטגרם" };

/** ממיר ליד מ-Graph לשדות הגיליון — אותו מבנה כמו ליד מהאתר, ועוד שדות המטא. */
export function mapLead(lead: GraphLead, ref: LeadRef, now = new Date()): Record<string, string> {
  const clip = (v: string, n: number) => v.slice(0, n);
  const name =
    fieldValue(lead, FIELD_FULL_NAME) ||
    [fieldValue(lead, FIELD_FIRST_NAME), fieldValue(lead, FIELD_LAST_NAME)].filter(Boolean).join(" ");
  const consent = consentChecked(lead);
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
    consent_version: consent ? CONSENT_VERSION : "",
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
