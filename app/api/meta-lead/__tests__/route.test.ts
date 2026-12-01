import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const SECRET = "test-app-secret";
const VERIFY = "test-verify-token";

process.env.META_APP_SECRET = SECRET;
process.env.META_VERIFY_TOKEN = VERIFY;
process.env.META_PAGE_ACCESS_TOKEN = "test-page-token";
process.env.SHEETS_WEBAPP_URL = "https://sheet.example/exec";
process.env.SHEETS_SECRET = "sheet-secret";
process.env.RESEND_API_KEY = "resend-key";

const { GET, POST } = await import("../route");
const { mapLead, verifySignature, extractLeadRefs, normalizeIsraeliPhone, normalizeKey, metaConsentVersion } = await import("@/lib/metaLead");

const sign = (body: string, secret = SECRET) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

function webhook(leadgenIds: string[] = ["111222333444"]) {
  return JSON.stringify({
    object: "page",
    entry: [
      {
        id: "999",
        time: 1,
        changes: leadgenIds.map((id) => ({
          field: "leadgen",
          value: { leadgen_id: id, form_id: "555", ad_id: "777", page_id: "999", created_time: 1 },
        })),
      },
    ],
  });
}

function post(body: string, signature: string | null = sign(body)) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  return new NextRequest("https://x.test/api/meta-lead", { method: "POST", body, headers });
}

const graphLead = (over: Record<string, unknown> = {}) => ({
  id: "111222333444",
  created_time: "2026-11-30T10:15:00+0000",
  field_data: [
    { name: "full_name", values: ["ישראלה ישראלי"] },
    { name: "phone_number", values: ["+972501234567"] },
    { name: "email", values: ["a@b.co"] },
    { name: "age", values: ["45"] },
    { name: "preferred_time", values: ["בוקר"] },
  ],
  custom_disclaimer_responses: [{ checkbox_key: "עדכנו_אותי_..._נשלח_בדוא\"ל,_ב-SMS_ובוואטסאפ,_...", is_checked: "1" }],
  ad_id: "777",
  ad_name: "מודעה א",
  adset_name: "קבוצה א",
  campaign_name: "קמפיין א",
  form_id: "555",
  platform: "ig",
  ...over,
});

type Call = { url: string; init?: RequestInit };
let calls: Call[];
let graphResponse: () => Response;
let sheetResponse: () => Response;
let logs: string[];

