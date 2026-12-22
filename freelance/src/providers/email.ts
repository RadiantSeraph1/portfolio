import type { Env } from "../env";
import { mode } from "../env";
import { hmac, safeEqual, unb64, b64url } from "../lib/crypto";
import { type Sent, mockSend, call } from "./shared";

export async function sendEmail(env: Env, m: { id: string; to: string; subject: string; text: string; html: string; replyTo?: string }): Promise<Sent> {
  if (mode(env, "EMAIL") === "mock") return mockSend(env, "email", m.to, m.subject, m.text);
  const r = await call<{ id: string }>("Resend", "https://api.resend.com/emails", {
    method: "POST",
    // The key makes a retry of the same message a no-op at Resend's end.
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": m.id },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [m.to], subject: m.subject, text: m.text, html: m.html, reply_to: m.replyTo }),
  });
  return { providerId: r.id, units: 0 };
}

export interface ReceivedEmail { from: string; subject: string; text: string | null; html: string | null; attachments: { filename: string }[]; reply_to?: string[] }
export const getReceivedEmail = (env: Env, emailId: string) =>
  call<ReceivedEmail>("Resend", `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, { headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` } });

/** Resend signs with Svix: HMAC-SHA256 over "id.timestamp.body". */
export async function verifyResend(env: Env, headers: Headers, raw: string, nowSec = Date.now() / 1000) {
  const id = headers.get("svix-id"), ts = headers.get("svix-timestamp"), sigs = headers.get("svix-signature");
  if (!env.RESEND_WEBHOOK_SECRET || !id || !ts || !sigs || !(Math.abs(nowSec - Number(ts)) <= 300)) return false;
  const mac = b64url(await hmac("SHA-256", unb64(env.RESEND_WEBHOOK_SECRET.replace(/^whsec_/, "")), `${id}.${ts}.${raw}`));
  for (const s of sigs.split(" ")) {
    const [v, sig] = s.split(",");
    if (v === "v1" && sig && (await safeEqual(b64url(unb64(sig)), mac))) return true;
  }
  return false;
}
