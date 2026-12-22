import type { Env } from "../env";
import { UserError } from "../env";
import { type Row, all, audit, auditStmt, must, one, run, settings, stmt } from "../lib/db";
import { DAY, addMonths, now, parseDate, parseMoney, text, today } from "../lib/format";
import { id } from "../lib/crypto";
import { notify } from "../providers/push";
import { draftMessage, requireReachable } from "./messages";
import { draftInvoice } from "./invoices";
import type { QuoteContent } from "./documents";

export async function createProject(env: Env, clientId: string, name: string, actor: string) {
  await must(env, "Client", "SELECT id FROM clients WHERE id = ?", clientId);
  const pid = id();
  const s = await settings(env);
  await env.DB.batch([
    stmt(env, "INSERT INTO projects (id, client_id, name, created_at) VALUES (?,?,?,?)", pid, clientId, text(name, "Project name", 120), now()),
    ...(["onboarding", "handover"] as const).flatMap((list) =>
      s[list].map((label, i) => stmt(env, "INSERT INTO checklist (id, project_id, list, position, label) VALUES (?,?,?,?,?)", id(), pid, list, i, label))),
    auditStmt(env, actor, "project created", "project", pid),
  ]);
  return pid;
}

export async function loadProject(env: Env, pid: string, clientId?: string) {
  const project = await must(env, "Project", `SELECT p.*, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = ?${clientId ? " AND p.client_id = ?" : ""}`, ...(clientId ? [pid, clientId] : [pid]));
  const [documents, milestones, invoices, checklist, files, plans] = await Promise.all([
    all(env, "SELECT d.*, (SELECT accepted_at FROM acceptances a WHERE a.document_id = d.id) AS accepted_at FROM documents d WHERE project_id = ?", pid),
    all(env, "SELECT * FROM milestones WHERE project_id = ? ORDER BY position", pid),
    all(env, "SELECT * FROM invoice_view WHERE project_id = ? AND NOT (status = 'void' AND number IS NULL) ORDER BY created_at", pid),
    all(env, "SELECT * FROM checklist WHERE project_id = ? ORDER BY position", pid),
    all(env, "SELECT * FROM files WHERE project_id = ? ORDER BY created_at DESC", pid),
    all(env, "SELECT * FROM maintenance_plans WHERE project_id = ? ORDER BY created_at DESC", pid),
  ]);
  return {
    project, milestones, invoices, files, plans,
    quote: documents.find((d) => d.kind === "quote"), agreement: documents.find((d) => d.kind === "agreement"),
    onboarding: checklist.filter((c) => c.list === "onboarding"), handover: checklist.filter((c) => c.list === "handover"),
  };
}
export type Project = Awaited<ReturnType<typeof loadProject>>;

export const STAGES = ["Quote", "Agreement", "Deposit", "Onboarding", "Build", "Final payment", "Handover"] as const;
/** The stage is worked out from the records, so it can never disagree with them. */
export function progress(p: Project): { stage: number; done: boolean } {
  const live = p.invoices.filter((i) => i.status !== "void");
  const paid = (kind: string) => { const l = live.filter((i) => i.kind === kind); return l.length ? l.every((i) => i.status === "paid") : null; };
  const checks = [
    p.quote?.status === "accepted",
    p.agreement?.status === "accepted",
    paid("deposit") ?? p.agreement?.status === "accepted",
    p.onboarding.every((o) => o.done_at) || p.milestones.some((m) => m.status !== "planned"),
    p.milestones.length > 0 && p.milestones.every((m) => m.status === "approved"),
    p.milestones.every((m) => m.amount === 0 || live.some((i) => i.milestone_id === m.id && i.status === "paid")) && live.every((i) => i.kind === "maintenance" || i.status === "paid"),
    !!p.project.handover_confirmed_at,
  ];
  const stage = checks.findIndex((c) => !c);
  return stage === -1 ? { stage: STAGES.length - 1, done: true } : { stage, done: false };
}

// ---------------------------------------------------------------- what happens next, automatically

