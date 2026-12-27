import type { Hono } from "hono";
import type { App } from "../auth";
import { UserError } from "../env";
import { form, go, pdf } from "../http";
import { type Row as Rec, all, must, one, settings } from "../lib/db";
import { METHOD, date, dateTime, money, parseMoney, plainMoney, smsParts, text, today, shortDate } from "../lib/format";
import { CHANNELS, CHANNEL_LABEL, addressFor, approveMessage, cancelMessage, contentHash, draftMessage, editMessage, markSentByHand, sendMessage, staleReason } from "../domain/messages";
import { KIND_LABEL, applyPayment, confirmPayment, issueInvoice, recordManual, recordRefund, rejectPayment, setDisputed, totals, voidInvoice } from "../domain/invoices";
import { TEMPLATES, type Purpose, placeholders, wordingOf } from "../domain/templates";
import { emailHtml } from "../domain/email";
import { invoiceCopy, receiptCopy } from "../domain/pdfs";
import { Act, Big, Area, Empty, Head, Input, Items, List, More, Row, Section, Select, Status, invoiceState } from "../ui/kit";
import { page } from "./shell";

const Seen = () => <label class="check"><input type="checkbox" name="seen" value="yes" required /><span>I have seen this money in my account</span></label>;

export function moneyRoutes(app: Hono<App>) {
  app.get("/money", async (c) => {
    const [t, month, invoices, payments] = await Promise.all([
      totals(c.env),
      one<{ n: number }>(c.env, "SELECT COALESCE(SUM(amount),0) AS n FROM payments WHERE status='confirmed' AND confirmed_at >= ?", today().slice(0, 7)),
      all(c.env, "SELECT * FROM invoice_view WHERE status != 'void' ORDER BY CASE status WHEN 'draft' THEN 0 WHEN 'disputed' THEN 1 WHEN 'issued' THEN 2 ELSE 3 END, due_on, created_at DESC LIMIT 200"),
      all(c.env, "SELECT * FROM payment_view ORDER BY created_at DESC LIMIT 50"),
    ]);
    const line = (label: string, n: number) => <><dt>{label}</dt><dd>{money(n)}</dd></>;
    const kept = t.collected - t.refunded - t.fees - t.costs;
    const open = invoices.filter((i) => i.status !== "paid"), paid = invoices.filter((i) => i.status === "paid").sort((a, b) => (b.paid_at ?? b.due_on).localeCompare(a.paid_at ?? a.due_on));
    const inv = (i: Rec) => <Row href={`/invoices/${i.id}`} lead={i.status === "paid" ? shortDate(i.paid_at ?? i.due_on) : i.due_on ? <><span class="due">Due </span>{shortDate(i.due_on)}</> : "Draft"} title={i.client_name} sub={[i.number, i.project_name].filter(Boolean).join(", ")} value={money(i.balance || i.total)} status={<Status of={invoiceState(i, today())} />} />;
    return page(c, "money", "Money", (
      <>
        <Head title="Money" />
        <div class="cols">
        <div>
        <Section title="Open invoices">{open.length ? <List>{open.map(inv)}</List> : <Empty>Nothing is owed to you.</Empty>}</Section>
        <Section title="Payments">{payments.length ? <List>{payments.map((p) => <Row href={`/payments/${p.id}`} lead={shortDate(p.confirmed_at ?? p.created_at)} title={p.client_name} sub={`${METHOD[p.method]}, ${p.invoice_number}`} value={money(p.amount)} status={p.unallocated > 0 ? <Status of="payment:pending" label="Needs a decision" /> : <Status of={`payment:${p.status}`} />} />)}</List> : <Empty>Payments appear here once a client pays or you record one.</Empty>}</Section>
        {paid.length > 0 && <Section title="Paid invoices"><List>{paid.map(inv)}</List></Section>}
        </div>
        <aside>
          <section><h2>You are owed</h2><Big amount={t.outstanding} /><p class="sub">{t.overdue ? <span class="status bad">{t.overdue === t.outstanding ? "All of it" : money(t.overdue)} is overdue</span> : t.outstanding ? "None of it is overdue." : "Every issued invoice is paid."}</p></section>
          <section><h2>Received this month</h2><p class="mid">{money(month!.n)}</p></section>
          <Section title="All time">
            <dl class="ledger">{line("Invoiced, gross", t.invoiced)}{line("Collected", t.collected)}{t.refunded > 0 && line("Refunded", -t.refunded)}{line("Payment fees", -t.fees)}{line("Costs", -t.costs)}<dt class="sum">Left after costs</dt><dd class="sum">{money(kept)}</dd></dl>
            {t.passthrough > 0 && <p class="hint">{money(t.passthrough)} of the invoiced amount is domain and hosting billed at cost, not your fee.</p>}
          </Section>
        </aside>
        </div>
      </>
    ));
  });

  app.get("/invoices/:id", async (c) => {
    const iid = c.req.param("id"), i = await must(c.env, "Invoice", "SELECT * FROM invoice_view WHERE id=?", iid);
    const [payments, messages] = await Promise.all([all(c.env, "SELECT y.*, a.amount AS applied FROM allocations a JOIN payment_view y ON y.id=a.payment_id WHERE a.invoice_id=? UNION ALL SELECT y.*, 0 FROM payment_view y WHERE y.invoice_id=? AND y.status='pending'", iid, iid), all(c.env, "SELECT * FROM messages WHERE invoice_id=? ORDER BY created_at DESC", iid)]);
    const draft = i.status === "draft";
    return page(c, "money", i.number ?? "Draft invoice", (
      <>
        <Head title={i.number ?? "Draft invoice"} back={i.project_id ? [`/projects/${i.project_id}`, i.project_name] : ["/money", "Money"]} sub={<><a href={`/clients/${i.client_id}`}>{i.client_name}</a>, {KIND_LABEL[i.kind]!.toLowerCase()}</>}>{!draft && <a class="button" href={`/invoices/${iid}/pdf`}>PDF</a>}</Head>
        <div class="lede"><Big amount={i.status === "issued" || i.status === "disputed" ? i.balance : i.total} /><p class="sub"><Status of={invoiceState(i, today())} />{i.due_on && `, due ${date(i.due_on)}`}{draft && `, ${i.due_days} days to pay once issued`}{i.void_reason && `. ${i.void_reason}`}</p></div>
        {draft && <div class="next"><p><strong>Check the amounts, then issue it</strong>It gets its number, can't be edited after that, and the client can see it in their portal. The message is written for you to approve.</p><Act to={`/invoices/${iid}/issue`} label="Issue invoice" kind="primary" /></div>}
        <div class="cols">
        <div>
        <Section title="Items"><Items items={JSON.parse(i.items)} total={i.total} paid={i.paid} balance={draft || i.status === "void" ? undefined : i.balance} /></Section>
        {payments.length > 0 && <Section title="Payments"><List>{payments.map((p) => <Row href={`/payments/${p.id}`} title={METHOD[p.method]} sub={`${p.reference}, ${date(p.confirmed_at ?? p.created_at)}`} value={money(p.applied || p.amount)} status={<Status of={`payment:${p.status}`} />} />)}</List></Section>}
        </div>
        <aside>
        {i.status === "issued" && <Section title="Get it paid">
          <Act to={`/invoices/${iid}/remind`} label="Write a reminder" />
          <More label="Record a MoMo or bank payment"><form method="post" action={`/invoices/${iid}/payments`}><div class="pair"><Input label="Amount received (GHS)" name="amount" inputmode="decimal" value={plainMoney(i.balance)} required /><Select label="How" name="method" options={[["momo", "Mobile money"], ["bank", "Bank transfer"]]} /><Input label="Transaction reference" name="reference" required /><Input label="Fee you were charged (GHS)" name="fee" inputmode="decimal" hint="Optional" /></div><Seen /><button class="primary">Record payment</button></form></More>
        </Section>}
        {messages.length > 0 && <Section title="Messages"><List>{messages.map((m) => <Row href={`/messages/${m.id}`} lead={shortDate(m.created_at)} title={TEMPLATES[m.purpose as Purpose].label} sub={CHANNEL_LABEL[m.channel as "email"]} status={<Status of={`message:${m.status}`} />} />)}</List></Section>}
        {["draft", "issued", "disputed", "paid"].includes(i.status) && <Section title="Something wrong?">
          {!draft && <Act to={`/invoices/${iid}/dispute`} label={i.status === "disputed" ? "Close the dispute" : "Mark as disputed"} confirm={i.status === "disputed" ? undefined : "Mark as disputed? Reminders for it will stop."} />}
          {i.status !== "paid" && <More label={draft ? "Discard this draft" : "Void this invoice"}><form method="post" action={`/invoices/${iid}/void`}><Input label="Reason" name="reason" required hint={draft ? undefined : "The number stays on record as void."} /><button class="danger">{draft ? "Discard draft" : "Void invoice"}</button></form></More>}
        </Section>}
        </aside>
        </div>
      </>
    ));
  });
  app.post("/invoices/:id/issue", async (c) => { const mid = await issueInvoice(c.env, c.req.param("id"), c.var.me); return go(c, mid ? `/messages/${mid}` : `/invoices/${c.req.param("id")}`, mid ? "Invoice issued. Read the message, then approve it." : "Invoice issued. Add contact details to write the message."); });
  app.post("/invoices/:id/void", async (c) => { await voidInvoice(c.env, c.req.param("id"), text((await form(c)).reason, "Reason", 300), c.var.me); return go(c, `/invoices/${c.req.param("id")}`); });
  app.post("/invoices/:id/dispute", async (c) => { const i = await must(c.env, "Invoice", "SELECT status FROM invoices WHERE id=?", c.req.param("id")); await setDisputed(c.env, c.req.param("id"), i.status !== "disputed", c.var.me); return go(c, `/invoices/${c.req.param("id")}`); });
  app.post("/invoices/:id/payments", async (c) => go(c, `/payments/${await recordManual(c.env, c.req.param("id"), await form(c), c.var.me)}`, "Payment recorded and receipt written."));
  app.post("/invoices/:id/remind", async (c) => go(c, `/messages/${await writeReminder(c.env, c.req.param("id"), c.var.me)}`));
  app.get("/invoices/:id/pdf", async (c) => {
    const i = await must(c.env, "Invoice", "SELECT * FROM invoice_view WHERE id=? AND number IS NOT NULL", c.req.param("id"));
    return pdf(await invoiceCopy(c.env, i, await must(c.env, "Client", "SELECT * FROM clients WHERE id=?", i.client_id)), i.number);
  });

  app.get("/payments/:id", async (c) => {
    const pid = c.req.param("id"), p = await must(c.env, "Payment", "SELECT * FROM payment_view WHERE id=?", pid);
    const [open, refunds] = await Promise.all([all(c.env, "SELECT * FROM invoice_view WHERE client_id=? AND status='issued' AND balance > 0", p.client_id), all(c.env, "SELECT * FROM refunds WHERE payment_id=?", pid)]);
    const refundable = p.amount - p.refunded;
    return page(c, "money", "Payment", (
      <>
        <Head title={money(p.amount)} back={["/money", "Money"]} sub={<><a href={`/clients/${p.client_id}`}>{p.client_name}</a>, for <a href={`/invoices/${p.invoice_id}`}>{p.invoice_number}</a></>}>{p.receipt_id && <a class="button" href={`/receipts/${p.receipt_id}`}>Receipt</a>}</Head>
        <div class="page-form">
        <dl class="facts"><dt>Status</dt><dd><Status of={`payment:${p.status}`} /></dd><dt>Method</dt><dd>{METHOD[p.method]}</dd><dt>Reference</dt><dd>{p.reference}</dd><dt>{p.confirmed_at ? "Confirmed" : "Reported"}</dt><dd>{dateTime(p.confirmed_at ?? p.created_at)}</dd>{p.fee > 0 && <><dt>Fee</dt><dd>{money(p.fee)}</dd></>}{p.note && <><dt>Note</dt><dd>{p.note}</dd></>}</dl>
        {p.status === "pending" && <Section title="Did this arrive?">
          <form method="post" action={`/payments/${pid}/confirm`}><div class="pair"><Input label="Amount you received (GHS)" name="amount" value={plainMoney(p.amount)} inputmode="decimal" required /><Input label="Fee you were charged (GHS)" name="fee" inputmode="decimal" hint="Optional" /></div><Seen /><button class="primary">Confirm payment</button></form>
          <More label="It didn't arrive"><form method="post" action={`/payments/${pid}/reject`}><Input label="What the client should know" name="reason" required placeholder="No transfer with this reference" /><button class="danger">Mark as not received</button></form></More>
        </Section>}
        {p.unallocated > 0 && <Section title="This needs a decision">
          <p class="sub">{money(p.unallocated)} arrived but isn't covering an invoice, because {p.invoice_number} was {p.invoice_status === "void" ? "voided" : "already paid"}. {open.length ? "Put it towards another invoice, or refund it and record that below." : "Refund it and record that below, or issue a new invoice and come back to apply it."}</p>
          {open.map((i) => <Act to={`/payments/${pid}/apply`} label={`Apply to ${i.number}, ${money(i.balance)} due`} fields={{ invoice: i.id }} />)}
        </Section>}
        {(refunds.length > 0 || (p.status === "confirmed" && refundable > 0)) && <Section title="Refunds">
          {refunds.length > 0 && <List>{refunds.map((r) => <Row title={r.reason ?? "Refund"} sub={`${r.reference}, ${date(r.created_at)}`} value={money(r.amount)} />)}</List>}
          {refundable > 0 && <More label="Record a refund"><p class="sub">Send the money back yourself first. This only records it; nothing is transferred from here.</p><form method="post" action={`/payments/${pid}/refund`}><div class="pair"><Input label="Amount refunded (GHS)" name="amount" inputmode="decimal" value={plainMoney(p.unallocated || refundable)} required /><Input label="Refund reference" name="reference" required /></div><Input label="Reason" name="reason" required /><button>Record refund</button></form></More>}
        </Section>}
        </div>
      </>
    ));
  });
  app.post("/payments/:id/confirm", async (c) => { await confirmPayment(c.env, c.req.param("id"), await form(c), c.var.me); return go(c, `/payments/${c.req.param("id")}`, "Confirmed. The receipt message is waiting for your approval."); });
  app.post("/payments/:id/reject", async (c) => { await rejectPayment(c.env, c.req.param("id"), text((await form(c)).reason, "Reason", 300), c.var.me); return go(c, `/payments/${c.req.param("id")}`); });
  app.post("/payments/:id/apply", async (c) => { await applyPayment(c.env, c.req.param("id"), (await form(c)).invoice, c.var.me); return go(c, `/payments/${c.req.param("id")}`, "Applied."); });
  app.post("/payments/:id/refund", async (c) => { const f = await form(c); await recordRefund(c.env, c.req.param("id"), parseMoney(f.amount), text(f.reference, "Reference", 100), text(f.reason, "Reason", 300), c.var.me); return go(c, `/payments/${c.req.param("id")}`, "Refund recorded."); });
  app.get("/receipts/:id", async (c) => receiptFile(c.env, c.req.param("id")));

  // ------------------------------------------------------------ messages
  app.get("/messages", async (c) => {
    const rows = await all(c.env, "SELECT m.*, c.name AS client_name FROM messages m JOIN clients c ON c.id=m.client_id ORDER BY m.created_at DESC LIMIT 200");
    return page(c, "more", "Messages", <><Head title="Messages" back={["/more", "More"]} />{rows.length ? <List>{rows.map((m) => <Row href={`/messages/${m.id}`} lead={shortDate(m.created_at)} title={m.client_name} sub={`${TEMPLATES[m.purpose as Purpose].label} by ${CHANNEL_LABEL[m.channel as "email"]}`} status={<Status of={`message:${m.status}`} />} />)}</List> : <Empty>No messages yet.</Empty>}</>);
  });
  app.get("/messages/:id", async (c) => {
    const mid = c.req.param("id"), m = await must(c.env, "Message", "SELECT m.*, k.name AS client_name FROM messages m JOIN clients k ON k.id=m.client_id WHERE m.id=?", mid);
    const client = await must(c.env, "Client", "SELECT * FROM clients WHERE id=?", m.client_id);
    const open = ["pending", "failed"].includes(m.status), hash = open || m.status === "approved" ? await contentHash(c.env, m) : "";
    const stale = open || m.status === "approved" ? await staleReason(c.env, m) : null;
    const sms = m.channel === "sms" ? smsParts(m.body) : null, channel = CHANNEL_LABEL[m.channel as "email"], purpose = m.purpose as Purpose;
    const params: string[] | null = m.params && JSON.parse(m.params), names = params ? placeholders(wordingOf((await settings(c.env)).wording, purpose).short) : [];
    const blank = m.purpose === "custom" && (!m.body.trim() || m.body.endsWith("\n\n") || (m.channel === "email" && !m.subject));
    const byHand = m.channel === "whatsapp" ? `https://wa.me/${m.recipient.slice(1)}?text=${encodeURIComponent(m.body)}` : m.channel === "sms" ? `sms:${m.recipient}?&body=${encodeURIComponent(m.body)}` : `mailto:${m.recipient}?subject=${encodeURIComponent(m.subject ?? "")}&body=${encodeURIComponent(m.body)}`;
    const editor = (
      <form method="post" action={`/messages/${mid}`}>
        {params ? params.map((v, i) => <Input label={({ name: "Name", project: "Project", link: "Link", amount: "Amount", number: "Number", due: "Due date", milestone: "Milestone" } as Record<string, string>)[names[i]!] ?? names[i]!} name={`param${i}`} value={v} required />)
          : <>{m.channel === "email" && <Input label="Subject" name="subject" value={m.subject} required />}<Area label="Message" name="body" value={m.body} rows={9} required hint={sms ? "160 plain characters is one SMS. Curly quotes, long dashes and letters like ɛ or ɔ cut that to 70." : undefined} /></>}
        {params && <p class="hint">WhatsApp only allows the approved wording, so just the blanks can change.</p>}
        <div class="stack"><button class={blank ? "primary" : ""}>{blank ? "Save and preview" : "Save changes"}</button></div>
      </form>);
    return page(c, "today", `${TEMPLATES[purpose].label} to ${m.client_name}`, (
      <>
        <Head title={`${TEMPLATES[purpose].label} to ${m.client_name}`} back={["/", "Today"]} sub={<><Status of={`message:${m.status}`} />{m.sent_at && `, ${dateTime(m.sent_at)}${m.by_hand ? ", sent by hand" : ""}`}{m.status === "approved" && m.send_after && (m.send_after.startsWith("9999") ? ", you are sending it yourself" : `, goes out ${dateTime(m.send_after)}`)}</>} />
        {m.error && <p class={`flash ${m.status === "cancelled" ? "" : "bad"}`}>{m.error}</p>}
        {stale && <p class="flash bad">Don't send this. {stale}</p>}
        <div class="cols">
        <div>
        {!blank && <article class="preview" aria-label="Preview">
          <p class="to">{channel} to <b>{m.recipient}</b>{sms && <>, {sms.parts} SMS ({sms.chars} characters{sms.unicode ? ", special characters" : ""})</>}</p>
          {m.subject && <p class="subject">{m.subject}</p>}
          <p class="prose">{m.body}</p>
        </article>}
        {!blank && m.channel === "email" && <p class="stack"><a href={`/messages/${mid}/email`}>See the designed email</a></p>}
        {(m.invoice_id || m.version_id || m.payment_id) && <p class="stack">{m.version_id ? <a href={`/documents/${(await one(c.env, "SELECT document_id FROM document_versions WHERE id=?", m.version_id))!.document_id}?view=1`}>Open the document it links to</a> : m.payment_id ? <a href={`/payments/${m.payment_id}`}>Open the payment</a> : <a href={`/invoices/${m.invoice_id}`}>Open the invoice it links to</a>}</p>}
        {blank && open && editor}
        </div>
        <aside>
        {open && !stale && !blank && <><div class="send-bar"><Act to={`/messages/${mid}/approve`} label={m.status === "failed" ? "Approve and try again" : "Approve and send"} kind="primary" fields={{ hash }} /></div>
          <More label="Send it later"><form method="post" action={`/messages/${mid}/approve`}><input type="hidden" name="hash" value={hash} /><Input label="Send at (Ghana time)" name="send_after" type="datetime-local" required hint="It is checked again just before it goes out. If the invoice is paid or the document changes, it won't be sent." /><button>Approve for then</button></form></More></>}
        {(m.status === "approved" || m.status === "failed") && !stale && <Section title="Send it yourself"><p class="sub">Open it in your own app, send it, then come back and mark it as sent.</p><div class="stack"><a class="button" href={byHand}>Open in {m.channel === "sms" ? "Messages" : m.channel === "email" ? "Mail" : "WhatsApp"}</a>{m.approved_hash && <Act to={`/messages/${mid}/by-hand`} label="I sent it" />}</div></Section>}
        {open && !stale && m.status === "pending" && !blank && <More label="Send it yourself instead"><p class="sub">Approve it first so there is a record, then send it from your own phone.</p><Act to={`/messages/${mid}/approve`} label="Approve, I'll send it" fields={{ hash, by_hand: "1" }} /></More>}
        {["pending", "approved", "failed"].includes(m.status) && <>
          {!blank && <More label="Edit"><p class="sub">Any change removes the approval.</p>{editor}</More>}
          <More label={`Use another channel instead of ${channel}`}><div class="stack">{CHANNELS.filter((x) => x !== m.channel).map((x) => addressFor(client, x) ? <Act to={`/messages/${mid}`} label={CHANNEL_LABEL[x]} fields={{ channel: x }} /> : <span class="sub">{CHANNEL_LABEL[x]}: {x === "whatsapp" && client.phone ? "no consent recorded" : "no usable address"}</span>)}</div></More>
          <div class="stack"><Act to={`/messages/${mid}/cancel`} label="Don't send this" /></div></>}
        </aside>
        </div>
      </>
    ));
  });
  // The email exactly as it goes out. Nothing on this page can run, and its inline styles are allowed only here.
  app.get("/messages/:id/email", async (c) => {
    const m = await must(c.env, "Message", "SELECT * FROM messages WHERE id=? AND channel='email'", c.req.param("id"));
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox allow-popups allow-top-navigation-by-user-activation");
    return c.html(emailHtml({ subject: m.subject ?? "", body: m.body, purpose: m.purpose }));
  });
  app.post("/messages/:id", async (c) => { await editMessage(c.env, c.req.param("id"), await form(c), c.var.me); return go(c, `/messages/${c.req.param("id")}`, "Saved. Read it once more, then approve."); });
  app.post("/messages/:id/approve", async (c) => {
    const mid = c.req.param("id"), f = await form(c);
    let after: string | null = null;
    if (f.send_after) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(f.send_after) || `${f.send_after}:00.000Z` <= new Date().toISOString()) throw new UserError("Choose a time in the future.");
      after = `${f.send_after}:00.000Z`;
    }
    // Held for sending by hand: approved, but dated so the scheduler never picks it up.
    if (f.by_hand) after = "9999-12-31T00:00:00.000Z";
    await approveMessage(c.env, mid, String(f.hash ?? ""), c.var.me, after);
    if (after) return go(c, `/messages/${mid}`, f.by_hand ? "Approved. Now send it from your phone." : "Approved. It will go out at that time.");
    const r = await sendMessage(c.env, mid);
    return r.ok ? go(c, "/", "Sent.") : go(c, `/messages/${mid}`);
  });
  app.post("/messages/:id/by-hand", async (c) => { await markSentByHand(c.env, c.req.param("id"), c.var.me); return go(c, "/", "Marked as sent."); });
  app.post("/messages/:id/cancel", async (c) => { await cancelMessage(c.env, c.req.param("id"), "You chose not to send it.", c.var.me); return go(c, "/", "It won't be sent."); });
}

