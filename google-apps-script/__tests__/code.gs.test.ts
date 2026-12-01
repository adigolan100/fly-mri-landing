import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// סימולציה של Code.gs עם גיליון מדומה (לא Google אמיתי). מכסה את הלוגיקה בלבד —
// התנהגות Sheets האמיתית (המרת מספרים, הרשאות, פריסה) לא נבדקת כאן.
const SRC = readFileSync(fileURLToPath(new URL("../Code.gs", import.meta.url)), "utf8");

function fakeSheet(name: string, id: number) {
  const rows: string[][] = [];
  const width = () => Math.max(0, ...rows.map((r) => r.length));
  const sheet = {
    rows,
    getName: () => name,
    getSheetId: () => id,
    getLastRow: () => rows.length,
    getLastColumn: () => width(),
    appendRow: (r: unknown[]) => void rows.push(r.map((v) => String(v))),
    setFrozenRows: () => {},
    setRightToLeft: () => {},
    getRange: (r: number, c: number, nr = 1, nc = 1) => {
      const range = {
        getValues: () =>
          Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? "")),
        getDisplayValues: () => range.getValues().map((row) => row.map((v) => String(v).replace(/^'/, ""))),
        setValue: (v: unknown) => {
          while (rows.length < r) rows.push([]);
          rows[r - 1][c - 1] = String(v);
          return range;
        },
        setFontWeight: () => range,
      };
      return range;
    },
  };
  return sheet;
}

function load() {
  const sheets = [fakeSheet("לידים", 1)];
  const props: Record<string, string> = { SPREADSHEET_ID: "x", LEAD_SECRET: "s" };
  const ss = {
    getSheets: () => sheets,
    getSheetByName: (n: string) => sheets.find((s) => s.getName() === n) ?? null,
    insertSheet: (n: string) => {
      const s = fakeSheet(n, sheets.length + 1);
      sheets.push(s);
      return s;
    },
  };
  const ctx: Record<string, unknown> = {
    console: { log() {}, error() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props[k] ?? null, setProperty: (k: string, v: string) => void (props[k] = v) }) },
    SpreadsheetApp: { openById: () => ss },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { formatDate: () => "2026-11-30 12:00:00", getUuid: () => "u" },
    ContentService: { createTextOutput: (t: string) => ({ setMimeType: () => ({ getContent: () => t }) }), MimeType: { JSON: "json" } },
  };
  runInNewContext(SRC + "\nthis.doPost = doPost;", ctx);
  const post = (p: Record<string, string>) =>
    JSON.parse((ctx.doPost as (e: unknown) => { getContent(): string })({ parameter: { token: "s", ...p } }).getContent());
  return { post, sheets };
}

const col = (rows: string[][], header: string) => rows[0].indexOf(header);

describe("Code.gs v5 (simulated)", () => {
  it("meta lead: new columns at the end, id stored as text, duplicate not written twice", () => {
    const { post, sheets } = load();
    const p = { name: "x", phone: "0501234567", lead_source: "טופס מטא", meta_lead_id: "1234567890123456789", age: "45" };
    expect(post(p)).toMatchObject({ ok: true, v: 5 });
    expect(post(p)).toMatchObject({ ok: true, duplicate: true });
    const rows = sheets[0].rows;
    expect(rows).toHaveLength(2); // כותרת + ליד אחד
    expect(rows[1][col(rows, "מזהה ליד מטא")]).toBe("'1234567890123456789");
    expect(rows[1][col(rows, "גיל")]).toBe("45");
    // העמודות הקיימות לא זזו
    expect(rows[0].slice(0, 4)).toEqual(["תאריך ושעה", "שם", "טלפון", "אימייל"]);
    expect(col(rows, "מקור ליד")).toBeGreaterThan(col(rows, "גרסת מדיניות פרטיות"));
  });
  it("site leads (no meta_lead_id) are never treated as duplicates", () => {
    const { post, sheets } = load();
    expect(post({ name: "a", lead_id: "1" })).toMatchObject({ ok: true });
    expect(post({ name: "a", lead_id: "1" })).toMatchObject({ ok: true });
    expect(sheets[0].rows).toHaveLength(3);
  });
  it("meta consent goes to the consent log with source 'טופס מטא', and v2/'טופס מטא' is in the versions tab", () => {
    const { post, sheets } = load();
    post({ name: "x", meta_lead_id: "5", marketing_consent: "כן", consent_source: "טופס מטא", consent_version: "v2", consent_at_utc: "2026-11-30 10:00:00 UTC", lead_id: "meta-5" });
    const log = sheets.find((s) => s.getName() === "הסכמות")!.rows;
    expect(log[1][col(log, "מקור")]).toBe("טופס מטא");
    const versions = sheets.find((s) => s.getName() === "גרסאות נוסח")!.rows;
    const metaRow = versions.find((r) => r[0] === "v2" && r[1] === "טופס מטא")!;
    const formRow = versions.find((r) => r[0] === "v2" && r[1] === "טופס")!;
    expect(metaRow[2]).toBe(formRow[2]);
  });
  it("v2 consent text in Code.gs equals FORM_CONSENT_TEXT in lib/consent.ts", async () => {
    const { FORM_CONSENT_TEXT } = await import("@/lib/consent");
    const { sheets, post } = load();
    post({ name: "x", meta_lead_id: "6", consent_source: "טופס מטא", lead_id: "meta-6" });
    const versions = sheets.find((s) => s.getName() === "גרסאות נוסח")!.rows;
    expect(versions.find((r) => r[0] === "v2" && r[1] === "טופס מטא")![2]).toBe(FORM_CONSENT_TEXT);
  });
  it("v5 / טופס מטא equals META_CONSENT_TEXTS.v5; v2 / טופס מטא unchanged; v3 not reused for Meta", async () => {
    const { META_CONSENT_TEXTS, FORM_CONSENT_TEXT } = await import("@/lib/consent");
    const { sheets, post } = load();
    post({ name: "x", meta_lead_id: "7", consent_source: "טופס מטא", lead_id: "meta-7" });
    const versions = sheets.find((s) => s.getName() === "גרסאות נוסח")!.rows;
    const metaRows = versions.filter((r) => r[1] === "טופס מטא");
    expect(metaRows.map((r) => r[0]).sort()).toEqual(["v2", "v5"]);
    expect(metaRows.find((r) => r[0] === "v5")![2]).toBe(META_CONSENT_TEXTS.v5);
    expect(metaRows.find((r) => r[0] === "v2")![2]).toBe(FORM_CONSENT_TEXT);
    expect(META_CONSENT_TEXTS.v5).toBe(FORM_CONSENT_TEXT.replace("ב-SMS", "בהודעות טקסט"));
  });
});
