import type { Env } from "./env";
import { mode } from "./env";
import { all, audit, one, run } from "./lib/db";
import { DAY, HOUR, MIN, later, now, today } from "./lib/format";
import { recordDelivery, sendMessage } from "./domain/messages";
import { settleCheckout } from "./domain/invoices";
import { billMaintenance } from "./domain/projects";
import { draftReminders } from "./domain/reminders";
import { smsBalance, smsStatus } from "./providers/sms";
import { notify } from "./providers/push";

/** The free plan allows 50 database queries per run. */
const QUERIES = 50;
/** The most queries one item of each kind can take. test/limits.test.ts checks these. */
export const COST = { send: 22, settle: 36, small: 8, daily: 12 };
export type Room = (cost: number) => boolean;

/** Wraps the database so a run knows how many queries it has left, and stops before the plan stops it. */
function metered(env: Env): [Env, Room] {
  let used = 0;
  const DB = { prepare: (sql: string) => (used++, env.DB.prepare(sql)), batch: (s: D1PreparedStatement[]) => env.DB.batch(s) } as unknown as D1Database;
  return [new Proxy(env, { get: (e, k) => (k === "DB" ? DB : Reflect.get(e, k)) }), (cost) => used + cost <= QUERIES];
}

/**
 * Runs every minute and does as much as fits. Whatever is left waits for the next minute.
 * The step that goes first changes each minute, so a long queue in one can't starve the others.
 */
export async function scheduled(raw: Env, minute = Math.floor(Date.now() / MIN)) {
  const [env, room] = metered(raw);
  const each = async (name: string, cost: number, rows: () => Promise<Record<string, any>[]>, f: (r: Record<string, any>) => Promise<unknown>) => {
    if (!room(cost + 1)) return;
    try {
      for (const r of await rows()) {
        if (!room(cost)) return;
        try { await f(r); } catch (e) { console.error(JSON.stringify({ msg: "cron item failed", step: name, error: String(e) })); }
      }
    } catch (e) { console.error(JSON.stringify({ msg: "cron step failed", step: name, error: String(e) })); }
  };
  const steps = [
    () => each("send", COST.send, () => all(env, "SELECT id FROM messages WHERE status='approved' AND send_after IS NOT NULL AND send_after <= ? ORDER BY send_after LIMIT 5", now()), (m) => sendMessage(env, m.id)),
    // Catches payments whose webhook never arrived. Each is asked about every ten minutes at most.
    () => mode(env, "PAYSTACK") === "off" ? null : each("paystack", COST.settle, () => all(env,
      "SELECT reference FROM checkouts WHERE status='open' AND created_at < ? AND created_at > ? AND COALESCE(checked_at,'') < ? ORDER BY COALESCE(checked_at,'') LIMIT 5", later(-5 * MIN), later(-2 * DAY), later(-10 * MIN)), async (c) => {
      await run(env, "UPDATE checkouts SET checked_at=? WHERE reference=?", now(), c.reference);
      await settleCheckout(env, c.reference);
    }),
    // The worker died mid-send. We can't know whether it went out, so a person decides.
    () => each("stuck", COST.small, () => all(env, "SELECT id FROM messages WHERE status='sending' AND sending_at < ? LIMIT 5", later(-10 * MIN)), async (m) => {
      if (!(await one(env, "UPDATE messages SET status='failed', error='Sending was interrupted. It may have been delivered, so check with the provider before trying again.' WHERE id=? AND status='sending' RETURNING id", m.id))) return;
      await audit(env, "system", "send interrupted", "message", m.id);
      await notify(env, "A message needs checking", `/messages/${m.id}`);
    }),
    () => mode(env, "SMS") !== "live" ? null : each("sms reports", COST.small, () => all(env,
      "SELECT id, provider_id FROM messages WHERE channel='sms' AND status='sent' AND by_hand=0 AND sent_at > ? AND COALESCE(checked_at,'') < ? ORDER BY COALESCE(checked_at,'') LIMIT 5", later(-2 * DAY), later(-10 * MIN)), async (m) => {
      await run(env, "UPDATE messages SET checked_at=? WHERE id=?", now(), m.id);
      const s = await smsStatus(env, m.provider_id);
      if (s) await recordDelivery(env, m.provider_id, s);
    }),
    () => daily(env, room),
  ];
  const first = minute % steps.length;
  for (const step of [...steps.slice(first), ...steps.slice(0, first)]) await step();
  if (minute % 60 === 0 && room(3)) await env.DB.batch([
    env.DB.prepare("DELETE FROM login_codes WHERE expires_at < ?").bind(later(-DAY)),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now()),
    env.DB.prepare("DELETE FROM rate_limits WHERE resets_at < ?").bind(later(-HOUR)),
  ]);
}

const LOW_SMS = 50;
async function lowBalance(env: Env) {
  if (mode(env, "SMS") !== "live") return null;
  const b = await smsBalance(env);
  if (b && b.balance + b.bonus < LOW_SMS) await notify(env, "Your SMS credit is running low", "/settings/connections");
  return null;
}
/** Once a day from 08:00 Ghana time. A long list carries on next minute from where it stopped. */
async function daily(env: Env, room: Room) {
  if (new Date().getUTCHours() < 8 || !room(2 * COST.daily)) return;
  const row = await one<{ value: string }>(env, "SELECT value FROM settings WHERE key='daily'");
  let at = row ? (JSON.parse(row.value) as { day: string; job: number; after: string }) : null;
  if (at?.day !== today()) at = { day: today(), job: 0, after: "" };
  const jobs = [billMaintenance, draftReminders, lowBalance], start = JSON.stringify(at);
  while (at.job < jobs.length && room(COST.daily)) {
    let next: string | null = null;
    try { next = await jobs[at.job]!(env, at.after, room); } catch (e) { console.error(JSON.stringify({ msg: "daily job failed", job: at.job, error: String(e) })); }
    if (next === null) at = { ...at, job: at.job + 1, after: "" };
    else { at = { ...at, after: next }; break; }
  }
  if (JSON.stringify(at) !== start || !row) await run(env, "INSERT INTO settings (key, value) VALUES ('daily', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(at));
}