export async function writeReminder(env: App["Bindings"], iid: string, actor: string, channel?: string) {
  const i = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id=?", iid);
  if (i.status !== "issued") throw new UserError(`This invoice is ${i.status}, so there is nothing to remind about.`, 409);
  // One open message per invoice: the earlier draft is returned instead of piling up a second.
  const open = await one(env, `SELECT id FROM messages WHERE invoice_id=? AND purpose='reminder' AND status='pending'${channel ? " AND channel=?" : ""}`, ...(channel ? [iid, channel] : [iid]));
  if (open) return open.id as string;
  if (channel && !(CHANNELS as string[]).includes(channel)) throw new UserError("Unknown channel.");
  return (await draftMessage(env, { clientId: i.client_id, projectId: i.project_id, purpose: "reminder", invoiceId: iid, actor, channel: channel as "email" | undefined }))!;
}
export async function receiptFile(env: App["Bindings"], rid: string, clientId?: string) {
  const r = await must(env, "Receipt", `SELECT r.number, r.balance_after, y.* FROM receipts r JOIN payment_view y ON y.id=r.payment_id WHERE r.id=?${clientId ? " AND y.client_id=?" : ""}`, ...(clientId ? [rid, clientId] : [rid]));
  return pdf(await receiptCopy(env, r, await must(env, "Client", "SELECT * FROM clients WHERE id=?", r.client_id)), r.number);
}
