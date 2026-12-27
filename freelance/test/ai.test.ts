import { beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { Browser, QUOTE, addClient, db, env, idOf, lastMail, migrate, samuel, signedProject } from "./helpers";

beforeAll(migrate);
const CALLBACK = "https://claude.ai/api/mcp/auth_callback", ORIGIN = env.ADMIN_ORIGIN;
const wire = (path: string, init: RequestInit = {}, origin = ORIGIN) => new Browser(origin).fetch(path, init);
const formPost = (path: string, f: Record<string, string>) => wire(path, { method: "POST", body: new URLSearchParams(f), headers: { "content-type": "application/x-www-form-urlencoded" } });
const register = (uri = CALLBACK) => wire("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [uri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });

async function ask(clientId: string, redirect = CALLBACK) {
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "st", scope: "freelance offline_access", resource: `${ORIGIN}/mcp`, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  return { verifier, path: `/authorize?${q}` };
}
/** Links an AI app the way Claude does and returns what it can do with its token. */
async function link(who: Browser) {
  const { client_id } = await (await register()).json<any>(), { verifier, path } = await ask(client_id);
  const page = await who.get(path);
  const to = new URL(await who.ok("/authorize", { handle: /name="handle" value="([^"]+)"/.exec(page.text)![1]!, decision: "approve" }));
  expect(to.origin + to.pathname).toBe(CALLBACK);
  const t = await (await formPost("/oauth/token", { grant_type: "authorization_code", code: to.searchParams.get("code")!, redirect_uri: CALLBACK, client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` })).json<any>();
  return { client_id, refresh: t.refresh_token as string, ...ai(t.access_token) };
}
function ai(token: string) {
  const rpc = async (method: string, params: object = {}) => {
    const r = await wire("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const raw = await r.text(), data = /^data: (\{.*)$/m.exec(raw)?.[1] ?? raw;
    return { status: r.status, body: data ? JSON.parse(data) : null };
  };
  const call = async (name: string, args: object = {}) => {
    const { status, body } = await rpc("tools/call", { name, arguments: args });
    const said = body?.result?.content?.[0]?.text ?? body?.error?.message ?? "";
    return { status, failed: !!body?.error || !!body?.result?.isError, text: said as string, get data() { return JSON.parse(said); } };
  };
  const names = async () => ((await rpc("tools/list")).body.result.tools as any[]).map((t) => t.name as string);
  return { rpc, call, names };
}
async function ama() {
  const b = new Browser(ORIGIN), mail = "ama@example.com";
  if (!(await db.one("SELECT 1 FROM admin_logins WHERE key='ama'"))) {
    const s = await samuel(), r = await s.fetch("/settings/people/ama/link", { method: "POST", headers: { origin: ORIGIN } });
    const path = new URL(/<code>(http[^<]+)<\/code>/.exec(await r.text())![1]!).pathname;
    await b.ok(path, { phone: "0240000009" });
    await b.ok(`${path}/login`, { email: mail, password: "a long password" });
  } else { await env.DB.prepare("DELETE FROM rate_limits").run(); await b.ok("/login", { email: mail, password: "a long password" }); }
  await b.ok("/login/code", { code: /code is (\d{6})/.exec((await lastMail(mail)).body)![1]! });
  return b;
}
const quoteArgs = (project_id: string) => ({ project_id, summary: "A five-page website.", items: [{ description: "Website", price: 3800 }, { description: "Domain", price: 200.5, passthrough: true }], payments: [{ when: "deposit", title: "Deposit", amount: 2000 }, { when: "final", title: "Final payment", amount: 2000.5 }] });

describe("linking an AI app", () => {
  it("tells apps where to sign in, on the admin site only", async () => {
    const r = await wire("/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    const meta = await (await wire("/.well-known/oauth-authorization-server")).json<any>();
    expect(meta).toMatchObject({ issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/authorize`, registration_endpoint: `${ORIGIN}/oauth/register` });
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    for (const p of ["/mcp", "/oauth/token", "/oauth/register"]) expect((await wire(p, { method: "POST", body: "{}", headers: { origin: env.PORTAL_ORIGIN } }, env.PORTAL_ORIGIN)).status).toBeGreaterThanOrEqual(302);
    expect((await wire("/.well-known/oauth-authorization-server", {}, env.PORTAL_ORIGIN)).headers.get("content-type") ?? "").not.toContain("json");
  });
  it("only hands access to Claude and ChatGPT", async () => {
    for (const bad of ["https://evil.example/cb", "https://claude.ai.evil.example/cb", "http://localhost:3000/cb"]) expect((await register(bad)).status).toBe(400);
    expect((await register("https://chatgpt.com/connector/oauth/abc")).status).toBe(201);
    // Registered beside a good address, the bad one is still refused.
    const mixed = await (await wire("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK, "https://evil.example/cb"], token_endpoint_auth_method: "none" }) })).json<any>();
    const page = await (await samuel()).get((await ask(mixed.client_id, "https://evil.example/cb")).path);
    expect(page.status).toBe(400);
    expect(page.text).not.toContain('name="handle"');
  });
  it("asks for the normal sign-in first, then comes back", async () => {
    const { client_id } = await (await register()).json<any>(), { path } = await ask(client_id), b = new Browser(ORIGIN);
    expect((await b.get(path)).to).toBe("/login");
    await env.DB.prepare("DELETE FROM rate_limits").run();
    await b.ok("/login", { email: "owner@example.com", password: env.TEST_PASSWORD });
    expect(await b.ok("/login/code", { code: /code is (\d{6})/.exec((await lastMail("owner@example.com")).body)![1]! })).toBe(path);
    const page = await b.get(path);
    expect(page.text).toContain("Connect Claude?");
    const handle = /name="handle" value="([^"]+)"/.exec(page.text)![1]!;
    // The form can't be sent from another browser, or by someone who isn't signed in.
    expect((await new Browser(ORIGIN).post("/authorize", { handle, decision: "approve" })).status).toBe(401);
    expect((await (await samuel()).post("/authorize", { handle, decision: "approve" })).error).toMatch(/expired/);
    expect(await b.ok("/authorize", { handle, decision: "deny" })).toContain("error=access_denied");
  });
});

describe("working from chat", () => {
  it("prepares a client, project and quote, and leaves sending to the app", async () => {
    const s = await samuel(), a = await link(s);
    expect((await a.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } })).body.result.instructions).toContain("you can't send");
    const names = await a.names();
    for (const n of ["send_message", "issue_invoice", "cancel_invoice", "submit_milestone"]) expect(names).not.toContain(n);
    expect(names.filter((n) => /pay|refund|sign_|people|settings|momo|bank/.test(n))).toEqual([]);
    const { client_id } = (await a.call("add_client", { name: "Kojo Asante", email: "kojo@example.com" })).data;
    const { project_id } = (await a.call("create_project", { client_id, name: "Kojo site" })).data;
    const wrong = await a.call("write_quote", { ...quoteArgs(project_id), payments: [{ when: "final", title: "Final", amount: 1 }] });
    expect(wrong.failed).toBe(true);
    expect(wrong.text).toContain("must match");
    const { document_id, total } = (await a.call("write_quote", quoteArgs(project_id))).data;
    expect(total).toBe("GHS 4,000.50");
    const { message } = (await a.call("finish_document", { document_id })).data;
    expect(message).toMatchObject({ to: "kojo@example.com", status: "pending" });
    expect(message.approval).toBeUndefined();
    expect((await a.call("send_message", { message_id: message.message_id, approval: "0".repeat(64) })).failed).toBe(true);
    expect((await db.one("SELECT status FROM messages WHERE id=?", message.message_id)).status).toBe("pending");
    expect((await a.call("overview")).data.messages_to_approve.map((m: any) => m.message_id)).toContain(message.message_id);
    expect((await s.get("/activity")).text).toContain("Samuel&#39;s AI");
  });
  it("sends from chat only once that is switched on, and only the exact message shown", async () => {
    const s = await samuel(), a = await link(s), client_id = await addClient(s, "Esi Boateng", "esi@example.com");
    await s.ok("/settings/ai/sending", { sending: "chat" });
    expect(await a.names()).toContain("send_message");
    const m = (await a.call("write_message", { client_id, subject: "Hello", body: "Can we talk on Monday?" })).data;
    expect(m.approval).toMatch(/^[0-9a-f]{64}$/);
    const edited = (await a.call("edit_message", { message_id: m.message_id, body: "Can we talk on Tuesday?" })).data;
    expect((await a.call("send_message", { message_id: m.message_id, approval: m.approval })).text).toMatch(/changed since/);
    expect((await a.call("send_message", { message_id: m.message_id, approval: edited.approval })).data).toEqual({ sent: true });
    expect((await lastMail("esi@example.com")).body).toContain("Tuesday");
    await s.ok("/settings/ai/sending", { sending: "app" });
    expect(await a.names()).not.toContain("send_message");
  });
  it("won't move a client's sign-in address or withdraw what they already have", async () => {
    const s = await samuel(), a = await link(s), p = await signedProject(s, "Yaw Darko", "yaw@example.com");
    expect((await a.call("update_client", { client_id: p.clientId, email: "thief@example.com" })).text).toContain("in the app");
    expect((await a.call("update_client", { client_id: p.clientId, company: "Darko Ltd", phone: "0240000077" })).failed).toBe(false);
    expect(await db.one("SELECT email, company, phone FROM clients WHERE id=?", p.clientId)).toEqual({ email: "yaw@example.com", company: "Darko Ltd", phone: "+233240000077" });
    expect((await a.call("write_quote", quoteArgs(p.projectId))).failed).toBe(true);
    const got = (await a.call("get_project", { project_id: p.projectId })).data;
    expect(got.stage).toBe("Deposit");
    expect((await a.call("list_invoices", { show: "owed" })).data.some((i: any) => i.client === "Yaw Darko" && i.still_owed === "GHS 2,000.00")).toBe(true);
    for (const [name, args] of [["get_client", { client_id: p.clientId }], ["get_document", { document_id: p.agreementId }], ["get_invoice", { invoice_id: p.depositId }], ["find_clients", { search: "darko" }], ["get_wording", {}], ["write_reminder", { invoice_id: p.depositId }], ["add_note", { client_id: p.clientId, note: "Called" }],
      ["add_cost", { project_id: p.projectId, description: "Domain", type: "domain", amount: 120 }], ["draft_invoice", { project_id: p.projectId, items: [{ description: "Extra page", price: 300 }] }], ["add_checklist_item", { project_id: p.projectId, list: "handover", item: "Logo files" }], ["set_reminders", { client_id: p.clientId, paused: true }], ["set_reminders", { client_id: p.clientId, days_before: [2], days_after: [3], most: 2 }]] as const) {
      const r = await a.call(name, args);
      expect(r.failed, `${name}: ${r.text}`).toBe(false);
    }
  });
});

