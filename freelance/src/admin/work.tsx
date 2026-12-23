import type { Hono } from "hono";
import { type App } from "../auth";
import { UserError } from "../env";
import { checkUpload, form, go, pdf } from "../http";
import { type Row as Rec, all, audit, isUnique, must, one, run, settings } from "../lib/db";
import { date, dateTime, money, now, oneOf, parseDate, parseEmail, parseMoney, parsePhone, shortDate, text, today } from "../lib/format";
import { id } from "../lib/crypto";
import { CHANNEL_LABEL, channelsFor, draftMessage } from "../domain/messages";
import { type AgreementContent, type QuoteContent, finalise, loadVersion, parseQuote, quoteFor, saveDraft } from "../domain/documents";
import { type Project, addPlan, cancelProject, createProject, endPlan, loadProject, loadProjects, progress, readyForHandover, startMilestone, submitMilestone } from "../domain/projects";
import { CAPS, parsePlan } from "../domain/reminders";
import { draftInvoice, itemsTotal, parseItems, totals } from "../domain/invoices";
import { documentCopy } from "../domain/pdfs";
import { fileSize, storeFile } from "../domain/files";
import { TEMPLATES } from "../domain/templates";
import { Act, Area, Big, Check, Empty, Fold, Head, Input, ItemEditor, Items, List, More, Row, Section, Select, Status, Track, invoiceState } from "../ui/kit";
import { Jobs, page } from "./shell";

const CHANNELS: [string, string][] = [["email", "Email"], ["whatsapp", "WhatsApp"], ["sms", "SMS"]];

function clientFields(c: Rec = {}) {
  return (
    <>
      <Input label="Name" name="name" value={c.name} required autocomplete="off" />
      <Input label="Business name" name="company" value={c.company} hint="Optional" />
      <div class="pair">
        <Input label="Email" name="email" type="email" value={c.email} autocomplete="off" />
        <Input label="Phone or WhatsApp number" name="phone" type="tel" value={c.phone} autocomplete="off" placeholder="024 123 4567" />
      </div>
      <Area label="What they need" name="need" value={c.need} />
      <div class="pair">
        <Input label="Where they came from" name="source" value={c.source} placeholder="Instagram, referral…" />
        <Select label="Usually contact by" name="preferred_channel" value={c.preferred_channel ?? "email"} options={CHANNELS} />
      </div>
    </>
  );
}
export async function saveClient(env: App["Bindings"], f: Rec, actor: string, cid?: string) {
  const v = [text(f.name, "Name", 120), text(f.company, "Business name", 160, false) || null, parseEmail(f.email), parsePhone(f.phone), text(f.need, "What they need", 3000, false) || null, text(f.source, "Source", 120, false) || null, f.preferred_channel ? oneOf(f.preferred_channel, ["email", "sms", "whatsapp"], "Channel") : "email"];
  const newId = cid ?? id();
  try {
    if (cid) {
      const old = await must(env, "Client", "SELECT * FROM clients WHERE id=?", cid);
      // Consent was given for a number, so a new number needs new consent. Old sessions belong to the old address.
      await run(env, "UPDATE clients SET name=?, company=?, email=?, phone=?, need=?, source=?, preferred_channel=? WHERE id=?", ...v, cid);
      if (old.phone !== v[3]) await run(env, "UPDATE clients SET wa_opt_in_at=NULL, wa_last_inbound_at=NULL WHERE id=?", cid);
      if (old.phone !== v[3] || old.email !== v[2]) await run(env, "DELETE FROM sessions WHERE client_id=?", cid);
    } else await run(env, "INSERT INTO clients (id, name, company, email, phone, need, source, preferred_channel, created_at) VALUES (?,?,?,?,?,?,?,?,?)", newId, ...v, now());
  } catch (e) {
    if (isUnique(e)) throw new UserError("Another client already uses that email or phone number.", 409);
    throw e;
  }
  await audit(env, actor, cid ? "client updated" : "client added", "client", newId);
  return newId;
}

