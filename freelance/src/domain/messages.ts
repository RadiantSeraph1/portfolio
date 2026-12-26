import type { Env } from "../env";
import { UserError, mode } from "../env";
import { type Row, all, audit, isUnique, must, one, run, settings } from "../lib/db";
import { DAY, date, later, money, now, smsParts, text, today } from "../lib/format";
import { id, sha256 } from "../lib/crypto";
import { sendEmail } from "../providers/email";
import { canSendSms, sendSms, smsReaches } from "../providers/sms";
import { sendWhatsAppTemplate, sendWhatsAppText } from "../providers/whatsapp";
import { ProviderError } from "../providers/shared";
import { notify } from "../providers/push";
import { TEMPLATES, type Purpose, fill, fillParams, placeholders } from "./templates";

export type Channel = "email" | "sms" | "whatsapp";
export const CHANNELS: Channel[] = ["email", "sms", "whatsapp"];
export const CHANNEL_LABEL = { email: "Email", sms: "SMS", whatsapp: "WhatsApp" };

export function addressFor(client: Row, channel: Channel): string | null {
  if (channel === "email") return client.email;
  if (!client.phone) return null;
  if (channel === "sms") return smsReaches(client.phone) ? client.phone : null;
  return client.wa_opt_in_at ? client.phone : null;
}
export const channelsFor = (client: Row) => CHANNELS.filter((c) => addressFor(client, c));
/** Their usual channel, unless it's SMS and there is no approved sender yet: then email if they have one. */
export const pickChannel = (env: Env, client: Row): Channel | null => {
  const usual = addressFor(client, client.preferred_channel) ? (client.preferred_channel as Channel) : channelsFor(client)[0] ?? null;
  return usual === "sms" && !canSendSms(env) && addressFor(client, "email") ? "email" : usual;
};

/** Checked before freezing anything a message has to carry. */
export async function requireReachable(env: Env, clientId: string) {
  const client = await must(env, "Client", "SELECT * FROM clients WHERE id = ?", clientId);
  if (!channelsFor(client).length) throw new UserError(`Add an email address or phone number for ${client.name} first.`);
}

export interface Draft {
  clientId: string; purpose: Purpose; actor: string; projectId?: string | null; versionId?: string; invoiceId?: string;
  milestoneId?: string; paymentId?: string; channel?: Channel; dedupeKey?: string; body?: string; subject?: string;
}

async function facts(env: Env, d: Draft) {
  const client = await must(env, "Client", "SELECT * FROM clients WHERE id = ?", d.clientId);
  const project = d.projectId ? await must(env, "Project", "SELECT * FROM projects WHERE id = ?", d.projectId) : null;
  const vars: Record<string, string> = { name: client.name.split(" ")[0], project: project?.name ?? "your project", link: env.PORTAL_ORIGIN };
  let balance: number | null = null;
  const at = (path: string) => (vars.link = env.PORTAL_ORIGIN + path);
  if (project) at(`/p/${project.id}`);
  if (d.versionId) at(`/d/${(await must(env, "Document", "SELECT document_id FROM document_versions WHERE id = ?", d.versionId)).document_id}`);
  if (d.milestoneId) vars.milestone = (await must(env, "Milestone", "SELECT title FROM milestones WHERE id = ?", d.milestoneId)).title;
  if (d.paymentId) {
    const p = await must(env, "Payment", "SELECT * FROM payment_view WHERE id = ?", d.paymentId);
    Object.assign(vars, { amount: money(p.amount), number: p.receipt_number });
    at(`/r/${p.receipt_id}`);
  } else if (d.invoiceId) {
    const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", d.invoiceId);
    balance = inv.balance;
    Object.assign(vars, { amount: money(inv.balance, inv.currency), number: inv.number ?? "", due: inv.due_on ? date(inv.due_on) : "" });
    at(`/i/${inv.id}`);
  }
  if (d.purpose === "onboarding") vars.link += "#onboarding";
  if (d.purpose === "handover") vars.link += "#handover";
  return { client, vars, balance };
}

