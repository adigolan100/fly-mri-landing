import { describe, expect, it } from "vitest";
import { consentRows } from "@/lib/leadBackend";
import { leadEmailHtml, leadEmailSubject } from "@/lib/leadEmail";

// עותק קפוא של בניית ה-HTML מ-app/api/lead/route.ts לפני ההעברה ל-lib/leadEmail.ts
// (origin/main, 8190731). המייל של ליד מהאתר חייב לצאת זהה תו-לתו.
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
const SOURCE_LABEL = "מדף הנחיתה";
function oldHtml(f: Record<string, string>, notStored = false) {
  const intlPhone = f.phone.replace(/\D/g, "").replace(/^0/, "972");
  const source = [f.utm_source, f.utm_medium, f.utm_campaign].filter(Boolean).join(" / ") || "כניסה ישירה / לא ידוע";
  const rows: [string, string][] = [
    ["שם", esc(f.name)],
    ["טלפון", `<a href="tel:${esc(f.phone)}">${esc(f.phone)}</a>` + (intlPhone ? ` &nbsp;·&nbsp; <a href="https://wa.me/${intlPhone}">וואטסאפ</a>` : "")],
    ["מועד נוח לשיחה", esc(f.preferred_time || "—")],
    ["אימייל", f.email ? `<a href="mailto:${esc(f.email)}">${esc(f.email)}</a>` : "—"],
    ["מקור", esc(source)],
    ...consentRows(f),
    ["עמוד", esc(f.page || "—")],
  ];
  return (
    `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px">` +
    `<h2 style="margin:0 0 12px">ליד חדש ${SOURCE_LABEL}</h2>` +
    (notStored ? `<p style="margin:0 0 12px;color:#B3261E;font-weight:bold">⚠️ הליד לא נשמר בגיליון (תקלה בגוגל). יש להעתיק אותו ידנית.</p>` : "") +
    `<table style="border-collapse:collapse">` +
    rows.map(([k, v]) => `<tr><td style="padding:6px 12px;color:#666;white-space:nowrap">${k}</td>` + `<td style="padding:6px 12px;font-weight:600">${v}</td></tr>`).join("") +
    `</table>` +
    `</div>`
  );
}

const site = {
  name: `דנה <b>"כהן"</b>`, phone: "050-1234567", email: "d@x.co", preferred_time: "בוקר (9:00–12:00)",
  utm_source: "google", utm_medium: "cpc", utm_campaign: "brand", marketing_consent: "כן",
  consent_source: "טופס", consent_at_utc: "2026-11-30 08:00:00 UTC", consent_version: "v2", page: "https://flymri.com/?a=1&b=2",
};

describe("lead email after the refactor", () => {
  it("site lead email HTML is identical to before", () => {
    expect(leadEmailHtml(site, { sourceLabel: SOURCE_LABEL })).toBe(oldHtml(site));
    expect(leadEmailHtml(site, { sourceLabel: SOURCE_LABEL, notStored: true })).toBe(oldHtml(site, true));
    const bare = { ...site, utm_source: "", utm_medium: "", utm_campaign: "", email: "", page: "", preferred_time: "" };
    expect(leadEmailHtml(bare, { sourceLabel: SOURCE_LABEL })).toBe(oldHtml(bare));
  });
});

describe("lead that did not reach Fly Management", () => {
  const warn = "לא ברור שהליד נכנס למערכת Fly Management. קודם לחפש אותו במערכת לפי הטלפון. רק אם הוא לא שם: להזין אותו ידנית ולשלוח לו וואטסאפ.";
  it("the email body carries the warning, and only when asked", () => {
    expect(leadEmailHtml(site, { sourceLabel: SOURCE_LABEL, notInSystem: true })).toContain(warn);
    expect(leadEmailHtml(site, { sourceLabel: SOURCE_LABEL })).not.toContain("Fly Management");
  });
  it("the subject starts with the warning", () => {
    expect(leadEmailSubject(site, { sourceLabel: SOURCE_LABEL, notInSystem: true })).toBe(
      `⚠️ לבדוק במערכת: ליד חדש ${SOURCE_LABEL}: ${site.name} · ${site.phone}`,
    );
    expect(leadEmailSubject(site, { sourceLabel: SOURCE_LABEL })).toBe(`ליד חדש ${SOURCE_LABEL}: ${site.name} · ${site.phone}`);
  });
});
