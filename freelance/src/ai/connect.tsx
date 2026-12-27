import { type Context, Hono } from "hono";
import { AuthorizationError, CimdFetchError, OAuthAuthorizationServer, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { type App, adminName, admins, currentAdmin, ip, rememberNext } from "../auth";
import { type Env, UserError } from "../env";
import { form } from "../http";
import { all, audit, one, rateLimit, run } from "../lib/db";
import { HOUR, MIN, now } from "../lib/format";
import { id } from "../lib/crypto";
import { Doc, Head } from "../ui/kit";
import { answer } from "./mcp";

type C = Context<App>;
export interface AiProps { admin: string; connection: string }

/** Access is only ever handed to these sites, so a look-alike app can't be linked even if someone approves it. */
const APPS = ["claude.ai", "claude.com", "chatgpt.com"];
const allowed = (uri: string) => { try { const u = new URL(uri); return u.protocol === "https:" && APPS.includes(u.hostname); } catch { return false; } };

const SCOPE = "freelance";
const servers = new Map<string, { auth: OAuthAuthorizationServer<Env>; mcp: OAuthResourceServer<Env, AiProps> }>();
function oauth(env: Env) {
  const issuer = env.ADMIN_ORIGIN, resource = `${issuer}/mcp`, known = servers.get(issuer);
  if (known) return known;
  const auth = new OAuthAuthorizationServer<Env>({
    issuer, resources: [resource], scopesSupported: [SCOPE, "offline_access"], clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = (clientMetadata as { redirect_uris?: unknown }).redirect_uris;
      if (!Array.isArray(uris) || !uris.some((u) => allowed(String(u)))) return { code: "invalid_client_metadata", description: "Only Claude and ChatGPT can connect." };
    },
  });
  const mcp = new OAuthResourceServer<Env, AiProps>({
    resourceMetadata: { resource, authorization_servers: [issuer] },
    requiredScopes: [SCOPE],
    validateToken: (e) => (r, token) => auth.validateToken(r, token, e),
    handler: { fetch: (request, e, ctx) => serveMcp(request, e, ctx.props) },
  });
  servers.set(issuer, { auth, mcp });
  return { auth, mcp };
}

const refuse = (message: string, status: number) => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status });
async function serveMcp(request: Request, env: Env, props: AiProps) {
  // Our own record decides, not the token: disconnecting, or being taken out of the team, ends access at once.
  const live = admins(env).some((a) => a.key === props.admin)
    && (await one(env, "UPDATE ai_connections SET last_used_at=? WHERE id=? AND admin=? AND revoked_at IS NULL RETURNING app", now(), props.connection, props.admin));
  if (!live) {
    // 401 with the sign-in address is what makes Claude and ChatGPT offer to connect again.
    const r = refuse("This connection was turned off. Connect again.", 401);
    r.headers.set("WWW-Authenticate", `Bearer error="invalid_token", resource_metadata="${env.ADMIN_ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    return r;
  }
  try { await rateLimit(env, `ai:${props.connection}`, 300, HOUR); } catch { return refuse("Too many requests this hour. Try again later.", 429); }
  return answer(request, env, props.admin, await sendingOf(env, props.admin));
}

/** What Claude and ChatGPT call. Bearer tokens only: the admin cookie is never looked at here. */
export const aiServer = new Hono<App>();
const auth = (c: C) => oauth(c.env).auth.fetch(c.req.raw, c.env, c.executionCtx as any);
aiServer.all("/mcp", (c) => oauth(c.env).mcp.fetch(c.req.raw, c.env, c.executionCtx as any));
aiServer.get("/.well-known/oauth-protected-resource/*", (c) => oauth(c.env).mcp.fetch(c.req.raw, c.env, c.executionCtx as any));
aiServer.all("/.well-known/*", auth);
aiServer.all("/oauth/*", async (c) => {
  if (c.req.method === "POST") await rateLimit(c.env, `oauth:${c.req.path}:${ip(c)}`, c.req.path === "/oauth/register" ? 20 : 120, 15 * MIN);
  return auth(c);
});

// ---------------------------------------------------------------- the "connect" page, behind the normal sign-in
export const consent = new Hono<App>();
const sheet = (c: C, title: string, children: unknown, status: 200 | 400 = 200) => c.html(
  <Doc title={`${title} · Freelance`} surface="admin" body="signin"><p class="wordmark">Samuel<br />Maclar</p><main>{children}</main></Doc>, status);

function failed(c: C, e: unknown) {
  if (e instanceof AuthorizationError || e instanceof CimdFetchError) return sheet(c, "Couldn't connect", <Head title="Couldn't connect" sub="That request has expired or isn't valid. Go back to Claude or ChatGPT and connect again." />, 400);
  throw e;
}
consent.get("/authorize", async (c) => {
  const who = await currentAdmin(c);
  if (!who) { const u = new URL(c.req.url); rememberNext(c, u.pathname + u.search); return c.redirect("/login"); }
  try {
    const api = oauth(c.env).auth.getOAuthApi(c.env), request = await api.parseAuthRequest(c.req.raw), d = await api.describeConsent(request);
    if (!allowed(d.redirectUri)) return sheet(c, "Can't connect", <Head title="This app can't connect" sub="Only Claude and ChatGPT can be linked. Nothing was shared." />, 400);
    const step = await api.beginConsent(request);
    for (const cookie of step.headers.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
    return sheet(c, "Connect", (
      <>
        <Head title={`Connect ${appName(d.redirectHost)}?`} sub={`You're signed in as ${adminName(c.env, who.key)}. Access goes to ${d.redirectHost}, for your account only.`} />
        <p><strong>It can</strong> see clients, projects, invoices and messages, and prepare new ones. {(await sendingOf(c.env, who.key)) === "chat" ? "You chose to let it send from chat, once you say yes." : "You approve them in the app before anything is sent."}</p>
        <p><strong>It can't</strong> confirm payments, give refunds, change your payment details, sign for a client or change who can sign in.</p>
        <form method="post" action="/authorize">
          <input type="hidden" name="handle" value={step.handle} />
          <div class="stack"><button class="primary" name="decision" value="approve">Connect</button><button name="decision" value="deny">Cancel</button></div>
        </form>
        <p class="hint">Only continue if you just started this yourself. You can disconnect it any time under More.</p>
      </>));
  } catch (e) { return failed(c, e); }
});
const appName = (host: string) => (host === "chatgpt.com" ? "ChatGPT" : "Claude");

