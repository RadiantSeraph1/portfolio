import type { Env } from "./env";
import { mode } from "./env";
import { all, audit, one, run } from "./lib/db";
import { DAY, HOUR, MIN, later, now, today } from "./lib/format";
import { recordDelivery, sendMessage } from "./domain/messages";
import { settleCheckout } from "./domain/invoices";
import { billMaintenance } from "./domain/projects";
import { draftReminders } from "./domain/reminders";
import { smsStatus } from "./providers/sms";
import { notify } from "./providers/push";

/** Every ten minutes. Each step stands alone, so one failing provider doesn't hold up the rest. */
export async function scheduled(env: Env) {
  const step = async (name: string, f: () => Promise<unknown>) => {
    try { await f(); } catch (e) { console.error(JSON.stringify({ msg: "cron step failed", step: name, error: String(e) })); }
  };
  await step("send", async () => {
    for (const m of await all(env, "SELECT id FROM messages WHERE status='approved' AND send_after IS NOT NULL AND send_after <= ? ORDER BY send_after LIMIT 20", now())) await sendMessage(env, m.id);
  });
  await step("stuck", async () => {
    // The worker died mid-send. We can't know whether it went out, so a person decides.
    for (const m of await all(env, "UPDATE messages SET status='failed', error='Sending was interrupted. It may have been delivered, so check with the provider before trying again.' WHERE status='sending' AND sending_at < ? RETURNING id", later(-10 * MIN))) {
      await audit(env, "system", "send interrupted", "message", m.id);
      await notify(env, "A message needs checking", `/messages/${m.id}`);
    }
  });
  await step("paystack", async () => {
    // Catches payments whose webhook never arrived.
    if (mode(env, "PAYSTACK") === "off") return;
    for (const c of await all(env, "SELECT reference FROM checkouts WHERE status='open' AND created_at < ? AND created_at > ? ORDER BY created_at DESC LIMIT 20", later(-5 * MIN), later(-2 * DAY))) await settleCheckout(env, c.reference);
  });
  await step("sms reports", async () => {
    if (mode(env, "SMS") !== "live") return;
    for (const m of await all(env, "SELECT provider_id FROM messages WHERE channel='sms' AND status='sent' AND by_hand=0 AND sent_at > ? ORDER BY sent_at DESC LIMIT 20", later(-2 * DAY))) {
      const s = await smsStatus(env, m.provider_id);
      if (s) await recordDelivery(env, m.provider_id, s);
    }
  });
  // Once a day, from 08:00 Ghana time. The marker is only written after both have run, and both are safe to repeat.
  if (new Date().getUTCHours() >= 8 && !(await one(env, "SELECT 1 AS x FROM settings WHERE key='last-daily' AND value=?", JSON.stringify(today())))) {
    let ok = true;
    for (const f of [billMaintenance, draftReminders]) await step(f.name, () => f(env).catch((e) => { ok = false; throw e; }));
    if (ok) await run(env, "INSERT INTO settings (key, value) VALUES ('last-daily', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(today()));
  }
  await step("tidy", () => env.DB.batch([
    env.DB.prepare("DELETE FROM login_codes WHERE expires_at < ?").bind(later(-DAY)),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now()),
    env.DB.prepare("DELETE FROM rate_limits WHERE resets_at < ?").bind(later(-HOUR)),
  ]));
}