export async function afterAgreementSigned(env: Env, projectId: string, quote: QuoteContent) {
  const project = await must(env, "Project", "SELECT * FROM projects WHERE id = ?", projectId);
  const work = quote.schedule.filter((s) => s.kind !== "deposit");
  await env.DB.batch([
    ...work.map((s, i) => stmt(env, "INSERT INTO milestones (id, project_id, position, kind, title, detail, amount) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING", id(), projectId, i, s.kind, s.title, s.detail ?? "", s.amount)),
    stmt(env, "UPDATE clients SET status='active' WHERE id=?", project.client_id),
  ]);
  const deposit = quote.schedule.find((s) => s.kind === "deposit");
  if (deposit) await draftInvoice(env, { clientId: project.client_id, projectId, kind: "deposit", items: [{ description: `${deposit.title}: ${project.name}`, qty: 1, unit: deposit.amount }], dedupeKey: `deposit:${projectId}`, actor: "system" });
  else await openOnboarding(env, project);
}
const openOnboarding = (env: Env, project: Row) =>
  draftMessage(env, { clientId: project.client_id, projectId: project.id, purpose: "onboarding", actor: "system", dedupeKey: `onboarding:${project.id}` });

export async function afterInvoicePaid(env: Env, inv: Row) {
  if (!inv.project_id || inv.kind === "maintenance") return;
  const p = await loadProject(env, inv.project_id);
  if (p.project.status === "cancelled") return;
  if (inv.kind === "deposit") await openOnboarding(env, p.project);
  if (progress(p).stage === 6 && !p.project.handover_ready_at) await notify(env, "A project is paid up and ready for handover", `/projects/${inv.project_id}`);
}

export async function startMilestone(env: Env, mid: string, actor: string) {
  const m = await one(env, "UPDATE milestones SET status='in_progress' WHERE id=? AND status IN ('planned','changes') RETURNING project_id", mid);
  if (m) await audit(env, actor, "milestone started", "milestone", mid);
}
export async function submitMilestone(env: Env, mid: string, note: string, actor: string) {
  const at = now();
  const m = await one(env, "UPDATE milestones SET status='submitted', submitted_at=?, submitted_note=? WHERE id=? AND status IN ('planned','in_progress','changes') AND (SELECT status FROM projects WHERE id = project_id)='active' RETURNING *", at, note || null, mid);
  if (!m) throw new UserError("This milestone can't be sent for review right now.", 409);
  await audit(env, actor, "milestone submitted", "milestone", mid);
  const project = await must(env, "Project", "SELECT * FROM projects WHERE id = ?", m.project_id);
  return draftMessage(env, { clientId: project.client_id, projectId: project.id, purpose: "milestone", milestoneId: mid, actor: "system", dedupeKey: `milestone:${mid}:${at}` });
}
export async function decideMilestone(env: Env, mid: string, client: Row, approve: boolean, feedback: string) {
  if (!approve && !feedback) throw new UserError("Say what should change.");
  const m = await one(env,
    `UPDATE milestones SET status=?, feedback=?, approved_at=?, approved_by=? WHERE id=? AND status='submitted'
       AND project_id IN (SELECT id FROM projects WHERE client_id=? AND status='active') RETURNING *`,
    approve ? "approved" : "changes", feedback || null, approve ? now() : null, approve ? client.contact : null, mid, client.id);
  if (!m) throw new UserError("This milestone isn't waiting for your review.", 409);
  await audit(env, `client:${client.id}`, approve ? "milestone approved" : "changes requested", "milestone", mid, feedback || undefined);
  if (approve && m.amount > 0) {
    const project = await must(env, "Project", "SELECT * FROM projects WHERE id = ?", m.project_id);
    await draftInvoice(env, { clientId: client.id, projectId: m.project_id, kind: m.kind, milestoneId: mid, items: [{ description: `${m.title}: ${project.name}`, qty: 1, unit: m.amount }], dedupeKey: `milestone:${mid}`, actor: "system" });
  } else await notify(env, approve ? "A client approved a milestone" : "A client asked for changes", `/projects/${m.project_id}`);
}

