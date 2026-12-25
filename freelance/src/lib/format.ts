import { UserError } from "../env";

const amount = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (pesewas: number, currency = "GHS") => `${pesewas < 0 ? "−" : ""}${currency} ${amount.format(Math.abs(pesewas) / 100)}`;
export const plainMoney = (pesewas: number) => (pesewas / 100).toFixed(2);

export function parseMoney(input: unknown, label = "Amount"): number {
  const s = String(input ?? "").replace(/[,\s]|GHS|₵/gi, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) throw new UserError(`${label} must be a number like 1500 or 1500.50.`);
  const [whole, part = ""] = s.split(".");
  return Number(whole) * 100 + Number(part.padEnd(2, "0"));
}

/** Ghana is UTC+0 with no daylight saving, so the UTC date is the local date. */
export const now = () => new Date().toISOString();
export const today = () => now().slice(0, 10);
export const later = (ms: number) => new Date(Date.now() + ms).toISOString();
export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export function addDays(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * DAY).toISOString().slice(0, 10);
}
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY);
/** The nth billing date from an anchor. Counting from the anchor keeps the 31st from drifting to the 28th. */
export function addMonths(anchor: string, months: number) {
  const [y, m, d] = anchor.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}
export function parseDate(input: unknown, label = "Date") {
  const s = String(input ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s)) || addDays(s, 0) !== s) throw new UserError(`${label} is not a valid date.`);
  return s;
}
const dateFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const date = (iso: string) => dateFmt.format(new Date(iso.length === 10 ? iso + "T00:00:00Z" : iso));
const shortFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
/** "29 Dec" this year, "29 Dec 2025" otherwise. */
export const shortDate = (iso: string) => (iso.slice(0, 4) === today().slice(0, 4) ? shortFmt.format(new Date(iso)) : date(iso));
export const longDate = (iso: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(iso));
export const dateTime = (iso: string) => `${date(iso)}, ${iso.slice(11, 16)}`;

/** Accepts 024 123 4567, 233241234567 or +233 24 123 4567 and returns E.164. */
export function parsePhone(input: unknown): string | null {
  const s = String(input ?? "").replace(/[\s\-().]/g, "");
  if (!s) return null;
  const e164 = /^0\d{9}$/.test(s) ? "+233" + s.slice(1) : /^00\d+$/.test(s) ? "+" + s.slice(2) : s.startsWith("+") ? s : "+" + s;
  if (!/^\+[1-9]\d{8,14}$/.test(e164)) throw new UserError("Enter a full phone number, for example 024 123 4567 or +44 7700 900123.");
  return e164;
}
export function parseEmail(input: unknown): string | null {
  const s = String(input ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(s)) throw new UserError("That email address doesn't look right.");
  return s;
}
export function text(input: unknown, label: string, max = 5000, required = true): string {
  const s = String(input ?? "").replace(/\r\n/g, "\n").trim();
  if (required && !s) throw new UserError(`${label} is required.`);
  if (s.length > max) throw new UserError(`${label} is too long (${max} characters at most).`);
  return s;
}
export function oneOf<T extends string>(input: unknown, options: readonly T[], label: string): T {
  if (!options.includes(input as T)) throw new UserError(`${label} is not one of the choices.`);
  return input as T;
}

// SMS length: GSM-7 text fits 160 characters, or 153 per part when split; anything else is 70 / 67.
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXT = "^{}\\[~]|€";
export function smsParts(s: string) {
  let n = 0;
  for (const c of s) {
    if (GSM.includes(c)) n += 1;
    else if (GSM_EXT.includes(c)) n += 2;
    else return { parts: s.length <= 70 ? 1 : Math.ceil(s.length / 67), chars: s.length, unicode: true };
  }
  return { parts: n <= 160 ? 1 : Math.ceil(n / 153), chars: n, unicode: false };
}

export const METHOD: Record<string, string> = { paystack: "Paystack", momo: "Mobile money", bank: "Bank transfer" };
