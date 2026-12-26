import { beforeAll, describe, expect, it, vi } from "vitest";
import { type Browser, QUOTE, addClient, approve, counted, cron, db, env, idOf, migrate, payAtPaystack, samuel, signedProject } from "./helpers";
import { COST } from "../src/cron";
import { settleCheckout } from "../src/domain/invoices";
import { sendMessage } from "../src/domain/messages";
import { STORAGE } from "../src/domain/files";
import { saveSetting, settings } from "../src/lib/db";
import { billMaintenance } from "../src/domain/projects";
import { draftReminders } from "../src/domain/reminders";
import { heavy } from "../src/heavy";
import worker from "../src/index";

let admin: Browser, p: Awaited<ReturnType<typeof signedProject>>;
const run = (sql: string, ...a: unknown[]) => env.DB.prepare(sql).bind(...a).run();
const ago = (min: number) => new Date(Date.now() - min * 6e4).toISOString();
beforeAll(async () => { await migrate(); admin = await samuel(); p = await signedProject(admin, "Busy Client", "busy@example.com"); });

describe("free plan limits", () => {
  it("opens every list with forty projects", async () => {
    for (let i = 0; i < 40; i++) await run("INSERT INTO projects (id, client_id, name, status, created_at) VALUES (?,?,?,'active',?)", `many-${i}`, p.clientId, `Site ${i}`, ago(i));
    // The test browser fails any page that makes more than 50 queries.
    for (const path of ["/", "/projects", "/clients", "/money", `/clients/${p.clientId}`, `/projects/${p.projectId}`, "/settings/connections"]) expect((await admin.get(path)).status, path).toBe(200);
    const home = await p.client.get("/");
    expect(home.status).toBe(200);
    expect(home.text).toContain("Site 39");
  });

  it("keeps each scheduled item inside the cost it declares", async () => {
    const cost: Record<string, number> = {};
    // The invoice message has the most to check before it can go: its invoice, its project and the client.
    const approveLater = async (mid: string) => {
      const hash = /name="hash" value="([0-9a-f]{64})"/.exec((await admin.get(`/messages/${mid}`)).text)![1]!;
      await admin.ok(`/messages/${mid}/approve`, { hash, send_after: new Date(Date.now() + 864e5).toISOString().slice(0, 16) });
      await run("UPDATE messages SET send_after=? WHERE id=?", ago(1), mid);
      const r = await counted("send", (e) => sendMessage(e, mid));
      expect(r.result).toEqual({ ok: true });
      return r.queries;
    };
    cost.send = await approveLater(p.messageId);
    const quoteId = idOf(await admin.ok(`/clients/${p.clientId}/projects`, { name: "Second" }));
    cost.send = Math.max(cost.send, await approveLater(idOf(await admin.ok(`/documents/${quoteId}`, { ...QUOTE, then: "finalise" }))));
    // A deposit does the most when it arrives: it also opens onboarding.
    const ref = await payAtPaystack(p.client, p.depositId, "2000");
    const settled = await counted("settle", (e) => settleCheckout(e, ref));
    expect(settled.result).toBe("paid");
    cost.settle = settled.queries;
    const day = new Date().toISOString().slice(0, 10);
    await run("INSERT INTO maintenance_plans (id, project_id, description, amount, interval, starts_on, next_on, status, created_at) VALUES ('cost', 'many-39', 'Care',100,'monthly',?,?,'active',?)", day, day, ago(1));
    cost.daily = (await counted("bill", (e) => billMaintenance(e))).queries;
    const inv = (await db.one("SELECT id FROM invoices WHERE plan_id='cost'")).id;
    await admin.ok(`/invoices/${inv}/issue`);
    await run("UPDATE messages SET status='cancelled' WHERE invoice_id=?", inv);
    vi.useFakeTimers({ now: Date.parse((await db.one("SELECT due_on FROM invoices WHERE id=?", inv)).due_on + "T09:00:00Z") + (await settings(env)).reminders.after[0]! * 864e5, toFake: ["Date"] });
    const reminded = await counted("remind", (e) => draftReminders(e));
    vi.useRealTimers();
    expect((await db.one("SELECT COUNT(*) AS n FROM messages WHERE invoice_id=? AND purpose='reminder'", inv)).n).toBe(1);
    cost.daily = Math.max(cost.daily, reminded.queries);
    console.log("COST", JSON.stringify(cost));
    for (const k of ["send", "settle", "daily"] as const) expect(cost[k], k).toBeLessThanOrEqual(COST[k] - 2); // room for phone alerts
  });

  it("asks about every unfinished payment in turn, a few a minute", async () => {
    const inv = (await db.one("SELECT id FROM invoices LIMIT 1")).id;
    for (let i = 0; i < 12; i++) await run("INSERT INTO checkouts (reference, invoice_id, amount, created_at) VALUES (?,?,100,?)", `open-${i}`, inv, ago(30));
    const left = async () => (await db.one("SELECT COUNT(*) AS n FROM checkouts WHERE reference LIKE 'open-%' AND checked_at IS NULL")).n;
    let runs = 0;
    for (; (await left()) && runs < 20; runs++) await cron(1);
    expect(await left()).toBe(0);
    expect(runs).toBeGreaterThan(1);
  });

  it("carries a long day's work on over several runs, without repeating any of it", async () => {
    const day = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 15; i++) await run("INSERT INTO maintenance_plans (id, project_id, description, amount, interval, starts_on, next_on, status, created_at) VALUES (?,?,'Care',100,'monthly',?,?,'active',?)", `plan-${i}`, `many-${i}`, day, day, ago(1));
    await run("DELETE FROM settings WHERE key='daily'");
    vi.useFakeTimers({ now: new Date(`${day}T09:00:00Z`), toFake: ["Date"] });
    let runs = 0;
    const at = async () => JSON.parse((await db.one("SELECT value FROM settings WHERE key='daily'"))?.value ?? '{"job":0}').job;
    for (; (await at()) < 3 && runs < 40; runs++) await cron(4);
    await cron(4);
    vi.useRealTimers();
    expect(runs).toBeGreaterThan(1);
    expect(runs).toBeLessThan(40);
    expect((await db.one("SELECT COUNT(*) AS n, COUNT(DISTINCT plan_id) AS plans FROM invoices WHERE plan_id LIKE 'plan-%'"))).toEqual({ n: 15, plans: 15 });
  });

  it("passes each address to its own app inside the Durable Object, and nothing else", async () => {
    const open = async (url: string, headers = {}) => { const r = await worker.fetch(new Request(url, { redirect: "manual", headers }), env); return { status: r.status, text: await r.text(), to: r.headers.get("location") }; };
    expect((await open(`${env.ADMIN_ORIGIN}/login`)).text).toContain("/login/phone");
    expect((await open(`${env.PORTAL_ORIGIN}/login`)).text).not.toContain("/login/phone");
    expect(await open(`${env.ADMIN_ORIGIN}/money`)).toMatchObject({ status: 302, to: "/login" });
    expect((await open("https://elsewhere.example/login")).status).toBe(404);
    const cookie = [...admin.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    expect((await open(`${env.ADMIN_ORIGIN}/projects`, { cookie })).text).toContain("Site 39");
    expect((await open(`${env.PORTAL_ORIGIN}/`, { cookie })).status).toBe(302);
  });

  it("runs the schedule and drawing jobs in the Durable Object", async () => {
    await heavy(env).tick();
    expect(await heavy(env).checkPassword(env.TEST_PASSWORD, env.ADMIN_PASSWORD_HASH)).toBe(true);
    expect(await heavy(env).checkPassword("wrong", env.ADMIN_PASSWORD_HASH)).toBe(false);
  });

  it("keeps the first copy of a receipt, and redraws an invoice only when it changes", async () => {
    const rid = (await db.one("SELECT r.id FROM receipts r JOIN payments y ON y.id=r.payment_id WHERE y.invoice_id=?", p.depositId)).id;
    const bytes = async (path: string) => { const r = await admin.fetch(path); expect(r.headers.get("content-type")).toBe("application/pdf"); return Buffer.from(await r.arrayBuffer()).toString("base64"); };
    const invoices = async () => (await env.FILES.list({ prefix: `pdf/invoice/${p.depositId}` })).objects.length;
    const first = await bytes(`/receipts/${rid}`);
    const s = await settings(env);
    await saveSetting(env, "business", { ...s.business, name: "Renamed" });
    expect(await bytes(`/receipts/${rid}`)).toBe(first);
    await bytes(`/invoices/${p.depositId}/pdf`); await bytes(`/invoices/${p.depositId}/pdf`);
    expect(await invoices()).toBe(1);
  });

  it("stops uploads before Cloudflare would charge, and refuses oversized or unknown files", async () => {
    const send = (file: File) => p.client.upload(`/p/${p.projectId}/files`, file);
    await expect(send(new File(["x"], "run.exe", { type: "application/x-msdownload" }))).rejects.toThrow(/kind of file/);
    await run("INSERT INTO files (id, project_id, uploaded_by, name, type, size, key, created_at) VALUES ('huge', ?, 'admin', 'x', 'image/png', ?, 'x', ?)", p.projectId, STORAGE.uploads, ago(1));
    await expect(send(new File(["x"], "a.png", { type: "image/png" }))).rejects.toThrow(/no room/);
    await run("DELETE FROM files WHERE id='huge'");
    await send(new File(["hello"], "Kɔkɔ logo.png", { type: "image/png" }));
    const f = await db.one("SELECT * FROM files WHERE name='Kɔkɔ logo.png'");
    expect(await (await p.client.fetch(`/f/${f.id}`)).text()).toBe("hello");
  });

  it("stops at the daily email limit", async () => {
    const s = await settings(env), sent = (await db.one("SELECT COUNT(*) AS n FROM messages WHERE channel='email' AND sent_at >= ?", new Date().toISOString().slice(0, 10))).n;
    await saveSetting(env, "limits", { ...s.limits, emailPerDay: sent });
    const cid = await addClient(admin, "Late Mail", "late@example.com"), mid = idOf(await admin.ok(`/clients/${cid}/message`));
    await admin.ok(`/messages/${mid}`, { subject: "Hi", body: "Hello" });
    await approve(admin, mid);
    expect(await db.one("SELECT status, error FROM messages WHERE id=?", mid)).toMatchObject({ status: "failed", error: expect.stringMatching(/emails today/) });
  });
});
