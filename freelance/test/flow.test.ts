import { beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { Browser, QUOTE, addClient, approve, cron, db, env, idOf, invoice, lastMail, migrate, payAtPaystack, paystack, pendingMessage, samuel, signIn, signedProject, webhook } from "./helpers";
import { totp } from "../src/lib/crypto";
import { sendMessage } from "../src/domain/messages";
import { settleCheckout } from "../src/domain/invoices";

let admin: Browser;
beforeAll(async () => { await migrate(); admin = await samuel(); });

describe("one whole project", () => {
  it("runs from prospect to handover and maintenance", async () => {
    const p = await signedProject(admin, "Ama Kɔkɔ", "ama@example.com");

    // The signed agreement is kept as a PDF whose hash matches the record.
    const sig = await db.one("SELECT * FROM acceptances WHERE document_id=?", p.agreementId);
    expect(sig).toMatchObject({ signer_name: "Ama Kɔkɔ", signer_contact: "ama@example.com" });
    const stored = await (await env.FILES.get(sig.pdf_key))!.arrayBuffer();
    expect(Buffer.from(await crypto.subtle.digest("SHA-256", stored)).toString("hex")).toBe(sig.pdf_sha256);
    const pdf = await p.client.fetch(`/d/${p.agreementId}/pdf`);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect((await pdf.text()).slice(0, 5)).toBe("%PDF-");

    // Deposit, paid in two parts by two different routes.
    await approve(admin, p.messageId);
    expect((await lastMail("ama@example.com")).body).toContain("GHS 2,000.00");
    const ref = await payAtPaystack(p.client, p.depositId, "500");
    expect((await paystack("charge.success", { reference: ref })).text).toBe("paid");
    expect(await invoice(p.depositId)).toMatchObject({ status: "issued", paid: 50000, balance: 150000 });
    await p.client.ok(`/i/${p.depositId}/report`, { amount: "1500", method: "momo", reference: "MM-1" });
    expect((await invoice(p.depositId)).balance).toBe(150000); // a claim is not a payment
    const claim = await db.one("SELECT id FROM payments WHERE reference='MM-1'");
    expect((await admin.post(`/payments/${claim.id}/confirm`, { amount: "1500" })).error).toMatch(/Tick the box/);
    await admin.ok(`/payments/${claim.id}/confirm`, { amount: "1500", fee: "10", seen: "yes" });
    expect(await invoice(p.depositId)).toMatchObject({ status: "paid", balance: 0 });
    const receipts = await db.all("SELECT r.number, r.balance_after FROM receipts r JOIN payments y ON y.id=r.payment_id WHERE y.invoice_id=? ORDER BY r.number", p.depositId);
    expect(receipts.map((r) => r.balance_after)).toEqual([150000, 0]);

    // Onboarding opens by itself once the deposit is in.
    await approve(admin, (await pendingMessage("onboarding", p.projectId)).id);
    for (const o of await db.all("SELECT id FROM checklist WHERE project_id=? AND list='onboarding'", p.projectId)) await p.client.ok(`/onboarding/${o.id}`, { answer: "Here you go" });
    await p.client.upload(`/p/${p.projectId}/files`, new File(["logo"], "logo.png", { type: "image/png" }));

    // Each milestone: submit, approve, invoice, pay. The first goes through a round of changes.
    const milestones = await db.all("SELECT * FROM milestones WHERE project_id=? ORDER BY position", p.projectId);
    expect(milestones.map((m) => [m.kind, m.amount])).toEqual([["milestone", 150000], ["final", 150000]]);
    for (const [i, m] of milestones.entries()) {
      await approve(admin, idOf(await admin.ok(`/milestones/${m.id}/submit`, { note: "Have a look" })));
      if (i === 0) {
        await p.client.ok(`/milestones/${m.id}/changes`, { feedback: "Bigger logo" });
        await approve(admin, idOf(await admin.ok(`/milestones/${m.id}/submit`, { note: "Done" })));
      }
      await p.client.ok(`/milestones/${m.id}/approve`);
      expect((await p.client.post(`/milestones/${m.id}/approve`)).status).toBe(409);
      const inv = await db.one("SELECT id FROM invoices WHERE milestone_id=?", m.id);
      await admin.ok(`/invoices/${inv.id}/issue`);
      await paystack("charge.success", { reference: await payAtPaystack(p.client, inv.id, "1500") });
      expect((await invoice(inv.id)).status).toBe("paid");
    }

    // Handover needs the checklist done, then the client's confirmation.
    expect((await admin.post(`/projects/${p.projectId}/handover`)).error).toMatch(/checklist/);
    for (const h of await db.all("SELECT id FROM checklist WHERE project_id=? AND list='handover'", p.projectId)) await admin.ok(`/checklist/${h.id}/toggle`);
    await approve(admin, idOf(await admin.ok(`/projects/${p.projectId}/handover`)));
    await p.client.ok(`/p/${p.projectId}/handover`);
    expect((await db.one("SELECT status FROM projects WHERE id=?", p.projectId)).status).toBe("completed");

    // Every number is in order with no gaps.
    const numbers = (await db.all("SELECT number FROM invoices WHERE number IS NOT NULL ORDER BY number")).map((r) => Number(r.number.slice(-4)));
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    for (const path of ["/", "/money", `/projects/${p.projectId}`, `/clients/${p.clientId}`, `/invoices/${p.depositId}`, "/messages", "/activity", "/settings", "/settings/terms", "/settings/connections", "/settings/phone", "/settings/shortcuts", "/more", "/projects", "/clients"]) expect((await admin.get(path)).status, path).toBe(200);
    for (const path of ["/", `/p/${p.projectId}`, `/d/${p.quoteId}`, `/i/${p.depositId}`, `/i/${p.depositId}/pdf`]) expect((await p.client.get(path)).status, path).toBe(200);
  });

  it("bills maintenance once per period and stops when it ends", async () => {
    const p = await signedProject(admin, "Kofi Plan", "kofi@example.com");
    const { billMaintenance } = await import("../src/domain/projects");
    const day = new Date().toISOString().slice(0, 10);
    await admin.ok(`/projects/${p.projectId}/plans`, { description: "Care", amount: "300", interval: "monthly", starts_on: day });
    await billMaintenance(env); await billMaintenance(env);
    const count = async () => (await db.one("SELECT COUNT(*) AS n FROM invoices WHERE plan_id IS NOT NULL AND project_id=?", p.projectId)).n;
    expect(await count()).toBe(1);
    const plan = await db.one("SELECT * FROM maintenance_plans WHERE project_id=?", p.projectId);
    expect(plan.next_on > day).toBe(true);
    await admin.ok(`/plans/${plan.id}/end`);
    await env.DB.prepare("UPDATE maintenance_plans SET next_on=? WHERE id=?").bind(day, plan.id).run();
    await billMaintenance(env);
    expect(await count()).toBe(1);
  });
});

describe("sign-in alerts", () => {
  it("texts Samuel's numbers after a sign-in, and a failed text doesn't stop it", async () => {
    await db.all("DELETE FROM auth_sends WHERE channel='sms-alert'");
    await samuel();
    expect((await lastMail("+233240000001")).body).toContain("Samuel signed in");
    expect(await db.all("SELECT ok FROM auth_sends WHERE channel='sms-alert' ORDER BY ok")).toEqual([{ ok: 0 }, { ok: 1 }]);
    const before = await db.one("SELECT COUNT(*) AS n FROM mock_outbox WHERE recipient='+233240000001'");
    const wrong = await new Browser(env.ADMIN_ORIGIN).post("/login", { email: "owner@example.com", password: "wrong" });
    expect(wrong.status).toBe(401);
    expect(await db.one("SELECT COUNT(*) AS n FROM mock_outbox WHERE recipient='+233240000001'")).toEqual(before);
  });
  it("lets another admin set up their own login once, recorded by name and removable", async () => {
    await db.all("DELETE FROM rate_limits");
    const codeTo = async (to: string) => /code is (\d{6})/.exec((await lastMail(to)).body)![1]!;
    const makeLink = async (b: Browser, key: string) => {
      const r = await b.fetch(`/settings/people/${key}/link`, { method: "POST", headers: { origin: env.ADMIN_ORIGIN } });
      return { status: r.status, path: /\/setup\/[\w-]+/.exec(await r.text())?.[0] ?? "" };
    };
    const old = (await makeLink(admin, "ama")).path, link = (await makeLink(admin, "ama")).path;
    const ama = new Browser(env.ADMIN_ORIGIN), choice = { email: "ama@example.com", password: "a long password" };
    // Nothing to sign in with yet, not even with Samuel's password.
    expect((await ama.post("/login", { email: "0240000009", password: env.TEST_PASSWORD })).status).toBe(401);
    expect((await ama.get(old)).text).toContain("expired");
    // The number comes first, and it has to be hers.
    expect((await ama.post(`${link}/login`, choice)).status).toBe(400);
    expect((await ama.post(link, { phone: "0241112223" })).status).toBe(401);
    await ama.ok(link, { phone: "024 000 0009" });
    expect((await ama.post(`${link}/login`, { ...choice, password: "short" })).status).toBe(400);
    expect((await ama.post(`${link}/login`, { ...choice, email: "owner@example.com" })).status).toBe(400);
    await ama.ok(`${link}/login`, choice);
    // Nothing is linked until the emailed code comes back.
    expect(await db.one("SELECT * FROM admin_logins WHERE key='ama'")).toBeNull();
    await ama.ok("/login/code", { code: await codeTo("ama@example.com") });
    expect((await ama.get("/")).status).toBe(200);
    expect((await ama.get(link)).text).toContain("expired");
    expect((await lastMail("+233240000001")).body).toContain("Ama signed in");
    // She can't make a link for Samuel.
    expect((await makeLink(ama, "samuel")).status).toBe(403);

    // From then on: email or phone, password, emailed code. No set-up again.
    const later = new Browser(env.ADMIN_ORIGIN);
    for (const email of ["ama@example.com", "0240000009"]) {
      await later.ok("/login", { email, password: choice.password });
      await later.ok("/login/code", { code: await codeTo("ama@example.com") });
      expect((await later.get("/")).status).toBe(200);
    }
    const cid = idOf(await ama.ok("/clients", { name: "Made By Ama", email: "byama@example.com", phone: "", preferred_channel: "email" }));
    expect((await db.one("SELECT actor FROM audit_log WHERE entity='client' AND entity_id=?", cid)).actor).toBe("ama");

    // Her "sign out everywhere" leaves Samuel alone. His covers her too.
    const me = await samuel();
    expect((await me.get("/activity")).text).toContain("Ama");
    await ama.ok("/logout-all");
    expect((await ama.get("/")).to).toBe("/login");
    expect((await me.get("/")).status).toBe(200);
    await ama.ok("/login/phone", { phone: "0240000009" });
    await ama.ok("/login/code", { code: /code is (\d{6})/.exec((await lastMail("+233240000009")).body)![1]! });
    expect((await ama.get("/")).status).toBe(200);
    // Taken out of the team: the open session stops at once.
    await db.all("UPDATE sessions SET contact='someone-removed' WHERE contact='ama'");
    expect((await ama.get("/")).to).toBe("/login");
    await db.all("UPDATE sessions SET contact='ama' WHERE contact='someone-removed'");
    await me.ok("/logout-all");
    expect((await ama.get("/")).to).toBe("/login");
    admin = await samuel();
  });
  it("lets Samuel in with a code to his own number, and nobody else", async () => {
    await db.all("DELETE FROM rate_limits");
    const codeFor = async (n: string) => /code is (\d{6})/.exec((await db.one("SELECT body FROM mock_outbox WHERE recipient=? AND channel='sms-code' ORDER BY rowid DESC", n))?.body ?? "")?.[1];
    const me = new Browser(env.ADMIN_ORIGIN);
    await me.ok("/login/phone", { phone: "024 000 0001" });
    const code = (await codeFor("+233240000001"))!;
    // The same code and cookie are worthless on the client side.
    const portal = new Browser(env.PORTAL_ORIGIN);
    portal.cookies = new Map(me.cookies);
    expect((await me.post("/login/code", { code: code === "111111" ? "222222" : "111111" })).status).toBe(401);
    await me.ok("/login/code", { code });
    expect((await me.get("/")).status).toBe(200);
    expect((await portal.post("/login/code", { code })).status).toBe(401);
    const again = new Browser(env.ADMIN_ORIGIN);
    again.cookies = new Map(portal.cookies);
    expect((await again.post("/login/code", { code })).status).toBe(401);

    // A stranger sees the same page, but nothing is sent.
    const stranger = new Browser(env.ADMIN_ORIGIN);
    await stranger.ok("/login/phone", { phone: "0241112223" });
    expect(await codeFor("+233241112223")).toBeUndefined();

    // A client's own code doesn't open the admin side.
    await addClient(await samuel(), "Phone Client", "phone@example.com", "0241112224");
    const client = new Browser(env.PORTAL_ORIGIN);
    await client.ok("/login", { contact: "0241112224", channel: "sms" });
    const sneaky = new Browser(env.ADMIN_ORIGIN);
    sneaky.cookies = new Map(client.cookies);
    expect((await sneaky.post("/login/code", { code: (await codeFor("+233241112224"))! })).status).toBe(401);
    expect((await sneaky.get("/")).to).toBe("/login");
  });
});

describe("payments", () => {
  it("counts a repeated webhook once, even when copies arrive together", async () => {
    const p = await signedProject(admin, "Dup Lee", "dup@example.com");
    const ref = await payAtPaystack(p.client, p.depositId, "2000");
    await Promise.all([1, 2, 3].map(() => paystack("charge.success", { reference: ref })));
    await paystack("charge.success", { reference: ref, resent: true });
    await p.client.get(`/pay/return?reference=${ref}`);
    expect((await db.one("SELECT COUNT(*) AS n FROM payments WHERE invoice_id=?", p.depositId)).n).toBe(1);
    expect((await db.one("SELECT COUNT(*) AS n FROM receipts r JOIN payments y ON y.id=r.payment_id WHERE y.invoice_id=?", p.depositId)).n).toBe(1);
    expect((await db.one("SELECT COUNT(*) AS n FROM messages WHERE purpose='receipt' AND project_id=?", p.projectId)).n).toBe(1);
    expect(await invoice(p.depositId)).toMatchObject({ status: "paid", paid: 200000 });
  });

  it("treats a redirect as proof of nothing", async () => {
    const p = await signedProject(admin, "Red Irect", "redirect@example.com");
    const ref = idOf(await p.client.ok(`/i/${p.depositId}/pay`, { amount: "2000" }));
    const back = await p.client.get(`/pay/return?reference=${ref}`);
    expect(back.text).toContain("not confirmed yet");
    expect(await invoice(p.depositId)).toMatchObject({ status: "issued", paid: 0 });
    // A correctly signed webhook for a payment Paystack says didn't succeed changes nothing either.
    expect((await paystack("charge.success", { reference: ref })).text).toBe("not paid");
    expect((await db.one("SELECT COUNT(*) AS n FROM payments WHERE invoice_id=?", p.depositId)).n).toBe(0);
  });

  it("rejects forged and stale webhooks", async () => {
    expect((await webhook("paystack", { event: "charge.success", data: {} }, () => ({ "x-paystack-signature": "0".repeat(128) }))).status).toBe(401);
    expect((await webhook("paystack", { event: "charge.success", data: {} }, () => ({}))).status).toBe(401);
    // With a signing secret set, only Paystack's timestamped header is accepted.
    const { verifyPaystack } = await import("../src/providers/paystack");
    const strict = { ...env, PAYSTACK_WEBHOOK_SECRET: "whsec_test" }, t = Math.floor(Date.now() / 1000), raw = "{}";
    const head = (at: number) => new Headers({ "paystack-signature": `t=${at},v1=whk_old:${"0".repeat(128)},v1=whk_1:${createHmac("sha512", "whsec_test").update(`${at}.${raw}`).digest("hex")}` });
    expect(await verifyPaystack(strict, head(t), raw)).toBe(true);
    expect(await verifyPaystack(strict, head(t - 600), raw)).toBe(false);
    expect(await verifyPaystack(strict, new Headers({ "x-paystack-signature": createHmac("sha512", env.PAYSTACK_SECRET_KEY!).update(raw).digest("hex") }), raw)).toBe(false);
  });

  it("holds money that lands on a cancelled project for a decision", async () => {
    const p = await signedProject(admin, "Can Celled", "cancel@example.com");
    await paystack("charge.success", { reference: await payAtPaystack(p.client, p.depositId, "500") });
    const late = await payAtPaystack(p.client, p.depositId, "1500");
    await admin.ok(`/projects/${p.projectId}/cancel`, { reason: "Client changed plans" });
    expect(await invoice(p.depositId)).toMatchObject({ status: "void", balance: 0 });
    await paystack("charge.success", { reference: late });
    const held = await db.one("SELECT * FROM payment_view WHERE reference=?", late);
    expect(held).toMatchObject({ status: "confirmed", unallocated: 150000 });
    expect((await admin.get("/")).text).toContain("Needs a decision");
    expect((await db.one("SELECT COUNT(*) AS n FROM messages WHERE project_id=? AND purpose != 'receipt' AND status IN ('pending','approved')", p.projectId)).n).toBe(0);
    // Refunds are limited to what came in.
    expect((await admin.post(`/payments/${held.id}/refund`, { amount: "1500.01", reference: "R1", reason: "x" })).error).toMatch(/more than/);
    await admin.ok(`/payments/${held.id}/refund`, { amount: "1500", reference: "R1", reason: "Project cancelled" });
    expect((await db.one("SELECT unallocated FROM payment_view WHERE id=?", held.id)).unallocated).toBe(0);
  });

  it("splits an overpayment and can apply the rest elsewhere", async () => {
    const p = await signedProject(admin, "Over Paid", "over@example.com");
    const [a, b] = [await payAtPaystack(p.client, p.depositId, "2000"), await payAtPaystack(p.client, p.depositId, "1200")];
    await settleCheckout(env, a); await settleCheckout(env, b);
    const extra = await db.one("SELECT * FROM payment_view WHERE reference=?", b);
    expect(extra.unallocated).toBe(120000);
    const other = idOf(await admin.ok(`/projects/${p.projectId}/invoice`, { item_desc: "Extra page", item_qty: "1", item_unit: "1000", item_type: "service", due_days: "7" }));
    await admin.ok(`/invoices/${other}/issue`);
    await admin.ok(`/payments/${extra.id}/apply`, { invoice: other });
    expect((await invoice(other)).status).toBe("paid");
    expect((await db.one("SELECT unallocated FROM payment_view WHERE id=?", extra.id)).unallocated).toBe(20000);
  });

  it("refuses a reused reference and edits to an issued invoice", async () => {
    const p = await signedProject(admin, "Ref Twice", "twice@example.com");
    await p.client.ok(`/i/${p.depositId}/report`, { amount: "100", method: "momo", reference: "same-1" });
    expect((await p.client.post(`/i/${p.depositId}/report`, { amount: "100", method: "momo", reference: "SAME-1" })).status).toBe(409);
    await expect(env.DB.prepare("UPDATE invoices SET total=1 WHERE id=?").bind(p.depositId).run()).rejects.toThrow(/cannot be edited/);
    expect((await p.client.post(`/i/${p.depositId}/pay`, { amount: "2000.01" })).error).toMatch(/up to the balance/);
  });

  it("stops reminders on a dispute", async () => {
    const p = await signedProject(admin, "Dis Pute", "dispute@example.com");
    const ref = await payAtPaystack(p.client, p.depositId, "500");
    const late = await payAtPaystack(p.client, p.depositId, "300");
    await paystack("charge.success", { reference: ref });
    const mid = idOf(await admin.ok(`/invoices/${p.depositId}/remind`));
    await paystack("charge.dispute.create", { id: 9, transaction: { reference: ref } });
    expect((await invoice(p.depositId)).status).toBe("disputed");
    expect((await db.one("SELECT status FROM messages WHERE id=?", mid)).status).toBe("cancelled");
    expect((await admin.post(`/invoices/${p.depositId}/remind`)).status).toBe(409);
    // Money from a checkout opened earlier waits for a decision instead of settling a disputed invoice.
    await paystack("charge.success", { reference: late });
    expect((await db.one("SELECT unallocated FROM payment_view WHERE reference=?", late)).unallocated).toBe(30000);
    expect(await invoice(p.depositId)).toMatchObject({ status: "disputed", paid: 50000 });
  });
});

describe("approval", () => {
  it("picks email over SMS until there is an approved sender for texts", async () => {
    const { pickChannel } = await import("../src/domain/messages");
    const client = { email: "a@example.com", phone: "+233240000005", preferred_channel: "sms" };
    const live = { ...env, SMS_MODE: "live", SMS_SENDER: "" };
    expect(pickChannel(live, client)).toBe("email");
    expect(pickChannel({ ...live, SMS_SENDER: "Approved" }, client)).toBe("sms");
    expect(pickChannel(live, { ...client, email: null })).toBe("sms");
  });
  it("sends nothing without approval, and any edit removes it", async () => {
    const p = await signedProject(admin, "App Roval", "approval@example.com");
    const m = () => db.one("SELECT * FROM messages WHERE id=?", p.messageId);
    const before = (await lastMail("approval@example.com")).id;
    expect((await sendMessage(env, p.messageId)).ok).toBe(false);
    await cron();
    expect((await lastMail("approval@example.com")).id).toBe(before);

    const page = (await admin.get(`/messages/${p.messageId}`)).text, hash = /name="hash" value="(\w+)"/.exec(page)![1]!;
    const later = new Date(Date.now() + 36e5).toISOString().slice(0, 16);
    await admin.ok(`/messages/${p.messageId}/approve`, { hash, send_after: later });
    expect((await m()).status).toBe("approved");
    await admin.ok(`/messages/${p.messageId}`, { subject: "New subject", body: "New words" });
    expect(await m()).toMatchObject({ status: "pending", approved_hash: null });
    // The old preview can't approve the new text.
    expect((await admin.post(`/messages/${p.messageId}/approve`, { hash })).error).toMatch(/changed since/);

    // The database itself enforces this if code ever forgets.
    const fresh = /name="hash" value="(\w+)"/.exec((await admin.get(`/messages/${p.messageId}`)).text)![1]!;
    await admin.ok(`/messages/${p.messageId}/approve`, { hash: fresh, send_after: later });
    await env.DB.prepare("UPDATE messages SET recipient='someone@else.com' WHERE id=?").bind(p.messageId).run();
    expect((await m()).status).toBe("pending");
  });

  it("sends once when triggered many times at once", async () => {
    const cid = await addClient(admin, "Once Only", "once@example.com");
    const mid = idOf(await admin.ok(`/clients/${cid}/message`));
    await admin.ok(`/messages/${mid}`, { subject: "Hi", body: "Only once" });
    const hash = /name="hash" value="(\w+)"/.exec((await admin.get(`/messages/${mid}`)).text)![1]!;
    await admin.ok(`/messages/${mid}/approve`, { hash, send_after: new Date(Date.now() + 36e5).toISOString().slice(0, 16) });
    await env.DB.prepare("UPDATE messages SET send_after='2020-01-01' WHERE id=?").bind(mid).run();
    await Promise.all([sendMessage(env, mid), sendMessage(env, mid), cron(), cron()]);
    expect((await db.one("SELECT COUNT(*) AS n FROM mock_outbox WHERE recipient='once@example.com'")).n).toBe(1);
    await expect(env.DB.prepare("UPDATE messages SET body='x' WHERE id=?").bind(mid).run()).rejects.toThrow(/cannot be edited/);
  });

  it("never sends a reminder that is no longer true", async () => {
    const p = await signedProject(admin, "Sta Le", "stale@example.com");
    const schedule = async () => {
      const mid = idOf(await admin.ok(`/invoices/${p.depositId}/remind`));
      const hash = /name="hash" value="(\w+)"/.exec((await admin.get(`/messages/${mid}`)).text)![1]!;
      await admin.ok(`/messages/${mid}/approve`, { hash, send_after: new Date(Date.now() + 36e5).toISOString().slice(0, 16) });
      await env.DB.prepare("UPDATE messages SET send_after='2020-01-01' WHERE id=?").bind(mid).run();
      return mid;
    };
    const status = async (mid: string) => (await db.one("SELECT status FROM messages WHERE id=?", mid)).status;
    const part = await schedule();
    await paystack("charge.success", { reference: await payAtPaystack(p.client, p.depositId, "500") });
    await cron();
    expect(await status(part)).toBe("cancelled");
    const full = await schedule();
    await paystack("charge.success", { reference: await payAtPaystack(p.client, p.depositId, "1500") });
    await cron();
    expect(await status(full)).toBe("cancelled");
    expect((await db.one("SELECT COUNT(*) AS n FROM mock_outbox WHERE recipient='stale@example.com' AND subject LIKE 'Reminder%'")).n).toBe(0);
  });

  it("withdraws a message when its document changes", async () => {
    const cid = await addClient(admin, "Ver Sion", "version@example.com");
    const quote = idOf(await admin.ok(`/clients/${cid}/projects`, { name: "Versions" }));
    const mid = idOf(await admin.ok(`/documents/${quote}`, { ...QUOTE, then: "finalise" }));
    const v1 = (await db.one("SELECT version_id FROM documents WHERE id=?", quote)).version_id;
    await approve(admin, mid);
    const client = await signIn("version@example.com");
    await admin.ok(`/documents/${quote}/reopen`);
    const m2 = idOf(await admin.ok(`/documents/${quote}`, { ...QUOTE, summary: "Changed", then: "finalise" }));
    expect((await client.get(`/d/${quote}`)).status).toBe(404); // not visible until sent
    await approve(admin, m2);
    // The client's old tab still points at version 1.
    expect((await client.post(`/d/${quote}/accept`, { version: v1 })).error).toMatch(/updated while you were reading/);
    await expect(env.DB.prepare("UPDATE document_versions SET content='x'").run()).rejects.toThrow(/immutable/);
    expect((await admin.post(`/documents/${quote}`, { ...QUOTE, stage_amount: ["2000", "1500", "1000"] })).error).toMatch(/must match/);
  });

  it("reports failed delivery and lets it be handled", async () => {
    const cid = await addClient(admin, "Fay Led", "fail@example.com");
    const mid = idOf(await admin.ok(`/clients/${cid}/message`));
    await admin.ok(`/messages/${mid}`, { subject: "Hi", body: "Hello" });
    await approve(admin, mid);
    expect(await db.one("SELECT status, error FROM messages WHERE id=?", mid)).toMatchObject({ status: "failed", error: expect.stringContaining("delivery refused") });
    await admin.ok(`/messages/${mid}/by-hand`);
    expect(await db.one("SELECT status, by_hand FROM messages WHERE id=?", mid)).toMatchObject({ status: "sent", by_hand: 1 });

    // A bounce reported later by the provider.
    const cid2 = await addClient(admin, "Bo Unce", "bounce@example.com");
    const m2 = idOf(await admin.ok(`/clients/${cid2}/message`));
    await admin.ok(`/messages/${m2}`, { subject: "Hi", body: "Hello" });
    await approve(admin, m2);
    const { provider_id } = await db.one("SELECT provider_id FROM messages WHERE id=?", m2);
    const t = String(Math.floor(Date.now() / 1000));
    const svix = (raw: string) => ({ "svix-id": "evt1", "svix-timestamp": t, "svix-signature": `v1,${createHmac("sha256", Buffer.from(env.RESEND_WEBHOOK_SECRET!.slice(6), "base64")).update(`evt1.${t}.${raw}`).digest("base64")}` });
    expect((await webhook("resend", { type: "email.bounced", data: { email_id: provider_id } }, svix)).text).toBe("failed");
    expect((await db.one("SELECT status FROM messages WHERE id=?", m2)).status).toBe("failed");
    expect((await webhook("resend", { type: "email.delivered", data: { email_id: provider_id } }, () => ({ "svix-id": "x", "svix-timestamp": t, "svix-signature": "v1,AAAA" }))).status).toBe(401);
  });

  it("enforces SMS limits and WhatsApp consent", async () => {
    const cid = await addClient(admin, "Tex Ting", "text@example.com", "024 123 4567");
    const mid = idOf(await admin.ok(`/clients/${cid}/message`));
    await admin.ok(`/messages/${mid}`, { subject: "Hi", body: "Hello" });
    expect((await admin.post(`/messages/${mid}`, { channel: "whatsapp" })).error).toMatch(/consent/);
    await admin.ok(`/messages/${mid}`, { channel: "sms" });
    await admin.ok(`/messages/${mid}`, { body: "x".repeat(600) });
    await approve(admin, mid);
    expect(await db.one("SELECT status, error FROM messages WHERE id=?", mid)).toMatchObject({ status: "failed", error: expect.stringContaining("4 SMS long") });
    // Consent, then STOP from the client's phone.
    await admin.ok(`/clients/${cid}/whatsapp`, { allow: "yes", how: "On a call" });
    const inbound = { entry: [{ changes: [{ value: { messages: [{ id: "wamid.1", from: "233241234567", type: "text", text: { body: "STOP" } }] } }] }] };
    const sign = (raw: string) => ({ "x-hub-signature-256": "sha256=" + createHmac("sha256", env.META_APP_SECRET!).update(raw).digest("hex") });
    expect((await webhook("whatsapp", inbound, sign)).status).toBe(200);
    expect((await db.one("SELECT wa_opt_in_at FROM clients WHERE id=?", cid)).wa_opt_in_at).toBeNull();
    expect((await webhook("whatsapp", inbound, () => ({}))).status).toBe(401);
  });
});

describe("access", () => {
  it("keeps clients out of each other's records", async () => {
    const [a, b] = [await signedProject(admin, "Client A", "a@example.com"), await signedProject(admin, "Client B", "b@example.com")];
    await paystack("charge.success", { reference: await payAtPaystack(a.client, a.depositId, "2000") });
    const receipt = (await db.one("SELECT r.id FROM receipts r JOIN payments y ON y.id=r.payment_id WHERE y.invoice_id=?", a.depositId)).id;
    await a.client.upload(`/p/${a.projectId}/files`, new File(["x"], "secret.pdf", { type: "application/pdf" }));
    const file = (await db.one("SELECT id FROM files WHERE project_id=?", a.projectId)).id;
    const milestone = (await db.one("SELECT id FROM milestones WHERE project_id=?", a.projectId)).id, item = (await db.one("SELECT id FROM checklist WHERE project_id=? AND list='onboarding'", a.projectId)).id;
    for (const path of [`/p/${a.projectId}`, `/d/${a.quoteId}`, `/d/${a.agreementId}/pdf`, `/i/${a.depositId}`, `/i/${a.depositId}/pdf`, `/r/${receipt}`, `/f/${file}`]) {
      expect((await b.client.get(path)).status, path).toBe(404);
      expect((await a.client.get(path)).status, path).toBe(200);
      expect((await new Browser(env.PORTAL_ORIGIN).get(path)).status, path).toBe(302);
    }
    for (const path of [`/i/${a.depositId}/pay`, `/i/${a.depositId}/report`, `/p/${a.projectId}/files`, `/p/${a.projectId}/handover`, `/milestones/${milestone}/approve`, `/onboarding/${item}`, `/d/${a.agreementId}/decline`])
      expect((await b.client.post(path, { reason: "x", answer: "x", amount: "1" })).status, path).toBeGreaterThanOrEqual(404);
  });

  it("keeps the two sites apart", async () => {
    const p = await signedProject(admin, "Two Sites", "sites@example.com");
    const crossed = new Browser(env.ADMIN_ORIGIN);
    crossed.cookies = p.client.cookies;
    expect(await crossed.get("/clients")).toMatchObject({ status: 302, to: "/login" });
    expect((await p.client.get("/money")).status).toBe(404);
    const r = await admin.fetch(`/clients/${p.clientId}/archive`, { method: "POST", headers: { origin: env.PORTAL_ORIGIN } });
    expect(r.status).toBe(403);
    const elsewhere = new Browser("https://evil.example");
    expect((await elsewhere.get("/")).status).toBe(404);
    const page = await admin.fetch("/");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("expires codes and links, and allows each only once", async () => {
    await addClient(admin, "Log In", "login@example.com");
    const b = new Browser(env.PORTAL_ORIGIN);
    const ask = async () => { await env.DB.prepare("DELETE FROM rate_limits").run(); await b.ok("/login", { contact: "login@example.com", channel: "email", next: "//evil.com" }); return (await lastMail("login@example.com")).body as string; };
    let body = await ask();
    const link = (s: string) => new URL(/http\S+/.exec(s)![0]);
    expect(link(body).searchParams.get("next")).toBe("/");
    await env.DB.prepare("UPDATE login_codes SET expires_at='2020-01-01'").run();
    expect((await b.post("/login/code", { code: /(\d{6})/.exec(body)![1]! })).status).toBe(401);
    expect((await b.get(link(body).pathname)).text).toContain("expired");
    expect((await b.post(link(body).pathname)).status).toBe(401);

    body = await ask();
    expect((await b.get(link(body).pathname)).text).toContain("Continue"); // looking doesn't use it up
    await b.ok(link(body).pathname);
    expect((await new Browser(env.PORTAL_ORIGIN).post(link(body).pathname)).status).toBe(401);
    expect((await b.post("/login/code", { code: /(\d{6})/.exec(body)![1]! })).status).toBe(401); // the code went with it

    body = await ask();
    for (let i = 0; i < 5; i++) await b.post("/login/code", { code: "000000" });
    expect((await b.post("/login/code", { code: /(\d{6})/.exec(body)![1]! })).status).toBe(401); // locked after five
  });

  it("gives nothing away about unknown addresses, and limits requests", async () => {
    await env.DB.prepare("DELETE FROM rate_limits").run();
    const b = new Browser(env.PORTAL_ORIGIN);
    expect((await b.post("/login", { contact: "nobody@example.com", channel: "email" })).to).toMatch(/^\/login\/code/);
    expect(await lastMail("nobody@example.com")).toBeNull();
    for (let i = 0; i < 3; i++) await b.post("/login", { contact: "nobody@example.com", channel: "email" });
    expect((await b.post("/login", { contact: "nobody@example.com", channel: "email" })).status).toBe(429);
  });

  it("needs the password and then the emailed code for Samuel", async () => {
    await env.DB.prepare("DELETE FROM rate_limits").run();
    await env.DB.prepare("DELETE FROM settings WHERE key='totp-step'").run();
    const good = { email: "owner@example.com", password: env.TEST_PASSWORD }, b = new Browser(env.ADMIN_ORIGIN);
    const sent = async () => (await db.one("SELECT COUNT(*) AS n FROM mock_outbox WHERE recipient='owner@example.com' AND subject LIKE '%sign-in code'")).n;
    const before = await sent();
    expect((await b.post("/login", { ...good, password: "wrong" })).status).toBe(401);
    expect(await sent()).toBe(before);
    await b.ok("/login", good);
    expect(await sent()).toBe(before + 1);
    expect((await b.get("/")).to).toBe("/login");
    expect((await b.post("/login/code", { code: "000000" })).status).toBe(401);
    // If email is down, the authenticator app's code works in its place, once.
    const code = await totp(env.ADMIN_TOTP_SECRET, Math.floor(Date.now() / 30000));
    await b.ok("/login/code", { code });
    expect((await b.get("/")).status).toBe(200);
    const c = new Browser(env.ADMIN_ORIGIN);
    await c.ok("/login", good);
    expect((await c.post("/login/code", { code })).status).toBe(401);
  });
});

describe("whose turn it is", () => {
  it("tells the client what is needed, and never asks twice for money already sent", async () => {
    const p = await signedProject(admin, "Turn Taker", "turn@example.com"), home = async () => (await p.client.get("/")).text;
    expect(await home()).toContain("Pay GHS 2,000.00");
    expect((await admin.get("/projects")).text).toMatch(/INV-\d+-\d+ unpaid/);
    await p.client.ok(`/i/${p.depositId}/report`, { amount: "500", method: "momo", reference: "TURN-1" });
    expect(await home()).toContain("Pay GHS 2,000.00"); // part of it is on the way, the rest is still to pay
    await p.client.ok(`/i/${p.depositId}/report`, { amount: "1500", method: "momo", reference: "TURN-2" });
    expect(await home()).toContain("Nothing needs you right now");
    expect(await home()).toContain("I&#39;m checking your payment");
    expect((await p.client.get(`/i/${p.depositId}`)).text).toContain("Payment being checked");
    for (const { id, amount } of await db.all("SELECT id, amount FROM payments WHERE invoice_id=?", p.depositId)) await admin.ok(`/payments/${id}/confirm`, { amount: String(amount / 100), seen: "yes" });
    const missing = (await db.one("SELECT COUNT(*) AS n FROM checklist WHERE project_id=? AND list='onboarding' AND done_at IS NULL", p.projectId)).n;
    expect(await home()).toContain(`Send me ${missing} more things`);
    expect((await admin.get("/projects")).text).toContain(`${missing} answers to come`);
  });
});

describe("Shortcuts", () => {
  const makeKey = async (...scopes: string[]) => {
    const body = new FormData(); body.append("name", "Phone"); scopes.forEach((s) => body.append("scopes", s));
    const r = await admin.fetch("/settings/shortcuts", { method: "POST", body, headers: { origin: env.ADMIN_ORIGIN } });
    return /fos_[\w-]{43}/.exec(await r.text())![0];
  };
  const call = async (key: string, path: string, json?: object) => {
    const r = await new Browser(env.ADMIN_ORIGIN).fetch(`/api${path}`, { method: json ? "POST" : "GET", body: json && JSON.stringify(json), headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } });
    return { status: r.status, ...(await r.json<any>()) };
  };
  it("walks through a reminder: choose, draft, preview, approve, send", async () => {
    const p = await signedProject(admin, "Short Cut", "short@example.com"), key = await makeKey("read", "draft", "send");
    const label = Object.keys((await call(key, "/invoices")).choices).find((l) => l.startsWith("Short Cut"))!;
    expect(label).toContain("GHS 2,000.00");
    const d = await call(key, "/reminders", { invoice: (await call(key, "/invoices")).choices[label] });
    expect(d.preview).toContain("GHS 2,000.00 is still to be paid");
    expect((await call(key, "/send", { message: d.message, approval: "0".repeat(64) })).status).toBe(409);
    expect(await call(key, "/send", { message: d.message, approval: d.approval })).toMatchObject({ sent: true, text: "Sent." });
    expect((await lastMail("short@example.com")).subject).toMatch(/^Reminder/);
    expect((await call(key, `/balance?client=${p.clientId}`)).text).toBe("Short Cut owes GHS 2,000.00.");
  });
  it("respects scopes, revocation and expiry, and ignores browser cookies", async () => {
    const key = await makeKey("leads", "notes");
    expect((await call(key, "/invoices")).status).toBe(403);
    const lead = await call(key, "/leads", { name: "New Lead", phone: "0201112223" });
    expect((await call(key, "/notes", { client: lead.client, note: "Wants a shop" })).text).toBe("Call note saved for New Lead.");
    const { id } = await db.one("SELECT id FROM api_tokens ORDER BY rowid DESC");
    await admin.ok(`/settings/shortcuts/${id}/revoke`);
    expect((await call(key, "/leads", { name: "X" })).status).toBe(401);
    const old = await makeKey("read");
    await env.DB.prepare("UPDATE api_tokens SET expires_at='2020-01-01' WHERE revoked_at IS NULL").run();
    expect((await call(old, "/clients")).status).toBe(401);
    expect((await admin.get("/api/clients")).status).toBe(401);
  });
});

describe("reminder schedule", () => {
  it("drafts on the right days, once, and respects pause and caps", async () => {
    const { draftReminders, parsePlan, dueOffset } = await import("../src/domain/reminders");
    const p = await signedProject(admin, "Rem Inder", "remind@example.com");
    await approve(admin, p.messageId);
    const n = async () => (await db.one("SELECT COUNT(*) AS n FROM messages WHERE invoice_id=? AND purpose='reminder'", p.depositId)).n;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now(), go = async (day: number) => { vi.setSystemTime(start + day * 864e5); await draftReminders(env); await draftReminders(env); };
      await go(1); expect(await n()).toBe(0);
      await go(4); expect(await n()).toBe(1); // three days before a seven-day invoice falls due
      await env.DB.prepare("UPDATE messages SET status='sent' WHERE invoice_id=? AND purpose='reminder'").bind(p.depositId).run();
      await env.DB.prepare("UPDATE clients SET reminders_paused=1 WHERE id=?").bind(p.clientId).run();
      await go(8); expect(await n()).toBe(1);
      await env.DB.prepare("UPDATE clients SET reminders_paused=0, reminders='{\"before\":[],\"after\":[1,7],\"max\":1}' WHERE id=?").bind(p.clientId).run();
      await go(8); expect(await n()).toBe(1); // the client's cap of one is already used
    } finally { vi.useRealTimers(); }
    expect(() => parsePlan({ before: "3", after: "1,2", max: "4" })).toThrow(/between reminders/);
    expect(() => parsePlan({ before: "", after: "1", max: "50" })).toThrow(/At most/);
    expect(dueOffset({ before: [3], after: [1], max: 4 }, "2027-01-10", "2027-01-12")).toBe(1); // a missed day is caught up
  });
});
