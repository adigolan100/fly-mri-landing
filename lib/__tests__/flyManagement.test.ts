// @vitest-environment node
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { flyManagementEnabled, forwardConsent, forwardLead, type IntakeLead } from "@/lib/flyManagement";

// העברת לידים למערכת Fly Management (manage.flymri.com): בקשה חתומה, 5 שניות, ניסיון חוזר אחד.
// בדיוני בלבד: אין כאן פרטים של לקוח אמיתי.

const SECRET = "test-secret-not-real";
const ENV = { FLY_MANAGEMENT_URL: "https://manage.example.test/", LEAD_INTAKE_SECRET: SECRET };
const NOW = 1_800_000_000_123;
const lead: IntakeLead = {
  origin: "landing",
  externalId: "11111111-2222-3333-4444-555555555555",
  name: "דנה בדיונית",
  phone: "050-0000001",
  email: "dana@test.local",
  consent: true,
  consentVersion: "v5",
  campaign: "spring",
  leadAt: "2026-12-03T10:00:00.000Z",
};

type Call = { url: string; init: RequestInit };
function fakeFetch(...answers: (number | "throw" | "hang")[]) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a === "throw") throw new TypeError("fetch failed");
    if (a === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")));
      });
    }
    return Response.json(a === 200 ? { ok: true, caseNumber: 1234, outcome: "created" } : { ok: false }, { status: a });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}
const deps = (f: { impl: typeof fetch }, extra: object = {}) => ({
  fetchImpl: f.impl,
  env: ENV,
  now: () => NOW,
  sleep: async () => {},
  ...extra,
});

describe("flyManagementEnabled", () => {
  it("is on only when both the address and the secret are set", () => {
    expect(flyManagementEnabled(ENV)).toBe(true);
    expect(flyManagementEnabled({ FLY_MANAGEMENT_URL: ENV.FLY_MANAGEMENT_URL })).toBe(false);
    expect(flyManagementEnabled({ LEAD_INTAKE_SECRET: SECRET })).toBe(false);
    expect(flyManagementEnabled({})).toBe(false);
  });
});

describe("forwardLead", () => {
  it("does nothing when not configured", async () => {
    const f = fakeFetch(200);
    expect(await forwardLead(lead, deps(f, { env: {} }))).toEqual({ ok: false, skipped: true, error: "not_configured" });
    expect(f.calls).toHaveLength(0);
  });

  it("refuses an address that is not https, without sending", async () => {
    const f = fakeFetch(200);
    const r = await forwardLead(lead, deps(f, { env: { ...ENV, FLY_MANAGEMENT_URL: "http://manage.example.test" } }));
    expect(r).toEqual({ ok: false, error: "bad_url" });
    expect(f.calls).toHaveLength(0);
  });

  it("posts the lead to /api/leads/intake signed with HMAC-SHA256 of '<ts>.<body>'", async () => {
    const f = fakeFetch(200);
    const r = await forwardLead(lead, deps(f));
    expect(r).toEqual({ ok: true, caseNumber: 1234, outcome: "created" });
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0];
    expect(url).toBe("https://manage.example.test/api/leads/intake");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    const ts = String(Math.floor(NOW / 1000));
    expect(headers.get("x-fly-timestamp")).toBe(ts);
    expect(headers.get("content-type")).toBe("application/json");
    const body = String(init.body);
    expect(headers.get("x-fly-signature")).toBe(createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex"));
    expect(JSON.parse(body)).toEqual(lead);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("retries once after a server error", async () => {
    const f = fakeFetch(502, 200);
    expect(await forwardLead(lead, deps(f))).toMatchObject({ ok: true });
    expect(f.calls).toHaveLength(2);
  });

  it("retries once after a network error, then reports the failure", async () => {
    const f = fakeFetch("throw", "throw");
    expect(await forwardLead(lead, deps(f))).toEqual({ ok: false, error: "network" });
    expect(f.calls).toHaveLength(2);
  });

  it("gives up on a request that takes longer than the time limit, after one retry", async () => {
    const f = fakeFetch("hang", "hang");
    expect(await forwardLead(lead, deps(f, { timeoutMs: 20 }))).toEqual({ ok: false, error: "timeout" });
    expect(f.calls).toHaveLength(2);
  });

  it("does not retry a refused signature or bad data", async () => {
    for (const status of [401, 400]) {
      const f = fakeFetch(status);
      expect(await forwardLead(lead, deps(f))).toEqual({ ok: false, status, error: `http_${status}` });
      expect(f.calls).toHaveLength(1);
    }
  });

  it("signs each attempt with a fresh timestamp", async () => {
    const f = fakeFetch(500, 200);
    let t = NOW;
    await forwardLead(lead, deps(f, { now: () => (t += 61_000) }));
    const ts = f.calls.map((c) => new Headers(c.init.headers).get("x-fly-timestamp"));
    expect(ts[0]).not.toBe(ts[1]);
  });
});

describe("forwardConsent", () => {
  const consent = { origin: "landing" as const, externalId: lead.externalId, consentVersion: "popup-v1" };

  it("posts origin, lead id and version to /api/leads/consent", async () => {
    const f = fakeFetch(200);
    expect(await forwardConsent(consent, deps(f))).toMatchObject({ ok: true });
    expect(f.calls[0].url).toBe("https://manage.example.test/api/leads/consent");
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual(consent);
  });

  it("retries once when the system does not know the lead yet (the lead may still be on its way)", async () => {
    const f = fakeFetch(404, 200);
    expect(await forwardConsent(consent, deps(f))).toMatchObject({ ok: true });
    expect(f.calls).toHaveLength(2);
  });

  it("waits longer than a lead forward can take before retrying a 404", async () => {
    const f = fakeFetch(404, 200);
    const waits: number[] = [];
    await forwardConsent(consent, deps(f, { sleep: async (ms: number) => void waits.push(ms) }));
    expect(waits).toEqual([12_000]);
  });

  it("reports not_found when the lead never arrived", async () => {
    const f = fakeFetch(404, 404);
    expect(await forwardConsent(consent, deps(f))).toEqual({ ok: false, status: 404, error: "http_404" });
  });

  it("a lead forward does not retry on 404", async () => {
    const f = fakeFetch(404, 200);
    expect(await forwardLead(lead, deps(f))).toEqual({ ok: false, status: 404, error: "http_404" });
    expect(f.calls).toHaveLength(1);
  });
});
