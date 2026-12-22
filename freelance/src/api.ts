import { Hono } from "hono";
import type { App } from "./auth";
import { ip } from "./auth";
import { UserError } from "./env";
import { type Row, all, audit, must, one, rateLimit, run } from "./lib/db";
import { MIN, HOUR, later, money, now, text, today } from "./lib/format";
import { id, sha256 } from "./lib/crypto";
import { approveMessage, contentHash, sendMessage } from "./domain/messages";
import { totals } from "./domain/invoices";
import { saveClient } from "./admin/work";
import { writeReminder } from "./admin/money";
import type { Scope } from "./admin/settings";

/** For Apple Shortcuts. Bearer keys only: browser cookies are ignored here, so no web page can use it. */
export const api = new Hono<App>();
api.use(async (c, next) => {
  const key = /^Bearer (fos_[\w-]{43})$/.exec(c.req.header("authorization") ?? "")?.[1];
  const t = key ? await one(c.env, "SELECT * FROM api_tokens WHERE token_hash=? AND revoked_at IS NULL AND expires_at > ?", await sha256(key), now()) : null;
  if (!t) {
    await rateLimit(c.env, `api-bad:${ip(c)}`, 20, 15 * MIN);
    throw new UserError("This key isn't valid. Create a new one in the app.", 401);
  }
  await rateLimit(c.env, `api:${t.id}`, 120, HOUR);
  if (!t.last_used_at || t.last_used_at < later(-5 * MIN)) await run(c.env, "UPDATE api_tokens SET last_used_at=? WHERE id=?", now(), t.id);
  c.set("scopes", JSON.parse(t.scopes));
  c.set("tokenName", t.name);
  await next();
});
const need = (c: { var: App["Variables"] }, s: Scope) => { if (!c.var.scopes.includes(s)) throw new UserError("This key isn't allowed to do that.", 403); };
const body = async (c: { req: { json: () => Promise<Row> } }) => { try { const b = await c.req.json(); return b && typeof b === "object" ? b : {}; } catch { throw new UserError("Send the request body as JSON."); } };
/** { "label": "id" }, the shape Shortcuts' "Choose from List" works with. Repeated labels are told apart. */
function choices(rows: [string, string][]) {
  const out: Record<string, string> = {};
  for (const [label, value] of rows) { let l = label, n = 2; while (l in out) l = `${label} (${n++})`; out[l] = value; }
  return out;
}

api.get("/clients", async (c) => {
  need(c, "read");
  const rows = await all(c.env, "SELECT id, name, company FROM clients WHERE status != 'archived' ORDER BY name COLLATE NOCASE LIMIT 300");
  return c.json({ choices: choices(rows.map((r) => [r.company ? `${r.name}, ${r.company}` : r.name, r.id])) });
});
api.get("/invoices", async (c) => {
  need(c, "read");
  const client = c.req.query("client");
  const rows = await all(c.env, `SELECT id, number, client_name, balance, due_on FROM invoice_view WHERE status='issued' AND balance > 0${client ? " AND client_id=?" : ""} ORDER BY due_on LIMIT 200`, ...(client ? [client] : []));
  return c.json({ choices: choices(rows.map((r) => [`${r.client_name}, ${r.number}, ${money(r.balance)}${r.due_on < today() ? " overdue" : ""}`, r.id])) });
});
api.get("/balance", async (c) => {
  need(c, "read");
  const client = c.req.query("client");
  if (client) {
    const r = await must(c.env, "Client", "SELECT c.name, COALESCE((SELECT SUM(balance) FROM invoice_view WHERE client_id=c.id),0) AS owed FROM clients c WHERE id=?", client);
    return c.json({ text: r.owed ? `${r.name} owes ${money(r.owed)}.` : `${r.name} owes nothing.`, outstanding: r.owed / 100 });
  }
  const t = await totals(c.env);
  return c.json({ text: t.outstanding ? `You are owed ${money(t.outstanding)}. ${t.overdue ? `${money(t.overdue)} of it is overdue.` : "None of it is overdue."}` : "Nothing is owed to you.", outstanding: t.outstanding / 100, overdue: t.overdue / 100 });
});
api.post("/leads", async (c) => {
  need(c, "leads");
  const cid = await saveClient(c.env, await body(c), `shortcut:${c.var.tokenName}`);
  return c.json({ text: "Lead saved.", client: cid, url: `${c.env.ADMIN_ORIGIN}/clients/${cid}` });
});
api.post("/notes", async (c) => {
  need(c, "notes");
  const b = await body(c), k = await must(c.env, "Client", "SELECT id, name FROM clients WHERE id=?", String(b.client ?? ""));
  await run(c.env, "INSERT INTO notes (id, client_id, kind, body, created_at) VALUES (?,?,'call',?,?)", id(), k.id, text(b.note, "Note"), now());
  return c.json({ text: `Call note saved for ${k.name}.` });
});
/** Writes the draft and returns exactly what would be sent, plus the approval value tied to it. */
api.post("/reminders", async (c) => {
  need(c, "draft");
  const b = await body(c);
  const mid = await writeReminder(c.env, String(b.invoice ?? ""), `shortcut:${c.var.tokenName}`, b.channel ? String(b.channel).toLowerCase() : undefined);
  const m = await must(c.env, "Message", "SELECT * FROM messages WHERE id=?", mid);
  return c.json({ message: mid, approval: await contentHash(c.env, m), preview: `To ${m.recipient} by ${m.channel}\n\n${m.subject ? m.subject + "\n\n" : ""}${m.body}`, url: `${c.env.ADMIN_ORIGIN}/messages/${mid}` });
});
api.post("/send", async (c) => {
  need(c, "send");
  const b = await body(c), mid = String(b.message ?? "");
  await approveMessage(c.env, mid, String(b.approval ?? ""), `shortcut:${c.var.tokenName}`);
  const r = await sendMessage(c.env, mid);
  await audit(c.env, `shortcut:${c.var.tokenName}`, "send requested", "message", mid, r.ok ? "sent" : r.error);
  return c.json({ sent: r.ok, text: r.ok ? "Sent." : (r.error ?? "Not sent.") });
});
