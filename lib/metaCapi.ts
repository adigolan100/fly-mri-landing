// Meta Conversions API — שליחת אירוע Lead מהשרת, במקביל לפיקסל בדפדפן.
// משלים את הפיקסל כשהוא נחסם (חוסמי פרסומות, Safari/ITP, כשל טעינה).
//
// פרטיות — תואם למדיניות העוגיות (סעיף 4.3):
//   • נשלח רק אם הגולש אישר עוגיות שיווק/מדידה בבאנר.
//   • לא נשלח שום פרט מהטופס (שם / טלפון / אימייל / מועד) — גם לא מוצפן.
//   • רק מזהים טכניים: IP, User-Agent, עוגיות _fbp/_fbc של מטא, וכתובת הדף ללא פרמטרים.
//   • שם התוכן ניטרלי — אין רמז למצב בריאותי.
// כפילות: אותו event_id נשלח מהפיקסל ומהשרת, ומטא סופרת את הליד פעם אחת.

const PIXEL_ID = process.env.NEXT_PUBLIC_META_PIXEL_ID ?? "";
const ACCESS_TOKEN = process.env.META_CAPI_ACCESS_TOKEN ?? "";
// אופציונלי: קוד מ-Events Manager → Test Events, לבדיקה בלבד. להסיר אחרי הבדיקה.
const TEST_EVENT_CODE = process.env.META_TEST_EVENT_CODE ?? "";
const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? "v23.0";

export const metaCapiEnabled = Boolean(PIXEL_ID && ACCESS_TOKEN);

const EVENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export function validEventId(v: unknown): string {
  return typeof v === "string" && EVENT_ID_RE.test(v) ? v : "";
}

function readCookie(header: string | null, name: string): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("=")).slice(0, 300);
  }
  return "";
}

/** כתובת הדף ללא query/hash — שלא יזלגו UTM או מזהים אחרים. */
function cleanUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

type LeadEvent = {
  eventId: string;
  ip: string;
  userAgent: string;
  cookieHeader: string | null;
  pageUrl: string;
  fbclid: string;
};

export async function sendMetaLead(e: LeadEvent): Promise<{ ok: boolean; error?: string }> {
  if (!metaCapiEnabled) return { ok: false, error: "not_configured" };

  const eventTime = Math.floor(Date.now() / 1000);
  const fbp = readCookie(e.cookieHeader, "_fbp");
  // _fbc נוצר ע"י הפיקסל כשיש fbclid. אם חסר (פיקסל נחסם) — בונים לפי הפורמט של מטא.
  const fbc =
    readCookie(e.cookieHeader, "_fbc") || (e.fbclid ? `fb.1.${eventTime * 1000}.${e.fbclid}` : "");

  const userData: Record<string, string> = {};
  if (e.ip && e.ip !== "unknown") userData.client_ip_address = e.ip;
  if (e.userAgent) userData.client_user_agent = e.userAgent;
  if (fbp) userData.fbp = fbp;
  if (fbc) userData.fbc = fbc;

  const body: Record<string, unknown> = {
    data: [
      {
        event_name: "Lead",
        event_time: eventTime,
        event_id: e.eventId,
        action_source: "website",
        event_source_url: cleanUrl(e.pageUrl) || undefined,
        user_data: userData,
        custom_data: { content_name: "consult_form" },
      },
    ],
    access_token: ACCESS_TOKEN,
  };
  if (TEST_EVENT_CODE) body.test_event_code = TEST_EVENT_CODE;

  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PIXEL_ID}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, error: `meta ${res.status}: ${(await res.text()).slice(0, 300)}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `meta fetch failed: ${(err as Error).message}` };
  }
}
