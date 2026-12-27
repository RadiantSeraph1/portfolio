import type { Env } from "../env";
import { UserError } from "../env";
import { type Row, all, audit, auditStmt, must, one, run, settings, stmt } from "../lib/db";
import { DAY, addMonths, date, money, now, oneOf, parseDate, parseMoney, text, today } from "../lib/format";
import { id } from "../lib/crypto";
import { COST, type Room } from "../cron";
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

export async function addNote(env: Env, clientId: string, kind: unknown, body: unknown, actor: string) {
  await must(env, "Client", "SELECT id FROM clients WHERE id=?", clientId);
  await run(env, "INSERT INTO notes (id, client_id, kind, body, created_at) VALUES (?,?,?,?,?)", id(), clientId, oneOf(kind, ["note", "call"], "Type"), text(body, "Note"), now());
  if (actor.startsWith("ai:")) await audit(env, actor, "note added", "client", clientId);
}
export async function addCost(env: Env, pid: string, f: Row, actor: string) {
  await must(env, "Project", "SELECT id FROM projects WHERE id=?", pid);
  await run(env, "INSERT INTO costs (id, project_id, description, category, amount, spent_on) VALUES (?,?,?,?,?,?)", id(), pid, text(f.description, "Description", 200), oneOf(f.category, ["domain", "hosting", "software", "contractor", "other"], "Type"), parseMoney(f.amount), parseDate(f.spent_on));
  await audit(env, actor, "cost recorded", "project", pid);
}
export const addChecklistItem = (env: Env, pid: string, list: "onboarding" | "handover", label: unknown, answer: unknown) =>
  run(env, "INSERT INTO checklist (id, project_id, list, position, label, answer) VALUES (?,?,?,(SELECT COALESCE(MAX(position),0)+1 FROM checklist WHERE project_id=? AND list=?),?,?)", id(), pid, list, pid, list, text(label, "Item", 300), text(answer, "Detail", 1000, false) || null);

