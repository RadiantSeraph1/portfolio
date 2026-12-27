import { type Context, Hono } from "hono";
import type { App } from "./auth";
import type { Env } from "./env";
import { audit, one, run } from "./lib/db";
import { now } from "./lib/format";
import { id, safeEqual, sha256 } from "./lib/crypto";
import { getReceivedEmail, sendEmail, verifyResend } from "./providers/email";
import { verifyMeta } from "./providers/whatsapp";
import { verifyPaystack } from "./providers/paystack";
import { notify } from "./providers/push";
import { emailHtml } from "./domain/email";
import { recordDelivery } from "./domain/messages";
import { recordRefund, setDisputed, settleCheckout } from "./domain/invoices";

const LIMIT = 512 * 1024;
async function rawBody(c: Context<App>) {
  if (Number(c.req.header("content-length") ?? 0) > LIMIT) return null;
  const raw = await c.req.text();
  return raw.length > LIMIT ? null : raw;
}
/**
 * Runs `work` once per event. The event is only marked finished afterwards, so if we crash the provider's
 * retry does the work again, and every handler is written to be safe when repeated.
 */
async function once(env: Env, provider: string, eventId: string, type: string, work: () => Promise<string>) {
  if (await one(env, "SELECT 1 AS x FROM webhook_events WHERE provider=? AND event_id=?", provider, eventId)) return "duplicate";
  const result = await work();
  await run(env, "INSERT INTO webhook_events (provider, event_id, type, result, received_at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING", provider, eventId, type, result, now());
  return result;
}

export const webhooks = new Hono<App>();

webhooks.post("/paystack", async (c) => {
  const raw = await rawBody(c);
  if (raw === null || !(await verifyPaystack(c.env, c.req.raw.headers, raw))) return c.text("invalid signature", 401);
  const e = JSON.parse(raw) as { event: string; data: any };
  const reference: string | undefined = e.data?.reference ?? e.data?.transaction_reference ?? e.data?.transaction?.reference;
  const payment = () => one(c.env, "SELECT * FROM payments WHERE method='paystack' AND upper(reference)=upper(?)", reference ?? "");
  const result = await once(c.env, "paystack", await sha256(raw), e.event, async () => {
    switch (e.event) {
      case "charge.success":
        return reference ? settleCheckout(c.env, reference) : "no reference";
      case "refund.processed": {
        const p = await payment();
        if (!p) return "unknown payment";
        await recordRefund(c.env, p.id, Number(e.data.amount), `paystack-refund-${e.data.id ?? e.data.refund_reference ?? reference}`, "Refunded through Paystack", "paystack");
        return "refund recorded";
      }
      case "charge.dispute.create":
      case "charge.dispute.resolve": {
        const p = await payment();
        if (!p) return "unknown payment";
        const opened = e.event === "charge.dispute.create";
        await setDisputed(c.env, p.invoice_id, opened, "paystack");
        await notify(c.env, opened ? "A payment was disputed" : "A payment dispute was closed", `/invoices/${p.invoice_id}`);
        return "dispute recorded";
      }
      default:
        return "ignored";
    }
  });
  return c.text(result);
});

webhooks.post("/resend", async (c) => {
  const raw = await rawBody(c);
  if (raw === null || !(await verifyResend(c.env, c.req.raw.headers, raw))) return c.text("invalid signature", 401);
  const e = JSON.parse(raw) as { type: string; data: any };
  const result = await once(c.env, "resend", c.req.header("svix-id")!, e.type, async () => {
    const mid = e.data?.email_id as string;
    if (e.type === "email.delivered") { await recordDelivery(c.env, mid, "delivered"); return "delivered"; }
    if (["email.bounced", "email.failed", "email.suppressed"].includes(e.type)) {
      await recordDelivery(c.env, mid, "failed", `Email ${e.type.slice(6)}: ${String(e.data?.bounce?.message ?? "the address may be wrong").slice(0, 200)}`);
      return "failed";
    }
    if (e.type === "email.complained") { await audit(c.env, "resend", "marked as spam", "message", mid); return "complaint"; }
    if (e.type === "email.received") return forwardReply(c.env, mid);
    return "ignored";
  });
  return c.text(result);
});

