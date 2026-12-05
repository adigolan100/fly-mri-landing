// The lead form's phone rule. A number in the format accepted until now (050-1234567) passes unchanged. Any other common
// way to write an Israeli number (+972, 972, 00972, spaces, dashes, brackets, invisible direction marks from copy and
// paste) is turned into the local form 0XXXXXXXXX first. Anything else is returned as typed, and the form rejects it.
export const PHONE_RE = /^0\d{1,2}-?\d{7}$/;

export function normalizeFormPhone(raw: string): string {
  const t = raw.replace(/[‎‏‪-‮⁦-⁩﻿]/g, "").replace(/ /g, " ").trim();
  if (PHONE_RE.test(t) || /[^\d\s\-+().]/.test(t)) return t;
  let d = t.replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("972")) d = "0" + d.slice(3).replace(/^0/, "");
  return /^0[1-9]\d{7,8}$/.test(d) ? d : t;
}
