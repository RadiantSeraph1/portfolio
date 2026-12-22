import type { Env } from "../env";
import { UserError, mode } from "../env";
import { type Row, all, audit, auditStmt, isUnique, must, nextNumber, one, run, stmt } from "../lib/db";
import { addDays, now, parseMoney, text, today } from "../lib/format";
import { id, token } from "../lib/crypto";
import { startCheckout, verifyTransaction } from "../providers/paystack";
import { notify } from "../providers/push";
import { draftMessage } from "./messages";
import { afterInvoicePaid } from "./projects";

export interface Item { description: string; qty: number; unit: number; passthrough?: boolean }
export const itemsTotal = (items: Item[]) => items.reduce((n, i) => n + i.qty * i.unit, 0);
export const KIND_LABEL: Record<string, string> = { deposit: "Deposit", milestone: "Milestone", final: "Final payment", maintenance: "Maintenance", passthrough: "Domain and hosting", other: "Other" };

/** Reads repeated form fields (item_desc, item_qty, item_unit, item_type) into line items. */
export function parseItems(form: Record<string, any>): Item[] {
  const list = (k: string) => [form[k] ?? []].flat() as string[];
  const [desc, qty, unit, type] = [list("item_desc"), list("item_qty"), list("item_unit"), list("item_type")];
  const items = desc.flatMap((d, i) => {
    if (!d.trim() && !unit[i]?.trim()) return [];
    const q = Number(qty[i] || 1);
    if (!Number.isInteger(q) || q < 1 || q > 10000) throw new UserError("Quantity must be a whole number.");
    return [{ description: text(d, "Item description", 300), qty: q, unit: parseMoney(unit[i], `Price for “${d}”`), ...(type[i] === "passthrough" && { passthrough: true }) }];
  });
  if (!items.length || itemsTotal(items) <= 0) throw new UserError("Add at least one item with a price.");
  return items;
}

