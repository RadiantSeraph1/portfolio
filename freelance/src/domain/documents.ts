import type { Env } from "../env";
import { UserError } from "../env";
import { type Row, audit, auditStmt, must, nextNumber, one, run, settings, stmt } from "../lib/db";
import { addDays, money, now, parseDate, parseMoney, text, today } from "../lib/format";
import { id, sha256 } from "../lib/crypto";
import { type Item, itemsTotal, parseItems } from "./invoices";
import { draftMessage, requireReachable } from "./messages";
import { afterAgreementSigned } from "./projects";
import { notify } from "../providers/push";
import { heavy } from "../heavy";

export interface Stage { kind: "deposit" | "milestone" | "final"; title: string; detail?: string; amount: number }
export interface QuoteContent { summary: string; items: Item[]; excluded: string; schedule: Stage[]; validUntil: string }
export interface AgreementContent { client: string; quoteNumber: string; quote: QuoteContent; terms: string }

export const ACCEPT_STATEMENT = "I accept this quote on the terms shown.";
export const SIGN_STATEMENT = "I have read this agreement, I am authorised to sign it, and I agree to be bound by it.";

const emptyQuote = (): QuoteContent => ({ summary: "", items: [], excluded: "", schedule: [], validUntil: addDays(today(), 14) });

export async function quoteFor(env: Env, projectId: string) {
  const existing = await one(env, "SELECT id FROM documents WHERE project_id=? AND kind='quote'", projectId);
  if (existing) return existing.id as string;
  const did = id();
  await run(env, "INSERT INTO documents (id, project_id, kind, draft, created_at) VALUES (?,?,'quote',?,?)", did, projectId, JSON.stringify(emptyQuote()), now());
  return did;
}

export function parseQuote(form: Row): QuoteContent {
  const list = (k: string) => [form[k] ?? []].flat() as string[];
  const [kinds, titles, details, amounts] = [list("stage_kind"), list("stage_title"), list("stage_detail"), list("stage_amount")];
  const items = parseItems(form);
  const schedule = titles.flatMap((t, i): Stage[] => {
    if (!t.trim() && !amounts[i]?.trim()) return [];
    const kind = kinds[i];
    if (kind !== "deposit" && kind !== "milestone" && kind !== "final") throw new UserError("Choose what each payment is for.");
    return [{ kind, title: text(t, "Payment name", 120), detail: text(details[i], "Detail", 500, false), amount: parseMoney(amounts[i], `Amount for “${t}”`) }];
  });
  if (!schedule.length) throw new UserError("Add at least one payment to the schedule.");
  if (schedule.filter((s) => s.kind === "deposit").length > 1) throw new UserError("Only one deposit is allowed.");
  if (!schedule.some((s) => s.kind !== "deposit")) throw new UserError("Add at least one milestone or final payment after the deposit.");
  const due = schedule.reduce((n, s) => n + s.amount, 0), total = itemsTotal(items);
  if (due !== total) throw new UserError(`The payments add up to ${money(due)} but the quote is ${money(total)}. They must match.`);
  return { summary: text(form.summary, "What you will do", 5000), items, excluded: text(form.excluded, "Not included", 2000, false), schedule, validUntil: parseDate(form.valid_until, "Valid until") };
}

export async function saveDraft(env: Env, did: string, content: QuoteContent | AgreementContent, actor: string) {
  // Reopening a document that was ready or sent withdraws the old version; its message goes stale with it.
  const r = await run(env, "UPDATE documents SET draft=?, status='draft', version_id=NULL WHERE id=? AND status IN ('draft','ready','sent','declined')", JSON.stringify(content), did);
  if (!r.meta.changes) throw new UserError("This document can no longer be changed.", 409);
  await run(env, "UPDATE messages SET status='cancelled', approved_hash=NULL, error='The document was changed.' WHERE status IN ('pending','approved','failed') AND version_id IN (SELECT id FROM document_versions WHERE document_id=?)", did);
  await audit(env, actor, "document edited", "document", did);
}

/** Freezes the draft as a numbered version and writes the message that will carry it. */
export async function finalise(env: Env, did: string, actor: string) {
  const d = await must(env, "Document", "SELECT d.*, p.client_id, p.status AS project_status FROM documents d JOIN projects p ON p.id = d.project_id WHERE d.id = ?", did);
  if (d.status !== "draft") throw new UserError("This version is already final.", 409);
  if (d.project_status !== "active") throw new UserError("The project isn't active.", 409);
  await requireReachable(env, d.client_id);
  const content = JSON.parse(d.draft);
  if (d.kind === "quote" && !content.items.length) throw new UserError("Fill in the quote first.");
  if (d.kind === "agreement" && !(await settings(env)).termsReviewed) throw new UserError("Your agreement terms haven't been marked as reviewed. Check them in Settings → Agreement terms first.");
  const vid = id();
  const n = nextNumber(env, d.kind === "quote" ? "QTE" : "AGR", "SELECT 1 FROM documents WHERE id=? AND number IS NULL", did);
  await env.DB.batch([
    n.bump,
    stmt(env, `UPDATE documents SET number=${n.expr} WHERE id=? AND number IS NULL`, did),
    stmt(env, "INSERT INTO document_versions (id, document_id, version, content, sha256, created_at) SELECT ?, ?, COALESCE(MAX(version),0)+1, ?, ?, ? FROM document_versions WHERE document_id=?", vid, did, d.draft, await sha256(d.draft), now(), did),
    stmt(env, "UPDATE documents SET status='ready', version_id=? WHERE id=? AND status='draft'", vid, did),
    auditStmt(env, actor, "document finalised", "document", did),
  ]);
  return draftMessage(env, { clientId: d.client_id, projectId: d.project_id, purpose: d.kind, versionId: vid, actor: "samuel" });
}

