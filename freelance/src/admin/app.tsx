import { type Context, Hono } from "hono";
import { type App, OWNER, adminBySms, adminLogin, currentAdmin, endSession, requestAdminCode, verifyAdminCode } from "../auth";
import { form, go, sendFile } from "../http";
import { all, audit, run } from "../lib/db";
import { METHOD, dateTime, longDate, money, shortDate } from "../lib/format";
import { CHANNEL_LABEL, waitingMessages } from "../domain/messages";
import { totals } from "../domain/invoices";
import { TEMPLATES, type Purpose } from "../domain/templates";
import { loadProjects } from "../domain/projects";
import { Big, Doc, Empty, Head, Input, List, Row, Section, Status } from "../ui/kit";
import { Jobs, page } from "./shell";
import { work } from "./work";
import { moneyRoutes } from "./money";
import { settingsRoutes } from "./settings";

export const admin = new Hono<App>();

const door = (c: Context<App>, title: string, children: unknown) => c.html(
  <Doc title={`${title} · Freelance`} surface="admin" body="signin">
    <p class="wordmark">Samuel<br />Maclar</p>
    <main>{children}</main>
  </Doc>);
admin.get("/login", (c) => (adminBySms(c.env) ? door(c, "Sign in", (
  <>
    <Head title="Sign in" sub="You'll get a code by text." />
    <form method="post" action="/login/phone">
      <Input label="Phone number" name="phone" type="tel" inputmode="tel" autocomplete="tel" required />
      <button class="primary">Send code</button>
    </form>
    <p class="hint"><a href="/login/password">Use password instead</a></p>
  </>)) : c.redirect("/login/password")));
admin.post("/login/phone", async (c) => { await requestAdminCode(c, await form(c)); return go(c, "/login/code"); });
admin.get("/login/code", (c) => door(c, "Enter your code", (
  <>
    <Head title="Enter your code" sub="If that's one of your numbers, a 6-digit code is on its way. It works once and expires in 10 minutes." />
    <form method="post" action="/login/code">
      <Input label="Code" name="code" class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength={7} required autofocus />
      <button class="primary">Sign in</button>
    </form>
    <p class="hint"><a href="/login">Send a new code</a></p>
  </>)));
admin.post("/login/code", async (c) => { await verifyAdminCode(c, String((await form(c)).code ?? "")); return go(c, "/"); });
admin.get("/login/password", (c) => door(c, "Sign in", (
  <>
    <Head title="Sign in" />
    <form method="post" action="/login">
      <Input label="Email or phone number" name="email" autocomplete="username" required />
      <Input label="Password" name="password" type="password" autocomplete="current-password" required />
      <Input label="Code from your authenticator app" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required />
      <button class="primary">Sign in</button>
    </form>
    {adminBySms(c.env) && <p class="hint"><a href="/login">Text me a code instead</a></p>}
  </>)));
admin.post("/login", async (c) => { await adminLogin(c, await form(c)); return go(c, "/"); });

admin.use(async (c, next) => {
  const a = await currentAdmin(c);
  if (!a) return c.req.header("x-form") ? c.json({ to: "/login" }) : c.redirect("/login");
  c.set("session", a.session);
  c.set("me", a.key);
  await next();
});
admin.post("/logout", async (c) => { await endSession(c); return go(c, "/login"); });
// Samuel's button signs out every admin, which is what he needs if a login gets out. Anyone else's covers only their own.
admin.post("/logout-all", async (c) => { await run(c.env, "DELETE FROM sessions WHERE kind='admin' AND (?1=?2 OR contact=?1)", c.var.me, OWNER); await audit(c.env, c.var.me, "signed out everywhere", "session", "admin"); return go(c, "/login"); });

admin.get("/", async (c) => {
  const [messages, payments, drafts, loaded, t, scheduled] = await Promise.all([
    waitingMessages(c.env),
    all(c.env, "SELECT * FROM payment_view WHERE status='pending' OR unallocated > 0 ORDER BY created_at"),
    all(c.env, "SELECT * FROM invoice_view WHERE status='draft' ORDER BY created_at"),
    loadProjects(c.env, "p.status='active' ORDER BY p.created_at DESC LIMIT 50"),
    totals(c.env),
    all(c.env, "SELECT m.*, c.name AS client_name FROM messages m JOIN clients c ON c.id=m.client_id WHERE m.status='approved' ORDER BY m.send_after"),
  ]);
  const n = messages.length + payments.length + drafts.length;
  return page(c, "today", "Today", (
    <>
      <Head title={n ? `${n} thing${n > 1 ? "s" : ""} need${n > 1 ? "" : "s"} you` : "Nothing needs you"} sub={longDate(new Date().toISOString())} />
      <div class="cols">
        <div>
          {n ? <section aria-label="Waiting on you"><ul class="list queue">
            {payments.map((p) => <Row href={`/payments/${p.id}`} lead={p.unallocated ? "Decide" : "Check"} title={`Payment from ${p.client_name}`} sub={`${METHOD[p.method]} ${p.reference}`} value={money(p.unallocated || p.amount)} status={p.unallocated ? <Status of="payment:pending" label="Needs a decision" /> : undefined} />)}
            {messages.map((m) => <Row href={`/messages/${m.id}`} lead={m.status === "failed" ? "Resend" : "Approve"} title={`${TEMPLATES[m.purpose as Purpose].label} to ${m.client_name}`} sub={`${m.subject ?? CHANNEL_LABEL[m.channel as "email"]}, written ${shortDate(m.created_at)}`} status={m.status === "failed" ? <Status of="message:failed" /> : undefined} />)}
            {drafts.map((i) => <Row href={`/invoices/${i.id}`} lead="Issue" title={`Invoice for ${i.client_name}`} sub={i.project_name} value={money(i.total)} />)}
          </ul></section> : <Empty>Messages to approve, payments to check and invoices to issue show up here.</Empty>}
          {scheduled.length > 0 && <Section title="Approved, not sent yet"><List>{scheduled.map((m) => <Row href={`/messages/${m.id}`} title={`${TEMPLATES[m.purpose as Purpose].label} to ${m.client_name}`} sub={m.send_after?.startsWith("9999") ? "You are sending this one yourself" : `Goes out ${dateTime(m.send_after)}`} />)}</List></Section>}
          <Section title="Active projects" action={loaded.length ? <a href="/projects">See all</a> : undefined}>
            {loaded.length ? <Jobs projects={loaded} /> : <Empty>No projects yet. <a href="/clients/new">Add a client</a> to start one.</Empty>}
          </Section>
        </div>
        <aside>
          <section><h2>You are owed</h2><Big amount={t.outstanding} />
            <p class="sub">{t.overdue ? <span class="status bad">{t.overdue === t.outstanding ? "All of it" : money(t.overdue)} is overdue</span> : t.outstanding ? "None of it is overdue." : "Every issued invoice is paid."}</p></section>
          <section><h2>Received so far</h2><p class="mid">{money(t.collected - t.refunded)}</p><p class="sub"><a href="/money">See all money</a></p></section>
        </aside>
      </div>
    </>
  ));
});
admin.get("/files/:id", (c) => sendFile(c, c.req.param("id")));
work(admin);
moneyRoutes(admin);
settingsRoutes(admin);
