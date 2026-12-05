import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// בדיקת רגרסיה: /api/lead (טופס האתר) מתנהג כמו לפני הוספת טופס המטא.
process.env.SHEETS_WEBAPP_URL = "https://sheet.example/exec";
process.env.SHEETS_SECRET = "sheet-secret";
process.env.RESEND_API_KEY = "resend-key";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => {} }));
const { POST } = await import("../route");

let calls: { url: string; body: string }[];
let sheetOk = true;
beforeEach(() => {
  calls = [];
  sheetOk = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      if (String(url).startsWith("https://sheet.example/")) return Response.json(sheetOk ? { ok: true } : { ok: false, error: "x" });
      return Response.json({ id: "m" });
    }),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

let ipN = 0;
const req = (data: unknown) =>
  new NextRequest("https://x.test/api/lead", {
    method: "POST",
    body: JSON.stringify(data),
    headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${++ipN}` },
  });
const lead = { name: "דנה כהן", phone: "050-1234567", email: "d@x.co", marketingConsent: true, utmSource: "google" };

describe("/api/lead unchanged", () => {
  it("stores, emails with the landing-page label, returns leadId + token", async () => {
    const res = await POST(req(lead));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.leadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof json.consentToken).toBe("string");
    const sheet = Object.fromEntries(new URLSearchParams(calls[0].body));
    expect(sheet).toMatchObject({ name: "דנה כהן", marketing_consent: "כן", consent_source: "טופס", consent_version: "v2" });
    expect("meta_lead_id" in sheet).toBe(false);
    const mail = JSON.parse(calls[1].body);
    expect(mail.subject).toBe("ליד חדש מדף הנחיתה: דנה כהן · 050-1234567");
    expect(mail.html).toContain("google");
  });
  it("an international or spaced Israeli number is accepted and stored as 05XXXXXXXX", async () => {
    const res = await POST(req({ ...lead, phone: "+972 52 694 6943" }));
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.body.includes("0526946943"))).toBe(true);
    expect(calls.some((c) => c.body.includes("+972 52"))).toBe(false);
  });
  it("a foreign number is still refused", async () => {
    const res = await POST(req({ ...lead, phone: "+44 7700 900123" }));
    expect(res.status).toBe(400);
  });
  it("validation errors → 400", async () => {
    const res = await POST(req({ name: "", phone: "1", email: "x" }));
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
  it("sheet failure → 502 and a 'not stored' email", async () => {
    sheetOk = false;
    const res = await POST(req(lead));
    expect(res.status).toBe(502);
    expect(JSON.parse(calls[1].body).subject).toMatch(/^⚠️ לא נשמר בגיליון — ליד חדש מדף הנחיתה/);
  });
});