function compose(purpose: Purpose, channel: Channel, vars: Record<string, string>) {
  const t = TEMPLATES[purpose];
  if (channel === "email") return { subject: fill(t.subject, vars) || null, body: fill(t.email, vars), params: null };
  const params = channel === "whatsapp" && t.short ? placeholders(t.short).map((k) => vars[k] ?? "") : null;
  return { subject: null, body: fill(t.short, vars), params: params && JSON.stringify(params) };
}

/** Writes a message for Samuel to review. Nothing here sends anything. Returns null when it already exists or can't be addressed. */
export async function draftMessage(env: Env, d: Draft): Promise<string | null> {
  const f = await facts(env, d);
  const channel = d.channel ?? pickChannel(env, f.client);
  const to = channel && addressFor(f.client, channel);
  if (!channel || !to) {
    await audit(env, "system", "message not drafted: no usable address", "client", d.clientId, d.purpose);
    if (d.actor !== "system") throw new UserError(d.channel ? `${f.client.name} can't be reached by ${CHANNEL_LABEL[d.channel]}. Add the address, or record WhatsApp consent.` : `Add an email address or phone number for ${f.client.name} first.`);
    return null;
  }
  const c = compose(d.purpose, channel, f.vars);
  const mid = id();
  try {
    await run(env,
      `INSERT INTO messages (id, client_id, project_id, purpose, channel, recipient, subject, body, params, version_id, invoice_id, invoice_balance, milestone_id, payment_id, dedupe_key, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      mid, d.clientId, d.projectId ?? null, d.purpose, channel, to, d.subject ?? c.subject, d.body ?? c.body, c.params, d.versionId ?? null, d.invoiceId ?? null, f.balance,
      d.milestoneId ?? null, d.paymentId ?? null, d.dedupeKey ?? null, now());
  } catch (e) {
    if (d.dedupeKey && isUnique(e)) return null;
    throw e;
  }
  await audit(env, d.actor, "message drafted", "message", mid, `${d.purpose} by ${channel}`);
  if (d.actor === "system") await notify(env, "A message is waiting for your approval", `/messages/${mid}`);
  return mid;
}

/** Everything Samuel approves. If any of it differs at sending time, the approval no longer fits. */
export async function contentHash(env: Env, m: Row) {
  const version = m.version_id ? (await one(env, "SELECT sha256 FROM document_versions WHERE id = ?", m.version_id))?.sha256 : null;
  return sha256(JSON.stringify([m.id, m.channel, m.recipient, m.subject, m.body, m.params, m.version_id, version, m.invoice_id, m.invoice_balance]));
}

const EDITABLE = ["pending", "approved", "failed"];
export async function editMessage(env: Env, mid: string, form: Row, actor: string) {
  const m = await must(env, "Message", "SELECT * FROM messages WHERE id = ?", mid);
  if (!EDITABLE.includes(m.status)) throw new UserError("This message can't be edited any more.", 409);
  const client = await must(env, "Client", "SELECT * FROM clients WHERE id = ?", m.client_id);
  let { channel, recipient, subject, body, params } = m;
  if (form.channel && form.channel !== m.channel) {
    channel = form.channel as Channel;
    recipient = CHANNELS.includes(channel) ? addressFor(client, channel) : null;
    if (!recipient) throw new UserError(`${client.name} can't be reached that way. Add the address, or record WhatsApp consent.`);
    const f = await facts(env, { clientId: m.client_id, purpose: m.purpose, projectId: m.project_id, versionId: m.version_id, invoiceId: m.invoice_id, milestoneId: m.milestone_id, paymentId: m.payment_id, actor });
    ({ subject, body, params } = compose(m.purpose, channel, f.vars));
    if (m.purpose === "custom") body = m.body;
  } else if (params) {
    // WhatsApp templates are fixed text; only the blanks can change.
    const list = (JSON.parse(params) as string[]).map((_, i) => text(form[`param${i}`], "Each blank", 500).replace(/\s+/g, " "));
    params = JSON.stringify(list);
    body = fillParams(m.purpose, list);
  } else {
    body = text(form.body, "Message", channel === "sms" ? 1500 : 10000);
    if (channel === "email") subject = text(form.subject, "Subject", 200).replace(/\n/g, " ");
  }
  await run(env, "UPDATE messages SET channel=?, recipient=?, subject=?, body=?, params=?, error=NULL WHERE id=? AND status IN ('pending','approved','failed')", channel, recipient, subject, body, params, mid);
  await audit(env, actor, "message edited", "message", mid);
}

/** Why a message should no longer go out, or null if it is still true. */
export async function staleReason(env: Env, m: Row): Promise<string | null> {
  const client = await must(env, "Client", "SELECT * FROM clients WHERE id = ?", m.client_id);
  if (addressFor(client, m.channel) !== m.recipient) return "The client's address changed or consent was withdrawn.";
  if (m.project_id) {
    const p = await one(env, "SELECT status FROM projects WHERE id = ?", m.project_id);
    if (p?.status === "cancelled" && !["custom", "receipt"].includes(m.purpose)) return "The project was cancelled.";
  }
  if (m.version_id) {
    const d = await one(env, "SELECT d.version_id, d.status FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = ?", m.version_id);
    if (d?.version_id !== m.version_id) return "The document was changed after this message was written.";
    if (!["ready", "sent"].includes(d?.status)) return `The document is already ${d?.status}.`;
  }
  if (m.invoice_id && !m.payment_id) {
    const i = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", m.invoice_id);
    if (i.status !== "issued") return i.status === "paid" ? "The invoice is paid." : i.status === "disputed" ? "The invoice is disputed." : `The invoice is ${i.status}.`;
    if (i.balance !== m.invoice_balance) return "The amount owed has changed.";
    if (m.purpose === "reminder" && client.reminders_paused) return "Reminders are paused for this client.";
  }
  if (m.milestone_id && m.purpose === "milestone") {
    const s = await one(env, "SELECT status FROM milestones WHERE id = ?", m.milestone_id);
    if (s?.status !== "submitted") return "The milestone is no longer waiting for review.";
  }
  return null;
}

/** `seen` is the hash of the preview Samuel was looking at; approving anything else is refused. */
export async function approveMessage(env: Env, mid: string, seen: string, actor: string, sendAfter?: string | null) {
  const m = await must(env, "Message", "SELECT * FROM messages WHERE id = ?", mid);
  if (!["pending", "failed"].includes(m.status)) throw new UserError(m.status === "approved" ? "Already approved." : `This message is already ${m.status}.`, 409);
  if ((await contentHash(env, m)) !== seen) throw new UserError("The message changed since you opened it. Read it again, then approve.", 409);
  const stale = await staleReason(env, m);
  if (stale) { await cancelMessage(env, mid, stale); throw new UserError(`Not approved. ${stale}`, 409); }
  if (m.channel === "email" && !m.subject) throw new UserError("Add a subject first.");
  text(m.body, "Message", 10000);
  await run(env, "UPDATE messages SET status='approved', approved_hash=?, approved_at=?, send_after=?, error=NULL WHERE id=? AND status IN ('pending','failed')", seen, now(), sendAfter ?? null, mid);
  await audit(env, actor, "message approved", "message", mid, `hash ${seen.slice(0, 16)}`);
}

export async function cancelMessage(env: Env, mid: string, reason: string, actor = "system") {
  await run(env, "UPDATE messages SET status='cancelled', error=?, approved_hash=NULL WHERE id=? AND status IN ('pending','approved','failed')", reason, mid);
  await audit(env, actor, "message cancelled", "message", mid, reason);
}

async function overLimit(env: Env, m: Row): Promise<string | null> {
  const { limits } = await settings(env);
  // Tells Samuel once, as the count passes four fifths of the limit.
  const warn = (used: number, add: number, limit: number, what: string) => (used < limit * 0.8 && used + add >= limit * 0.8 ? notify(env, `Most of your ${what} limit is used`, "/settings/connections") : null);
  if (m.channel === "email") {
    const sent = (await one<{ n: number }>(env, "SELECT COUNT(*) AS n FROM messages WHERE channel='email' AND by_hand=0 AND sent_at >= ?", today()))!.n;
    if (sent + 1 > limits.emailPerDay) return `Your limit of ${limits.emailPerDay} emails today is reached. Send it tomorrow, or raise the limit in Settings.`;
    await warn(sent, 1, limits.emailPerDay, "daily email");
    return null;
  }
  const used = (await one<{ n: number }>(env, "SELECT COALESCE(SUM(units),0) AS n FROM messages WHERE channel = ? AND by_hand = 0 AND sent_at >= ?", m.channel, now().slice(0, 7)))!.n;
  if (m.channel === "whatsapp") {
    if (used + 1 > limits.whatsappPerMonth) return `Your limit of ${limits.whatsappPerMonth} WhatsApp messages this month is reached.`;
    await warn(used, 1, limits.whatsappPerMonth, "WhatsApp");
    return null;
  }
  const { parts } = smsParts(m.body);
  if (parts > limits.smsPartsPerMessage) return `This text is ${parts} SMS long; your limit is ${limits.smsPartsPerMessage}. Shorten it.`;
  if (used + parts > limits.smsPerMonth) return `Your limit of ${limits.smsPerMonth} SMS this month is reached.`;
  await warn(used, parts, limits.smsPerMonth, "SMS");
  return null;
}

async function dispatch(env: Env, m: Row, client: Row) {
  if (m.channel === "email") return sendEmail(env, { id: m.id, to: m.recipient, subject: m.subject, text: m.body, html: emailHtml(m.body), replyTo: (await settings(env)).business.email });
  if (m.channel === "sms") return sendSms(env, m.recipient, m.body);
  if (m.params) {
    if (mode(env, "WHATSAPP") === "live" && !(await settings(env)).whatsappApproved.includes(m.purpose))
      throw new ProviderError(`Meta hasn't approved the "${m.purpose}" template yet (Settings → WhatsApp). You can still send it by hand.`);
    return sendWhatsAppTemplate(env, m.recipient, m.purpose, JSON.parse(m.params), m.body);
  }
  if (!client.wa_last_inbound_at || client.wa_last_inbound_at < later(-DAY))
    throw new ProviderError("WhatsApp only allows free text within 24 hours of the client's last message. Send it by hand instead.");
  return sendWhatsAppText(env, m.recipient, m.body);
}

/** Sends one approved message, at most once. Safe to call repeatedly and concurrently. */
export async function sendMessage(env: Env, mid: string): Promise<{ ok: boolean; error?: string }> {
  const m = await must(env, "Message", "SELECT * FROM messages WHERE id = ?", mid);
  if (m.status !== "approved") return { ok: false, error: `Message is ${m.status}, not approved.` };
  if (m.send_after && m.send_after > now()) return { ok: false, error: "Scheduled for later." };
  if ((await contentHash(env, m)) !== m.approved_hash) {
    await run(env, "UPDATE messages SET status='pending', approved_hash=NULL WHERE id=? AND status='approved'", mid);
    return { ok: false, error: "The message changed after approval. Approve it again." };
  }
  const stale = await staleReason(env, m);
  if (stale) { await cancelMessage(env, mid, stale); return { ok: false, error: `Not sent. ${stale}` }; }
  const fail = async (error: string) => {
    await run(env, "UPDATE messages SET status='failed', error=? WHERE id=?", error, mid);
    await audit(env, "system", "message failed", "message", mid, error);
    await notify(env, "A message could not be sent", `/messages/${mid}`);
    return { ok: false, error };
  };
  const service = m.channel === "email" ? "EMAIL" : m.channel === "sms" ? "SMS" : "WHATSAPP";
  if (mode(env, service) === "off") return fail(`${CHANNEL_LABEL[m.channel as Channel]} isn't connected yet.`);
  const limit = await overLimit(env, m);
  if (limit) return fail(limit);

  // Only one caller can win this update, so a double tap or an overlapping cron run can't send twice.
  const claimed = await one(env, "UPDATE messages SET status='sending', sending_at=? WHERE id=? AND status='approved' AND approved_hash=? RETURNING id", now(), mid, m.approved_hash);
  if (!claimed) return { ok: false, error: "Already being sent." };
  try {
    const client = await must(env, "Client", "SELECT * FROM clients WHERE id = ?", m.client_id);
    const sent = await dispatch(env, m, client);
    await run(env, "UPDATE messages SET status='sent', sent_at=?, provider_id=?, units=?, error=NULL WHERE id=?", now(), sent.providerId, sent.units, mid);
  } catch (e) {
    if (!(e instanceof ProviderError)) console.error(JSON.stringify({ msg: "send crashed", id: mid, error: String(e) }));
    const text = e instanceof ProviderError ? e.message : "Something went wrong while sending.";
    return fail(e instanceof ProviderError && !e.unknown ? text : `${text} It may still have been delivered, so check with the provider before trying again.`);
  }
  await afterSent(env, m);
  await audit(env, "system", "message sent", "message", mid);
  return { ok: true };
}

/** For when Samuel sends it from his own phone. The same approval and freshness rules apply. */
export async function markSentByHand(env: Env, mid: string, actor: string) {
  const m = await must(env, "Message", "SELECT * FROM messages WHERE id = ?", mid);
  if (!["approved", "failed"].includes(m.status) || m.approved_hash !== (await contentHash(env, m))) throw new UserError("Approve the message first.", 409);
  const stale = await staleReason(env, m);
  if (stale) { await cancelMessage(env, mid, stale); throw new UserError(`Don't send this. ${stale}`, 409); }
  await run(env, "UPDATE messages SET status='sent', by_hand=1, sent_at=?, error=NULL WHERE id=? AND status IN ('approved','failed')", now(), mid);
  await afterSent(env, m);
  await audit(env, actor, "message sent by hand", "message", mid);
}

async function afterSent(env: Env, m: Row) {
  if (m.version_id) await run(env, "UPDATE documents SET status='sent', sent_at=? WHERE version_id=? AND status='ready'", now(), m.version_id);
}

/** Provider delivery reports. A late "sent" never overwrites "delivered". */
export async function recordDelivery(env: Env, providerId: string, outcome: "delivered" | "failed", error?: string) {
  const m = await one(env,
    outcome === "delivered"
      ? "UPDATE messages SET status='delivered', error=NULL WHERE provider_id=? AND status IN ('sent','failed') AND by_hand=0 RETURNING id"
      : "UPDATE messages SET status='failed', error=?2 WHERE provider_id=?1 AND status='sent' RETURNING id",
    ...(outcome === "delivered" ? [providerId] : [providerId, error ?? "The provider could not deliver it."]));
  if (m && outcome === "failed") {
    await audit(env, "provider", "delivery failed", "message", m.id, error);
    await notify(env, "A message was not delivered", `/messages/${m.id}`);
  }
  return m?.id as string | undefined;
}

export const waitingMessages = (env: Env) =>
  all(env, "SELECT m.*, c.name AS client_name FROM messages m JOIN clients c ON c.id = m.client_id WHERE m.status IN ('pending','failed') ORDER BY m.created_at DESC");

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export function emailHtml(body: string) {
  const paras = esc(body).split(/\n{2,}/).map((p) =>
    `<p style="margin:0 0 16px">${p.replace(/\n/g, "<br>").replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:#1b1a17;font-weight:600">${u}</a>`)}</p>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Samuel Maclar</title></head><body style="margin:0;background:#ffffff"><div style="max-width:560px;margin:0 auto;padding:32px 20px;font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1b1a17">${paras.join("")}<p style="margin:28px 0 0;padding-top:16px;border-top:1px solid #e2dfd8;color:#5e594f;font-size:14px">Samuel Maclar, full-stack developer<br><a href="https://samuelmaclar.com" style="color:#5e594f">samuelmaclar.com</a></p></div></body></html>`;
}
