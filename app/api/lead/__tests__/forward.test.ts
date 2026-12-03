// @vitest-environment node
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// טופס דף הנחיתה: הגיליון קודם, ואז העברה חתומה למערכת ומייל לצוות. בדיוני בלבד.

const pending: (() => Promise<void>)[] = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<void>) => pending.push(fn),
}));

const SECRET = "test-secret-not-real";
type Sent = { url: string; init: RequestInit };
let sent: Sent[] = [];
let intakeStatus = 200;
let sheetOk = true;

function route(url: string): Response {
  if (url.startsWith("https://sheet.example.test")) {
    return Response.json(sheetOk ? { ok: true } : { ok: false, error: "boom" });
  }
  if (url.startsWith("https://manage.example.test")) {
    return Response.json({ ok: intakeStatus === 200, caseNumber: 7, outcome: "created" }, { status: intakeStatus });
  }
  if (url.startsWith("https://api.resend.com")) return Response.json({ id: "x" });
  throw new Error(`unexpected fetch ${url}`);
}

async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import("@/app/api/lead/route");
}

const BASE_ENV = {
  SHEETS_WEBAPP_URL: "https://sheet.example.test/exec",
  SHEETS_SECRET: "sheet-secret-not-real",
  RESEND_API_KEY: "re_test_not_real",
};
const FORWARD_ENV = { FLY_MANAGEMENT_URL: "https://manage.example.test", LEAD_INTAKE_SECRET: SECRET };

let ipSeq = 0;
function submit(mod: Awaited<ReturnType<typeof load>>, extra: object = {}) {
  const req = new Request("https://lp.example.test/api/lead", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${++ipSeq}` },
    body: JSON.stringify({
      name: "דנה בדיונית",
      phone: "050-0000001",
      email: "dana@test.local",
      utmCampaign: "spring",
      ...extra,
    }),
  });
  return mod.POST(req as never);
}
async function runAfter() {
  while (pending.length) await pending.shift()!();
}
const calls = (host: string) => sent.filter((s) => s.url.includes(host));

beforeEach(() => {
  sent = [];
  pending.length = 0;
  intakeStatus = 200;
  sheetOk = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), init: init ?? {} });
      return route(String(url));
    }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("landing lead form with forwarding on", () => {
  it("stores in the sheet, forwards a signed lead, then emails the team without a warning", async () => {
    const mod = await load({ ...BASE_ENV, ...FORWARD_ENV });
    const res = await submit(mod, { marketingConsent: true });
    const out = await res.json();
    expect(out.ok).toBe(true);
    await runAfter();

    expect(calls("sheet.example.test")).toHaveLength(1);
    const [fwd] = calls("manage.example.test");
    expect(fwd.url).toBe("https://manage.example.test/api/leads/intake");
    const body = String(fwd.init.body);
    const h = new Headers(fwd.init.headers);
    expect(h.get("x-fly-signature")).toBe(
      createHmac("sha256", SECRET).update(`${h.get("x-fly-timestamp")}.${body}`).digest("hex"),
    );
    const lead = JSON.parse(body);
    expect(lead).toMatchObject({
      origin: "landing",
      externalId: out.leadId,
      name: "דנה בדיונית",
      phone: "050-0000001",
      email: "dana@test.local",
      consent: true,
      campaign: "spring",
    });
    expect(lead.consentVersion).not.toBe("");
    expect(Number.isNaN(Date.parse(lead.leadAt))).toBe(false);

    const [mail] = calls("api.resend.com");
    expect(JSON.parse(String(mail.init.body)).subject).not.toContain("לבדוק במערכת");
    // הדף לא שולח וואטסאפ בעצמו.
    expect(calls("graph.facebook.com")).toHaveLength(0);
  });

  it("no consent means consent false and an empty version", async () => {
    const mod = await load({ ...BASE_ENV, ...FORWARD_ENV });
    await submit(mod);
    await runAfter();
    const lead = JSON.parse(String(calls("manage.example.test")[0].init.body));
    expect(lead.consent).toBe(false);
    expect(lead.consentVersion).toBe("");
  });

  it("marks the team email when the system refused the lead", async () => {
    intakeStatus = 401;
    const mod = await load({ ...BASE_ENV, ...FORWARD_ENV });
    expect((await (await submit(mod)).json()).ok).toBe(true);
    await runAfter();
    const [mail] = calls("api.resend.com");
    const m = JSON.parse(String(mail.init.body));
    expect(m.subject.startsWith("⚠️ לבדוק במערכת:")).toBe(true);
    expect(m.html).toContain("קודם לחפש אותו במערכת לפי הטלפון");
  });

  it("a lead the sheet did not store still goes to the system; the email says both", async () => {
    sheetOk = false;
    const mod = await load({ ...BASE_ENV, ...FORWARD_ENV });
    expect((await submit(mod)).status).toBe(502);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(1);
    const [mail] = calls("api.resend.com");
    const subject = JSON.parse(String(mail.init.body)).subject as string;
    expect(subject).toContain("לא נשמר בגיליון");
    expect(subject).not.toContain("לבדוק במערכת");
  });

  it("sheet and system both failed: the email says both", async () => {
    sheetOk = false;
    intakeStatus = 401;
    const mod = await load({ ...BASE_ENV, ...FORWARD_ENV });
    await submit(mod);
    await runAfter();
    const subject = JSON.parse(String(calls("api.resend.com")[0].init.body)).subject as string;
    expect(subject).toContain("לא נשמר בגיליון");
    expect(subject).toContain("לבדוק במערכת");
  });

  it("gives the function enough time for the forward and the email", async () => {
    const mod = await load({ ...BASE_ENV, ...FORWARD_ENV });
    expect(mod.maxDuration).toBe(60);
  });
});

describe("landing lead form with forwarding off (today's behaviour)", () => {
  it("does not call the system, and the email has no warning", async () => {
    const mod = await load(BASE_ENV);
    expect((await (await submit(mod)).json()).ok).toBe(true);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(0);
    const [mail] = calls("api.resend.com");
    expect(JSON.parse(String(mail.init.body)).subject).not.toContain("לבדוק במערכת");
  });
});
