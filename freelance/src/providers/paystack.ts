import type { Env } from "../env";
import { mode, UserError } from "../env";
import { hmac, hex, safeEqual } from "../lib/crypto";
import { one } from "../lib/db";
import { call } from "./shared";

function key(env: Env) {
  const k = env.PAYSTACK_SECRET_KEY ?? "";
  // A live key outside production, or a test key in production, is always a configuration mistake.
  if (env.ENVIRONMENT === "production" ? !k.startsWith("sk_live_") : !k.startsWith("sk_test_"))
    throw new UserError("Online payment is not set up correctly. Please use mobile money or bank transfer.");
  return { Authorization: `Bearer ${k}`, "Content-Type": "application/json" };
}

export async function startCheckout(env: Env, p: { reference: string; email: string; amount: number; currency: string; invoiceNumber: string }): Promise<string> {
  if (mode(env, "PAYSTACK") === "mock") return `${env.PORTAL_ORIGIN}/mock-checkout/${p.reference}`;
  const r = await call<{ data: { authorization_url: string } }>("Paystack", "https://api.paystack.co/transaction/initialize", {
    method: "POST", headers: key(env),
    body: JSON.stringify({
      reference: p.reference, email: p.email, amount: p.amount, currency: p.currency,
      callback_url: `${env.PORTAL_ORIGIN}/pay/return`, metadata: { invoice: p.invoiceNumber },
    }),
  });
  return r.data.authorization_url;
}

export interface Verified { status: string; reference: string; amount: number; currency: string; fees: number }
/** Asks Paystack directly. This, not a redirect or a webhook body, is what counts as proof of payment. */
export async function verifyTransaction(env: Env, reference: string): Promise<Verified> {
  if (mode(env, "PAYSTACK") === "mock") {
    const c = await one(env, "SELECT * FROM checkouts WHERE reference = ?", reference);
    const paid = await one(env, "SELECT 1 AS x FROM settings WHERE key = ?", `mock-paid:${reference}`);
    return { status: paid && c ? "success" : "abandoned", reference, amount: c?.amount ?? 0, currency: "GHS", fees: Math.round((c?.amount ?? 0) * 0.0195) };
  }
  const r = await call<{ data: Verified }>("Paystack", `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: key(env) });
  return { ...r.data, fees: r.data.fees ?? 0 };
}

/**
 * Paystack sends a timestamped `Paystack-Signature` (keyed with the webhook signing secret) and, for older
 * integrations, `x-paystack-signature` (keyed with the API secret key). Once a signing secret is configured only
 * the timestamped one is accepted, so an old captured event cannot be replayed.
 */
export async function verifyPaystack(env: Env, headers: Headers, raw: string, nowSec = Date.now() / 1000) {
  if (env.PAYSTACK_WEBHOOK_SECRET) {
    let t: string | null = null;
    const sigs: string[] = [];
    for (const part of (headers.get("paystack-signature") ?? "").split(",")) {
      const i = part.indexOf("="), k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
      if (k === "t") { if (t !== null || !/^\d+$/.test(v)) return false; t = v; }
      if (k === "v1") sigs.push(v.slice(v.indexOf(":") + 1));
    }
    if (t === null || Math.abs(nowSec - Number(t)) > 300) return false;
    const mac = hex(await hmac("SHA-512", env.PAYSTACK_WEBHOOK_SECRET, `${t}.${raw}`));
    for (const s of sigs) if (await safeEqual(s, mac)) return true;
    return false;
  }
  const sig = headers.get("x-paystack-signature");
  if (!env.PAYSTACK_SECRET_KEY || !sig) return false;
  return safeEqual(sig, hex(await hmac("SHA-512", env.PAYSTACK_SECRET_KEY, raw)));
}
