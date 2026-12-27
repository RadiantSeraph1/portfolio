import type { Env } from "../env";
import { UserError } from "../env";
import { now } from "./format";
import type { Wording } from "../domain/templates";

export type Row = Record<string, any>;
export const one = <T = Row>(env: Env, sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).first<T>();
export const all = async <T = Row>(env: Env, sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<T>()).results;
export const run = (env: Env, sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
export const stmt = (env: Env, sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args);
export async function must<T = Row>(env: Env, what: string, sql: string, ...args: unknown[]): Promise<T> {
  const row = await one<T>(env, sql, ...args);
  if (!row) throw new UserError(`${what} not found.`, 404);
  return row;
}

/** Actors: "samuel" or another admin's key, "client:<id>", "shortcut:<token name>", "system", or a provider name. */
export const auditStmt = (env: Env, actor: string, action: string, entity: string, entityId: string, detail?: string) =>
  stmt(env, "INSERT INTO audit_log (at, actor, action, entity, entity_id, detail) VALUES (?,?,?,?,?,?)", now(), actor, action, entity, entityId, detail ?? null);
export const audit = (...a: Parameters<typeof auditStmt>) => auditStmt(...a).run();

export const isUnique = (e: unknown) => e instanceof Error && /UNIQUE constraint/i.test(e.message);

/**
 * Document numbers: INV-2026-0001. The counter only moves when `guard` finds the row still waiting for a number,
 * and it shares a transaction with the statement that uses it, so numbers have no gaps or repeats.
 */
export function nextNumber(env: Env, prefix: string, guardSql: string, ...guardArgs: unknown[]) {
  const key = `${prefix}-${now().slice(0, 4)}`;
  return {
    bump: stmt(env, `INSERT INTO counters (key, value) SELECT ?, 1 WHERE EXISTS (${guardSql}) ON CONFLICT (key) DO UPDATE SET value = value + 1`, key, ...guardArgs),
    /** SQL expression for the number just taken. */
    expr: `(SELECT key || '-' || printf('%04d', value) FROM counters WHERE key = '${key}')`,
  };
}

const RATE_MESSAGE = "Too many attempts. Wait a few minutes and try again.";
export async function rateLimit(env: Env, key: string, limit: number, windowMs: number) {
  const t = now();
  const r = await one<{ count: number }>(env,
    `INSERT INTO rate_limits (key, count, resets_at) VALUES (?1, 1, ?2)
     ON CONFLICT (key) DO UPDATE SET count = CASE WHEN resets_at <= ?3 THEN 1 ELSE count + 1 END,
       resets_at = CASE WHEN resets_at <= ?3 THEN ?2 ELSE resets_at END RETURNING count`,
    key, new Date(Date.now() + windowMs).toISOString(), t);
  if (r!.count > limit) throw new UserError(RATE_MESSAGE, 429);
}

export interface Settings {
  business: { name: string; address: string; phone: string; email: string; footer: string };
  payTo: { momo: string; bank: string };
  reminders: ReminderPlan;
  limits: { emailPerDay: number; smsPerMonth: number; smsPartsPerMessage: number; whatsappPerMonth: number; authSmsPerDay: number };
  whatsappApproved: string[];
  /** Changed standard messages; anything missing uses the built-in text. */
  wording: Wording;
  /** Rewrites an AI suggested, waiting for a yes. */
  wordingIdeas: Wording;
  onboarding: string[];
  handover: string[];
  terms: string;
  termsReviewed: boolean;
}
export interface ReminderPlan { before: number[]; after: number[]; max: number }

export const DEFAULTS: Settings = {
  business: { name: "Samuel Maclar", address: "Ghana", phone: "", email: "hello@samuelmaclar.com", footer: "" },
  payTo: { momo: "", bank: "" },
  reminders: { before: [3], after: [1, 7, 14], max: 4 },
  limits: { emailPerDay: 80, smsPerMonth: 200, smsPartsPerMessage: 3, whatsappPerMonth: 200, authSmsPerDay: 30 },
  whatsappApproved: [],
  wording: {},
  wordingIdeas: {},
  onboarding: [
    "Logo files and brand colours",
    "Text and photos for each page",
    "Two or three websites you like, and why",
    "Who should get enquiries from the site (name, email, phone)",
    "Domain name: do you own one, and where was it bought?",
  ],
  handover: [
    "Domain is registered in the client's name",
    "Hosting account belongs to the client",
    "Admin logins handed to the client",
    "Source files and design files shared",
    "Walkthrough of the finished work done",
  ],
  terms: [
    "1. The work. Samuel Maclar (“the developer”) will deliver the work described above. Anything not listed is outside this agreement and will be quoted separately.",
    "2. Payment. Payments fall due as set out in the payment schedule. Work on a stage starts once the payment before it has been received. Domain, hosting and other third-party charges are billed separately at the amounts shown.",
    "3. Client input. The client will provide content, access and feedback in good time. Delays in providing these move the delivery dates by the same length.",
    "4. Review. The client reviews each milestone in the client portal and either approves it or asks for changes. Changes beyond the agreed work are quoted separately.",
    "5. Ownership. Once all payments are received, the client owns the finished work. Domains, hosting and production accounts are held in the client's own name.",
    "6. Cancellation. Either side may cancel in writing. The client pays for work completed up to that date; anything paid beyond that is refunded.",
    "7. Confidentiality. Each side keeps the other's private information private.",
    "8. Law. This agreement is governed by the laws of Ghana.",
  ].join("\n\n"),
  termsReviewed: false,
};

export async function settings(env: Env): Promise<Settings> {
  const rows = await all<{ key: string; value: string }>(env, "SELECT key, value FROM settings");
  const saved = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  return { ...DEFAULTS, ...saved } as Settings;
}
export const saveSetting = <K extends keyof Settings>(env: Env, key: K, value: Settings[K]) =>
  run(env, "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
