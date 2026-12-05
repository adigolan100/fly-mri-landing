import { describe, expect, it } from "vitest";
import { normalizeFormPhone, PHONE_RE } from "../formPhone";

const ok = (s: string) => PHONE_RE.test(normalizeFormPhone(s));

describe("normalizeFormPhone", () => {
  it("leaves the formats accepted until now unchanged", () => {
    expect(normalizeFormPhone("050-1234567")).toBe("050-1234567");
    expect(normalizeFormPhone("0501234567")).toBe("0501234567");
    expect(normalizeFormPhone(" 09-7747905 ")).toBe("09-7747905");
  });
  it("accepts an international or spaced Israeli number as 05XXXXXXXX", () => {
    for (const s of ["+972526946943", "+972 52 694 6943", "+972-52-694-6943", "972526946943", "00972526946943",
      "+972 (52) 694-6943", "+972 052 694 6943", "052 694 6943", "‎+972 52-694-6943‏", "+972 52 694 6943"]) {
      expect(normalizeFormPhone(s), s).toBe("0526946943");
    }
    expect(normalizeFormPhone("+972 9 774 7905")).toBe("097747905");
  });
  it("still rejects what is not an Israeli number", () => {
    for (const s of ["1", "+1 202 555 0123", "+44 7700 900123", "05269469", "abc", "+972 52 694 69431"]) expect(ok(s), s).toBe(false);
  });
});