export interface NewInvoice { clientId: string; projectId?: string | null; kind: string; items: Item[]; dueDays?: number; milestoneId?: string; planId?: string; dedupeKey?: string; allowPartial?: boolean; actor: string }
export async function draftInvoice(env: Env, v: NewInvoice): Promise<string | null> {
  const iid = id();
  try {
    await run(env, "INSERT INTO invoices (id, client_id, project_id, kind, items, total, due_days, allow_partial, milestone_id, plan_id, dedupe_key, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      iid, v.clientId, v.projectId ?? null, v.kind, JSON.stringify(v.items), itemsTotal(v.items), v.dueDays ?? 7, v.allowPartial === false ? 0 : 1, v.milestoneId ?? null, v.planId ?? null, v.dedupeKey ?? null, now());
  } catch (e) {
    if (v.dedupeKey && isUnique(e)) return null;
    throw e;
  }
  await audit(env, v.actor, "invoice drafted", "invoice", iid, v.kind);
  if (v.actor === "system") await notify(env, "An invoice is ready for you to check", `/invoices/${iid}`);
  return iid;
}

/** Gives the invoice its number, freezes it, and writes the message that will carry it. */
export async function issueInvoice(env: Env, iid: string, actor: string) {
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", iid);
  if (inv.status !== "draft") throw new UserError("This invoice has already been issued.", 409);
  if (inv.project_status === "cancelled") throw new UserError("The project was cancelled, so this can't be issued.", 409);
  const n = nextNumber(env, "INV", "SELECT 1 FROM invoices WHERE id = ? AND status = 'draft'", iid);
  await env.DB.batch([
    n.bump,
    stmt(env, `UPDATE invoices SET number = ${n.expr}, status='issued', issued_at=?, due_on=? WHERE id=? AND status='draft'`, now(), addDays(today(), inv.due_days), iid),
    auditStmt(env, actor, "invoice issued", "invoice", iid),
  ]);
  return draftMessage(env, { clientId: inv.client_id, projectId: inv.project_id, purpose: "invoice", invoiceId: iid, actor: "samuel", dedupeKey: `invoice:${iid}` }).catch((e) => {
    // The invoice stands even if the client has no address yet; the message can be written later.
    if (e instanceof UserError) return null;
    throw e;
  });
}

const cancelInvoiceMessages = (env: Env, iid: string, why: string) =>
  stmt(env, "UPDATE messages SET status='cancelled', approved_hash=NULL, error=? WHERE invoice_id=? AND payment_id IS NULL AND status IN ('pending','approved','failed')", why, iid);

export async function voidInvoice(env: Env, iid: string, reason: string, actor: string) {
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", iid);
  if (inv.status === "draft") {
    await env.DB.batch([cancelInvoiceMessages(env, iid, "The invoice was discarded."), stmt(env, "UPDATE invoices SET status='void', void_reason=? WHERE id=? AND status='draft'", reason, iid), auditStmt(env, actor, "draft invoice discarded", "invoice", iid, reason)]);
    return;
  }
  if (!["issued", "disputed"].includes(inv.status)) throw new UserError(`A ${inv.status} invoice can't be voided.`, 409);
  if (inv.paid > 0 && inv.project_status !== "cancelled") throw new UserError("Money has already been received on this invoice. Cancel the project or record a refund instead.", 409);
  await env.DB.batch([
    stmt(env, "UPDATE invoices SET status='void', void_reason=? WHERE id=? AND status IN ('issued','disputed')", reason, iid),
    cancelInvoiceMessages(env, iid, "The invoice was voided."),
    auditStmt(env, actor, "invoice voided", "invoice", iid, reason),
  ]);
}

export async function setDisputed(env: Env, iid: string, disputed: boolean, actor: string) {
  await env.DB.batch([
    disputed
      ? stmt(env, "UPDATE invoices SET status='disputed' WHERE id=? AND status IN ('issued','paid')", iid)
      : stmt(env, "UPDATE invoices SET status = CASE WHEN (SELECT COALESCE(SUM(amount),0) FROM allocations WHERE invoice_id = invoices.id) >= total THEN 'paid' ELSE 'issued' END WHERE id=? AND status='disputed'", iid),
    ...(disputed ? [cancelInvoiceMessages(env, iid, "The invoice is disputed.")] : []),
    auditStmt(env, actor, disputed ? "dispute opened" : "dispute closed", "invoice", iid),
  ]);
}

// ---------------------------------------------------------------- payments

/**
 * Puts verified money against its invoice, writes the receipt and settles the invoice, all in one transaction.
 * Money that doesn't fit (the invoice was voided, or is already paid) stays on the payment as "unallocated",
 * which shows up on Today until Samuel applies it elsewhere or refunds it.
 */
function settleStatements(env: Env, pid: string, iid: string) {
  const open = "SELECT 1 FROM payments WHERE id = ? AND status = 'confirmed' AND NOT EXISTS (SELECT 1 FROM receipts WHERE payment_id = payments.id)";
  const n = nextNumber(env, "RCT", open, pid);
  return [
    ...allocateStatements(env, pid, iid),
    n.bump,
    stmt(env, `INSERT INTO receipts (id, number, payment_id, balance_after, issued_at) SELECT ?, ${n.expr}, ?, (SELECT balance FROM invoice_view WHERE id = ?), ? WHERE EXISTS (${open})`, id(), pid, iid, now(), pid),
  ];
}
function allocateStatements(env: Env, pid: string, iid: string) {
  return [
    stmt(env, `INSERT INTO allocations (payment_id, invoice_id, amount, created_at)
      SELECT y.id, i.id, MIN(y.unallocated, i.balance), ? FROM payment_view y, invoice_view i
      WHERE y.id = ? AND i.id = ? AND i.status = 'issued' AND i.balance > 0 AND y.unallocated > 0
        AND NOT EXISTS (SELECT 1 FROM allocations WHERE payment_id = y.id AND invoice_id = i.id)`, now(), pid, iid),
    stmt(env, "UPDATE invoices SET status='paid', paid_at=? WHERE id=? AND status='issued' AND (SELECT COALESCE(SUM(amount),0) FROM allocations WHERE invoice_id = invoices.id) >= total", now(), iid),
    // Every unsent message about this invoice now quotes the wrong balance.
    stmt(env, "UPDATE messages SET status='cancelled', approved_hash=NULL, error='A payment came in.' WHERE invoice_id=?1 AND payment_id IS NULL AND status IN ('pending','approved','failed') AND EXISTS (SELECT 1 FROM allocations WHERE payment_id=?2 AND invoice_id=?1)", iid, pid),
  ];
}

async function afterSettled(env: Env, pid: string) {
  const { p, inv } = await followUp(env, pid);
  if (p.unallocated > 0) {
    await audit(env, "system", "payment needs a decision", "payment", pid, `${p.unallocated} pesewas not applied; invoice is ${inv.status}`);
    await notify(env, "A payment needs your decision", `/payments/${pid}`);
  } else {
    await notify(env, "A payment came in", `/payments/${pid}`);
  }
}
/** Safe to repeat: a retried webhook finishes this if the first attempt stopped after the money was recorded. */
async function followUp(env: Env, pid: string) {
  const p = await must(env, "Payment", "SELECT * FROM payment_view WHERE id = ?", pid);
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", p.invoice_id);
  await draftMessage(env, { clientId: p.client_id, projectId: inv.project_id, purpose: "receipt", paymentId: pid, actor: "system", dedupeKey: `receipt:${pid}` });
  if (inv.status === "paid") await afterInvoicePaid(env, inv);
  return { p, inv };
}

/** Records money Paystack has confirmed. Repeats of the same reference change nothing. */
export async function settleCheckout(env: Env, reference: string): Promise<"paid" | "duplicate" | "not paid" | "unknown"> {
  const checkout = await one(env, "SELECT c.*, i.client_id, i.currency FROM checkouts c JOIN invoices i ON i.id = c.invoice_id WHERE c.reference = ?", reference);
  if (!checkout) return "unknown";
  const known = await one(env, "SELECT id FROM payments WHERE method='paystack' AND upper(reference)=upper(?)", reference);
  if (known) {
    await followUp(env, known.id);
    await run(env, "UPDATE checkouts SET status='paid' WHERE reference=?", reference);
    return "duplicate";
  }
  const v = await verifyTransaction(env, reference);
  if (v.status !== "success") {
    if (v.status === "failed" || v.status === "reversed") await run(env, "UPDATE checkouts SET status='failed' WHERE reference=? AND status='open'", reference);
    return "not paid";
  }
  if (v.currency !== checkout.currency) {
    await audit(env, "paystack", "payment in the wrong currency", "invoice", checkout.invoice_id, `${reference}: ${v.currency} ${v.amount}`);
    await notify(env, "A payment needs your decision", `/invoices/${checkout.invoice_id}`);
    return "unknown";
  }
  const pid = id();
  try {
    await env.DB.batch([
      stmt(env, "INSERT INTO payments (id, client_id, invoice_id, method, reference, amount, fee, status, created_at, confirmed_at) VALUES (?,?,?,'paystack',?,?,?,'confirmed',?,?)", pid, checkout.client_id, checkout.invoice_id, reference, v.amount, v.fees, now(), now()),
      ...settleStatements(env, pid, checkout.invoice_id),
      stmt(env, "UPDATE checkouts SET status='paid' WHERE reference=?", reference),
      auditStmt(env, "paystack", "payment confirmed", "payment", pid, reference),
    ]);
  } catch (e) {
    if (isUnique(e)) return "duplicate";
    throw e;
  }
  await afterSettled(env, pid);
  return "paid";
}

export async function beginCheckout(env: Env, iid: string, clientId: string, amountInput: unknown) {
  if (mode(env, "PAYSTACK") === "off") throw new UserError("Online payment isn't available yet. Please use mobile money or bank transfer.");
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ? AND client_id = ?", iid, clientId);
  const amount = checkAmount(inv, amountInput);
  const client = await must(env, "Client", "SELECT * FROM clients WHERE id = ?", clientId);
  if (!client.email) throw new UserError("Online payment needs an email address for the receipt. Ask Samuel to add yours.");
  const reference = `FOS-${token(12).replace(/_/g, "=")}`;
  const url = await startCheckout(env, { reference, email: client.email, amount, currency: inv.currency, invoiceNumber: inv.number });
  await run(env, "INSERT INTO checkouts (reference, invoice_id, amount, created_at) VALUES (?,?,?,?)", reference, iid, amount, now());
  return url;
}
function checkAmount(inv: Row, input: unknown) {
  if (inv.status !== "issued") throw new UserError(`This invoice is ${inv.status}, so it can't be paid.`, 409);
  const amount = input === undefined || input === "" ? inv.balance : parseMoney(input);
  if (amount <= 0 || amount > inv.balance) throw new UserError("Enter an amount up to the balance due.");
  if (!inv.allow_partial && amount !== inv.balance) throw new UserError("This invoice must be paid in full.");
  return amount as number;
}

/** A client says they sent MoMo or a transfer. It counts for nothing until Samuel confirms it. */
export async function reportPayment(env: Env, iid: string, clientId: string, form: Row) {
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ? AND client_id = ?", iid, clientId);
  const amount = checkAmount(inv, form.amount);
  await insertManual(env, inv, form.method, form.reference, amount, `client:${clientId}`, form.note);
  await notify(env, "A client reported a payment", "/");
}
async function insertManual(env: Env, inv: Row, method: unknown, reference: unknown, amount: number, actor: string, note?: unknown) {
  if (method !== "momo" && method !== "bank") throw new UserError("Choose mobile money or bank transfer.");
  const pid = id();
  try {
    await run(env, "INSERT INTO payments (id, client_id, invoice_id, method, reference, amount, status, note, created_at) VALUES (?,?,?,?,?,?,'pending',?,?)",
      pid, inv.client_id, inv.id, method, text(reference, "Transaction reference", 100), amount, text(note, "Note", 500, false) || null, now());
  } catch (e) {
    if (isUnique(e)) throw new UserError("A payment with that reference has already been recorded.", 409);
    throw e;
  }
  await audit(env, actor, "payment reported", "payment", pid);
  return pid;
}
export async function recordManual(env: Env, iid: string, form: Row, actor: string) {
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", iid);
  if (inv.status === "draft") throw new UserError("Issue the invoice first.");
  const amount = parseMoney(form.amount);
  const fee = form.fee ? parseMoney(form.fee, "Fee") : 0;
  requireSeen(form);
  const pid = await insertManual(env, inv, form.method, form.reference, amount, actor, form.note);
  await confirm(env, pid, amount, fee, actor);
  return pid;
}
const requireSeen = (form: Row) => { if (form.seen !== "yes") throw new UserError("Tick the box to confirm the money is in your account."); };

export async function confirmPayment(env: Env, pid: string, form: Row, actor: string) {
  requireSeen(form);
  await confirm(env, pid, parseMoney(form.amount), form.fee ? parseMoney(form.fee, "Fee") : 0, actor);
}
async function confirm(env: Env, pid: string, amount: number, fee: number, actor: string) {
  if (amount <= 0) throw new UserError("Enter the amount you received.");
  const p = await one(env, "UPDATE payments SET status='confirmed', amount=?, fee=?, confirmed_at=? WHERE id=? AND status='pending' RETURNING invoice_id", amount, fee, now(), pid);
  if (!p) throw new UserError("This payment has already been dealt with.", 409);
  await env.DB.batch([...settleStatements(env, pid, p.invoice_id), auditStmt(env, actor, "payment confirmed", "payment", pid)]);
  await afterSettled(env, pid);
}
export async function rejectPayment(env: Env, pid: string, reason: string, actor: string) {
  const p = await one(env, "UPDATE payments SET status='rejected', note=? WHERE id=? AND status='pending' RETURNING id", reason, pid);
  if (!p) throw new UserError("This payment has already been dealt with.", 409);
  await audit(env, actor, "payment rejected", "payment", pid, reason);
}

export async function applyPayment(env: Env, pid: string, iid: string, actor: string) {
  const p = await must(env, "Payment", "SELECT * FROM payment_view WHERE id = ?", pid);
  const inv = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ? AND client_id = ?", iid, p.client_id);
  if (inv.status !== "issued" || inv.balance <= 0 || p.unallocated <= 0) throw new UserError("There is nothing to apply here.", 409);
  await env.DB.batch([...allocateStatements(env, pid, iid), auditStmt(env, actor, "payment applied", "payment", pid, inv.number)]);
  const after = await must(env, "Invoice", "SELECT * FROM invoice_view WHERE id = ?", iid);
  if (after.status === "paid") await afterInvoicePaid(env, after);
}

export async function recordRefund(env: Env, pid: string, amount: number, reference: string, reason: string, actor: string) {
  if (amount <= 0) throw new UserError("Enter the amount refunded.");
  const rid = id();
  try {
    // The limit is checked inside the insert, so two refunds at once can't exceed what was paid.
    const r = await run(env, "INSERT INTO refunds (id, payment_id, amount, reference, reason, created_at) SELECT ?1, y.id, ?2, ?3, ?4, ?5 FROM payment_view y WHERE y.id = ?6 AND y.status = 'confirmed' AND y.amount - y.refunded >= ?2",
      rid, amount, reference, reason, now(), pid);
    if (!r.meta.changes) throw new UserError("That is more than was received on this payment.");
  } catch (e) {
    if (isUnique(e)) return;
    throw e;
  }
  await audit(env, actor, "refund recorded", "payment", pid, `${amount} pesewas, ${reference}`);
}

/** Money totals, each kept separate: billed, received, still owed, given back, spent. */
export async function totals(env: Env, projectId?: string) {
  const w = projectId ? " AND project_id = ?" : "";
  const a = projectId ? [projectId] : [];
  const inv = (await one(env, `SELECT COALESCE(SUM(total),0) AS invoiced, COALESCE(SUM(balance),0) AS outstanding, COALESCE(SUM(CASE WHEN due_on < ? THEN balance ELSE 0 END),0) AS overdue FROM invoice_view WHERE status IN ('issued','paid','disputed')${w}`, today(), ...a))!;
  const pay = (await one(env, `SELECT COALESCE(SUM(y.amount),0) AS collected, COALESCE(SUM(y.refunded),0) AS refunded, COALESCE(SUM(y.fee),0) AS fees FROM payment_view y JOIN invoices i ON i.id = y.invoice_id WHERE y.status='confirmed'${w.replace("project_id", "i.project_id")}`, ...a))!;
  const costs = (await one(env, `SELECT COALESCE(SUM(amount),0) AS costs FROM costs WHERE 1=1${w}`, ...a))!;
  const rows = await all(env, `SELECT items FROM invoices WHERE status IN ('issued','paid','disputed') AND items LIKE '%passthrough%'${w}`, ...a);
  const passthrough = rows.flatMap((r) => JSON.parse(r.items) as Item[]).filter((i) => i.passthrough).reduce((n, i) => n + i.qty * i.unit, 0);
  return { ...inv, ...pay, ...costs, passthrough } as Record<"invoiced" | "outstanding" | "overdue" | "collected" | "refunded" | "fees" | "costs" | "passthrough", number>;
}