describe("two people, two accounts", () => {
  it("keeps each link and choice separate, and ends one without the other", async () => {
    const s = await samuel(), m = await ama(), mine = await link(s), hers = await link(m);
    await m.ok("/settings/ai/sending", { sending: "chat" });
    expect(await hers.names()).toContain("send_message");
    expect(await mine.names()).not.toContain("send_message");
    await hers.call("add_client", { name: "Added By Ama", email: "aba@example.com" });
    expect((await db.one("SELECT actor FROM audit_log WHERE action='client added' ORDER BY id DESC")).actor).toBe("ai:ama");
    const row = await db.one("SELECT id FROM ai_connections WHERE admin='ama' AND revoked_at IS NULL ORDER BY rowid DESC");
    // Samuel's page doesn't list Ama's link, and one admin can't end another's from here.
    expect((await s.get("/settings/ai")).text).not.toContain(row.id);
    await s.ok(`/settings/ai/${row.id}/disconnect`);
    expect((await hers.rpc("tools/list")).status).toBe(200);
    await m.ok(`/settings/ai/${row.id}/disconnect`);
    expect((await hers.rpc("tools/list")).status).toBeGreaterThanOrEqual(401);
    expect((await formPost("/oauth/token", { grant_type: "refresh_token", refresh_token: hers.refresh, client_id: hers.client_id })).status).toBe(400);
    expect((await mine.rpc("tools/list")).status).toBe(200);
  });
  it("cuts off someone taken out of the team, and everyone on Samuel's sign out", async () => {
    const m = await ama(), hers = await link(m), s = await samuel(), mine = await link(s), team = env.TEAM;
    (env as any).TEAM = "[]";
    try { expect((await hers.rpc("tools/list")).status).toBe(401); } finally { (env as any).TEAM = team; }
    expect((await hers.rpc("tools/list")).status).toBe(200);
    await s.ok("/logout-all");
    expect((await hers.rpc("tools/list")).status).toBe(401);
    expect((await mine.rpc("tools/list")).status).toBe(401);
  });
});

