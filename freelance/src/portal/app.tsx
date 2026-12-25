import { type Context, Hono } from "hono";
import type { Child, FC } from "hono/jsx";
import { type App, codeChannels, currentSession, endSession, ip, peekLink, requestCode, safeNext, verifyCode, verifyLink } from "../auth";
import { UserError, mode } from "../env";
import { checkUpload, flash, form, go, pdf, sendFile } from "../http";
import { type Row as Rec, all, audit, must, one, rateLimit, run, settings } from "../lib/db";
import { DAY, date, dateTime, money, now, plainMoney, text, today } from "../lib/format";
import { ACCEPT_STATEMENT, type QuoteContent, SIGN_STATEMENT, accept, decline, loadVersion } from "../domain/documents";
import { type Ask, type Project, asks, confirmHandover, decideMilestone, invoiceAsk, loadProject, loadProjects, progress } from "../domain/projects";
import { beginCheckout, itemsTotal, reportPayment, settleCheckout } from "../domain/invoices";
import { fileSize, storeFile } from "../domain/files";
import { notify } from "../providers/push";
import { METHOD } from "../pdf";
import { invoiceCopy } from "../domain/pdfs";
import { receiptFile } from "../admin/money";
import { documentFile } from "../admin/work";
import { Act, Area, Big, Doc, Empty, Flash, Fold, Head, Input, Items, List, More, Row, Section, Select, Status, Track, invoiceState } from "../ui/kit";

type C = Context<App>;
const page = (c: C, title: string, body: Child) => c.html(
  <Doc title={`${title} · Samuel Maclar`} surface="portal">
    <div class="portal-top"><a class="wordmark" href="/">Samuel Maclar</a><form method="post" action="/logout"><button>Sign out</button></form></div>
    <main><Flash ok={flash(c)} />{body}</main>
  </Doc>);
const door = (c: C, title: string, body: Child) => c.html(<Doc title={`${title} · Samuel Maclar`} surface="portal" body="narrow"><main><Flash ok={flash(c)} /><div class="wordmark">Samuel Maclar</div>{body}</main></Doc>);

export const portal = new Hono<App>();

