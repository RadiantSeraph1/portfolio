import type { Env } from "../env";
import { UserError } from "../env";
import { type ReminderPlan, type Row, all, audit, run, settings } from "../lib/db";
import { daysBetween, today } from "../lib/format";
import { COST, type Room } from "../cron";
import { draftMessage } from "./messages";

/** Hard limits, whatever a client's own schedule says. */
export const CAPS = { max: 6, minGap: 2, before: 30, after: 90 };

export function parsePlan(form: Row): ReminderPlan {
  const days = (v: unknown, label: string, limit: number) => {
    const s = String(v ?? "").trim();
    const list = s ? s.split(/[,\s]+/).map(Number) : [];
    if (list.some((n) => !Number.isInteger(n) || n < 0 || n > limit)) throw new UserError(`${label}: use whole days up to ${limit}, separated by commas.`);
    return [...new Set(list)].sort((a, b) => a - b);
  };
  const plan = { before: days(form.before, "Days before", CAPS.before), after: days(form.after, "Days after", CAPS.after), max: Number(form.max) };
  if (!Number.isInteger(plan.max) || plan.max < 0 || plan.max > CAPS.max) throw new UserError(`At most ${CAPS.max} reminders per invoice.`);
  const all = [...plan.before.map((n) => -n), ...plan.after].sort((a, b) => a - b);
  if (all.some((n, i) => i > 0 && n - all[i - 1]! < CAPS.minGap)) throw new UserError(`Leave at least ${CAPS.minGap} days between reminders.`);
  return plan;
}

export async function setReminders(env: Env, cid: string, plan: ReminderPlan, actor: string) {
  await run(env, "UPDATE clients SET reminders=? WHERE id=?", JSON.stringify(plan), cid);
  await audit(env, actor, "reminder schedule changed", "client", cid);
}
export async function pauseReminders(env: Env, cid: string, paused: boolean, actor: string) {
  await run(env, "UPDATE clients SET reminders_paused=? WHERE id=?", paused ? 1 : 0, cid);
  if (paused) await run(env, "UPDATE messages SET status='cancelled', approved_hash=NULL, error='Reminders were paused.' WHERE client_id=? AND purpose='reminder' AND status IN ('pending','approved','failed')", cid);
  await audit(env, actor, paused ? "reminders paused" : "reminders resumed", "client", cid);
}

/** The scheduled day this invoice is at, allowing one missed day. */
export function dueOffset(plan: ReminderPlan, dueOn: string, on = today()): number | null {
  const offset = daysBetween(dueOn, on);
  const days = [...plan.before.map((n) => -n), ...plan.after];
  return days.includes(offset) ? offset : days.includes(offset - 1) ? offset - 1 : null;
}

/** Writes the reminders due today, from the invoice after `after`. Returns where it stopped, or null when all are done. */
export async function draftReminders(env: Env, after = "", room: Room = () => true): Promise<string | null> {
  const { reminders: fallback } = await settings(env);
  const rows = await all(env,
    `SELECT i.id, i.client_id, i.project_id, i.due_on, c.reminders,
       (SELECT COUNT(*) FROM messages m WHERE m.invoice_id = i.id AND m.purpose='reminder' AND m.status IN ('sent','delivered')) AS sent,
       (SELECT COUNT(*) FROM messages m WHERE m.invoice_id = i.id AND m.purpose IN ('reminder','invoice') AND m.status IN ('pending','approved','sending')) AS open
     FROM invoice_view i JOIN clients c ON c.id = i.client_id
     WHERE i.status='issued' AND i.balance > 0 AND c.reminders_paused = 0 AND c.status != 'archived' AND COALESCE(i.project_status,'active') IN ('active','completed') AND i.id > ? ORDER BY i.id`, after);
  for (const r of rows) {
    const plan: ReminderPlan = r.reminders ? JSON.parse(r.reminders) : fallback;
    const offset = dueOffset(plan, r.due_on);
    if (offset === null || r.open || r.sent >= Math.min(plan.max, CAPS.max)) continue;
    if (!room(COST.daily)) return after;
    try { await draftMessage(env, { clientId: r.client_id, projectId: r.project_id, purpose: "reminder", invoiceId: r.id, actor: "system", dedupeKey: `reminder:${r.id}:${offset}` }); }
    catch (e) { console.error(JSON.stringify({ msg: "reminder failed", invoice: r.id, error: String(e) })); }
    after = r.id;
  }
  return null;
}
