// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signLeadId } from "@/lib/leadBackend";

// הסכמה מחלון המגזין: אחרי שנרשמה בגיליון, עוברת גם למערכת. בדיוני בלבד.

const pending: (() => Promise<void>)[] = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<void>) => pending.push(fn),
}));

const SHEET_SECRET = "sheet-secret-not-real";
const LEAD_ID = "11111111-2222-4333-8444-555555555555";
const ORIGIN = "landing";

type Sent = { url: string; init: RequestInit };
let sent: Sent[] = [];
let intakeStatus = 200;
let sheetBody: object = {};

async function load(forward: boolean) {
  vi.resetModules();
  const env: Record<string, string> = {
    SHEETS_WEBAPP_URL: "https://sheet.example.test/exec",
    SHEETS_SECRET: SHEET_SECRET,
    RESEND_API_KEY: "re_test_not_real",
  };
  if (forward) Object.assign(env, { FLY_MANAGEMENT_URL: "https://manage.example.test", LEAD_INTAKE_SECRET: "intake-secret-not-real" });
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import("@/app/api/lead/consent/route");
}
const click = (mod: Awaited<ReturnType<typeof load>>) =>
  mod.POST(
    new Request("https://lp.example.test/api/lead/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ leadId: LEAD_ID, token: signLeadId(LEAD_ID, SHEET_SECRET), page: "https://lp.example.test/" }),
    }) as never,
  );
async function runAfter() {
  while (pending.length) await pending.shift()!();
}
const calls = (host: string) => sent.filter((s) => s.url.includes(host));

beforeEach(() => {
  sent = [];
  pending.length = 0;
  intakeStatus = 200;
  sheetBody = { ok: true, v: 2, lead: { name: "דנה בדיונית", phone: "050-0000001", email: "dana@test.local" } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      sent.push({ url: u, init: init ?? {} });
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

describe("magazine popup consent with forwarding on", () => {
  it("forwards origin, lead id and the popup version, then emails without a warning", async () => {
    const mod = await load(true);
    expect((await click(mod)).status).toBe(200);
    await runAfter();
    const [fwd] = calls("manage.example.test");
    expect(fwd.url).toBe("https://manage.example.test/api/leads/consent");
    const body = JSON.parse(String(fwd.init.body));
    expect(body).toMatchObject({ origin: ORIGIN, externalId: LEAD_ID });
    expect(typeof body.consentVersion).toBe("string");
    expect(body.consentVersion).not.toBe("");
    const [mail] = calls("api.resend.com");
    expect(JSON.parse(String(mail.init.body)).subject).not.toContain("לא נרשמה במערכת");
  });

  it("marks the email when the system did not record the consent", async () => {
    intakeStatus = 401;
    const mod = await load(true);
    expect((await click(mod)).status).toBe(200);
    await runAfter();
    const m = JSON.parse(String(calls("api.resend.com")[0].init.body));
    expect(m.subject.startsWith("⚠️ לא נרשמה במערכת:")).toBe(true);
    expect(m.html).toContain("יש לסמן אותה ידנית בתיק");
  });

  it("a repeat click is still forwarded (the system ignores a repeat), with no email", async () => {
    sheetBody = { ...sheetBody, already: true };
    const mod = await load(true);
    expect((await click(mod)).status).toBe(200);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(1);
    expect(calls("api.resend.com")).toHaveLength(0);
  });

  it("gives the function enough time for the forward and the email", async () => {
    const mod = await load(true);
    expect(mod.maxDuration).toBe(60);
  });

  it("an old sheet script reply is logged without the lead's name, phone or email", async () => {
    sheetBody = { ok: true, v: 1, lead: { name: "דנה בדיונית", phone: "050-0000001", email: "dana@test.local" } };
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(JSON.stringify(a)));
    const mod = await load(true);
    expect((await click(mod)).status).toBe(502);
    const all = logged.join("\n");
    for (const pii of ["דנה", "050-0000001", "dana@test.local"]) expect(all).not.toContain(pii);
  });

  it("nothing is forwarded when the sheet did not record the consent", async () => {
    sheetBody = { ok: false, error: "boom" };
    const mod = await load(true);
    expect((await click(mod)).status).toBe(502);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(0);
  });
});

describe("magazine popup consent with forwarding off (today's behaviour)", () => {
  it("does not call the system", async () => {
    const mod = await load(false);
    expect((await click(mod)).status).toBe(200);
    await runAfter();
    expect(calls("manage.example.test")).toHaveLength(0);
    expect(calls("api.resend.com")).toHaveLength(1);
  });
});