/** A client's reply goes to Samuel's own inbox and into the client's notes. */
async function forwardReply(env: Env, emailId: string) {
  const mail = await getReceivedEmail(env, emailId);
  const from = /<([^>]+)>/.exec(mail.from)?.[1] ?? mail.from;
  const text = mail.text ?? (mail.html ?? "").replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ");
  const files = mail.attachments?.length ? `\n\n[${mail.attachments.length} attachment(s): ${mail.attachments.map((a) => a.filename).join(", ")}. Open them in Resend → Receiving.]` : "";
  const client = await one(env, "SELECT id FROM clients WHERE lower(email)=?", from.toLowerCase());
  // Forward first: it carries an idempotency key, so a retry can't deliver it twice.
  if (env.FORWARD_TO) {
    const body = `From: ${mail.from}\n\n${text}${files}`;
    const subject = `Fwd: ${mail.subject ?? "(no subject)"}`;
    await sendEmail(env, { id: `fwd-${emailId}`, to: env.FORWARD_TO, subject, text: body, html: emailHtml({ subject, body }), replyTo: from });
  }
  if (client) await run(env, "INSERT INTO notes (id, client_id, kind, body, created_at) VALUES (?,?,'reply',?,?) ON CONFLICT DO NOTHING", `mail-${emailId}`, client.id, `${mail.subject ?? ""}\n${text}${files}`.trim().slice(0, 5000), now());
  return client ? "forwarded and filed" : "forwarded";
}

webhooks.get("/whatsapp", async (c) => {
  const ok = c.req.query("hub.mode") === "subscribe" && !!c.env.META_VERIFY_TOKEN && (await safeEqual(c.req.query("hub.verify_token") ?? "", c.env.META_VERIFY_TOKEN));
  return ok ? c.text(c.req.query("hub.challenge") ?? "") : c.text("forbidden", 403);
});
webhooks.post("/whatsapp", async (c) => {
  const raw = await rawBody(c);
  if (raw === null || !(await verifyMeta(c.env, c.req.header("x-hub-signature-256") ?? null, raw))) return c.text("invalid signature", 401);
  const values: any[] = (JSON.parse(raw).entry ?? []).flatMap((e: any) => (e.changes ?? []).map((x: any) => x.value));
  for (const s of values.flatMap((v) => v.statuses ?? [])) {
    await once(c.env, "whatsapp", `${s.id}:${s.status}`, "status", async () => {
      if (s.status === "delivered" || s.status === "read") await recordDelivery(c.env, s.id, "delivered");
      if (s.status === "failed") await recordDelivery(c.env, s.id, "failed", `WhatsApp: ${s.errors?.[0]?.title ?? "not delivered"}`);
      return s.status;
    });
  }
  for (const m of values.flatMap((v) => v.messages ?? [])) {
    await once(c.env, "whatsapp", m.id, "message", async () => {
      const client = await one(c.env, "SELECT id FROM clients WHERE phone=?", `+${m.from}`);
      if (!client) return "unknown number";
      const body = String(m.text?.body ?? `[${m.type}]`).slice(0, 5000);
      const stop = /^\s*(stop|unsubscribe)\s*$/i.test(body);
      await run(c.env, `UPDATE clients SET wa_last_inbound_at=?${stop ? ", wa_opt_in_at=NULL" : ""} WHERE id=?`, now(), client.id);
      await run(c.env, "INSERT INTO notes (id, client_id, kind, body, created_at) VALUES (?,?,'reply',?,?)", id(), client.id, `WhatsApp: ${body}`, now());
      if (stop) await audit(c.env, `client:${client.id}`, "WhatsApp consent withdrawn", "client", client.id);
      await notify(c.env, "A client replied on WhatsApp", `/clients/${client.id}`);
      return stop ? "opted out" : "filed";
    });
  }
  return c.text("ok");
});
