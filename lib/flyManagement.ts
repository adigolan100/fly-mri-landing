import { createHmac } from "node:crypto";

// ── העברת לידים למערכת Fly Management (manage.flymri.com) ──
// קוד צד-שרת בלבד. הגיליון והמייל לצוות נשארים כמו שהם; זו העברה נוספת.
// כל בקשה חתומה: HMAC-SHA256 (hex) של "<שניות unix>.<גוף הבקשה>" בסוד המשותף LEAD_INTAKE_SECRET,
// בכותרות x-fly-timestamp ו-x-fly-signature. המערכת דוחה בקשה לא חתומה או בת יותר מ-5 דקות.
// כל ניסיון מוגבל ל-5 שניות, ויש ניסיון חוזר אחד. המערכת מזהה ליד כפול לפי (מקור, מזהה), כך
// שניסיון חוזר לא פותח תיק שני ולא שולח הודעה שנייה.
// לוגים ושגיאות: רק סטטוס. לעולם לא שם, טלפון או מייל.
//
// משתני סביבה (Vercel בלבד). ההעברה פעילה רק כששניהם מוגדרים:
//   FLY_MANAGEMENT_URL  כתובת המערכת, למשל https://manage.flymri.com
//   LEAD_INTAKE_SECRET  הסוד המשותף (זהה לזה שבמערכת)

export type Origin = "website" | "landing" | "meta_form";

export type IntakeLead = {
  origin: Origin;
  /** מזהה הליד אצלנו (lead_id בגיליון), או מזהה הליד של מטא בטופס המטא. */
  externalId: string;
  name: string;
  phone: string;
  email: string;
  consent: boolean;
  consentVersion: string;
  campaign: string;
  /** מועד הליד, ISO. */
  leadAt: string;
};

export type ConsentForward = { origin: Origin; externalId: string; consentVersion: string };

export type ForwardResult =
  | { ok: true; caseNumber?: unknown; outcome?: unknown }
  | { ok: false; skipped?: true; status?: number; error: string };

type Env = Record<string, string | undefined>;
type Deps = {
  fetchImpl?: typeof fetch;
  env?: Env;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
};

const TIMEOUT_MS = 5000;
const RETRY_DELAY_MS = 1000;
// ארוך מהזמן המרבי של העברת ליד (5 + 1 + 5 שניות), כי לחיצה בחלון המגזין יכולה להקדים אותה.
const NOT_FOUND_RETRY_DELAY_MS = 12_000;

export function flyManagementEnabled(env: Env = process.env): boolean {
  return Boolean(env.FLY_MANAGEMENT_URL?.trim() && env.LEAD_INTAKE_SECRET);
}

export function forwardLead(lead: IntakeLead, deps: Deps = {}): Promise<ForwardResult> {
  return post("/api/leads/intake", lead, false, deps);
}

/** הסכמה מחלון המגזין. 404 = המערכת עוד לא מכירה את הליד (אולי עוד בדרך), ולכן מנסים שוב. */
export function forwardConsent(c: ConsentForward, deps: Deps = {}): Promise<ForwardResult> {
  return post("/api/leads/consent", c, true, deps);
}

async function post(path: string, payload: object, retryNotFound: boolean, deps: Deps): Promise<ForwardResult> {
  const env = deps.env ?? process.env;
  if (!flyManagementEnabled(env)) return { ok: false, skipped: true, error: "not_configured" };
  const base = env.FLY_MANAGEMENT_URL!.trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^/\s]+$/.test(base)) return { ok: false, error: "bad_url" };
  const secret = env.LEAD_INTAKE_SECRET!;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const body = JSON.stringify(payload);

  let last: ForwardResult = { ok: false, error: "network" };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ts = Math.floor(now() / 1000);
    try {
      const res = await fetchImpl(base + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-fly-timestamp": String(ts),
          "x-fly-signature": createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex"),
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS),
      });
      if (res.ok) {
        const j = (await res.json().catch(() => ({}))) as { caseNumber?: unknown; outcome?: unknown };
        return { ok: true, caseNumber: j.caseNumber, outcome: j.outcome };
      }
      last = { ok: false, status: res.status, error: `http_${res.status}` };
      const retry = res.status >= 500 || res.status === 429 || (retryNotFound && res.status === 404);
      if (!retry) return last;
      if (attempt === 1) await sleep(res.status === 404 ? NOT_FOUND_RETRY_DELAY_MS : RETRY_DELAY_MS);
    } catch (e) {
      const name = (e as Error)?.name;
      last = { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
      if (attempt === 1) await sleep(RETRY_DELAY_MS);
    }
  }
  return last;
}