/** Loads any number of projects in seven queries. `where` picks them, using p for the project and c for its client. */
export async function loadProjects(env: Env, where: string, ...args: unknown[]) {
  const projects = await all(env, `SELECT p.*, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE ${where}`, ...args);
  if (!projects.length) return [];
  const ids = JSON.stringify(projects.map((p) => p.id)), mine = "project_id IN (SELECT value FROM json_each(?))";
  const [documents, milestones, invoices, checklist, files, plans] = await Promise.all([
    all(env, `SELECT d.*, (SELECT accepted_at FROM acceptances a WHERE a.document_id = d.id) AS accepted_at FROM documents d WHERE ${mine}`, ids),
    all(env, `SELECT * FROM milestones WHERE ${mine} ORDER BY position`, ids),
    all(env, `SELECT * FROM invoice_view WHERE ${mine} AND NOT (status = 'void' AND number IS NULL) ORDER BY created_at`, ids),
    all(env, `SELECT * FROM checklist WHERE ${mine} ORDER BY position`, ids),
    all(env, `SELECT * FROM files WHERE ${mine} ORDER BY created_at DESC`, ids),
    all(env, `SELECT * FROM maintenance_plans WHERE ${mine} ORDER BY created_at DESC`, ids),
  ]);
  return projects.map((project) => {
    const of = (rows: Row[]) => rows.filter((r) => r.project_id === project.id);
    const docs = of(documents), list = of(checklist);
    return {
      project, milestones: of(milestones), invoices: of(invoices), files: of(files), plans: of(plans),
      quote: docs.find((d) => d.kind === "quote"), agreement: docs.find((d) => d.kind === "agreement"),
      onboarding: list.filter((k) => k.list === "onboarding"), handover: list.filter((k) => k.list === "handover"),
    };
  });
}
export async function loadProject(env: Env, pid: string, clientId?: string) {
  const [p] = await loadProjects(env, clientId ? "p.id = ? AND p.client_id = ?" : "p.id = ?", ...(clientId ? [pid, clientId] : [pid]));
  if (!p) throw new UserError("Project not found.", 404);
  return p;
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

export type Ask = { title: string; detail: string; href: string; label: string; note: string; late?: boolean };
/** Everything only the client can do next, most pressing first. `checking` holds invoices with a payment they say they've sent. */
export function asks(p: Project, checking = new Set<string>()): Ask[] {
  const { project } = p, active = project.status === "active", missing = p.onboarding.filter((o) => !o.done_at).length, out: Ask[] = [];
  if (project.status === "cancelled") return out;
  if (p.quote?.status === "sent") out.push({ title: "Read and accept your quote", detail: "It lists the work, the price and how payment is split.", href: `/d/${p.quote.id}`, label: "Read quote", note: "Quote with client" });
  if (p.agreement?.status === "sent") out.push({ title: "Read and sign the agreement", detail: "I can start once it is signed and the first payment is in.", href: `/d/${p.agreement.id}`, label: "Read agreement", note: "Agreement with client" });
  for (const i of p.invoices.filter((i) => i.status === "issued" && !checking.has(i.id))) out.push(invoiceAsk(i));
  if (!active) return out;
  for (const m of p.milestones.filter((m) => m.status === "submitted")) out.push({ title: `Review ${m.title}`, detail: "Approve it, or tell me what to change.", href: `/p/${project.id}#review`, label: "Review", note: `${m.title} with client` });
  if (progress(p).stage === 3 && missing) out.push({ title: `Send me ${missing} more ${missing > 1 ? "things" : "thing"}`, detail: "I need these before I can build.", href: `/p/${project.id}#onboarding`, label: "See the list", note: `${missing} ${missing > 1 ? "answers" : "answer"} to come` });
  if (project.handover_ready_at && !project.handover_confirmed_at) out.push({ title: "Confirm your handover", detail: "Check that you have received everything.", href: `/p/${project.id}#handover`, label: "See the list", note: "Handover with client" });
  return out;
}
export function invoiceAsk(i: Row): Ask {
  const late = i.due_on < today();
  return { title: `Pay ${money(i.balance)}`, detail: `${i.number}, ${late ? "was due" : "due"} ${date(i.due_on)}.`, href: `/i/${i.id}`, label: "Pay invoice", note: `${i.number} ${late ? "overdue" : "unpaid"}`, late };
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
  return draftMessage(env, { clientId: p.project.client_id, projectId: pid, purpose: "handover", actor, dedupeKey: `handover:${pid}` });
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
/** Drafts maintenance invoices from the plan after `after`. Returns where it stopped, or null when all are done. */
export async function billMaintenance(env: Env, after = "", room: Room = () => true): Promise<string | null> {
  const horizon = new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);
  for (const plan of await all(env, "SELECT m.*, p.client_id, p.name FROM maintenance_plans m JOIN projects p ON p.id = m.project_id WHERE m.status='active' AND m.next_on <= ? AND p.status != 'cancelled' AND m.id > ? ORDER BY m.id", horizon, after)) {
    let { next_on: next, periods_billed: n } = plan;
    try {
      while (next <= horizon) {
        if (!room(COST.daily)) return after;
        if (plan.ends_on && next >= plan.ends_on) { await endPlan(env, plan.id, "system"); break; }
        await draftInvoice(env, { clientId: plan.client_id, projectId: plan.project_id, kind: "maintenance", planId: plan.id, items: [{ description: `${plan.description}, period from ${next}`, qty: 1, unit: plan.amount }], dedupeKey: `plan:${plan.id}:${next}`, actor: "system" });
        n++;
        next = addMonths(plan.starts_on, n * (plan.interval === "annual" ? 12 : 1));
        await run(env, "UPDATE maintenance_plans SET periods_billed=?, next_on=? WHERE id=?", n, next, plan.id);
      }
    } catch (e) { console.error(JSON.stringify({ msg: "maintenance invoice failed", plan: plan.id, error: String(e) })); }
    after = plan.id;
  }
  return null;
}
