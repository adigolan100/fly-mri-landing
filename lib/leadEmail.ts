import { consentRows, esc } from "@/lib/leadBackend";

// ── מייל התראה על כל ליד — Resend (דומיין שולח מאומת: updates.flymri.com) ──
// משותף לטופס האתר (app/api/lead) ולטופס המטא (app/api/meta-lead).
// קוד צד-שרת בלבד. כשל במייל לא מכשיל את הליד.

const RESEND_API_KEY = process.env.RESEND_API_KEY ?? "";
const LEAD_NOTIFY_TO = (process.env.LEAD_NOTIFY_TO ?? "info@flymri.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const LEAD_NOTIFY_FROM = process.env.LEAD_NOTIFY_FROM ?? "FLY MRI לידים <leads@updates.flymri.com>";
const LEADS_SHEET_URL = process.env.LEADS_SHEET_URL ?? "";

export type LeadEmailOptions = {
  /** מקור הליד בכותרת המייל, למשל "מדף הנחיתה" או "מטופס מטא". */
  sourceLabel: string;
  /** הליד לא נשמר בגיליון: המייל מסומן באזהרה. */
  notStored?: boolean;
  /** ההעברה למערכת Fly Management לא אושרה (ייתכן שבכל זאת נקלטה): המייל מבקש לבדוק במערכת. */
  notInSystem?: boolean;
  /** טקסט לשורת "מקור" במקום ה-UTM (ערך גולמי, יעבור escape). */
  sourceText?: string;
  /** שורות נוספות בסוף הטבלה (ערכים גולמיים, יעברו escape). */
  extraRows?: [string, string][];
};

/** בונה את גוף המייל. מופרד מהשליחה כדי שאפשר יהיה לבדוק אותו. */
export function leadEmailHtml(f: Record<string, string>, o: LeadEmailOptions): string {
  const intlPhone = f.phone.replace(/\D/g, "").replace(/^0/, "972");
  const source =
    o.sourceText ||
    [f.utm_source, f.utm_medium, f.utm_campaign].filter(Boolean).join(" / ") ||
    "כניסה ישירה / לא ידוע";
  const rows: [string, string][] = [
    ["שם", esc(f.name)],
    [
      "טלפון",
      `<a href="tel:${esc(f.phone)}">${esc(f.phone)}</a>` +
        (intlPhone ? ` &nbsp;·&nbsp; <a href="https://wa.me/${intlPhone}">וואטסאפ</a>` : ""),
    ],
    ["מועד נוח לשיחה", esc(f.preferred_time || "—")],
    ["אימייל", f.email ? `<a href="mailto:${esc(f.email)}">${esc(f.email)}</a>` : "—"],
    ["מקור", esc(source)],
    ...consentRows(f),
    ["עמוד", esc(f.page || "—")],
    ...(o.extraRows ?? []).map(([k, v]): [string, string] => [esc(k), esc(v || "—")]),
  ];
  return (
    `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px">` +
    `<h2 style="margin:0 0 12px">ליד חדש ${o.sourceLabel}</h2>` +
    (o.notStored
      ? `<p style="margin:0 0 12px;color:#B3261E;font-weight:bold">⚠️ הליד לא נשמר בגיליון (תקלה בגוגל). יש להעתיק אותו ידנית.</p>`
      : "") +
    (o.notInSystem
      ? `<p style="margin:0 0 12px;color:#B3261E;font-weight:bold">⚠️ לא ברור שהליד נכנס למערכת Fly Management. קודם לחפש אותו במערכת לפי הטלפון. רק אם הוא לא שם: להזין אותו ידנית ולשלוח לו וואטסאפ.</p>`
      : "") +
    `<table style="border-collapse:collapse">` +
    rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:6px 12px;color:#666;white-space:nowrap">${k}</td>` +
          `<td style="padding:6px 12px;font-weight:600">${v}</td></tr>`,
      )
      .join("") +
    `</table>` +
    (LEADS_SHEET_URL ? `<p style="margin-top:16px"><a href="${esc(LEADS_SHEET_URL)}">פתיחת גיליון הלידים</a></p>` : "") +
    `</div>`
  );
}

export function leadEmailSubject(f: Record<string, string>, o: LeadEmailOptions): string {
  return (
    (o.notStored ? "⚠️ לא נשמר בגיליון — " : "") +
    (o.notInSystem ? "⚠️ לבדוק במערכת: " : "") +
    `ליד חדש ${o.sourceLabel}: ${f.name}${f.phone ? ` · ${f.phone}` : ""}`
  );
}

export async function sendLeadEmail(f: Record<string, string>, o: LeadEmailOptions) {
  if (!RESEND_API_KEY) return { ok: false, skipped: true };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: LEAD_NOTIFY_FROM,
        to: LEAD_NOTIFY_TO,
        reply_to: f.email || undefined,
        subject: leadEmailSubject(f, o),
        html: leadEmailHtml(f, o),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, error: `resend ${res.status}: ${(await res.text()).slice(0, 300)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `resend fetch failed: ${(e as Error).message}` };
  }
}