beforeEach(() => {
  calls = [];
  logs = [];
  graphResponse = () => Response.json(graphLead());
  sheetResponse = () => Response.json({ ok: true, v: 4 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("https://graph.facebook.com/")) return graphResponse();
      if (String(url).startsWith("https://sheet.example/")) return sheetResponse();
      if (String(url).startsWith("https://api.resend.com/")) return Response.json({ id: "x" });
      throw new Error("unexpected fetch " + url);
    }),
  );
  for (const m of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

const sheetCalls = () => calls.filter((c) => c.url.startsWith("https://sheet.example/"));
const sheetFields = (i = 0) => Object.fromEntries(new URLSearchParams(String(sheetCalls()[i].init!.body)));
const mailCalls = () => calls.filter((c) => c.url.startsWith("https://api.resend.com/"));
const graphCalls = () => calls.filter((c) => c.url.startsWith("https://graph.facebook.com/"));
const noPiiInLogs = () => {
  const all = logs.join("\n");
  for (const pii of ["ישראלה", "0501234567", "+972501234567", "a@b.co"]) expect(all).not.toContain(pii);
};

describe("GET — webhook verification", () => {
  const get = (q: string) => GET(new NextRequest(`https://x.test/api/meta-lead?${q}`));
  it("echoes hub.challenge for the right token", async () => {
    const res = get(`hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("12345");
  });
  it("403 for a wrong token, wrong mode or missing params", () => {
    expect(get(`hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`).status).toBe(403);
    expect(get(`hub.mode=unsubscribe&hub.verify_token=${VERIFY}&hub.challenge=1`).status).toBe(403);
    expect(get(``).status).toBe(403);
  });
});

describe("signature", () => {
  it("valid / wrong / missing / malformed", () => {
    const b = webhook();
    expect(verifySignature(b, sign(b), SECRET)).toBe(true);
    expect(verifySignature(b, sign(b, "other"), SECRET)).toBe(false);
    expect(verifySignature(b, null, SECRET)).toBe(false);
    expect(verifySignature(b, "sha1=abc", SECRET)).toBe(false);
    expect(verifySignature(b, "sha256=zz", SECRET)).toBe(false);
    expect(verifySignature(b, sign(b), "")).toBe(false);
    expect(verifySignature(b + " ", sign(b), SECRET)).toBe(false);
  });
  it("POST with a wrong signature → 401, nothing fetched or stored", async () => {
    const res = await POST(post(webhook(), sign(webhook(), "other")));
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
  it("POST with no signature → 401", async () => {
    expect((await POST(post(webhook(), null))).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe("POST — happy path", () => {
  it("fetches the lead, stores it, emails, returns 200", async () => {
    const res = await POST(post(webhook()));
    expect(res.status).toBe(200);
    expect(graphCalls()).toHaveLength(1);
    expect(graphCalls()[0].url).toContain("/v23.0/111222333444?");
    expect(graphCalls()[0].url).toContain("custom_disclaimer_responses");
    expect(graphCalls()[0].url).not.toContain("test-page-token"); // הטוקן בכותרת, לא ב-URL
    expect(sheetCalls()).toHaveLength(1);
    expect(mailCalls()).toHaveLength(1);
    const f = sheetFields();
    expect(f.token).toBe("sheet-secret");
    expect(f.meta_lead_id).toBe("111222333444");
    expect(f.lead_source).toBe("טופס מטא");
    noPiiInLogs();
  });
  it("never sends a Conversions API event", async () => {
    await POST(post(webhook()));
    expect(calls.some((c) => c.url.includes("/events"))).toBe(false);
  });
  it("email subject says it came from the Meta form", async () => {
    await POST(post(webhook()));
    const mail = JSON.parse(String(mailCalls()[0].init!.body));
    expect(mail.subject).toBe("ליד חדש מטופס מטא: ישראלה ישראלי · 0501234567");
    expect(mail.html).toContain("קמפיין א");
  });
});

describe("mapLead", () => {
  const ref = { leadgenId: "111222333444", formId: "555", adId: "777", pageId: "999" };
  it("maps fields into the website lead shape plus Meta fields", () => {
    const f = mapLead(graphLead() as never, ref);
    expect(f).toMatchObject({
      name: "ישראלה ישראלי",
      phone: "0501234567",
      email: "a@b.co",
      age: "45",
      preferred_time: "בוקר",
      meta_lead_id: "111222333444",
      meta_campaign: "קמפיין א",
      meta_ad: "מודעה א",
      meta_adset: "קבוצה א",
      meta_platform: "אינסטגרם",
      lead_source: "טופס מטא",
      page: "טופס מטא 555",
      privacy_version: "v2",
      lead_id: "meta-111222333444",
    });
    // אותו מבנה שדות כמו ליד מהאתר
    for (const k of ["utm_source", "gclid", "fbclid", "ip", "user_agent", "consent_at", "landing_page"]) {
      expect(k in f).toBe(true);
    }
  });
  it("consent checked → logs v2 with the Meta source, channels and the form's time", () => {
    const f = mapLead(graphLead() as never, ref);
    expect(f.marketing_consent).toBe("כן");
    expect(f.consent_source).toBe("טופס מטא");
    expect(f.consent_version).toBe("v2");
    expect(f.consent_channels).toBe("email, sms, whatsapp");
    expect(f.consent_at_utc).toBe("2026-11-30 10:15:00 UTC");
  });
  it.each([
    ["not checked", [{ checkbox_key: "marketing_consent", is_checked: "0" }]],
    ["missing", undefined],
    ["two other checkboxes, none is the consent one", [
      { checkbox_key: "something_else", is_checked: "1" },
      { checkbox_key: "another", is_checked: "1" },
    ]],
    ["truthy but not explicit", [{ checkbox_key: "marketing_consent", is_checked: "yes" }]],
  ])("consent %s → no consent recorded", (_, resp) => {
    const f = mapLead(graphLead({ custom_disclaimer_responses: resp }) as never, ref);
    expect(f.marketing_consent).toBe("לא");
    expect(f.consent_source).toBe("");
    expect(f.consent_version).toBe("");
    expect(f.consent_at_utc).toBe("");
    expect(f.consent_channels).toBe("");
  });
  it("facebook platform, first+last name fallback", () => {
    const f = mapLead(
      graphLead({
        platform: "fb",
        field_data: [
          { name: "first_name", values: ["דנה"] },
          { name: "last_name", values: ["כהן"] },
        ],
      }) as never,
      ref,
    );
    expect(f.meta_platform).toBe("פייסבוק");
    expect(f.name).toBe("דנה כהן");
    expect(f.phone).toBe("");
  });
  it("phone normalization", () => {
    expect(normalizeIsraeliPhone("+972 50-123-4567")).toBe("0501234567");
    expect(normalizeIsraeliPhone("972-9-774-7905")).toBe("097747905");
    expect(normalizeIsraeliPhone("050-1234567")).toBe("0501234567");
    expect(normalizeIsraeliPhone("+44 20 7946 0958")).toBe("+44 20 7946 0958");
  });
  it("odd values in field_data don't crash", () => {
    const f = mapLead(
      graphLead({ field_data: [{ name: "full_name" }, { name: "email", values: [{}] }, null], created_time: "nonsense" }) as never,
      ref,
    );
    expect(f.name).toBe("");
    expect(f.email).toBe("");
    expect(f.consent_at).toMatch(/^\d{4}-/);
  });
});

// המבנה האמיתי מליד ניסיון (Lead Ads Testing Tool, ליד 1871857877338178, טופס v2 בעברית) — ערכים מדומים.
const CONSENT_KEY =
  "עדכנו_אותי_בחידושים_בתחום_הלונג'יביטי,_הארכת_החיים_והרפואה_המונעת,_רק_כשיש_משהו_שבאמת_שווה_לדעת._נשלח_בדוא\"ל,_ב-SMS_ובוואטסאפ,_יחד_עם_עדכונים_ומבצעים_שלנו._אפשר_כמובן_להסיר_בכל_עת.";
const realLead = (consent?: unknown) => ({
  id: "1871857877338178",
  created_time: "2026-12-01T09:30:00+0000",
  field_data: [
    { name: "שם_מלא", values: ["דנה בדיקה"] },
    { name: "מספר_טלפון", values: ["+972521112233"] },
    { name: 'דוא"ל', values: ["dana@example.com"] },
    { name: "גיל", values: ["40–65"] },
  ],
  ...(consent === undefined ? {} : { custom_disclaimer_responses: consent }),
  form_id: "1693496295484806",
  is_organic: true,
  // אין platform / ad / campaign בלידים מכלי הבדיקה
});

describe("mapLead — real Hebrew form shape", () => {
  const ref = { leadgenId: "1871857877338178", formId: "1693496295484806", adId: "", pageId: "1258901810646043" };
  it("maps Hebrew keys; consent from custom_disclaimer_responses (is_checked \"1\")", () => {
    const f = mapLead(realLead([{ checkbox_key: CONSENT_KEY, is_checked: "1" }]) as never, ref);
    expect(f).toMatchObject({
      name: "דנה בדיקה",
      phone: "0521112233",
      email: "dana@example.com",
      age: "40–65",
      marketing_consent: "כן",
      consent_source: "טופס מטא",
      consent_version: "v2",
      consent_channels: "email, sms, whatsapp",
      consent_at_utc: "2026-12-01 09:30:00 UTC",
      meta_lead_id: "1871857877338178",
      page: "טופס מטא 1693496295484806",
      meta_platform: "",
      meta_campaign: "",
      meta_ad: "",
      meta_adset: "",
      preferred_time: "",
    });
  });
  it.each([
    ["unchecked", [{ checkbox_key: CONSENT_KEY, is_checked: "0" }]],
    ["empty is_checked", [{ checkbox_key: CONSENT_KEY, is_checked: "" }]],
    ["no is_checked", [{ checkbox_key: CONSENT_KEY }]],
    ["empty list", []],
    ["missing", undefined],
  ])("consent %s → stores \"לא\" and no consent log fields", (_, consent) => {
    const f = mapLead(realLead(consent) as never, ref);
    expect(f.marketing_consent).toBe("לא");
    expect(f.consent_source).toBe("");
    expect(f.consent_version).toBe("");
    expect(f.consent_at_utc).toBe("");
    expect(f.consent_channels).toBe("");
    expect(f.name).toBe("דנה בדיקה"); // שאר השדות לא נפגעים
  });
  it('is_checked "true" / true count as consent', () => {
    for (const v of ["true", true]) {
      expect(mapLead(realLead([{ checkbox_key: CONSENT_KEY, is_checked: v }]) as never, ref).marketing_consent).toBe("כן");
    }
  });
  it("finds the consent box by its prefix even next to another checkbox, and if the wording changes", () => {
    const f = mapLead(
      realLead([
        { checkbox_key: "תנאי_שימוש", is_checked: "0" },
        { checkbox_key: "עדכנו_אותי_בנוסח_חדש_לגמרי", is_checked: "1" },
      ]) as never,
      ref,
    );
    expect(f.marketing_consent).toBe("כן");
  });
  it("English standard keys still work as a fallback (form locale changed)", () => {
    const f = mapLead(
      realLead() as never,
      ref,
    );
    expect(f.name).toBe("דנה בדיקה");
    const en = mapLead(
      { ...realLead(), field_data: [
        { name: "full_name", values: ["Dana Test"] },
        { name: "phone_number", values: ["+972521112233"] },
        { name: "email", values: ["dana@example.com"] },
      ] } as never,
      ref,
    );
    expect(en).toMatchObject({ name: "Dana Test", phone: "0521112233", email: "dana@example.com", age: "" });
  });
  it("key match ignores spaces vs underscores and the quote style in דוא\"ל", () => {
    const f = mapLead(
      { ...realLead(), field_data: [
        { name: " שם מלא ", values: ["דנה"] },
        { name: "מספר טלפון", values: ["0521112233"] },
        { name: "דוא״ל", values: ["d@x.co"] }, // גרשיים עבריים
      ] } as never,
      ref,
    );
    expect(f).toMatchObject({ name: "דנה", phone: "0521112233", email: "d@x.co" });
    expect(normalizeKey('דוא"ל')).toBe(normalizeKey("דואל"));
    expect(normalizeKey("שם_מלא")).toBe(normalizeKey("שם מלא"));
  });
  it("test-tool dummy values are stored as-is (not lost)", () => {
    const f = mapLead(
      { ...realLead(), field_data: [
        { name: "מספר_טלפון", values: ["<test lead: dummy data for מספר_טלפון>"] },
        { name: "גיל", values: ["<test lead: dummy data for גיל>"] },
      ] } as never,
      ref,
    );
    expect(f.phone).toBe("<test lead: dummy data for מספר_טלפון>");
    expect(f.age).toBe("<test lead: dummy data for גיל>");
  });
  it("POST end-to-end with the real shape → stored with name/phone/consent", async () => {
    graphResponse = () => Response.json(realLead([{ checkbox_key: CONSENT_KEY, is_checked: "1" }]));
    const res = await POST(post(webhook(["1871857877338178"])));
    expect(res.status).toBe(200);
    expect(sheetFields()).toMatchObject({ name: "דנה בדיקה", phone: "0521112233", marketing_consent: "כן", age: "40–65" });
    expect(logs.join("\n")).not.toContain("no phone");
    expect(logs.join("\n")).not.toContain("dana@example.com");
  });
});

// טופס v3 במטא: "בהודעות טקסט" במקום "ב-SMS".
const CONSENT_KEY_V5 = CONSENT_KEY.replace("ב-SMS", "בהודעות_טקסט");

describe("consent version per lead (from the checkbox text, not the form)", () => {
  const ref = { leadgenId: "1871857877338178", formId: "1693496295484806", adId: "", pageId: "1258901810646043" };
  const version = (key: string, checked: unknown = "1") =>
    mapLead(realLead([{ checkbox_key: key, is_checked: checked }]) as never, ref).consent_version;
  it("v2-shaped key (ב-SMS) → v2", () => {
    expect(CONSENT_KEY).toContain("SMS");
    expect(version(CONSENT_KEY)).toBe("v2");
    expect(metaConsentVersion("..._ב-sms_...")).toBe("v2");
  });
  it("new key (בהודעות_טקסט) → v5", () => {
    expect(version(CONSENT_KEY_V5)).toBe("v5");
    expect(metaConsentVersion("עדכנו אותי ... בהודעות טקסט ...")).toBe("v5");
  });
  it("same form_id, different text → different version (not keyed on form_id)", () => {
    expect(version(CONSENT_KEY)).toBe("v2");
    expect(version(CONSENT_KEY_V5)).toBe("v5");
  });
  it("unknown text → \"unknown\" + a warning, consent itself still recorded", () => {
    const f = mapLead(realLead([{ checkbox_key: "עדכנו_אותי_בנוסח_אחר_לגמרי", is_checked: "1" }]) as never, ref);
    expect(f.consent_version).toBe("unknown");
    expect(f.marketing_consent).toBe("כן");
    expect(logs.join("\n")).toContain("unknown consent text version");
    expect(metaConsentVersion(undefined)).toBe("unknown");
  });
  it("unchecked / missing → empty version, no warning", () => {
    expect(version(CONSENT_KEY_V5, "0")).toBe("");
    expect(version(CONSENT_KEY, "0")).toBe("");
    expect(mapLead(realLead() as never, ref).consent_version).toBe("");
    expect(logs.join("\n")).not.toContain("unknown consent text version");
  });
  it("v5 lead stored end-to-end with consent_version v5", async () => {
    graphResponse = () => Response.json(realLead([{ checkbox_key: CONSENT_KEY_V5, is_checked: "1" }]));
    expect((await POST(post(webhook(["1871857877338178"])))).status).toBe(200);
    expect(sheetFields()).toMatchObject({ marketing_consent: "כן", consent_version: "v5", consent_source: "טופס מטא" });
  });
});

describe("duplicates and failures", () => {
  it("sheet reports duplicate → 200, no second email", async () => {
    sheetResponse = () => Response.json({ ok: true, v: 4, duplicate: true });
    const res = await POST(post(webhook()));
    expect(res.status).toBe(200);
    expect(mailCalls()).toHaveLength(0);
  });
  it("sheet error → 500 so Meta retries, no email", async () => {
    sheetResponse = () => Response.json({ ok: false, error: "boom" });
    const res = await POST(post(webhook()));
    expect(res.status).toBe(500);
    expect(mailCalls()).toHaveLength(0);
    noPiiInLogs();
  });
  it("sheet HTTP failure → 500", async () => {
    sheetResponse = () => new Response("nope", { status: 503 });
    expect((await POST(post(webhook()))).status).toBe(500);
  });
  it("one of two leads fails → 500 (the stored one becomes a duplicate on retry)", async () => {
    let n = 0;
    sheetResponse = () => (n++ === 0 ? Response.json({ ok: true }) : Response.json({ ok: false, error: "x" }));
    expect((await POST(post(webhook(["1", "2"])))).status).toBe(500);
    expect(sheetCalls()).toHaveLength(2);
  });
  it("email failure does not fail the lead", async () => {
    vi.mocked(fetch).mockImplementation(async (url) => {
      calls.push({ url: String(url) });
      if (String(url).startsWith("https://graph.facebook.com/")) return graphResponse();
      if (String(url).startsWith("https://sheet.example/")) return sheetResponse();
      return new Response("down", { status: 500 });
    });
    expect((await POST(post(webhook()))).status).toBe(200);
  });
});

describe("devil's advocate", () => {
  it("empty body (signed) → 400, nothing stored", async () => {
    const res = await POST(post(""));
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
  it("broken JSON (signed) → 400", async () => {
    expect((await POST(post("{not json"))).status).toBe(400);
  });
  it("JSON with no leadgen changes → 200, nothing fetched", async () => {
    for (const b of ["{}", "[]", "null", '{"entry":"x"}', '{"entry":[{"changes":[{"field":"feed","value":{}}]}]}']) {
      const res = await POST(post(b));
      expect(res.status).toBe(200);
    }
    expect(calls).toHaveLength(0);
  });
  it("non-numeric leadgen_id is ignored (no path injection into Graph)", () => {
    const b = JSON.parse(webhook(["../me/accounts"]));
    expect(extractLeadRefs(b)).toEqual([]);
  });
  it("lead with no phone is still stored (not lost)", async () => {
    graphResponse = () =>
      Response.json(graphLead({ field_data: [{ name: "full_name", values: ["בלי טלפון"] }] }));
    expect((await POST(post(webhook()))).status).toBe(200);
    expect(sheetFields().phone).toBe("");
    expect(mailCalls()).toHaveLength(1);
  });
  it("expired token (Graph 400 code 190) → 500, nothing stored, error code logged", async () => {
    graphResponse = () =>
      Response.json({ error: { message: "Error validating access token", type: "OAuthException", code: 190, error_subcode: 463 } }, { status: 400 });
    expect((await POST(post(webhook()))).status).toBe(500);
    expect(sheetCalls()).toHaveLength(0);
    expect(logs.join("\n")).toContain("code=190/463");
  });
  it("Graph returns HTML / wrong shape / network error → 500", async () => {
    for (const r of [
      () => new Response("<html>", { status: 502 }),
      () => Response.json({ id: "1" }),
      () => {
        throw new TypeError("network");
      },
    ]) {
      graphResponse = r;
      expect((await POST(post(webhook()))).status).toBe(500);
    }
    expect(sheetCalls()).toHaveLength(0);
  });
  it("formula injection in a name is passed as data (Code.gs escapes it)", async () => {
    graphResponse = () => Response.json(graphLead({ field_data: [{ name: "full_name", values: ["=IMPORTXML(1)"] }] }));
    await POST(post(webhook()));
    expect(sheetFields().name).toBe("=IMPORTXML(1)");
    const mail = JSON.parse(String(mailCalls()[0].init!.body));
    expect(mail.html).not.toContain("<script");
  });
  it("HTML in a field is escaped in the email", async () => {
    graphResponse = () => Response.json(graphLead({ ad_name: "<img src=x onerror=alert(1)>" }));
    await POST(post(webhook()));
    const mail = JSON.parse(String(mailCalls()[0].init!.body));
    expect(mail.html).not.toContain("<img");
    expect(mail.html).toContain("&lt;img");
  });
});
