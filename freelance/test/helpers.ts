import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as raw } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import worker from "../src/index";
import type { Env } from "../src/env";
import { one, all, saveSetting } from "../src/lib/db";
import { totp } from "../src/lib/crypto";
import { scheduled } from "../src/cron";

export const env = raw as unknown as Env & { MIGRATIONS: any; TEST_PASSWORD: string };

/** The free plan stops a request at 50 database queries, so every request in every test has to stay inside that. */
export async function counted<T>(where: string, work: (e: typeof env) => Promise<T>): Promise<{ result: T; queries: number }> {
  let queries = 0;
  const DB = new Proxy(env.DB, { get: (db, k) =>
    k === "prepare" ? (sql: string) => { queries++; return db.prepare(sql); }
    : typeof (db as any)[k] === "function" ? (db as any)[k].bind(db) : (db as any)[k] });
  const result = await work(new Proxy(env, { get: (e, k) => (k === "DB" ? DB : (e as any)[k]) }));
  if (queries > 50) throw new Error(`${where} made ${queries} database queries. The free plan allows 50.`);
  return { result, queries };
}
export const db = { one: (sql: string, ...a: unknown[]) => one<any>(env, sql, ...a), all: (sql: string, ...a: unknown[]) => all<any>(env, sql, ...a) };
/** `minute` picks which step goes first. */
export const cron = (minute = 0) => counted("cron", (e) => scheduled(e, minute));

export async function migrate() { await applyD1Migrations(env.DB, env.MIGRATIONS); }

/** A browser: keeps cookies, sends Origin, and submits forms the way app.js does. */
export class Browser {
  cookies = new Map<string, string>();
  constructor(public origin: string) {}
  async fetch(path: string, init: RequestInit = {}) {
    const h = new Headers(init.headers);
    if (this.cookies.size) h.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const ctx = createExecutionContext();
    const { result: res } = await counted(`${init.method ?? "GET"} ${path}`, async (e) => {
      const r = await worker.fetch(new Request(this.origin + path, { redirect: "manual", ...init, headers: h }) as any, e, ctx);
      await waitOnExecutionContext(ctx);
      return r;
    });
    for (const c of res.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!;
      if (v && !/Max-Age=0/i.test(c)) this.cookies.set(k!, v); else this.cookies.delete(k!);
    }
    return res;
  }
  async get(path: string) { const r = await this.fetch(path); return { status: r.status, text: await r.text(), to: r.headers.get("location") }; }
  async post(path: string, fields: Record<string, string | string[] | File> = {}): Promise<{ status: number; to?: string; error?: string }> {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x as string);
    const r = await this.fetch(path, { method: "POST", body, headers: { origin: this.origin, "x-form": "1" } });
    return { status: r.status, ...(await r.json<any>()) };
  }
  /** Sends a file the way app.js does: as the whole request. */
  async upload(path: string, file: File) {
    const r = await this.fetch(path, { method: "POST", body: file, headers: { origin: this.origin, "x-form": "1", "x-file-name": encodeURIComponent(file.name), "content-type": file.type, "content-length": String(file.size) } });
    const out = await r.json<any>();
    if (!out.to) throw new Error(`Upload to ${path} → ${r.status} ${out.error}`);
    return out.to as string;
  }
  /** Posts and fails the test if the app refused. */
  async ok(path: string, fields: Record<string, string | string[] | File> = {}) {
    const r = await this.post(path, fields);
    if (!r.to) throw new Error(`POST ${path} → ${r.status} ${r.error}`);
    return r.to;
  }
}

let totpAt = Math.floor(Date.now() / 30000) - 1;
export async function samuel() {
  const b = new Browser(env.ADMIN_ORIGIN);
  // Codes work once, so each test sign-in resets the marker rather than waiting 30 seconds.
  await env.DB.prepare("DELETE FROM settings WHERE key='totp-step'").run();
  await b.ok("/login", { email: "owner@example.com", password: env.TEST_PASSWORD, code: await totp(env.ADMIN_TOTP_SECRET, totpAt + 1) });
  return b;
}
export const lastMail = (to: string) => db.one("SELECT * FROM mock_outbox WHERE recipient=? ORDER BY rowid DESC", to);
export async function signIn(email: string) {
  const b = new Browser(env.PORTAL_ORIGIN);
  await env.DB.prepare("DELETE FROM rate_limits").run();
  await b.ok("/login", { contact: email, channel: "email" });
  const code = /code is (\d{6})/.exec((await lastMail(email)).body)![1]!;
  await b.ok("/login/code", { code });
  return b;
}