// ---------------------------------------------------------------- signing in
portal.get("/login", (c) => {
  const on = codeChannels(c.env), next = safeNext(c.req.query("next"));
  const options = ([["email", "Email"], ["sms", "SMS"], ["whatsapp", "WhatsApp"]] as const).filter(([k]) => on[k]);
  return door(c, "Sign in", (
    <>
      <Head title="Sign in" sub="See your quotes, invoices and project progress. There is no password; I'll send you a one-time code." />
      {options.length ? (
        <form method="post" action="/login">
          <input type="hidden" name="next" value={next} />
          <Input label={on.sms || on.whatsapp ? "Email or phone number" : "Email"} name="contact" required autocomplete="username" hint="Use the one I have for you." />
          {options.length > 1 && <fieldset><legend>Send the code by</legend><div class="choices">{options.map(([k, l], i) => <label><input type="radio" name="channel" value={k} checked={i === 0} />{l}</label>)}</div></fieldset>}
          <button class="primary">Send code</button>
        </form>) : <Empty>Sign-in isn't available yet. Please write to hello@samuelmaclar.com.</Empty>}
      <p class="hint">Not a client yet? See my work at <a href="https://samuelmaclar.com">samuelmaclar.com</a>.</p>
    </>
  ));
});
portal.post("/login", async (c) => {
  const f = await form(c);
  if (f.channel !== "sms" && f.channel !== "whatsapp" && !String(f.contact).includes("@")) throw new UserError("Enter your email address, or choose SMS or WhatsApp for a phone number.");
  if ((f.channel === "sms" || f.channel === "whatsapp") && String(f.contact).includes("@")) throw new UserError("Enter your phone number to get the code that way.");
  await requestCode(c, f);
  return go(c, `/login/code?next=${encodeURIComponent(safeNext(f.next))}`);
});
portal.get("/login/code", (c) => door(c, "Enter your code", (
  <>
    <Head title="Enter your code" sub="If that address is one I have for you, a 6-digit code is on its way. It works once and expires in 10 minutes." />
    <form method="post" action="/login/code">
      <input type="hidden" name="next" value={safeNext(c.req.query("next"))} />
      <Input label="Code" name="code" class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength={7} required autofocus />
      <button class="primary">Sign in</button>
    </form>
    <p class="hint"><a href={`/login?next=${encodeURIComponent(safeNext(c.req.query("next")))}`}>Send a new code</a></p>
  </>
)));
portal.post("/login/code", async (c) => { const f = await form(c); await verifyCode(c, String(f.code ?? "")); return go(c, safeNext(f.next)); });
// Opening the link only shows a button. Mail scanners that follow links can't use up the sign-in.
portal.get("/login/:link", async (c) => (await peekLink(c.env, c.req.param("link")))
  ? door(c, "Sign in", <><Head title="Sign in" sub="You opened your sign-in link." /><Act to={`/login/${c.req.param("link")}`} label="Continue" kind="primary" fields={{ next: safeNext(c.req.query("next")) }} /></>)
  : door(c, "Link expired", <><Head title="This link has expired" sub="Sign-in links work once and last 10 minutes." /><a class="button primary" href="/login">Get a new one</a></>));
portal.post("/login/:link", async (c) => { const f = await form(c); await verifyLink(c, c.req.param("link")); return go(c, safeNext(f.next)); });

// ---------------------------------------------------------------- practice checkout, only when Paystack is mocked
portal.use("/mock-checkout/*", async (c, next) => { if (mode(c.env, "PAYSTACK") !== "mock") throw new UserError("Not found.", 404); await next(); });
portal.get("/mock-checkout/:ref", async (c) => {
  const k = await must(c.env, "Checkout", "SELECT * FROM checkouts WHERE reference=?", c.req.param("ref"));
  return door(c, "Practice checkout", <><Head title={money(k.amount)} sub="Practice checkout. No real money moves." /><div class="stack"><Act to={`/mock-checkout/${k.reference}`} label="Pay" kind="primary" /><a class="button" href={`/pay/return?reference=${k.reference}`}>Leave without paying</a></div></>);
});
portal.post("/mock-checkout/:ref", async (c) => {
  await run(c.env, "INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT DO NOTHING", `mock-paid:${c.req.param("ref")}`);
  return go(c, `/pay/return?reference=${c.req.param("ref")}`);
});

portal.use(async (c, next) => {
  const s = await currentSession(c, "client");
  const client = s && (await one(c.env, "SELECT * FROM clients WHERE id=? AND status != 'archived'", s.client_id));
  if (!client) {
    const to = `/login?next=${encodeURIComponent(c.req.method === "GET" ? safeNext(c.req.path) : "/")}`;
    return c.req.header("x-form") ? c.json({ to }) : c.redirect(to);
  }
  c.set("client", { ...client, contact: s!.contact });
  await next();
});
portal.post("/logout", async (c) => { await endSession(c); return go(c, "/login"); });

// ---------------------------------------------------------------- home
/** Payments the client says they have sent, which Samuel hasn't confirmed yet. Asking for the money again would risk paying twice. */
const beingChecked = async (c: C) => new Set((await all(c.env, `SELECT v.id FROM invoice_view v WHERE v.client_id=? AND v.status='issued'
  AND v.balance <= (SELECT COALESCE(SUM(y.amount),0) FROM payments y WHERE y.invoice_id=v.id AND y.status='pending')`, c.var.client.id)).map((r) => r.id as string));
const MINE = ["I'm writing your quote.", "I'm preparing your agreement.", "I'm preparing your first invoice.", "I'm getting ready to build.", "I'm building. I'll ask you to look at each part when it's ready.", "I'm preparing your final invoice.", "I'm getting everything ready to hand over."];
const Next: FC<{ ask?: Ask; about?: string }> = ({ ask, about }) => ask ? <div class="next"><p><strong>{ask.title}</strong>{about && `${about}. `}{ask.detail}</p><a class="button primary" href={ask.href}>{ask.label}</a></div> : null;

portal.get("/", async (c) => {
  const k = c.var.client;
  const [loaded, invoices, checking] = await Promise.all([
    loadProjects(c.env, "p.client_id=? AND p.status != 'cancelled' ORDER BY p.created_at DESC LIMIT 50", k.id),
    all(c.env, "SELECT * FROM invoice_view WHERE client_id=? AND status != 'draft' AND number IS NOT NULL ORDER BY issued_at DESC", k.id),
    beingChecked(c),
  ]);
  const shown = new Set(loaded.map((p) => p.project.id));
  const todo = [...loaded.flatMap((p) => asks(p, checking).map((a) => ({ ...a, about: p.project.name as string }))),
    ...invoices.filter((i) => i.status === "issued" && !shown.has(i.project_id) && !checking.has(i.id)).map((i) => ({ ...invoiceAsk(i), about: i.project_name as string | undefined }))]
    .sort((a, b) => Number(!!b.late) - Number(!!a.late));
  const settled = invoices.filter((i) => i.status !== "issued" || checking.has(i.id));
  return page(c, "Your projects", (
    <>
      <Head title={`Hello ${k.name.split(" ")[0]}`} sub={todo.length ? `${todo.length} thing${todo.length > 1 ? "s need" : " needs"} you.` : "Nothing needs you right now."} />
      <div class="cols"><div>
        <Next ask={todo[0]} about={todo[0]?.about} />
        {todo.length > 1 && <List>{todo.slice(1).map((a) => <Row href={a.href} title={a.title} sub={a.about ? `${a.about}. ${a.detail}` : a.detail} status={a.late ? <Status of="invoice:overdue" /> : undefined} />)}</List>}
        {loaded.map((p) => <Now p={p} checking={checking} link />)}
      </div><aside>
        {settled.length > 0 && <Section title="Invoices"><List>{settled.map((i) => <Row href={`/i/${i.id}`} title={i.number} sub={i.project_name} value={money(i.total)} status={checking.has(i.id) ? <Status of="payment:pending" label="Payment being checked" /> : <Status of={invoiceState(i, today())} />} />)}</List></Section>}
        <Section title="How I contact you">
          {k.phone && <form method="post" action="/whatsapp"><label class="check"><input type="checkbox" name="allow" value="yes" checked={!!k.wa_opt_in_at} /><span>You may send me messages about my project and invoices on WhatsApp at {k.phone}</span></label><button>Save</button></form>}
          {!k.phone && <p class="sub">I write to you at {k.email}.</p>}
        </Section>
      </aside></div>
    </>
  ));
});
/** Where the project is and, when it isn't the client's turn, what Samuel is doing. */
const Now: FC<{ p: Project; checking: Set<string>; link?: boolean }> = ({ p, checking, link }) => {
  const at = progress(p), s = p.project.status, stopped = s === "cancelled" ? "Cancelled" : s === "on_hold" ? "On hold" : undefined;
  const wait = p.invoices.some((i) => checking.has(i.id)) ? "I'm checking your payment." : MINE[at.stage];
  return <section class="now">{link && <div class="sec-line"><h2><a href={`/p/${p.project.id}`}>{p.project.name}</a></h2></div>}<Track {...at} stopped={stopped} />{!stopped && !at.done && !asks(p, checking).length && <p class="sub">{wait}</p>}</section>;
};
portal.post("/whatsapp", async (c) => {
  const allow = (await form(c)).allow === "yes", k = c.var.client;
  if (allow !== !!k.wa_opt_in_at) {
    await run(c.env, "UPDATE clients SET wa_opt_in_at=? WHERE id=? AND phone IS NOT NULL", allow ? now() : null, k.id);
    await audit(c.env, `client:${k.id}`, allow ? "WhatsApp consent given in the portal" : "WhatsApp consent withdrawn", "client", k.id);
  }
  return go(c, "/", "Saved.");
});

// ---------------------------------------------------------------- project
portal.get("/p/:id", async (c) => {
  const pid = c.req.param("id"), [p, checking] = await Promise.all([loadProject(c.env, pid, c.var.client.id), beingChecked(c)]), active = p.project.status === "active";
  const started = p.agreement?.status === "accepted", review = p.milestones.find((m) => m.status === "submitted");
  const docs = [p.quote, p.agreement].filter((d): d is Rec => !!d && ["sent", "accepted", "declined"].includes(d.status));
  const invoices = p.invoices.filter((i) => i.number), files = p.files.filter((f) => f.shared || f.uploaded_by === "client");
  const missing = p.onboarding.filter((o) => !o.done_at), got = p.onboarding.filter((o) => o.done_at), paid = p.invoices.reduce((n, i) => n + (i.status === "void" ? 0 : i.paid), 0);
  // The band is for what lives on another page. A review, a handover or a missing answer is already shown below.
  const next = asks(p, checking).find((a) => !a.href.includes("#"));
  const answer = (o: Rec, open: boolean) => <li><div class="row"><span class="row-main"><span class="row-title">{o.label}</span>{o.answer && <span class="row-sub prose">{o.answer}</span>}</span>{o.done_at && <span class="row-end"><span class="status good">Received</span></span>}</div>{active && <More label={o.done_at ? "Change your answer" : "Answer"} open={open}><form method="post" action={`/onboarding/${o.id}`} data-upload={`/p/${pid}/files`}><Area label="Your answer" name="answer" value={o.answer} rows={3} /><Input label="Or add a file" name="file" type="file" hint="Up to 25 MB" /><button>Send</button></form></More>}</li>;
  return page(c, p.project.name, (
    <>
      <Head title={p.project.name} back={["/", "Home"]} />
      <Now p={p} checking={checking} />
      <Next ask={next} />
      <div class="cols"><div>
      {review && active && <Section title={`Review: ${review.title}`} id="review">
        <p class="prose">{review.submitted_note ?? review.detail}</p>
        <div class="stack"><Act to={`/milestones/${review.id}/approve`} label="Approve this milestone" kind="primary" confirm={`Approve “${review.title}”?${review.amount ? ` ${money(review.amount)} becomes payable.` : ""}`} /></div>
        <More label="Ask for changes"><form method="post" action={`/milestones/${review.id}/changes`}><Area label="What should change?" name="feedback" required /><button>Send</button></form></More>
      </Section>}
      {p.project.handover_ready_at && <Section title="Handover" id="handover">
        <p class="sub">These now belong to you.</p>
        <List>{p.handover.map((h) => <Row title={h.label} sub={h.answer} />)}</List>
        {p.project.handover_confirmed_at ? <p class="sub">You confirmed this on {date(p.project.handover_confirmed_at)}.</p> : active && <div class="stack"><Act to={`/p/${pid}/handover`} label="I have received everything" kind="primary" confirm="Confirm that you have received everything on this list?" /></div>}
      </Section>}
      {started && missing.length > 0 && <Section title="What I need from you" id="onboarding">
        <p class="sub">Please don't put passwords here. If I need access to an account, invite me to it instead.</p>
        <ul class="list">{missing.map((o, n) => answer(o, n === 0))}</ul>
      </Section>}
      {p.milestones.length > 0 && <Section title="Milestones"><List>{p.milestones.map((m) => <Row title={m.title} sub={m.detail} status={<Status of={`milestone:${m.status}`} label={m.status === "submitted" ? "Ready for you" : m.status === "changes" ? "Being changed" : undefined} />} />)}</List></Section>}
      {started && got.length > 0 && <Fold title="What you've sent" note={`${got.length} of ${p.onboarding.length}`} open={false}><ul class="list">{got.map((o) => answer(o, false))}</ul></Fold>}
      </div><aside>
      {paid > 0 && <Section title="Paid so far"><Big amount={paid} /></Section>}
      {(started || files.length > 0) && <Section title="Files">
        {files.length ? <List>{files.map((f) => <Row href={`/f/${f.id}`} title={f.name} sub={`${f.uploaded_by === "client" ? "From you" : "From Samuel"}, ${date(f.created_at)}, ${fileSize(f.size)}`} />)}</List> : <Empty>No files yet.</Empty>}
        {active && <More label="Upload a file"><form method="post" action={`/p/${pid}/files`} data-upload={`/p/${pid}/files`}><Input label="File" name="file" type="file" required hint="Images, PDF, Office files, fonts, video or a zip, up to 25 MB" /><button>Upload</button></form></More>}
      </Section>}
      {docs.length > 0 && <Section title="Documents"><List>{docs.map((d) => <Row href={`/d/${d.id}`} title={d.kind === "quote" ? `Quote ${d.number}` : `Service agreement ${d.number}`} sub={d.accepted_at && `${d.kind === "quote" ? "Accepted" : "Signed"} ${date(d.accepted_at)}`} status={d.status === "sent" ? <span class="status wait">{d.kind === "quote" ? "To accept" : "To sign"}</span> : <Status of={`document:${d.status}`} />} />)}</List></Section>}
      {invoices.length > 0 && <Section title="Invoices"><List>{invoices.map((i) => <Row href={`/i/${i.id}`} title={i.number} sub={JSON.parse(i.items)[0].description} value={money(i.balance || i.total)} status={checking.has(i.id) ? <Status of="payment:pending" label="Being checked" /> : <Status of={invoiceState(i, today())} />} />)}</List></Section>}
      </aside></div>
    </>
  ));
});
portal.post("/milestones/:id/approve", async (c) => { await decideMilestone(c.env, c.req.param("id"), c.var.client, true, ""); return go(c, await projectOf(c, "milestones"), "Approved. Thank you."); });
portal.post("/milestones/:id/changes", async (c) => { await decideMilestone(c.env, c.req.param("id"), c.var.client, false, text((await form(c)).feedback, "What should change", 3000)); return go(c, await projectOf(c, "milestones"), "Sent. I'll work on it."); });
const projectOf = async (c: C, table: "milestones" | "checklist") => `/p/${(await must(c.env, "Item", `SELECT t.project_id FROM ${table} t JOIN projects p ON p.id=t.project_id WHERE t.id=? AND p.client_id=?`, c.req.param("id"), c.var.client.id)).project_id}`;
const activeProject = (c: C, pid: string) => must(c.env, "Project", "SELECT * FROM projects WHERE id=? AND client_id=? AND status='active'", pid, c.var.client.id);

portal.post("/onboarding/:id", async (c) => {
  const o = await must(c.env, "Item", "SELECT k.* FROM checklist k JOIN projects p ON p.id=k.project_id WHERE k.id=? AND k.list='onboarding' AND p.client_id=? AND p.status='active'", c.req.param("id"), c.var.client.id);
  const f = await form(c), answer = text(f.answer, "Answer", 5000, false), file = text(f.uploaded, "File name", 200, false);
  if (!answer && !file) throw new UserError("Write an answer or add a file.");
  await run(c.env, "UPDATE checklist SET answer=?, done_at=? WHERE id=?", [answer, file && `File: ${file}`].filter(Boolean).join("\n"), now(), o.id);
  if (!(await one(c.env, "SELECT 1 AS x FROM checklist WHERE project_id=? AND list='onboarding' AND done_at IS NULL", o.project_id))) await notify(c.env, "A client finished onboarding", `/projects/${o.project_id}`);
  return go(c, `/p/${o.project_id}#onboarding`, "Thank you, received.");
});
portal.post("/p/:id/files", async (c) => {
  const p = await activeProject(c, c.req.param("id"));
  await rateLimit(c.env, `upload:${c.var.client.id}`, 60, DAY);
  await storeFile(c.env, p.id, "client", checkUpload(c), `client:${c.var.client.id}`);
  await notify(c.env, "A client sent a file", `/projects/${p.id}`);
  return go(c, `/p/${p.id}`, "Uploaded.");
});
portal.post("/p/:id/handover", async (c) => { await confirmHandover(c.env, c.req.param("id"), c.var.client); return go(c, `/p/${c.req.param("id")}`, "Confirmed. Thank you for working with me."); });
portal.get("/f/:id", (c) => sendFile(c, c.req.param("id"), c.var.client.id));

// ---------------------------------------------------------------- quotes and agreements
portal.get("/d/:id", async (c) => {
  const did = c.req.param("id"), d = await loadVersion(c.env, did, c.var.client.id), quote = d.kind === "quote";
  const content = JSON.parse(d.content), q: QuoteContent = quote ? content : content.quote;
  const sig = await one(c.env, "SELECT * FROM acceptances WHERE document_id=?", did), expired = quote && d.status === "sent" && q.validUntil < today();
  return page(c, quote ? "Quote" : "Service agreement", (
    <>
      <Head title={quote ? `Quote for ${d.project_name}` : `Agreement for ${d.project_name}`} back={[`/p/${d.project_id}`, d.project_name]} sub={`${d.number}, version ${d.version}${quote ? `, valid until ${date(q.validUntil)}` : ""}`}><a class="button" href={`/d/${did}/pdf`}>{sig && !quote ? "Signed PDF" : "PDF"}</a></Head>
      {sig && <p class="flash">{quote ? "Accepted" : "Signed"} by {sig.signer_name} on {dateTime(sig.accepted_at)} UTC.</p>}
      {!quote && <p class="prose">This agreement is between Samuel Maclar (“the developer”) and {content.client} (“the client”).</p>}
      <Section title="What I will do"><p class="prose">{q.summary}</p></Section>
      <Section title="Price"><Items items={q.items} total={itemsTotal(q.items)} /></Section>
      <Section title="How payment is split"><List>{q.schedule.map((s) => <Row title={s.title} sub={s.detail} value={money(s.amount)} />)}</List></Section>
      {q.excluded && <Section title="Not included"><p class="prose">{q.excluded}</p></Section>}
      {!quote && <Section title="Terms"><p class="prose">{content.terms}</p></Section>}
      {expired && <p class="flash bad">This quote expired on {date(q.validUntil)}. Please ask me for a new one.</p>}
      {d.status === "sent" && !expired && (
        <Section title={quote ? "Accept this quote" : "Sign this agreement"} id="accept">
          <form method="post" action={`/d/${did}/accept`}>
            <input type="hidden" name="version" value={d.version_id} />
            {!quote && <><Input label="Type your full name" name="name" required autocomplete="name" /><label class="check"><input type="checkbox" name="agree" value="yes" required /><span>{SIGN_STATEMENT}</span></label></>}
            {quote && <p class="sub">{ACCEPT_STATEMENT} The service agreement comes next, before any payment.</p>}
            <div class="stack"><button class="primary">{quote ? "Accept quote" : "Accept & Sign"}</button></div>
            <p class="hint">Your name, the time and this exact version are recorded, and you can download a copy.</p>
          </form>
          <More label={quote ? "Decline or ask for changes" : "I can't sign this"}><form method="post" action={`/d/${did}/decline`}><Area label="Tell me why" name="reason" required /><button>Send</button></form></More>
        </Section>)}
      {d.status === "declined" && <p class="flash">You asked for changes. I'll be in touch.</p>}
    </>
  ));
});
portal.post("/d/:id/accept", async (c) => {
  const did = c.req.param("id"), f = await form(c), k = c.var.client;
  const d = await loadVersion(c.env, did, k.id);
  if (d.kind === "agreement" && f.agree !== "yes") throw new UserError("Tick the box to confirm you agree.");
  await accept(c.env, did, String(f.version ?? ""), d.kind === "quote" ? k.name : String(f.name ?? ""), { clientId: k.id, contact: k.contact, ip: ip(c), userAgent: c.req.header("user-agent")?.slice(0, 300) ?? null });
  return go(c, `/d/${did}`, d.kind === "quote" ? "Quote accepted. I'll send the agreement next." : "Signed. Your copy is ready to download.");
});
portal.post("/d/:id/decline", async (c) => { await decline(c.env, c.req.param("id"), c.var.client.id, text((await form(c)).reason, "Reason", 2000)); return go(c, `/d/${c.req.param("id")}`); });
portal.get("/d/:id/pdf", async (c) => documentFile(c.env, await loadVersion(c.env, c.req.param("id"), c.var.client.id)));

// ---------------------------------------------------------------- invoices
const invoiceFor = (c: C, iid: string) => must(c.env, "Invoice", "SELECT * FROM invoice_view WHERE id=? AND client_id=? AND status != 'draft' AND number IS NOT NULL", iid, c.var.client.id);
portal.get("/i/:id", async (c) => {
  const i = await invoiceFor(c, c.req.param("id"));
  const [payments, s] = await Promise.all([all(c.env, "SELECT * FROM payment_view WHERE invoice_id=? ORDER BY created_at", i.id), settings(c.env)]);
  const online = mode(c.env, "PAYSTACK") !== "off" && c.var.client.email, manual = s.payTo.momo || s.payTo.bank;
  const amountField = i.allow_partial ? <Input label="Amount (GHS)" name="amount" value={plainMoney(i.balance)} inputmode="decimal" required hint="You can pay part now and the rest later." /> : <input type="hidden" name="amount" value={plainMoney(i.balance)} />;
  const checked = i.status === "issued" && payments.filter((p) => p.status === "pending").reduce((n, p) => n + p.amount, 0) >= i.balance;
  const pay = i.status === "issued" && (
    <>
        {online && <form method="post" action={`/i/${i.id}/pay`}>{amountField}<button class="primary">Pay online</button><p class="hint">Card or mobile money, on Paystack's secure page.</p></form>}
        {manual && <More label="Send it by mobile money or bank transfer" open={!online}>
          <dl class="facts">{s.payTo.momo && <><dt>Mobile money</dt><dd class="prose">{s.payTo.momo}</dd></>}{s.payTo.bank && <><dt>Bank</dt><dd class="prose">{s.payTo.bank}</dd></>}<dt>Reference</dt><dd>{i.number}</dd></dl>
          <form method="post" action={`/i/${i.id}/report`}><h3>Already sent it?</h3>{amountField}<Select label="How you paid" name="method" options={[["momo", "Mobile money"], ["bank", "Bank transfer"]]} /><Input label="Transaction reference" name="reference" required hint="From your confirmation message. I'll check it arrived, then send your receipt." /><button>Tell Samuel</button></form>
        </More>}
        {!online && !manual && <Empty>Please write to {s.business.email} for payment details.</Empty>}
    </>);
  return page(c, i.number, (
    <>
      <Head title={i.number} back={i.project_id ? [`/p/${i.project_id}`, i.project_name] : ["/", "Home"]}><a class="button" href={`/i/${i.id}/pdf`}>PDF</a></Head>
      <div class="cols"><div>
      <Big amount={i.status === "issued" || i.status === "disputed" ? i.balance : i.total} bad={invoiceState(i, today()) === "invoice:overdue"} />
      <p class="sub"><Status of={invoiceState(i, today())} />{i.status === "issued" && `, due ${date(i.due_on)}`}</p>
      <Section title="Items"><Items items={JSON.parse(i.items)} total={i.total} paid={i.paid} balance={i.status === "void" ? undefined : i.balance} /></Section>
      {payments.length > 0 && <Section title="Your payments"><List>{payments.map((p) => <Row href={p.receipt_id ? `/r/${p.receipt_id}` : undefined} title={p.receipt_number ? `Receipt ${p.receipt_number}` : METHOD[p.method]} sub={`${p.reference}, ${date(p.confirmed_at ?? p.created_at)}${p.status === "rejected" && p.note ? `. ${p.note}` : ""}`} value={money(p.amount)} status={<Status of={`payment:${p.status}`} label={p.status === "pending" ? "Being checked" : undefined} />} />)}</List></Section>}
      </div>{pay && <aside><Section title={checked ? "Payment being checked" : "Pay"}>
        {checked ? <><p class="sub">You told me you have sent this. I'll confirm it once it reaches my account, then send your receipt.</p><More label="Send another payment">{pay}</More></> : pay}
      </Section></aside>}</div>
    </>
  ));
});
portal.post("/i/:id/pay", async (c) => { await rateLimit(c.env, `pay:${c.var.client.id}`, 20, DAY / 24); return go(c, await beginCheckout(c.env, c.req.param("id"), c.var.client.id, (await form(c)).amount)); });
portal.post("/i/:id/report", async (c) => { await rateLimit(c.env, `report:${c.var.client.id}`, 20, DAY); await reportPayment(c.env, c.req.param("id"), c.var.client.id, await form(c)); return go(c, `/i/${c.req.param("id")}`, "Thank you. I'll confirm it once I see it in my account."); });
portal.get("/i/:id/pdf", async (c) => { const i = await invoiceFor(c, c.req.param("id")); return pdf(await invoiceCopy(c.env, i, c.var.client), i.number); });
portal.get("/r/:id", async (c) => receiptFile(c.env, c.req.param("id"), c.var.client.id));

/** Arriving here proves nothing. The payment only counts if Paystack itself says the money was received. */
portal.get("/pay/return", async (c) => {
  const ref = c.req.query("reference") ?? "";
  const k = await must(c.env, "Payment", "SELECT k.*, i.number FROM checkouts k JOIN invoices i ON i.id=k.invoice_id WHERE k.reference=? AND i.client_id=?", ref, c.var.client.id);
  await rateLimit(c.env, `return:${c.var.client.id}`, 60, DAY / 24);
  const result = await settleCheckout(c.env, ref).catch(() => "not paid" as const);
  if (result === "paid" || result === "duplicate") return go(c, `/i/${k.invoice_id}`, "Payment received. Thank you. Your receipt is below.");
  return page(c, "Payment", <><Head title="Payment not confirmed yet" sub={`Paystack hasn't confirmed ${money(k.amount)} for ${k.number}. If you did pay, this can take a few minutes and you don't need to pay again.`} /><div class="stack"><a class="button primary" href={`/pay/return?reference=${encodeURIComponent(ref)}`}>Check again</a><a class="button" href={`/i/${k.invoice_id}`}>Back to the invoice</a></div></>);
});
