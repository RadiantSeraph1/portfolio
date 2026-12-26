import type { Env } from "../env";
import { mode } from "../env";
import { smsParts } from "../lib/format";
import { type Sent, ProviderError, mockSend, call } from "./shared";

// mNotify's local endpoint only reaches these countries and silently drops the rest.
const REACHABLE = ["+233", "+221", "+225"];
export const smsReaches = (phone: string) => REACHABLE.some((p) => phone.startsWith(p));
const local = (phone: string) => (phone.startsWith("+233") ? "0" + phone.slice(4) : phone.slice(1));
const url = (env: Env, path: string) => `https://api.mnotify.com/api/${path}?key=${encodeURIComponent(env.MNOTIFY_API_KEY ?? "")}`;

interface SendResult { status: string; message?: string; summary?: { _id: string; total_sent: number; total_rejected?: number; credit_used?: number } }
async function post(env: Env, path: string, payload: object, fallbackUnits: number): Promise<Sent> {
  const r = await call<SendResult>("mNotify", url(env, path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (r.status !== "success" || !r.summary || r.summary.total_sent < 1) throw new ProviderError(`mNotify didn't send it: ${r.message ?? "no reason given"}`);
  return { providerId: r.summary._id, units: r.summary.credit_used ?? fallbackUnits };
}

/** Whether ordinary texts can go out: live needs a sender ID mNotify has approved. */
export const canSendSms = (env: Env) => mode(env, "SMS") === "mock" || (mode(env, "SMS") === "live" && !!env.SMS_SENDER);

export async function sendSms(env: Env, to: string, message: string, sender = env.SMS_SENDER): Promise<Sent> {
  const { parts } = smsParts(message);
  if (!smsReaches(to)) throw new ProviderError("mNotify only delivers to Ghana, Senegal and Côte d'Ivoire. Use email or WhatsApp for this number.");
  if (mode(env, "SMS") === "mock") return mockSend(env, "sms", to, null, message, parts);
  if (!sender) throw new ProviderError("Texts to clients aren't switched on yet: mNotify hasn't approved a sender for them. Open \"Use another channel\" below to send this by email or WhatsApp.");
  return post(env, "sms/quick", { recipient: [local(to)], sender, message, is_schedule: false, schedule_date: "" }, parts);
}

/** Codes must use mNotify's OTP endpoint and an OTP-approved sender; mNotify writes the wording. */
export async function sendSmsCode(env: Env, to: string, code: string): Promise<Sent> {
  if (mode(env, "SMS") === "mock") return mockSend(env, "sms-code", to, null, `Your code is ${code}. Do not share with anyone.`, 1);
  if (!env.SMS_OTP_SENDER) throw new ProviderError("No approved OTP sender ID is set.");
  return post(env, "send/otp", { recipient: local(to), sender: env.SMS_OTP_SENDER, code }, 1);
}

export async function smsBalance(env: Env): Promise<{ balance: number; bonus: number } | null> {
  const m = mode(env, "SMS");
  if (m === "mock") return { balance: 500, bonus: 0 };
  if (m === "off") return null;
  return call("mNotify", url(env, "balance/sms"), {});
}

/** mNotify has no webhook, so the scheduled job asks for the report. */
export async function smsStatus(env: Env, campaignId: string): Promise<"delivered" | "failed" | null> {
  const r = await call<{ report?: { status: string }[] }>("mNotify", url(env, `campaign/${encodeURIComponent(campaignId)}`), {});
  const s = r.report?.[0]?.status?.toUpperCase();
  if (s === "DELIVERED") return "delivered";
  return s && ["UNDELIVERED", "FAILED", "REJECTED", "EXPIRED"].includes(s) ? "failed" : null;
}