describe("standard wording", () => {
  const words = { subject: "{project}: your quote", email: "Hi {name},\n\nHere it is:\n{link}\n\nSamuel", short: "Hi {name}, your quote: {link}" };
  it("waits as a suggestion until someone accepts it, then new messages use it", async () => {
    const s = await samuel(), a = await link(s);
    expect((await a.call("change_wording", { which: "quote", ...words, email: "Hi {name}, no button" })).text).toContain("{link}");
    expect((await a.call("change_wording", { which: "quote", ...words, subject: "{password}" })).text).toContain("can't be used");
    expect((await a.call("change_wording", { which: "quote", ...words })).data.status).toBe("suggested");
    expect((await s.get("/")).text).toContain("New wording: quote");
    const quote = async (n: string) => { const c = await addClient(s, n, `${n.toLowerCase()}@example.com`), q = idOf(await s.ok(`/clients/${c}/projects`, { name: `${n} site` })); return db.one("SELECT subject FROM messages WHERE id=?", idOf(await s.ok(`/documents/${q}`, { ...QUOTE, then: "finalise" }))); };
    expect((await quote("Adwoa")).subject).toBe("Your quote for Adwoa site");
    await s.ok("/settings/wording/quote", words);
    expect((await quote("Kwesi")).subject).toBe("Kwesi site: your quote");
    expect((await s.get("/")).text).not.toContain("New wording: quote");
    await s.ok("/settings/wording/quote/reset");
    expect((await quote("Abena")).subject).toBe("Your quote for Abena site");
    for (const p of ["/settings/wording", "/settings/wording/quote", "/settings/ai", "/settings/connections"]) expect((await s.get(p)).status).toBe(200);
  });
});
