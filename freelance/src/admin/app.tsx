import { Hono } from "hono";
import { type App, adminLogin, currentSession, endSession } from "../auth";
import { form, go, sendFile } from "../http";
import { all, audit, run } from "../lib/db";
import { date, dateTime, money } from "../lib/format";
import { CHANNEL_LABEL, waitingMessages } from "../domain/messages";
import { totals } from "../domain/invoices";
import { TEMPLATES, type Purpose } from "../domain/templates";
import { loadProject, progress, STAGES } from "../domain/projects";
import { METHOD } from "../pdf";
import { Doc, Empty, Head, Input, List, Row, Section, Status } from "../ui/kit";
import { page } from "./shell";
import { work } from "./work";
import { moneyRoutes } from "./money";
import { settingsRoutes } from "./settings";

export const admin = new Hono<App>();

admin.get("/login", (c) => c.html(
  <Doc title="Sign in · Freelance" surface="portal" body="narrow">
    <main>
      <div class="mark" /><Head title="Sign in" />
      <form method="post" action="/login">
        <Input label="Email" name="email" type="email" autocomplete="username" required />
        <Input label="Password" name="password" type="password" autocomplete="current-password" required />
        <Input label="Code from your authenticator app" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required />
        <button class="primary">Sign in</button>
      </form>
    </main>
  </Doc>));
admin.post("/login", async (c) => { await adminLogin(c, await form(c)); return go(c, "/"); });

admin.use(async (c, next) => {
  const s = await currentSession(c, "admin");
  if (!s) return c.req.header("x-form") ? c.json({ to: "/login" }) : c.redirect("/login");
  c.set("session", s);
  await next();
});
admin.post("/logout", async (c) => { await endSession(c); return go(c, "/login"); });
admin.post("/logout-all", async (c) => { await run(c.env, "DELETE FROM sessions WHERE kind='admin'"); await audit(c.env, "samuel", "signed out everywhere", "session", "admin"); return go(c, "/login"); });

admin.get("/", async (c) => {
  const [messages, payments, drafts, projects, t, scheduled] = await Promise.all([
    waitingMessages(c.env),
    all(c.env, "SELECT * FROM payment_view WHERE status='pending' OR unallocated > 0 ORDER BY created_at"),
    all(c.env, "SELECT * FROM invoice_view WHERE status='draft' ORDER BY created_at"),
    all(c.env, "SELECT id FROM projects WHERE status='active' ORDER BY created_at DESC LIMIT 50"),
    totals(c.env),
    all(c.env, "SELECT m.*, c.name AS client_name FROM messages m JOIN clients c ON c.id=m.client_id WHERE m.status='approved' ORDER BY m.send_after"),
  ]);
  const loaded = await Promise.all(projects.map((p) => loadProject(c.env, p.id)));
  const nothing = !messages.length && !payments.length && !drafts.length;
  return page(c, "today", "Today", (
    <>
      <Head title="Today" sub={date(new Date().toISOString())} />
      {(t.outstanding > 0 || t.collected > 0) && <dl class="figures"><div><dt>Outstanding</dt><dd>{money(t.outstanding)}</dd></div><div><dt>Overdue</dt><dd class={t.overdue ? "bad" : ""}>{money(t.overdue)}</dd></div></dl>}
      {payments.length > 0 && <Section title="Check these payments"><List>{payments.map((p) => <Row href={`/payments/${p.id}`} title={p.client_name} sub={`${METHOD[p.method]} ${p.reference}`} value={money(p.unallocated || p.amount)} status={<Status of="payment:pending" label={p.unallocated ? "Needs a decision" : undefined} />} />)}</List></Section>}
      {messages.length > 0 && <Section title="Read and approve"><List>{messages.map((m) => <Row href={`/messages/${m.id}`} title={`${TEMPLATES[m.purpose as Purpose].label} to ${m.client_name}`} sub={`${CHANNEL_LABEL[m.channel as "email"]}, written ${date(m.created_at)}`} status={<Status of={`message:${m.status}`} />} />)}</List></Section>}
      {drafts.length > 0 && <Section title="Issue these invoices"><List>{drafts.map((i) => <Row href={`/invoices/${i.id}`} title={i.client_name} sub={i.project_name} value={money(i.total)} status={<Status of="invoice:draft" />} />)}</List></Section>}
      {nothing && <Section title="Waiting on you"><Empty>Nothing right now. Messages to approve, payments to check and invoices to issue show up here.</Empty></Section>}
      {scheduled.length > 0 && <Section title="Approved, not sent yet"><List>{scheduled.map((m) => <Row href={`/messages/${m.id}`} title={`${TEMPLATES[m.purpose as Purpose].label} to ${m.client_name}`} sub={m.send_after?.startsWith("9999") ? "You are sending this one yourself" : `Goes out ${dateTime(m.send_after)}`} />)}</List></Section>}
      <Section title="Active projects" action={loaded.length ? <a href="/projects">See all</a> : undefined}>
        {loaded.length ? <List>{loaded.map((p) => { const { stage, done } = progress(p); return <Row href={`/projects/${p.project.id}`} title={p.project.name} sub={p.project.client_name} status={<span class="status">{done ? "Done" : STAGES[stage]}</span>} />; })}</List>
          : <Empty>No projects yet. <a href="/clients/new">Add a client</a> to start one.</Empty>}
      </Section>
    </>
  ));
});
admin.get("/files/:id", (c) => sendFile(c, c.req.param("id")));
work(admin);
moneyRoutes(admin);
settingsRoutes(admin);
