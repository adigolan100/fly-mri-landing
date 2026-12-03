// @vitest-environment node
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// טופס המטא: אחרי שהליד נשמר בגיליון, העברה חתומה למערכת עם מקור meta_form ומזהה הליד של מטא.
// בדיוני בלבד.

const pending: (() => Promise<void>)[] = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<void>) => pending.push(fn),
}));

const APP_SECRET = "test-app-secret";
const INTAKE_SECRET = "test-intake-secret-not-real";
const LEADGEN = "111222333444";

const graphLead = {
  id: LEADGEN,
  created_time: "2026-11-30T10:15:00+0000",
  field_data: [
    { name: "full_name", values: ["ישראלה בדיונית"] },
    { name: "phone_number", values: ["+972500000001"] },
    { name: "email", values: ["israela@test.local"] },
  ],
  custom_disclaimer_responses: [{ checkbox_key: "עדכנו_אותי_בהודעות_טקסט", is_checked: "1" }],
  campaign_name: "קמפיין בדיוני",
  form_id: "555",
  platform: "fb",
};

type Sent = { url: string; init: RequestInit };
let sent: Sent[] = [];
let intakeStatus = 200;
let sheetBody: object = { ok: true, v: 4 };

async function load(forward: boolean) {
  vi.resetModules();
  const env: Record<string, string> = {
    META_APP_SECRET: APP_SECRET,
    META_VERIFY_TOKEN: "verify",
    META_PAGE_ACCESS_TOKEN: "page-token-not-real",
    SHEETS_WEBAPP_URL: "https://sheet.example.test/exec",
    SHEETS_SECRET: "sheet-secret-not-real",
    RESEND_API_KEY: "re_test_not_real",
  };
  if (forward) Object.assign(env, { FLY_MANAGEMENT_URL: "https://manage.example.test", LEAD_INTAKE_SECRET: INTAKE_SECRET });
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import("@/app/api/meta-lead/route");
}

function webhook() {
  const body = JSON.stringify({
    object: "page",
    entry: [{ id: "999", time: 1, changes: [{ field: "leadgen", value: { leadgen_id: LEADGEN, form_id: "555", page_id: "999" } }] }],
  });
  return new Request("https://lp.example.test/api/meta-lead", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": "sha256=" + createHmac("sha256", APP_SECRET).update(body).digest("hex"),
    },
  });
}
async function runAfter() {
  while (pending.length) await pending.shift()!();
}
const calls = (host: string) => sent.filter((s) => s.url.includes(host));

beforeEach(() => {
  sent = [];
  pending.length = 0;
  intakeStatus = 200;
  sheetBody = { ok: true, v: 4 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      sent.push({ url: u, init: init ?? {} });
      if (u.startsWith("https://graph.facebook.com/")) return Response.json(graphLead);
      if (u.startsWith("https://sheet.example.test")) return Response.json(sheetBody);
      if (u.startsWith("https://manage.example.test")) return Response.json({ ok: intakeStatus === 200 }, { status: intakeStatus });
      if (u.startsWith("https://api.resend.com")) return Response.json({ id: "x" });
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
  for (const m of ["info", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Meta form lead with forwarding on", () => {
  it("forwards as meta_form with the Meta lead id, then emails the team without a warning", async () => {
    const mod = await load(true);
    expect((await mod.POST(webhook() as never)).status).toBe(200);
    await runAfter();
    const [fwd] = calls("manage.example.test");
    expect(fwd.url).toBe("https://manage.example.test/api/leads/intake");
    const lead = JSON.parse(String(fwd.init.body));
    expect(lead).toEqual({
      origin: "meta_form",
      externalId: LEADGEN,
      name: "ישראלה בדיונית",
      phone: "0500000001",
      email: "israela@test.local",
      consent: true,
      consentVersion: "v5",
      campaign: "קמפיין בדיוני",
      leadAt: "2026-11-30T10:15:00.000Z",
    });
    const [mail] = calls("api.resend.com");
    expect(JSON.parse(String(mail.init.body)).subject).not.toContain("לבדוק במערכת");
  });

  it("marks the team email when forwarding failed", async () => {
    intakeStatus = 400;
    const mod = await load(true);
    expect((await mod.POST(webhook() as never)).status).toBe(200);
    await runAfter();
    const [mail] = calls("api.resend.com");
    expect(JSON.parse(String(mail.init.body)).subject.startsWith("⚠️ לבדוק במערכת:")).toBe(true);
  });

  it("a lead the sheet already had is forwarded again (the system ignores a repeat), with no second email", async () => {
    sheetBody = { ok: true, v: 4, duplicate: true };
    const mod = await load(true);
    expect((await mod.POST(webhook() as never)).status).toBe(200);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(1);
    expect(calls("api.resend.com")).toHaveLength(0);
  });

  it("a lead the sheet did not store still goes to the system, and Meta is asked to retry", async () => {
    sheetBody = { ok: false, error: "boom" };
    const mod = await load(true);
    expect((await mod.POST(webhook() as never)).status).toBe(500);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(1);
  });

  it("gives the function enough time for the forward and the email", async () => {
    const mod = await load(true);
    expect(mod.maxDuration).toBe(60);
  });
});

describe("Meta form lead with forwarding off (today's behaviour)", () => {
  it("does not call the system", async () => {
    const mod = await load(false);
    expect((await mod.POST(webhook() as never)).status).toBe(200);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(0);
    expect(calls("api.resend.com")).toHaveLength(1);
  });
});