/** Opens a message as Samuel would, checks it is approvable, and approves it. */
export async function approve(admin: Browser, mid: string) {
  const page = await admin.get(`/messages/${mid}`);
  const hash = /name="hash" value="([0-9a-f]{64})"/.exec(page.text)?.[1];
  if (!hash) throw new Error("No approve button on the message page");
  return admin.post(`/messages/${mid}/approve`, { hash });
}
export const pendingMessage = (purpose: string, projectId: string) => db.one("SELECT * FROM messages WHERE purpose=? AND project_id=? AND status='pending' ORDER BY rowid DESC", purpose, projectId);

const last = (path: string) => path.split(/[/?#]/).filter(Boolean).at(-1)!;
export const idOf = last;
export async function addClient(admin: Browser, name: string, email: string, phone = "") {
  return last(await admin.ok("/clients", { name, email, phone, preferred_channel: "email" }));
}
export const QUOTE = {
  summary: "Design and build a five-page website.",
  item_desc: ["Website design and build", "Domain name for one year"], item_type: ["service", "passthrough"], item_qty: ["1", "1"], item_unit: ["4,800", "200"],
  stage_title: ["Deposit", "Design approved", "Final payment"], stage_kind: ["deposit", "milestone", "final"], stage_amount: ["2000", "1500", "1500"], stage_detail: ["", "Designs for every page", "Site live"],
  excluded: "Copywriting", valid_until: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10),
};
/** Takes a new client to a signed agreement and an issued deposit invoice. */
export async function signedProject(admin: Browser, name: string, email: string) {
  await saveSetting(env, "termsReviewed", true);
  const clientId = await addClient(admin, name, email);
  const quoteId = last(await admin.ok(`/clients/${clientId}/projects`, { name: `${name} website` }));
  const projectId = (await db.one("SELECT project_id FROM documents WHERE id=?", quoteId)).project_id as string;
  await approve(admin, last(await admin.ok(`/documents/${quoteId}`, { ...QUOTE, then: "finalise" })));
  const client = await signIn(email);
  const version = async (d: string) => (await db.one("SELECT version_id FROM documents WHERE id=?", d)).version_id as string;
  await client.ok(`/d/${quoteId}/accept`, { version: await version(quoteId) });
  const agreementId = (await db.one("SELECT id FROM documents WHERE project_id=? AND kind='agreement'", projectId)).id as string;
  await approve(admin, last(await admin.ok(`/documents/${agreementId}`, { client: name, terms: "Terms.", then: "finalise" })));
  await client.ok(`/d/${agreementId}/accept`, { version: await version(agreementId), name, agree: "yes" });
  const depositId = (await db.one("SELECT id FROM invoices WHERE project_id=? AND kind='deposit'", projectId)).id as string;
  const messageId = last(await admin.ok(`/invoices/${depositId}/issue`));
  return { clientId, projectId, quoteId, agreementId, depositId, messageId, client };
}

/** Starts a checkout in the portal, pays it on the practice page, and returns the reference without settling it. */
export async function payAtPaystack(client: Browser, invoiceId: string, amount: string) {
  const ref = last(await client.ok(`/i/${invoiceId}/pay`, { amount }));
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT DO NOTHING").bind(`mock-paid:${ref}`).run();
  return ref;
}
export async function webhook(path: string, payload: object, headers: (raw: string) => Record<string, string>) {
  const raw = JSON.stringify(payload);
  const r = await new Browser(env.PORTAL_ORIGIN).fetch(`/webhooks/${path}`, { method: "POST", body: raw, headers: headers(raw) });
  return { status: r.status, text: await r.text() };
}
export const paystack = (event: string, data: object) =>
  webhook("paystack", { event, data }, (raw) => ({ "x-paystack-signature": createHmac("sha512", env.PAYSTACK_SECRET_KEY!).update(raw).digest("hex") }));
export const invoice = (id: string) => db.one("SELECT * FROM invoice_view WHERE id=?", id);