export async function readyForHandover(env: Env, pid: string, actor: string) {
  const p = await loadProject(env, pid);
  if (progress(p).stage < 6) throw new UserError("All milestones must be approved and all invoices paid before handover.");
  if (p.handover.some((h) => !h.done_at)) throw new UserError("Finish the handover checklist first.");
  await requireReachable(env, p.project.client_id);
  await run(env, "UPDATE projects SET handover_ready_at=? WHERE id=?", now(), pid);
  await audit(env, actor, "handover ready", "project", pid);
  return draftMessage(env, { clientId: p.project.client_id, projectId: pid, purpose: "handover", actor: "samuel", dedupeKey: `handover:${pid}` });
}
export async function confirmHandover(env: Env, pid: string, client: Row) {
  const r = await one(env, "UPDATE projects SET handover_confirmed_at=?, status='completed' WHERE id=? AND client_id=? AND status='active' AND handover_ready_at IS NOT NULL AND handover_confirmed_at IS NULL RETURNING id", now(), pid, client.id);
  if (!r) throw new UserError("There is nothing to confirm yet.", 409);
  await audit(env, `client:${client.id}`, "handover confirmed", "project", pid, client.contact);
  await notify(env, "A client confirmed handover", `/projects/${pid}`);
}

/** Stops everything that would bill or chase the client. Payments already received stay on the books. */
export async function cancelProject(env: Env, pid: string, reason: string, actor: string) {
  const p = await one(env, "UPDATE projects SET status='cancelled' WHERE id=? AND status IN ('active','on_hold') RETURNING id", pid);
  if (!p) throw new UserError("This project can't be cancelled.", 409);
  await env.DB.batch([
    stmt(env, "UPDATE invoices SET status='void', void_reason='Project cancelled' WHERE project_id=? AND status IN ('draft','issued')", pid),
    stmt(env, "UPDATE documents SET status='void' WHERE project_id=? AND status IN ('draft','ready','sent')", pid),
    stmt(env, "UPDATE maintenance_plans SET status='ended', ends_on=? WHERE project_id=? AND status='active'", today(), pid),
    stmt(env, "UPDATE messages SET status='cancelled', approved_hash=NULL, error='The project was cancelled.' WHERE project_id=? AND purpose NOT IN ('custom','receipt') AND status IN ('pending','approved','failed')", pid),
    auditStmt(env, actor, "project cancelled", "project", pid, reason),
  ]);
}

// ---------------------------------------------------------------- maintenance

export async function addPlan(env: Env, pid: string, form: Row, actor: string) {
  const plan = id();
  const starts = parseDate(form.starts_on, "Start date");
  if (form.interval !== "monthly" && form.interval !== "annual") throw new UserError("Choose monthly or yearly.");
  const amount = parseMoney(form.amount);
  if (amount <= 0) throw new UserError("Enter an amount.");
  await run(env, "INSERT INTO maintenance_plans (id, project_id, description, amount, interval, starts_on, next_on, ends_on, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    plan, pid, text(form.description, "Description", 200), amount, form.interval, starts, starts, form.ends_on ? parseDate(form.ends_on, "End date") : null, now());
  await audit(env, actor, "maintenance started", "project", pid);
}
export async function endPlan(env: Env, planId: string, actor: string) {
  const plan = await one(env, "UPDATE maintenance_plans SET status='ended', ends_on=? WHERE id=? AND status='active' RETURNING project_id", today(), planId);
  if (!plan) return;
  await run(env, "UPDATE invoices SET status='void', void_reason='Maintenance ended' WHERE plan_id=? AND status='draft'", planId);
  await audit(env, actor, "maintenance ended", "project", plan.project_id);
}
/** Drafts an invoice a week before each period begins, until the plan ends. */
export async function billMaintenance(env: Env) {
  const horizon = new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);
  for (const plan of await all(env, "SELECT m.*, p.client_id, p.name FROM maintenance_plans m JOIN projects p ON p.id = m.project_id WHERE m.status='active' AND m.next_on <= ? AND p.status != 'cancelled'", horizon)) {
    let { next_on: next, periods_billed: n } = plan;
    while (next <= horizon) {
      if (plan.ends_on && next >= plan.ends_on) { await endPlan(env, plan.id, "system"); break; }
      await draftInvoice(env, { clientId: plan.client_id, projectId: plan.project_id, kind: "maintenance", planId: plan.id, items: [{ description: `${plan.description}, period from ${next}`, qty: 1, unit: plan.amount }], dedupeKey: `plan:${plan.id}:${next}`, actor: "system" });
      n++;
      next = addMonths(plan.starts_on, n * (plan.interval === "annual" ? 12 : 1));
      await run(env, "UPDATE maintenance_plans SET periods_billed=?, next_on=? WHERE id=?", n, next, plan.id);
    }
  }
}