consent.post("/authorize", async (c) => {
  const who = await currentAdmin(c);
  if (!who) throw new UserError("Sign in first, then connect again.", 401);
  const f = await form(c), handle = String(f.handle ?? ""), api = oauth(c.env).auth.getOAuthApi(c.env);
  const send = (headers: Headers, to: string) => {
    for (const cookie of headers.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
    return c.req.header("x-form") ? c.json({ to }) : c.redirect(to, 303);
  };
  try {
    if (f.decision !== "approve") { const no = await api.denyConsent(c.req.raw, handle); return send(no.headers, no.redirectTo); }
    const ok = await api.approveConsent(c.req.raw, handle);
    if (!allowed(ok.request.redirectUri)) throw new UserError("Only Claude and ChatGPT can be linked.", 403);
    const connection = id(), app = appName(new URL(ok.request.redirectUri).hostname);
    const { redirectTo } = await api.completeAuthorization({ request: ok.request, userId: who.key, metadata: { connection }, scope: ok.request.scope, props: { admin: who.key, connection } satisfies AiProps, revokeExistingGrants: true });
    // Linking the same app again replaces the old link.
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE ai_connections SET revoked_at=? WHERE admin=? AND client_id=? AND revoked_at IS NULL").bind(now(), who.key, ok.request.clientId),
      c.env.DB.prepare("INSERT INTO ai_connections (id, admin, client_id, app, created_at) VALUES (?,?,?,?,?)").bind(connection, who.key, ok.request.clientId, app, now()),
    ]);
    await audit(c.env, who.key, `connected ${app}`, "ai_connection", connection);
    return send(ok.headers, redirectTo);
  } catch (e) {
    if ((e instanceof AuthorizationError || e instanceof CimdFetchError) && c.req.header("x-form")) throw new UserError("That page has expired. Go back to Claude or ChatGPT and connect again.");
    return failed(c, e);
  }
});

/** Ends access in our own records first, then removes the stored grant. */
export async function disconnect(env: Env, connection: string, admin: string, actor: string) {
  const row = await one(env, "UPDATE ai_connections SET revoked_at=? WHERE id=? AND admin=? AND revoked_at IS NULL RETURNING app", now(), connection, admin);
  if (!row) return;
  await audit(env, actor, `disconnected ${row.app}`, "ai_connection", connection);
  const api = oauth(env).auth.getOAuthApi(env);
  const { items } = await api.listUserGrants(admin);
  for (const g of items) if ((g.metadata as { connection?: string } | null)?.connection === connection) await api.revokeGrant(g.id, admin);
}
export const connections = (env: Env, admin: string) => all(env, "SELECT * FROM ai_connections WHERE admin=? AND revoked_at IS NULL ORDER BY created_at DESC", admin);
/** With no admin, everyone's. */
export const disconnectAll = (env: Env, admin?: string) => run(env, "UPDATE ai_connections SET revoked_at=?1 WHERE revoked_at IS NULL AND (?2 IS NULL OR admin=?2)", now(), admin ?? null);

export type Sending = "app" | "chat";
export const sendingOf = async (env: Env, admin: string): Promise<Sending> =>
  ((await one<{ value: string }>(env, "SELECT value FROM settings WHERE key=?", `ai-sending:${admin}`))?.value === '"chat"' ? "chat" : "app");
export const setSending = (env: Env, admin: string, v: Sending) =>
  run(env, "INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value=excluded.value", `ai-sending:${admin}`, JSON.stringify(v));