/** The single most useful thing to do on this project right now. */
function nextStep(p: Project, waiting: Rec | undefined): { title: string; detail: string; href?: string; post?: string; label: string; fields?: Record<string, string> } | null {
  const { stage, done } = progress(p), base = `/projects/${p.project.id}`;
  if (p.project.status !== "active" || done) return null;
  if (waiting) return { title: `${TEMPLATES[waiting.purpose as keyof typeof TEMPLATES].label} message is ready`, detail: "Read it, then approve it to send.", href: `/messages/${waiting.id}`, label: "Read and approve" };
  const draft = p.invoices.find((i) => i.status === "draft");
  if (draft) return { title: `Invoice for ${money(draft.total)} is drafted`, detail: "Check it, then issue it to give it a number.", href: `/invoices/${draft.id}`, label: "Check invoice" };
  const owed = p.invoices.find((i) => i.status === "issued");
  const wait = (title: string, detail: string, href: string, label: string) => ({ title, detail, href, label });
  if (stage === 0) {
    if (!p.quote) return { title: "Write the quote", detail: "Set out the work, the price and how payment is split.", post: `${base}/quote`, label: "Write quote" };
    if (p.quote.status === "sent") return wait("Waiting for the client to accept the quote", `Sent ${date(p.quote.sent_at)}.`, `/documents/${p.quote.id}`, "See quote");
    if (p.quote.status === "declined") return wait("The client declined the quote", p.quote.decline_reason ?? "", `/documents/${p.quote.id}`, "Revise quote");
    return wait("Finish the quote", "", `/documents/${p.quote.id}`, "Open quote");
  }
  if (stage === 1) return p.agreement?.status === "sent"
    ? wait("Waiting for the client to sign", `Sent ${date(p.agreement.sent_at)}.`, `/documents/${p.agreement.id}`, "See agreement")
    : wait("Check the agreement", "It was filled in from the accepted quote.", `/documents/${p.agreement!.id}`, "Check agreement");
  if (owed) return wait(`Waiting for ${money(owed.balance)}`, `${owed.number}, due ${date(owed.due_on)}.`, `/invoices/${owed.id}`, "See invoice");
  if (stage === 3) return wait("Waiting for the client's onboarding items", `${p.onboarding.filter((o) => o.done_at).length} of ${p.onboarding.length} received.`, "#onboarding", "See items");
  const m = p.milestones.find((x) => x.status !== "approved");
  if (m) {
    if (m.status === "submitted") return wait(`${m.title} is with the client`, "Waiting for them to approve it or ask for changes.", "#milestones", "See milestone");
    if (m.status === "in_progress") return wait(`Working on ${m.title}`, "Send it for review when it is ready.", "#milestones", "Send for review");
    return { title: m.status === "changes" ? `Changes asked on ${m.title}` : `Start ${m.title}`, detail: m.status === "changes" ? m.feedback : "The client sees this as in progress.", post: `/milestones/${m.id}/start`, label: m.status === "changes" ? "Start changes" : "Start" };
  }
  if (stage === 6) return p.project.handover_ready_at ? wait("Waiting for the client to confirm handover", "", "#handover", "See list") : wait("Finish the handover checklist", "Then tell the client it is ready.", "#handover", "Open checklist");
  return null;
}

