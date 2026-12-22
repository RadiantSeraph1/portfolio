import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { type Row } from "./lib/db";
import { verifyPassword } from "./lib/crypto";
import { type Signature, documentPdf, invoicePdf, receiptPdf } from "./pdf";
import { scheduled } from "./cron";

/**
 * The free plan gives a Worker request 10 ms of processing, but a Durable Object 30 seconds.
 * Password checks, PDFs and the scheduled job need more than 10 ms, so they run here. It stores nothing.
 */
export class Heavy extends DurableObject<Env> {
  private busy = false;
  checkPassword(password: string) { return verifyPassword(password, this.env.ADMIN_PASSWORD_HASH); }
  drawDocument(d: Row, sig?: Signature) { return documentPdf(this.env, d, sig); }
  drawInvoice(inv: Row, client: Row) { return invoicePdf(this.env, inv, client); }
  drawReceipt(r: Row, client: Row) { return receiptPdf(this.env, r, client); }
  /** One run at a time: a slow provider makes the next minute's run skip rather than overlap. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try { await scheduled(this.env); } finally { this.busy = false; }
  }
}
export const heavy = (env: Env) => env.HEAVY.getByName("main");
