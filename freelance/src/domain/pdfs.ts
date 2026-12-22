import type { Env } from "../env";
import { type Row, settings } from "../lib/db";
import { sha256 } from "../lib/crypto";
import { heavy } from "../heavy";

/** Draws a PDF the first time it is opened, keeps it privately, and serves that same copy from then on. */
async function saved(env: Env, name: string, draw: () => Promise<Uint8Array>): Promise<Uint8Array | ReadableStream> {
  const key = `pdf/${name}.pdf`, kept = await env.FILES.get(key);
  if (kept) return kept.body;
  const bytes = await draw();
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: "application/pdf" } });
  return bytes;
}
export const documentCopy = (env: Env, v: Row) => saved(env, `document/${v.version_id}`, () => heavy(env).drawDocument(v));
export const receiptCopy = (env: Env, r: Row, client: Row) => saved(env, `receipt/${r.receipt_id}`, () => heavy(env).drawReceipt(r, client));
/** An invoice gets a new copy when a payment changes what it says, or while it is unpaid and your payment details change. */
export async function invoiceCopy(env: Env, i: Row, client: Row) {
  const payTo = i.balance > 0 ? (await settings(env)).payTo : null;
  const state = (await sha256(JSON.stringify([i.status === "void", i.paid, i.balance, payTo]))).slice(0, 16);
  return saved(env, `invoice/${i.id}-${state}`, () => heavy(env).drawInvoice(i, client));
}
