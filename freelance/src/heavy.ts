import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { Row } from "./lib/db";
import type { Signature } from "./pdf";

/**
 * The free plan gives a Worker request 10 ms of processing, but a Durable Object 30 seconds.
 * A page can need more than 10 ms, above all the first one after a quiet spell, so the whole app runs here. It stores nothing.
 * The imports are inside the methods so that the Worker, which only passes requests on, doesn't load the app as well.
 */
export class Heavy extends DurableObject<Env> {
  private busy = false;
  override async fetch(request: Request) {
    const { serve } = await import("./site");
    return serve(request, this.env, this.ctx as unknown as ExecutionContext);
  }
  async checkPassword(password: string, hash: string) { return (await import("./lib/crypto")).verifyPassword(password, hash); }
  async makePassword(password: string) { return (await import("./lib/crypto")).hashPassword(password); }
  async drawDocument(d: Row, sig?: Signature) { return (await import("./pdf")).documentPdf(this.env, d, sig); }
  async drawInvoice(inv: Row, client: Row) { return (await import("./pdf")).invoicePdf(this.env, inv, client); }
  async drawReceipt(r: Row, client: Row) { return (await import("./pdf")).receiptPdf(this.env, r, client); }
  /** One run at a time: a slow provider makes the next minute's run skip rather than overlap. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try { await (await import("./cron")).scheduled(this.env); } finally { this.busy = false; }
  }
}
/**
 * One object for everything: even awake all day, it stays inside the free 13,000 GB-s.
 * It is created beside the database, because a page asks the database several things. It can't be moved later, only replaced under a new name.
 */
export const heavy = (env: Env) => env.HEAVY.getByName("app", { locationHint: "weur" });
