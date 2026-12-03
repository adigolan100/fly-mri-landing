import { after, type NextRequest } from "next/server";
import { flyManagementEnabled, forwardLead, type IntakeLead } from "@/lib/flyManagement";
import { postToSheet } from "@/lib/leadBackend";
import { sendLeadEmail } from "@/lib/leadEmail";
import { META_SOURCE_LABEL, extractLeadRefs, fetchLead, mapLead, verifySignature, type LeadRef } from "@/lib/metaLead";

// ── לידים מטופס המטא (Instant Form) → אותו גיליון ואותו מייל כמו לידים מהאתר ──
// Meta שולחת Webhook (field=leadgen) עם מזהה הליד בלבד; את הפרטים מושכים מ-Graph API.
// אין כאן אירוע Conversions API — מטא כבר יודעת על הליד.
// לוגים: רק מזהה ליד ותוצאה. לעולם לא שם, טלפון או מייל.
//
// משתני סביבה (Vercel בלבד):
//   META_APP_SECRET        — סוד האפליקציה, לאימות החתימה.
//   META_VERIFY_TOKEN      — מחרוזת אקראית, זהה לזו שהוזנה בהגדרת ה-Webhook במטא.
//   META_PAGE_ACCESS_TOKEN — מפתח עמוד ארוך-טווח עם leads_retrieval.
//   SHEETS_WEBAPP_URL / SHEETS_SECRET — כמו ב-app/api/lead.

const env = () => ({
  appSecret: process.env.META_APP_SECRET ?? "",
  verifyToken: process.env.META_VERIFY_TOKEN ?? "",
  pageToken: process.env.META_PAGE_ACCESS_TOKEN ?? "",
  sheetUrl: process.env.SHEETS_WEBAPP_URL ?? "",
  sheetSecret: process.env.SHEETS_SECRET ?? "",
});

/** אימות ה-Webhook מול Meta (פעם אחת, בהגדרת המנוי). */
export function GET(request: NextRequest) {
  const { verifyToken } = env();
  const q = request.nextUrl.searchParams;
  const token = q.get("hub.verify_token") ?? "";
  const challenge = q.get("hub.challenge") ?? "";
  if (q.get("hub.mode") === "subscribe" && verifyToken && token === verifyToken && challenge) {
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new Response("forbidden", { status: 403 });
}

// ההעברה למערכת והמייל רצים אחרי התשובה (after); עד 11 שניות להעברה ועוד עד 8 למייל.
export const maxDuration = 60;

type Outcome = "stored" | "duplicate" | "failed";

/** הליד כפי שהוא עובר למערכת Fly Management: מקור meta_form, והמזהה הוא מזהה הליד של מטא. */
function intakeLead(fields: Record<string, string>, ref: LeadRef): IntakeLead {
  return {
    origin: "meta_form",
    externalId: ref.leadgenId,
    name: fields.name,
    phone: fields.phone,
    email: fields.email,
    consent: fields.marketing_consent === "כן",
    consentVersion: fields.consent_version,
    campaign: fields.meta_campaign,
    leadAt: fields.consent_at,
  };
}

async function handleLead(ref: LeadRef): Promise<Outcome> {
  const { appSecret, pageToken, sheetUrl, sheetSecret } = env();
  const tag = `[meta-lead ${ref.leadgenId}]`;

  const got = await fetchLead(ref.leadgenId, pageToken, appSecret);
  if (!got.ok) {
    console.error(`${tag} graph fetch failed: ${got.error}`);
    return "failed";
  }

  const fields = mapLead(got.lead, ref);
  if (!fields.phone) console.warn(`${tag} lead has no phone — stored anyway`);

  const sheet = await postToSheet(sheetUrl, sheetSecret, fields);
  const forward = flyManagementEnabled();
  if (!sheet.ok) {
    console.error(`${tag} not stored: ${sheet.error}`);
    // המערכת היא גיבוי: מעבירים אליה בכל זאת. מטא תנסה שוב, והמערכת תזהה את הליד החוזר.
    if (forward) {
      after(async () => {
        const fwd = await forwardLead(intakeLead(fields, ref));
        if (!fwd.ok) console.error(`${tag} NOT stored and NOT forwarded to Fly Management: ${fwd.error}`);
      });
    }
    return "failed";
  }
  if (sheet.body.duplicate === true) {
    console.info(`${tag} duplicate — already in sheet`);
    // ייתכן שההעברה הקודמת נכשלה. המערכת מזהה ליד חוזר לפי מזהה המטא ולא שולחת הודעה שנייה.
    if (forward) {
      after(async () => {
        const fwd = await forwardLead(intakeLead(fields, ref));
        if (!fwd.ok) console.error(`${tag} duplicate, and NOT forwarded to Fly Management: ${fwd.error}`);
      });
    }
    return "duplicate";
  }
  if (sheet.body.log === false) console.error(`${tag} stored, but consent log row NOT written`);

  const emailOptions = {
    sourceLabel: META_SOURCE_LABEL,
    sourceText: ["מטא", fields.meta_platform, fields.meta_campaign].filter(Boolean).join(" / "),
    extraRows: [
      ["גיל", fields.age],
      ["קמפיין", fields.meta_campaign],
      ["מודעה", fields.meta_ad],
      ["פלטפורמה", fields.meta_platform],
      ["מזהה ליד במטא", fields.meta_lead_id],
    ] as [string, string][],
  };

  if (forward) {
    // העברה למערכת Fly Management (היא שולחת את הוואטסאפ ללקוח), ואז המייל לצוות. כשל מסומן במייל.
    after(async () => {
      const fwd = await forwardLead(intakeLead(fields, ref));
      if (!fwd.ok) console.error(`${tag} stored, but NOT forwarded to Fly Management: ${fwd.error}`);
      const mail = await sendLeadEmail(fields, { ...emailOptions, notInSystem: !fwd.ok });
      if (!mail.ok && !("skipped" in mail && mail.skipped)) console.warn(`${tag} stored, but notification email not sent`);
    });
  } else {
    const mail = await sendLeadEmail(fields, emailOptions);
    if (!mail.ok && !("skipped" in mail && mail.skipped)) console.warn(`${tag} stored, but notification email not sent`);
  }

  console.info(`${tag} stored`);
  return "stored";
}

/** ליד חדש. 200 רק אחרי שמירה (או כפילות); כשל → 500 כדי ש-Meta תנסה שוב. */
export async function POST(request: NextRequest) {
  const { appSecret } = env();
  const raw = await request.text();

  if (!verifySignature(raw, request.headers.get("x-hub-signature-256"), appSecret)) {
    console.warn("[meta-lead] bad or missing signature — ignored");
    return new Response("unauthorized", { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    // חתום אבל לא JSON — ניסיון חוזר לא יעזור.
    console.error("[meta-lead] signed body is not JSON");
    return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }

  const refs = extractLeadRefs(body);
  if (refs.length === 0) return Response.json({ ok: true, leads: 0 });

  // ברצף — Apps Script נועל את הגיליון ממילא, וכך בדיקת הכפילות אמינה.
  const outcomes: Outcome[] = [];
  for (const ref of refs) outcomes.push(await handleLead(ref));

  if (outcomes.includes("failed")) {
    // Meta תשלח שוב את כל האירוע; לידים שכבר נשמרו יזוהו ככפילות.
    return Response.json({ ok: false, error: "storage_failed" }, { status: 500 });
  }
  return Response.json({ ok: true, leads: refs.length });
}