export const loadVersion = (env: Env, did: string, clientId?: string) =>
  must(env, "Document",
    `SELECT d.*, v.version, v.content, v.sha256, p.name AS project_name, p.client_id, p.status AS project_status, c.name AS client_name, c.company
     FROM documents d JOIN document_versions v ON v.id = d.version_id JOIN projects p ON p.id = d.project_id JOIN clients c ON c.id = p.client_id
     WHERE d.id = ?${clientId ? " AND p.client_id = ? AND d.status IN ('sent','accepted','declined')" : ""}`, ...(clientId ? [did, clientId] : [did]));

export interface Signer { clientId: string; contact: string; ip: string | null; userAgent: string | null }
/**
 * Records a client's acceptance of the exact version they were shown and stores the PDF of it.
 * `versionId` comes from the page they read: if the document has moved on since, nothing is accepted.
 */
export async function accept(env: Env, did: string, versionId: string, signerName: string, signer: Signer) {
  const d = await loadVersion(env, did, signer.clientId);
  if (d.status !== "sent") throw new UserError(`This ${d.kind} is already ${d.status}.`, 409);
  if (d.version_id !== versionId) throw new UserError("This document was updated while you were reading. Please read the new version.", 409);
  if (d.project_status !== "active") throw new UserError("This project isn't active.", 409);
  const content = JSON.parse(d.content);
  if (d.kind === "quote" && content.validUntil < today()) throw new UserError("This quote has expired. Ask Samuel for a new one.", 409);
  const at = now();
  const name = text(signerName, "Your full name", 120);
  const statement = d.kind === "quote" ? ACCEPT_STATEMENT : SIGN_STATEMENT;
  const pdf = await heavy(env).drawDocument(d, { name, contact: signer.contact, at, statement });
  const pdfHash = await sha256(pdf);
  const key = `accepted/${did}/${versionId}-${id()}.pdf`;
  await env.FILES.put(key, pdf, { httpMetadata: { contentType: "application/pdf" } });
  const [ins] = await env.DB.batch([
    stmt(env, `INSERT INTO acceptances (id, document_id, version_id, client_id, signer_name, signer_contact, statement, sha256, pdf_key, pdf_sha256, ip, user_agent, accepted_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM documents WHERE id=? AND version_id=? AND status='sent') ON CONFLICT DO NOTHING`,
      id(), did, versionId, signer.clientId, name, signer.contact, statement, d.sha256, key, pdfHash, signer.ip, signer.userAgent, at, did, versionId),
    stmt(env, "UPDATE documents SET status='accepted' WHERE id=? AND version_id=? AND status='sent'", did, versionId),
  ]);
  if (!ins!.meta.changes) { await env.FILES.delete(key); throw new UserError("This has already been accepted.", 409); }
  await audit(env, `client:${signer.clientId}`, d.kind === "quote" ? "quote accepted" : "agreement signed", "document", did, `version ${d.version}, sha256 ${d.sha256}`);
  if (d.kind === "quote") await draftAgreement(env, d, content);
  else await afterAgreementSigned(env, d.project_id, (content as AgreementContent).quote);
  await notify(env, d.kind === "quote" ? "A quote was accepted" : "An agreement was signed", `/projects/${d.project_id}`);
}

async function draftAgreement(env: Env, d: Row, quote: QuoteContent) {
  const s = await settings(env);
  const content: AgreementContent = { client: d.company ? `${d.client_name}, ${d.company}` : d.client_name, quoteNumber: d.number, quote, terms: s.terms };
  await run(env, "INSERT INTO documents (id, project_id, kind, draft, created_at) VALUES (?,?,'agreement',?,?) ON CONFLICT DO NOTHING", id(), d.project_id, JSON.stringify(content), now());
}

export async function decline(env: Env, did: string, clientId: string, reason: string) {
  const d = await loadVersion(env, did, clientId);
  const r = await run(env, "UPDATE documents SET status='declined', decline_reason=? WHERE id=? AND status='sent'", reason, did);
  if (!r.meta.changes) throw new UserError(`This ${d.kind} is already ${d.status}.`, 409);
  await audit(env, `client:${clientId}`, `${d.kind} declined`, "document", did, reason);
  await notify(env, "A client replied to a document", `/projects/${d.project_id}`);
}