export function work(app: Hono<App>) {
  // ------------------------------------------------------------ clients
  app.get("/clients", async (c) => {
    const q = c.req.query("q")?.trim() ?? "";
    const rows = await all(c.env,
      `SELECT c.*, (SELECT COALESCE(SUM(balance),0) FROM invoice_view i WHERE i.client_id=c.id) AS owes FROM clients c
       WHERE ?1 = '' OR c.name LIKE '%'||?1||'%' OR c.company LIKE '%'||?1||'%' OR c.email LIKE '%'||?1||'%' OR c.phone LIKE '%'||?1||'%' ORDER BY c.name COLLATE NOCASE LIMIT 500`, q);
    const group = (status: string, title: string, none?: string) => {
      const list = rows.filter((r) => r.status === status);
      if (!list.length && !none) return null;
      return <Section title={title}>{list.length ? <List>{list.map((r) => <Row href={`/clients/${r.id}`} title={r.name} sub={r.company ?? r.email ?? r.phone ?? r.need} value={r.owes ? money(r.owes) : undefined} status={r.owes ? <span class="status">owed</span> : undefined} />)}</List> : <Empty>{none}</Empty>}</Section>;
    };
    return page(c, "clients", "Clients", (
      <>
        <Head title="Clients"><a class="button primary" href="/clients/new">Add client</a></Head>
        {(rows.length > 8 || q) && <form action="/clients"><input name="q" type="search" value={q} placeholder="Search name, business, email or phone" aria-label="Search clients" /></form>}
        {group("prospect", "Prospects", q ? "None match." : "Add someone who has asked about work, and turn the conversation into a quote from their page.")}
        {group("active", "Clients")}
        {group("archived", "Archived")}
      </>
    ));
  });
  app.get("/clients/new", (c) => page(c, "clients", "Add client", (
    <><Head title="Add client" back={["/clients", "Clients"]} /><form class="page-form" method="post" action="/clients">{clientFields()}<button class="primary">Add client</button></form></>
  )));
  app.post("/clients", async (c) => go(c, `/clients/${await saveClient(c.env, await form(c), "samuel")}`));

  app.get("/clients/:id", async (c) => {
    const cid = c.req.param("id");
    const k = await must(c.env, "Client", "SELECT * FROM clients WHERE id=?", cid);
    const [projects, invoices, notes, messages, sessions, s] = await Promise.all([
      all(c.env, "SELECT * FROM projects WHERE client_id=? ORDER BY created_at DESC", cid),
      all(c.env, "SELECT * FROM invoice_view WHERE client_id=? AND NOT (status='void' AND number IS NULL) ORDER BY created_at DESC LIMIT 50", cid),
      all(c.env, "SELECT * FROM notes WHERE client_id=? ORDER BY created_at DESC LIMIT 50", cid),
      all(c.env, "SELECT * FROM messages WHERE client_id=? ORDER BY created_at DESC LIMIT 20", cid),
      all(c.env, "SELECT * FROM sessions WHERE client_id=? AND expires_at > ? ORDER BY last_seen_at DESC", cid, now()),
      settings(c.env),
    ]);
    const plan = k.reminders ? JSON.parse(k.reminders) : s.reminders;
    const owed = invoices.reduce((n, i) => n + i.balance, 0);
    return page(c, "clients", k.name, (
      <>
        <Head title={k.name} back={["/clients", "Clients"]} sub={[k.company, k.status === "prospect" ? "Prospect" : k.status === "archived" ? "Archived" : null].filter(Boolean).join(" · ")}>
          {channelsFor(k).length > 0 && <Act to={`/clients/${cid}/message`} label="Write message" />}
        </Head>
        <div class="cols">
        <div>
        {k.need && <Section title="What they need"><p class="prose">{k.need}</p></Section>}
        <Section title="Projects">
          {projects.length > 0 && <List>{projects.map((p) => <Row href={`/projects/${p.id}`} title={p.name} status={<Status of={`project:${p.status}`} />} />)}</List>}
          <More label={projects.length ? "Start another project" : "Start a project"} open={!projects.length && k.status !== "archived"}>
            <form method="post" action={`/clients/${cid}/projects`}><Input label="Project name" name="name" required hint="Clients see this name on documents and messages, for example “Website redesign”." /><button class="primary">Start project and write quote</button></form>
          </More>
        </Section>
        <Section title="Notes and calls">
          <form method="post" action={`/clients/${cid}/notes`}>
            <Area label="Add a note" name="body" required rows={3} />
            <div class="choices"><label><input type="radio" name="kind" value="call" checked />Call</label><label><input type="radio" name="kind" value="note" />Note</label></div>
            <button>Save</button>
          </form>
          {notes.length > 0 && <List>{notes.map((n) => <Row lead={shortDate(n.created_at)} title={<span class="prose">{n.body}</span>} sub={`${n.kind === "call" ? "Call" : n.kind === "reply" ? "From client" : "Note"}, ${n.created_at.slice(11, 16)}`} />)}</List>}
        </Section>
        {messages.length > 0 && <Section title="Messages"><List>{messages.map((m) => <Row href={`/messages/${m.id}`} lead={shortDate(m.created_at)} title={TEMPLATES[m.purpose as "custom"].label} sub={CHANNEL_LABEL[m.channel as "email"]} status={<Status of={`message:${m.status}`} />} />)}</List></Section>}
        </div>
        <aside>
        {invoices.length > 0 && <section><h2>{owed ? "Owes you" : "Owes nothing"}</h2>{owed > 0 && <Big amount={owed} />}</section>}
        <Section title="Contact"><dl class="facts">
          <dt>Email</dt><dd>{k.email ? <a href={`mailto:${k.email}`}>{k.email}</a> : "Not added"}</dd>
          <dt>Phone</dt><dd>{k.phone ? <a href={`tel:${k.phone}`}>{k.phone}</a> : "Not added"}</dd>
          {k.source && <><dt>Came from</dt><dd>{k.source}</dd></>}
        </dl></Section>
        {invoices.length > 0 && <Section title="Invoices"><List>{invoices.map((i) => <Row href={`/invoices/${i.id}`} title={i.number ?? "Not issued"} sub={i.project_name} value={money(i.balance || i.total)} status={<Status of={invoiceState(i, today())} />} />)}</List></Section>}
        <Section title="Payment reminders">
          <p class="sub">{k.reminders_paused ? "Paused. No reminders are being written for this client." : `Written for your approval ${plan.before.length ? `${plan.before.join(", ")} days before and ` : ""}${plan.after.join(", ") || "0"} days after the due date, at most ${plan.max} per invoice.`}</p>
          <div class="stack"><Act to={`/clients/${cid}/reminders/pause`} label={k.reminders_paused ? "Resume reminders" : "Pause reminders"} /></div>
          <More label="Change this client's schedule">
            <form method="post" action={`/clients/${cid}/reminders`}>
              <div class="pair"><Input label="Days before due" name="before" value={plan.before.join(", ")} hint="Separate with commas, or leave empty" /><Input label="Days after due" name="after" value={plan.after.join(", ")} /></div>
              <Input label="Most reminders per invoice" name="max" value={plan.max} inputmode="numeric" hint={`Up to ${CAPS.max}, at least ${CAPS.minGap} days apart.`} />
              <button>Save schedule</button>
            </form>
          </More>
        </Section>
        <Section title="Details and access">
          <More label="Edit details"><form method="post" action={`/clients/${cid}`}>{clientFields(k)}<button class="primary">Save details</button></form></More>
          <More label={k.wa_opt_in_at ? `WhatsApp consent given ${date(k.wa_opt_in_at)}` : "WhatsApp consent not recorded"}>
            {k.wa_opt_in_at ? <Act to={`/clients/${cid}/whatsapp`} label="Withdraw consent" fields={{ allow: "" }} /> : (
              <form method="post" action={`/clients/${cid}/whatsapp`}><input type="hidden" name="allow" value="yes" /><Input label="How did they agree?" name="how" required placeholder="Said yes on our call on Monday" hint="WhatsApp requires clear consent before business messages. This is kept in the activity log." /><button>Record consent</button></form>
            )}
          </More>
          <More label={sessions.length ? `Signed in to the portal on ${sessions.length} device${sessions.length > 1 ? "s" : ""}` : "Not signed in to the portal"}>
            {sessions.length ? <><List>{sessions.map((x) => <Row title={x.contact} sub={`Last seen ${dateTime(x.last_seen_at)}`} />)}</List><div class="stack"><Act to={`/clients/${cid}/signout`} label="Sign them out everywhere" /></div></> : <p class="sub">They sign in at {c.env.PORTAL_ORIGIN.replace(/^https?:\/\//, "")} with a one-time code.</p>}
          </More>
          <div class="stack"><Act to={`/clients/${cid}/archive`} label={k.status === "archived" ? "Bring back from archive" : "Archive client"} confirm={k.status === "archived" ? undefined : "Archive this client? They will be signed out and reminders will stop."} /></div>
        </Section>
        </aside>
        </div>
      </>
    ));
  });
  app.post("/clients/:id", async (c) => go(c, `/clients/${await saveClient(c.env, await form(c), "samuel", c.req.param("id"))}`, "Details saved."));
  app.post("/clients/:id/notes", async (c) => {
    const f = await form(c), cid = c.req.param("id");
    await must(c.env, "Client", "SELECT id FROM clients WHERE id=?", cid);
    await run(c.env, "INSERT INTO notes (id, client_id, kind, body, created_at) VALUES (?,?,?,?,?)", id(), cid, oneOf(f.kind, ["note", "call"], "Type"), text(f.body, "Note"), now());
    return go(c, `/clients/${cid}`, "Saved.");
  });
  app.post("/clients/:id/message", async (c) => go(c, `/messages/${await draftMessage(c.env, { clientId: c.req.param("id"), purpose: "custom", actor: "samuel" })}`));
  app.post("/clients/:id/projects", async (c) => {
    const pid = await createProject(c.env, c.req.param("id"), (await form(c)).name, "samuel");
    return go(c, `/documents/${await quoteFor(c.env, pid)}`);
  });
  app.post("/clients/:id/reminders", async (c) => {
    const cid = c.req.param("id");
    await run(c.env, "UPDATE clients SET reminders=? WHERE id=?", JSON.stringify(parsePlan(await form(c))), cid);
    await audit(c.env, "samuel", "reminder schedule changed", "client", cid);
    return go(c, `/clients/${cid}`, "Schedule saved.");
  });
  app.post("/clients/:id/reminders/pause", async (c) => {
    const cid = c.req.param("id");
    const r = await one(c.env, "UPDATE clients SET reminders_paused = 1 - reminders_paused WHERE id=? RETURNING reminders_paused", cid);
    if (r?.reminders_paused) await run(c.env, "UPDATE messages SET status='cancelled', approved_hash=NULL, error='Reminders were paused.' WHERE client_id=? AND purpose='reminder' AND status IN ('pending','approved','failed')", cid);
    await audit(c.env, "samuel", r?.reminders_paused ? "reminders paused" : "reminders resumed", "client", cid);
    return go(c, `/clients/${cid}`);
  });
  app.post("/clients/:id/whatsapp", async (c) => {
    const f = await form(c), cid = c.req.param("id");
    if (f.allow) {
      const k = await must(c.env, "Client", "SELECT phone FROM clients WHERE id=?", cid);
      if (!k.phone) throw new UserError("Add their phone number first.");
      const how = text(f.how, "How they agreed", 300);
      await run(c.env, "UPDATE clients SET wa_opt_in_at=? WHERE id=?", now(), cid);
      await audit(c.env, "samuel", "WhatsApp consent recorded", "client", cid, how);
    } else {
      await run(c.env, "UPDATE clients SET wa_opt_in_at=NULL WHERE id=?", cid);
      await audit(c.env, "samuel", "WhatsApp consent withdrawn", "client", cid);
    }
    return go(c, `/clients/${cid}`);
  });
  app.post("/clients/:id/signout", async (c) => {
    const cid = c.req.param("id");
    await run(c.env, "DELETE FROM sessions WHERE client_id=?", cid);
    await run(c.env, "UPDATE login_codes SET used_at=? WHERE client_id=? AND used_at IS NULL", now(), cid);
    await audit(c.env, "samuel", "client signed out everywhere", "client", cid);
    return go(c, `/clients/${cid}`, "Signed out everywhere.");
  });
  app.post("/clients/:id/archive", async (c) => {
    const cid = c.req.param("id");
    await run(c.env, "UPDATE clients SET status = CASE WHEN status != 'archived' THEN 'archived' WHEN EXISTS (SELECT 1 FROM projects p JOIN documents d ON d.project_id=p.id WHERE p.client_id=clients.id AND d.kind='agreement' AND d.status='accepted') THEN 'active' ELSE 'prospect' END WHERE id=?", cid);
    await run(c.env, "DELETE FROM sessions WHERE client_id=? AND (SELECT status FROM clients WHERE id=?)='archived'", cid, cid);
    await audit(c.env, "samuel", "archive toggled", "client", cid);
    return go(c, `/clients/${cid}`);
  });

  // ------------------------------------------------------------ projects
  app.get("/projects", async (c) => {
    const open = await loadProjects(c.env, "p.status IN ('active','on_hold') ORDER BY p.created_at DESC LIMIT 100");
    const closed = await all(c.env, "SELECT p.*, c.name AS client_name FROM projects p JOIN clients c ON c.id=p.client_id WHERE p.status IN ('completed','cancelled') ORDER BY p.created_at DESC LIMIT 100");
    return page(c, "projects", "Projects", (
      <>
        <Head title="Projects" />
        {open.length ? <Jobs projects={open} /> : <Empty>No open projects. Start one from a <a href="/clients">client's page</a>.</Empty>}
        {closed.length > 0 && <Section title="Finished and cancelled"><List>{closed.map((p) => <Row href={`/projects/${p.id}`} title={p.name} sub={p.client_name} status={<Status of={`project:${p.status}`} />} />)}</List></Section>}
      </>
    ));
  });

  app.get("/projects/:id", async (c) => {
    const pid = c.req.param("id");
    const p = await loadProject(c.env, pid);
    const [waiting, t, costs, held] = await Promise.all([
      one(c.env, "SELECT * FROM messages WHERE project_id=? AND status='pending' ORDER BY created_at DESC", pid), totals(c.env, pid),
      all(c.env, "SELECT * FROM costs WHERE project_id=? ORDER BY spent_on DESC", pid),
      one<{ n: number }>(c.env, "SELECT COALESCE(SUM(y.amount - y.refunded),0) AS n FROM payment_view y JOIN invoices i ON i.id=y.invoice_id WHERE i.project_id=? AND y.status='confirmed'", pid),
    ]);
    const next = nextStep(p, waiting ?? undefined), s = p.project.status, live = s === "active" || s === "on_hold", stage = progress(p).stage;
    const count = (l: Rec[]) => `${l.filter((x) => x.done_at).length} of ${l.length}`;
    const docRow = (d: Rec | undefined, label: string) => d && <Row href={`/documents/${d.id}`} title={label} sub={d.accepted_at ? `Accepted ${date(d.accepted_at)}` : d.number} status={<Status of={`document:${d.status}`} />} />;
    return page(c, "projects", p.project.name, (
      <>
        <Head title={p.project.name} back={["/projects", "Projects"]} sub={<a href={`/clients/${p.project.client_id}`}>{p.project.client_name}</a>} />
        <Track {...progress(p)} stopped={s === "cancelled" ? "Cancelled" : s === "on_hold" ? "On hold" : undefined} />
        {next && <div class="next"><p><strong>{next.title}</strong>{next.detail}</p>{next.href ? <a class="button primary" href={next.href}>{next.label}</a> : <Act to={next.post!} label={next.label} kind="primary" />}</div>}
        {s === "cancelled" && held!.n > 0 && <div class="next quiet"><p><strong>You received {money(held!.n)} on this project</strong>If you owe any of it back, record the refund on the payment so your totals stay right.</p><a class="button" href="/money">See payments</a></div>}

        <div class="cols">
        <div>
        <Section title="Milestones" id="milestones">
          {p.milestones.length ? <List>{p.milestones.map((m) => (
            <li><div class="row"><span class="row-main"><span class="row-title">{m.title}</span><span class="row-sub">{m.detail}</span>{m.feedback && <span class="row-sub">Client: “{m.feedback}”</span>}</span><span class="row-end"><span class="num">{money(m.amount)}</span><Status of={`milestone:${m.status}`} /></span></div>
              {s === "active" && ["planned", "in_progress", "changes"].includes(m.status) && <More label="Send for review"><form method="post" action={`/milestones/${m.id}/submit`}><Area label="Note to the client" name="note" hint="Shown on the portal, for example a preview link and what to look at." /><div class="stack"><button class="primary">Send for review</button></div></form>{m.status !== "in_progress" && <div class="stack"><Act to={`/milestones/${m.id}/start`} label="Mark as in progress" /></div>}</More>}
            </li>))}</List> : <Empty>Filled in from the payment schedule once the agreement is signed.</Empty>}
        </Section>

        <Fold title="Onboarding" id="onboarding" note={count(p.onboarding)} open={live && stage <= 3}>
          <ul class="ticks">{p.onboarding.map((o) => <Check to={live ? `/checklist/${o.id}/toggle` : undefined} label="Mark received" done={!!o.done_at} title={o.label} sub={o.answer} />)}</ul>
          {live && <More label="Ask for something else"><form method="post" action={`/projects/${pid}/checklist`}><input type="hidden" name="list" value="onboarding" /><Input label="What you need" name="label" required /><button>Add to list</button></form></More>}
        </Fold>

        <Section title="Files">
          {p.files.length ? <List>{p.files.map((f) => <Row href={`/files/${f.id}`} lead={shortDate(f.created_at)} title={f.name} sub={`${f.uploaded_by === "client" ? "From client" : "From you"}, ${fileSize(f.size)}`} />)}</List> : <Empty>No files yet. Anything you add here can be downloaded by the client.</Empty>}
          <More label="Share a file with the client"><form method="post" action={`/projects/${pid}/files`} data-upload={`/projects/${pid}/files`}><Input label="File" name="file" type="file" required hint="Up to 25 MB" /><button>Upload</button></form></More>
        </Section>

        <Fold title="Handover" id="handover" note={count(p.handover)} open={live && stage >= 5}>
          <ul class="ticks">{p.handover.map((h) => <Check to={live ? `/checklist/${h.id}/toggle` : undefined} label="Mark done" done={!!h.done_at} title={h.label} sub={h.answer} />)}</ul>
          {p.project.handover_confirmed_at ? <p class="sub">The client confirmed receipt on {dateTime(p.project.handover_confirmed_at)}.</p> : s === "active" && <>
            <More label="Add to the list"><form method="post" action={`/projects/${pid}/checklist`}><input type="hidden" name="list" value="handover" /><Input label="Item" name="label" required /><Input label="Detail the client should have" name="answer" hint="For example the hosting provider and the email the account uses. Never a password." /><button>Add to list</button></form></More>
            {!p.project.handover_ready_at && progress(p).stage >= 6 && <Act to={`/projects/${pid}/handover`} label="Ready: write handover message" kind="primary" />}</>}
        </Fold>

        </div>
        <aside>
        <Section title="Money">
          <h3>{t.outstanding || !t.collected ? "Still owed" : "Paid in full so far"}</h3><Big amount={t.outstanding || t.collected - t.refunded} bad={t.overdue > 0} />
          <dl class="ledger"><dt>Invoiced</dt><dd>{money(t.invoiced)}</dd><dt>Collected</dt><dd>{money(t.collected)}</dd>{t.refunded > 0 && <><dt>Refunded</dt><dd>{money(-t.refunded)}</dd></>}<dt>Costs and fees</dt><dd>{money(t.costs + t.fees)}</dd></dl>
          {p.invoices.length > 0 && <List>{p.invoices.map((i) => <Row href={`/invoices/${i.id}`} title={i.number ?? "Not issued"} sub={JSON.parse(i.items)[0].description} value={money(i.total)} status={<Status of={invoiceState(i, today())} />} />)}</List>}
          {live && <More label="Bill domain, hosting or extra work"><form method="post" action={`/projects/${pid}/invoice`}><ItemEditor items={[]} /><Input label="Days to pay" name="due_days" value="7" inputmode="numeric" /><button class="primary">Draft invoice</button></form></More>}
          <More label={costs.length ? `Costs: ${money(t.costs)}` : "Record a cost"}>
            {costs.length > 0 && <List>{costs.map((x) => <Row title={x.description} sub={`${x.category}, ${date(x.spent_on)}`} value={money(x.amount)} />)}</List>}
            <form method="post" action={`/projects/${pid}/costs`}><div class="pair"><Input label="What you paid for" name="description" required /><Select label="Type" name="category" options={[["domain", "Domain"], ["hosting", "Hosting"], ["software", "Software"], ["contractor", "Contractor"], ["other", "Other"]]} /><Input label="Amount (GHS)" name="amount" inputmode="decimal" required /><Input label="Date" name="spent_on" type="date" value={today()} required /></div><button>Save cost</button></form>
          </More>
        </Section>

        <Section title="Documents">{p.quote || p.agreement ? <List>{docRow(p.quote, "Quote")}{docRow(p.agreement, "Service agreement")}</List> : <Empty>The quote comes first.</Empty>}</Section>

        <Section title="Maintenance">
          {p.plans.length > 0 && <List>{p.plans.map((m) => <Row title={m.description} sub={m.status === "active" ? `Next invoice period ${date(m.next_on)}${m.ends_on ? `, ends ${date(m.ends_on)}` : ""}` : `Ended ${date(m.ends_on)}`} value={`${money(m.amount)} ${m.interval === "annual" ? "a year" : "a month"}`} status={m.status === "active" ? <Act to={`/plans/${m.id}/end`} label="End" confirm="End this plan? No more invoices will be drafted. Invoices already issued stay." /> : <span class="status">Ended</span>} />)}</List>}
          {s !== "cancelled" && <More label="Add a maintenance plan"><p class="sub">An invoice is drafted a week before each period. The client pays each one themselves; nothing is charged automatically.</p><form method="post" action={`/projects/${pid}/plans`}><Input label="What it covers" name="description" required value="Website maintenance" /><div class="pair"><Input label="Amount (GHS)" name="amount" inputmode="decimal" required /><Select label="Billed" name="interval" options={[["monthly", "Every month"], ["annual", "Every year"]]} /><Input label="First period starts" name="starts_on" type="date" value={today()} required /><Input label="Ends" name="ends_on" type="date" hint="Leave empty to run until you end it" /></div><button>Start plan</button></form></More>}
        </Section>

        {live && <Section title="Project status"><div class="stack"><Act to={`/projects/${pid}/hold`} label={s === "on_hold" ? "Resume project" : "Put on hold"} /></div>
          <More label="Cancel this project"><form method="post" action={`/projects/${pid}/cancel`} data-confirm="Cancel this project? Unpaid invoices will be voided and all messages stopped."><p class="sub">Unpaid invoices are voided, waiting messages are stopped and maintenance ends. Money already received stays on your books.</p><Input label="Reason" name="reason" required /><button class="danger">Cancel project</button></form></More></Section>}
        </aside>
        </div>
      </>
    ));
  });
  app.post("/projects/:id/quote", async (c) => go(c, `/documents/${await quoteFor(c.env, c.req.param("id"))}`));
  app.post("/projects/:id/invoice", async (c) => {
    const f = await form(c), p = await must(c.env, "Project", "SELECT * FROM projects WHERE id=?", c.req.param("id"));
    const items = parseItems(f), days = Number(f.due_days);
    if (!Number.isInteger(days) || days < 0 || days > 90) throw new UserError("Days to pay must be between 0 and 90.");
    return go(c, `/invoices/${await draftInvoice(c.env, { clientId: p.client_id, projectId: p.id, kind: items.every((i) => i.passthrough) ? "passthrough" : "other", items, dueDays: days, actor: "samuel" })}`);
  });
  app.post("/projects/:id/costs", async (c) => {
    const f = await form(c), pid = c.req.param("id");
    await run(c.env, "INSERT INTO costs (id, project_id, description, category, amount, spent_on) VALUES (?,?,?,?,?,?)", id(), pid, text(f.description, "Description", 200), oneOf(f.category, ["domain", "hosting", "software", "contractor", "other"], "Type"), parseMoney(f.amount), parseDate(f.spent_on));
    return go(c, `/projects/${pid}`, "Cost saved.");
  });
  app.post("/projects/:id/files", async (c) => { await must(c.env, "Project", "SELECT id FROM projects WHERE id=?", c.req.param("id")); await storeFile(c.env, c.req.param("id"), "admin", checkUpload(c), "samuel"); return go(c, `/projects/${c.req.param("id")}`, "File shared."); });
  app.post("/projects/:id/checklist", async (c) => {
    const f = await form(c), pid = c.req.param("id"), list = oneOf(f.list, ["onboarding", "handover"], "List");
    await run(c.env, "INSERT INTO checklist (id, project_id, list, position, label, answer) VALUES (?,?,?,(SELECT COALESCE(MAX(position),0)+1 FROM checklist WHERE project_id=? AND list=?),?,?)", id(), pid, list, pid, list, text(f.label, "Item", 300), text(f.answer, "Detail", 1000, false) || null);
    return go(c, `/projects/${pid}#${list}`);
  });
  app.post("/checklist/:id/toggle", async (c) => {
    const r = await one(c.env, "UPDATE checklist SET done_at = CASE WHEN done_at IS NULL THEN ? END WHERE id=? RETURNING project_id, list", now(), c.req.param("id"));
    if (!r) throw new UserError("Not found.", 404);
    return go(c, `/projects/${r.project_id}#${r.list}`);
  });
  app.post("/projects/:id/handover", async (c) => {
    const mid = await readyForHandover(c.env, c.req.param("id"), "samuel");
    return go(c, mid ? `/messages/${mid}` : `/projects/${c.req.param("id")}`);
  });
  app.post("/projects/:id/plans", async (c) => { await addPlan(c.env, c.req.param("id"), await form(c), "samuel"); return go(c, `/projects/${c.req.param("id")}`, "Plan started. The first invoice will be drafted a week before it begins."); });
  app.post("/plans/:id/end", async (c) => { const r = await must(c.env, "Plan", "SELECT project_id FROM maintenance_plans WHERE id=?", c.req.param("id")); await endPlan(c.env, c.req.param("id"), "samuel"); return go(c, `/projects/${r.project_id}`, "Plan ended."); });
  app.post("/projects/:id/hold", async (c) => {
    const pid = c.req.param("id");
    await run(c.env, "UPDATE projects SET status = CASE status WHEN 'on_hold' THEN 'active' ELSE 'on_hold' END WHERE id=? AND status IN ('active','on_hold')", pid);
    await audit(c.env, "samuel", "hold toggled", "project", pid);
    return go(c, `/projects/${pid}`);
  });
  app.post("/projects/:id/cancel", async (c) => { await cancelProject(c.env, c.req.param("id"), text((await form(c)).reason, "Reason", 500), "samuel"); return go(c, `/projects/${c.req.param("id")}`, "Project cancelled."); });
  app.post("/milestones/:id/start", async (c) => { await startMilestone(c.env, c.req.param("id"), "samuel"); const m = await must(c.env, "Milestone", "SELECT project_id FROM milestones WHERE id=?", c.req.param("id")); return go(c, `/projects/${m.project_id}`); });
  app.post("/milestones/:id/submit", async (c) => {
    const note = text((await form(c)).note, "Note", 2000, false);
    const mid = await submitMilestone(c.env, c.req.param("id"), note, "samuel");
    const m = await must(c.env, "Milestone", "SELECT project_id FROM milestones WHERE id=?", c.req.param("id"));
    return go(c, mid ? `/messages/${mid}` : `/projects/${m.project_id}`);
  });

  // ------------------------------------------------------------ quotes and agreements
  app.get("/documents/:id", async (c) => {
    const did = c.req.param("id");
    const d = await must(c.env, "Document", "SELECT d.*, p.name AS project_name, p.client_id, c.name AS client_name FROM documents d JOIN projects p ON p.id=d.project_id JOIN clients c ON c.id=p.client_id WHERE d.id=?", did);
    const quote = d.kind === "quote", name = quote ? "Quote" : "Service agreement", back: [string, string] = [`/projects/${d.project_id}`, d.project_name];
    if (d.status === "draft" && !c.req.query("view")) {
      if (quote) {
        const q = JSON.parse(d.draft) as QuoteContent;
        const stages = q.schedule.length ? q.schedule : [{ kind: "deposit", title: "Deposit", detail: "To book the work and start", amount: 0 }, { kind: "final", title: "Final payment", detail: "When the finished work is approved", amount: 0 }];
        return page(c, "projects", name, (
          <>
            <Head title={`Quote for ${d.project_name}`} back={back} sub={d.client_name} />
            <form class="cols" method="post" action={`/documents/${did}`}>
              <div>
              <Area label="What you will do" name="summary" value={q.summary} required hint="Written for the client. Say what they get, and in what order." rows={6} />
              <ItemEditor items={q.items} />
              <fieldset class="rows" data-rows="stages">
                <legend>Payment schedule</legend>
                {stages.map((s) => (
                  <div class="edit-row stage-row">
                    <input name="stage_title" value={s.title} placeholder="Payment or milestone name" aria-label="Payment name" />
                    <label>Due<select name="stage_kind">{[["deposit", "Up front"], ["milestone", "Milestone"], ["final", "At the end"]].map(([v, l]) => <option value={v} selected={v === s.kind}>{l}</option>)}</select></label>
                    <label>Amount (GHS)<input name="stage_amount" value={s.amount ? (s.amount / 100).toFixed(2) : ""} inputmode="decimal" placeholder="0.00" /></label>
                    <input class="wide" name="stage_detail" value={s.detail} placeholder="What is finished at this point" aria-label="Detail" />
                    <button type="button" class="x" data-remove aria-label="Remove this payment">×</button>
                  </div>))}
                <div class="rows-foot"><button type="button" data-add>Add payment</button><output data-total></output></div>
              </fieldset>
              </div>
              <aside>
              <Area label="Not included" name="excluded" value={q.excluded} hint="Optional. Clear limits now save arguments later." />
              <Input label="Valid until" name="valid_until" type="date" value={q.validUntil} required />
              <div class="stack"><button class="primary" name="then" value="finalise">Finish and write message</button><button name="then" value="save">Save draft</button></div>
              </aside>
            </form>
          </>
        ));
      }
      const a = JSON.parse(d.draft) as AgreementContent, reviewed = (await settings(c.env)).termsReviewed;
      return page(c, "projects", name, (
        <>
          <Head title={`Agreement for ${d.project_name}`} back={back} sub={`Filled in from quote ${a.quoteNumber}. The work, price and payments match what the client accepted.`} />
          {!reviewed && <p class="flash bad">These are starter terms, not legal advice. Have them checked, then mark them as reviewed in <a href="/settings/terms">Settings</a>. Agreements can't be sent until then.</p>}
          <form class="page-form" method="post" action={`/documents/${did}`}>
            <Input label="Client's name in the agreement" name="client" value={a.client} required hint="Use the registered business name if they have one." />
            <Area label="Terms for this project" name="terms" value={a.terms} required rows={16} />
            <div class="stack"><button class="primary" name="then" value="finalise">Finish and write message</button><button name="then" value="save">Save draft</button></div>
          </form>
        </>
      ));
    }
    if (!d.version_id) throw new UserError("This document has no finished version.", 404);
    const v = await loadVersion(c.env, did), content = JSON.parse(v.content), q: QuoteContent = quote ? content : content.quote;
    const [sig, msg] = await Promise.all([one(c.env, "SELECT * FROM acceptances WHERE document_id=?", did), one(c.env, "SELECT * FROM messages WHERE version_id=? AND status IN ('pending','approved','failed') ORDER BY created_at DESC", v.version_id)]);
    return page(c, "projects", name, (
      <>
        <Head title={`${name} ${d.number}`} back={back} sub={<><Status of={`document:${d.status}`} />, version {v.version}</>}><a class="button" href={`/documents/${did}/pdf`}>PDF</a>{msg ? <a class="button primary" href={`/messages/${msg.id}`}>Read and approve message</a> : ["ready", "sent"].includes(d.status) && <Act to={`/documents/${did}/message`} label="Write message" />}</Head>
        {d.status === "declined" && <p class="flash bad">Declined: {d.decline_reason}</p>}
        <div class="cols">
        <article class="sheet">
        <Section title="What I will do"><p class="prose">{q.summary}</p></Section>
        <Section title="Price"><Items items={q.items} total={itemsTotal(q.items)} /></Section>
        <Section title="Payment schedule"><List>{q.schedule.map((s) => <Row title={s.title} sub={s.detail} value={money(s.amount)} />)}</List></Section>
        {q.excluded && <Section title="Not included"><p class="prose">{q.excluded}</p></Section>}
        {!quote && <Section title="Terms"><p class="prose">{content.terms}</p></Section>}
        </article>
        <aside>
        <section><h2>Total</h2><Big amount={itemsTotal(q.items)} /></section>
        {sig && <Section title={quote ? "Accepted" : "Signed"}><dl class="facts"><dt>{quote ? "Accepted by" : "Signed by"}</dt><dd>{sig.signer_name}</dd><dt>Signed in as</dt><dd>{sig.signer_contact}</dd><dt>When</dt><dd>{dateTime(sig.accepted_at)} UTC</dd><dt>Statement</dt><dd>{sig.statement}</dd><dt>Fingerprint</dt><dd><code>{sig.sha256}</code></dd></dl></Section>}
        {["ready", "sent", "declined"].includes(d.status) && <Section title="Change it"><p class="sub">Changing it withdraws this version. The client will need the new one.</p><div class="stack"><Act to={`/documents/${did}/reopen`} label="Make a new version" /></div></Section>}
        </aside>
        </div>
      </>
    ));
  });
  app.post("/documents/:id", async (c) => {
    const did = c.req.param("id"), f = await form(c);
    const d = await must(c.env, "Document", "SELECT * FROM documents WHERE id=?", did);
    if (d.kind === "quote") await saveDraft(c.env, did, parseQuote(f), "samuel");
    else await saveDraft(c.env, did, { ...JSON.parse(d.draft), client: text(f.client, "Client's name", 200), terms: text(f.terms, "Terms", 30000) }, "samuel");
    if (f.then !== "finalise") return go(c, `/documents/${did}`, "Draft saved.");
    return go(c, `/messages/${await finalise(c.env, did, "samuel")}`);
  });
  app.post("/documents/:id/message", async (c) => {
    const v = await loadVersion(c.env, c.req.param("id"));
    return go(c, `/messages/${await draftMessage(c.env, { clientId: v.client_id, projectId: v.project_id, purpose: v.kind, versionId: v.version_id, actor: "samuel" })}`);
  });
  app.post("/documents/:id/reopen", async (c) => {
    const did = c.req.param("id"), d = await must(c.env, "Document", "SELECT * FROM documents WHERE id=?", did);
    await saveDraft(c.env, did, JSON.parse(d.draft), "samuel");
    return go(c, `/documents/${did}`);
  });
  app.get("/documents/:id/pdf", async (c) => documentFile(c.env, await loadVersion(c.env, c.req.param("id"))));
}

/** The stored, signed PDF once accepted; before that, a fresh copy of the current version. */
export async function documentFile(env: App["Bindings"], v: Rec) {
  const sig = await one(env, "SELECT pdf_key FROM acceptances WHERE document_id=?", v.id);
  if (!sig) return pdf(await documentCopy(env, v), v.number);
  const obj = await env.FILES.get(sig.pdf_key);
  if (!obj) throw new UserError("The signed copy could not be found.", 404);
  return pdf(obj.body, v.number);
}
