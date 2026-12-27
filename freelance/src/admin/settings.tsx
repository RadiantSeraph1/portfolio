import type { Hono } from "hono";
import { type App, OWNER, adminName, admins, hasTeam, makeSetupLink } from "../auth";
import { type Env, UserError, mode } from "../env";
import { form, go } from "../http";
import { all, audit, one, run, saveSetting, settings } from "../lib/db";
import { DAY, date, dateTime, later, now, text, today, shortDate } from "../lib/format";
import { id, sha256, token } from "../lib/crypto";
import { CAPS, parsePlan } from "../domain/reminders";
import { PURPOSES, TEMPLATES, type Purpose, blanks, dropSuggestion, metaText, resetWording, saveWording, wordingOf } from "../domain/templates";
import { STORAGE, fileSize, storageUsed } from "../domain/files";
import { smsBalance } from "../providers/sms";
import { notify } from "../providers/push";
import { Act, Area, Empty, Head, Input, List, More, Row, Section } from "../ui/kit";
import { page } from "./shell";
import { connections as aiConnections, disconnect, sendingOf, setSending } from "../ai/connect";

export const SCOPES = { read: "See clients, invoices and balances", leads: "Add leads", notes: "Add call notes", draft: "Write reminder drafts", send: "Approve and send a previewed message" } as const;
export type Scope = keyof typeof SCOPES;

function connections(env: Env): [string, string, string[]][] {
  const need = (o: Record<string, unknown>) => Object.entries(o).filter(([, v]) => !v).map(([k]) => k);
  return [
    ["Email (Resend)", mode(env, "EMAIL"), need({ RESEND_API_KEY: env.RESEND_API_KEY, RESEND_WEBHOOK_SECRET: env.RESEND_WEBHOOK_SECRET, FORWARD_TO: env.FORWARD_TO })],
    ["Online payments (Paystack)", mode(env, "PAYSTACK"), need({ PAYSTACK_SECRET_KEY: env.PAYSTACK_SECRET_KEY })],
    ["SMS (mNotify)", mode(env, "SMS"), need({ MNOTIFY_API_KEY: env.MNOTIFY_API_KEY, SMS_SENDER: env.SMS_SENDER, SMS_OTP_SENDER: env.SMS_OTP_SENDER })],
    ["WhatsApp (Meta)", mode(env, "WHATSAPP"), need({ META_ACCESS_TOKEN: env.META_ACCESS_TOKEN, META_APP_SECRET: env.META_APP_SECRET, META_VERIFY_TOKEN: env.META_VERIFY_TOKEN, WHATSAPP_PHONE_ID: env.WHATSAPP_PHONE_ID })],
    ["Phone alerts", env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? "live" : "off", need({ VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY })],
  ];
}

export function settingsRoutes(app: Hono<App>) {
  app.get("/more", (c) => page(c, "more", "More", (
    <><Head title="More" />
      <div class="split">
        <Section title="Records"><List>
          <Row href="/messages" title="Messages" sub="Everything written, sent and stopped" />
          <Row href="/activity" title="Activity log" sub="Who did what, and when" />
        </List></Section>
        <Section title="How you work"><List>
          <Row href="/settings" title="Business details, reminders and limits" sub="What clients see, when reminders are written, what you can spend" />
          <Row href="/settings/wording" title="Standard messages" sub="The text of quote, invoice and reminder messages" />
          <Row href="/settings/terms" title="Agreement terms" sub="The standard wording in new agreements" />
        </List></Section>
        <Section title="Phone and services"><List>
          <Row href="/settings/phone" title="Phone alerts" sub="Get told when something needs you" />
          <Row href="/settings/ai" title="Claude and ChatGPT" sub="Run your work from an AI chat" />
          <Row href="/settings/shortcuts" title="Apple Shortcuts" sub="Keys and step-by-step recipes" />
          <Row href="/settings/connections" title="Connections" sub="Email, payments, SMS and WhatsApp" />
        </List></Section>
        <Section title="Sign-in"><List>
          <Row href="/settings/people" title="Who can sign in" sub="Change an email or password" />
        </List></Section>
        <Section title="Sign out"><div class="stack"><Act to="/logout" label="Sign out" /><Act to="/logout-all" label={c.var.me === OWNER && hasTeam(c.env) ? "Sign out everyone, on all devices" : "Sign out on all my devices"} /></div></Section>
      </div></>
  )));

  app.get("/settings", async (c) => {
    const s = await settings(c.env);
    return page(c, "more", "Settings", (
      <><Head title="Business details, reminders and limits" back={["/more", "More"]} />
        <form class="split" method="post" action="/settings">
          <Section title="On your invoices and documents">
            <div class="pair"><Input label="Name" name="name" value={s.business.name} required /><Input label="Reply-to email" name="email" type="email" value={s.business.email} required /><Input label="Phone" name="phone" value={s.business.phone} /><Input label="Address" name="address" value={s.business.address} /></div>
            <Area label="Mobile money details" name="momo" value={s.payTo.momo} rows={2} hint="Number, network and the name on the account. Clients see this when paying." />
            <Area label="Bank details" name="bank" value={s.payTo.bank} rows={2} />
          </Section>
          <Section title="Usual reminder schedule">
            <div class="pair"><Input label="Days before due" name="before" value={s.reminders.before.join(", ")} /><Input label="Days after due" name="after" value={s.reminders.after.join(", ")} /></div>
            <Input label="Most reminders per invoice" name="max" value={s.reminders.max} inputmode="numeric" hint={`Up to ${CAPS.max}, at least ${CAPS.minGap} days apart. A client can have their own schedule.`} />
          </Section>
          <Section title="Spending limits">
            <p class="sub">Sending stops when a limit is reached, and you are told.</p>
            <div class="pair"><Input label="Emails a day" name="emailPerDay" value={s.limits.emailPerDay} inputmode="numeric" /><Input label="SMS a month" name="smsPerMonth" value={s.limits.smsPerMonth} inputmode="numeric" /><Input label="Longest message, in SMS" name="smsPartsPerMessage" value={s.limits.smsPartsPerMessage} inputmode="numeric" /><Input label="WhatsApp messages a month" name="whatsappPerMonth" value={s.limits.whatsappPerMonth} inputmode="numeric" /><Input label="Sign-in codes a day by SMS or WhatsApp" name="authSmsPerDay" value={s.limits.authSmsPerDay} inputmode="numeric" /></div>
          </Section>
          <Section title="Lists for new projects">
            <Area label="Onboarding: what you ask clients for" name="onboarding" value={s.onboarding.join("\n")} rows={6} hint="One per line" />
            <Area label="Handover checklist" name="handover" value={s.handover.join("\n")} rows={6} hint="One per line" />
          </Section>
          <button class="primary">Save settings</button>
        </form></>
    ));
  });
  app.post("/settings", async (c) => {
    const f = await form(c);
    const count = (k: string, max: number) => { const n = Number(f[k]); if (!Number.isInteger(n) || n < 0 || n > max) throw new UserError(`Limits must be whole numbers up to ${max}.`); return n; };
    const lines = (k: string) => String(f[k] ?? "").split("\n").map((l) => l.trim().slice(0, 300)).filter(Boolean).slice(0, 40);
    const plan = parsePlan(f), limits = { emailPerDay: count("emailPerDay", 10000), smsPerMonth: count("smsPerMonth", 10000), smsPartsPerMessage: count("smsPartsPerMessage", 10), whatsappPerMonth: count("whatsappPerMonth", 10000), authSmsPerDay: count("authSmsPerDay", 500) };
    await saveSetting(c.env, "business", { name: text(f.name, "Name", 120), address: text(f.address, "Address", 200, false), phone: text(f.phone, "Phone", 60, false), email: text(f.email, "Email", 200), footer: "" });
    await saveSetting(c.env, "payTo", { momo: text(f.momo, "Mobile money", 400, false), bank: text(f.bank, "Bank", 400, false) });
    await saveSetting(c.env, "reminders", plan);
    await saveSetting(c.env, "limits", limits);
    await saveSetting(c.env, "onboarding", lines("onboarding"));
    await saveSetting(c.env, "handover", lines("handover"));
    await audit(c.env, c.var.me, "settings changed", "settings", "general");
    return go(c, "/settings", "Saved.");
  });

  app.get("/settings/terms", async (c) => {
    const s = await settings(c.env);
    return page(c, "more", "Agreement terms", (
      <><Head title="Agreement terms" back={["/more", "More"]} sub="Copied into each new agreement, where you can still adjust them for the project. Agreements already sent or signed don't change." />
        <form class="page-form" method="post" action="/settings/terms">
          <Area label="Standard terms" name="terms" value={s.terms} rows={20} required />
          <label class="check"><input type="checkbox" name="reviewed" value="yes" checked={s.termsReviewed} /><span>A qualified person has reviewed these terms for Ghana. The starter text is not legal advice, and agreements can't be sent until you tick this.</span></label>
          <button class="primary">Save terms</button>
        </form></>
    ));
  });
  app.post("/settings/terms", async (c) => {
    const f = await form(c);
    await saveSetting(c.env, "terms", text(f.terms, "Terms", 30000));
    await saveSetting(c.env, "termsReviewed", f.reviewed === "yes");
    await audit(c.env, c.var.me, f.reviewed === "yes" ? "terms saved, marked reviewed" : "terms saved, not reviewed", "settings", "terms");
    return go(c, "/settings/terms", "Terms saved.");
  });

  app.get("/settings/connections", async (c) => {
    const s = await settings(c.env);
    const [balance, used, stored, mails] = await Promise.all([
      smsBalance(c.env).then((b) => (b ? `${b.balance + b.bonus} SMS credits left` : null), () => "Couldn't read the balance"),
      all(c.env, "SELECT channel, COALESCE(SUM(units),0) AS n FROM messages WHERE sent_at >= ? AND by_hand=0 GROUP BY channel", today().slice(0, 7)),
      storageUsed(c.env),
      one<{ n: number }>(c.env, "SELECT COUNT(*) AS n FROM messages WHERE channel='email' AND by_hand=0 AND sent_at >= ?", today()),
    ]);
    const n = (ch: string) => used.find((u) => u.channel === ch)?.n ?? 0;
    return page(c, "more", "Connections", (
      <><Head title="Connections" back={["/more", "More"]} sub="Turned on in the server settings, one at a time. SETUP.md has the steps." />
        <List>{connections(c.env).map(([name, m, missing]) => <Row title={name} sub={m === "mock" ? "Practice mode: nothing really goes out" : missing.length ? `Still needs ${missing.join(", ")}` : "All keys are in place"} status={<span class={`status ${m === "live" && !missing.length ? "good" : m === "mock" ? "wait" : ""}`}>{m === "live" ? (missing.length ? "Incomplete" : "On") : m === "mock" ? "Practice" : "Off"}</span>} />)}</List>
        <Section title="What you have used"><List><Row title="Client emails today" value={`${mails!.n} of ${s.limits.emailPerDay}`} /><Row title="SMS this month" sub={balance ?? "Not connected"} value={`${n("sms")} of ${s.limits.smsPerMonth}`} /><Row title="WhatsApp this month" value={`${n("whatsapp")} of ${s.limits.whatsappPerMonth}`} /><Row title="File storage" sub={`Uploads stop at ${fileSize(STORAGE.uploads)}, inside the ${fileSize(STORAGE.included)} Cloudflare includes`} value={fileSize(stored)} /></List></Section>
        <Section title="WhatsApp templates"><p class="sub">Create each of these in WhatsApp Manager with exactly this name and text, category Utility, language English. Tick it here once Meta approves it. Also create an Authentication template named <code>sign_in_code</code> with a copy-code button.</p>
          <form method="post" action="/settings/whatsapp">{PURPOSES.map((p) => <><label class="check"><input type="checkbox" name="approved" value={p} checked={s.whatsappApproved.includes(p)} /><span><b>{p}</b><pre class="prose">{metaText(wordingOf(s.wording, p).short)}</pre></span></label></>)}<button>Save approvals</button></form>
        </Section></>
    ));
  });
  app.post("/settings/whatsapp", async (c) => {
    const picked = [(await form(c)).approved ?? []].flat() as string[];
    await saveSetting(c.env, "whatsappApproved", PURPOSES.filter((p) => picked.includes(p)));
    return go(c, "/settings/connections", "Saved.");
  });

  app.get("/settings/phone", async (c) => {
    const subs = await all(c.env, "SELECT * FROM push_subscriptions ORDER BY created_at DESC");
    return page(c, "more", "Phone alerts", (
      <><Head title="Phone alerts" back={["/more", "More"]} sub="A short alert when a message needs approval, a payment arrives or a client replies. Tapping it opens the exact record. Alerts never show names or amounts." />
        <Section title="Put it on your iPhone"><ol class="steps"><li>Open this page in Safari.</li><li>Tap Share, then Add to Home Screen.</li><li>Open Freelance from the Home Screen and sign in.</li><li>Come back to this page and turn alerts on.</li></ol></Section>
        <Section title="This device">{c.env.VAPID_PUBLIC_KEY ? <><button type="button" class="primary" data-push={c.env.VAPID_PUBLIC_KEY}>Turn on alerts</button><p class="hint" data-push-note></p></> : <Empty>Alert keys haven't been added to the server yet.</Empty>}</Section>
        {subs.length > 0 && <Section title={`${subs.length} device${subs.length > 1 ? "s" : ""} on`}><div class="stack"><Act to="/push/test" label="Send a test alert" /><Act to="/push/clear" label="Turn off on all devices" /></div></Section>}</>
    ));
  });
  app.post("/push/subscribe", async (c) => {
    const s = await c.req.json<{ endpoint: string; keys: { p256dh: string; auth: string } }>();
    if (!/^https:\/\//.test(s.endpoint) || !s.keys?.p256dh || !s.keys.auth) throw new UserError("Bad subscription.");
    await run(c.env, "INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?,?,?,?) ON CONFLICT (endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth", s.endpoint, s.keys.p256dh, s.keys.auth, now());
    return c.json({ ok: true });
  });
  app.post("/push/test", async (c) => { await notify(c.env, "Alerts are working", "/settings/phone"); return go(c, "/settings/phone", "Test sent."); });
  app.post("/push/clear", async (c) => { await run(c.env, "DELETE FROM push_subscriptions"); return go(c, "/settings/phone", "Alerts are off."); });

  // ------------------------------------------------------------ admins
  const peoplePage = async (c: Parameters<typeof page>[0], made?: { name: string; link: string }) => {
    const rows = await all(c.env, "SELECT key, email FROM admin_logins"), people = admins(c.env).filter((a) => c.var.me === OWNER || a.key === c.var.me);
    return page(c, "more", "Who can sign in", (
      <><Head title="Who can sign in" back={["/more", "More"]} sub="A set-up link lets that person choose their email and password. It works once, lasts 3 days, and cancels any earlier link." />
        {made && <div class="next"><p><strong>{made.name}'s link. It won't be shown again, so send it only to them.</strong><code>{made.link}</code></p><button type="button" class="primary" data-copy={made.link}>Copy link</button></div>}
        {people.map((a) => { const own = rows.find((r) => r.key === a.key); return (
          <Section title={a.name}><p class="sub">{own ? `Signs in with ${own.email}` : a.key === OWNER ? "Signs in with the original password" : "Hasn't set up a sign-in yet"}</p><form method="post" action={`/settings/people/${a.key}/link`} data-native><button>{own || a.key === OWNER ? "Change email or password" : "Make a set-up link"}</button></form></Section>); })}</>
    ));
  };
  app.get("/settings/people", (c) => peoplePage(c));
  app.post("/settings/people/:key/link", async (c) => {
    const key = c.req.param("key");
    // Samuel can reset anyone. Everyone else can only change their own.
    if (c.var.me !== OWNER && key !== c.var.me) throw new UserError("Only Samuel can do that.", 403);
    // Shown once, straight in the response, like Shortcut keys.
    return peoplePage(c, { name: adminName(c.env, key), link: await makeSetupLink(c.env, key, c.var.me) });
  });

  // ------------------------------------------------------------ standard messages
  const purposeOf = (v: string) => { if (!PURPOSES.includes(v as Purpose)) throw new UserError("Not found.", 404); return v as Purpose; };
  app.get("/settings/wording", async (c) => {
    const s = await settings(c.env);
    return page(c, "more", "Standard messages", <><Head title="Standard messages" back={["/more", "More"]} sub="What the app writes for you at each step. You still read and approve every one before it goes out." />
      <List>{PURPOSES.map((p) => <Row href={`/settings/wording/${p}`} title={TEMPLATES[p].label} sub={wordingOf(s.wording, p).subject} status={s.wordingIdeas[p] ? <span class="status wait">New wording to read</span> : s.wording[p] ? <span class="status">Your wording</span> : undefined} />)}</List></>);
  });
  app.get("/settings/wording/:which", async (c) => {
    const p = purposeOf(c.req.param("which")), s = await settings(c.env), w = wordingOf(s.wording, p), idea = s.wordingIdeas[p], to = `/settings/wording/${p}`;
    return page(c, "more", TEMPLATES[p].label, (
      <><Head title={`${TEMPLATES[p].label} message`} back={["/settings/wording", "Standard messages"]} sub={`The app fills in ${blanks(p).map((b) => `{${b}}`).join(", ")}.`} />
        {idea && <Section title="Suggested by AI"><article class="preview"><p class="subject">{idea.subject}</p><p class="prose">{idea.email}</p></article><p class="sub">Short version: {idea.short}</p>
          <div class="stack"><Act to={to} label="Use this wording" kind="primary" fields={{ ...idea }} /><Act to={`${to}/drop`} label="Discard" /></div></Section>}
        <Section title={idea ? "In use now" : "The message"}>
        <form class="page-form" method="post" action={to}>
          <Input label="Email subject" name="subject" value={w.subject} required />
          <Area label="Email" name="email" value={w.email} rows={12} required hint="Keep {link} on a line of its own. It becomes the button." />
          <Area label="Short version" name="short" value={w.short} rows={4} required hint="For SMS and WhatsApp. If you change it, Meta has to approve the WhatsApp template again." />
          <div class="stack"><button class={idea ? "" : "primary"}>Save wording</button></div>
        </form>
        </Section>
        {s.wording[p] && <div class="stack"><Act to={`${to}/reset`} label="Go back to the original wording" confirm="Replace your wording with the original?" /></div>}</>
    ));
  });
  app.post("/settings/wording/:which", async (c) => { const p = purposeOf(c.req.param("which")); await saveWording(c.env, p, await form(c), c.var.me); return go(c, `/settings/wording/${p}`, "Saved. New messages will use it."); });
  app.post("/settings/wording/:which/drop", async (c) => { const p = purposeOf(c.req.param("which")); await dropSuggestion(c.env, p); return go(c, `/settings/wording/${p}`, "Discarded."); });
  app.post("/settings/wording/:which/reset", async (c) => { const p = purposeOf(c.req.param("which")); await resetWording(c.env, p, c.var.me); return go(c, `/settings/wording/${p}`, "Original wording is back."); });

  // ------------------------------------------------------------ Claude and ChatGPT
  app.get("/settings/ai", async (c) => {
    const [links, sending] = await Promise.all([aiConnections(c.env, c.var.me), sendingOf(c.env, c.var.me)]), url = `${c.env.ADMIN_ORIGIN}/mcp`;
    return page(c, "more", "Claude and ChatGPT", (
      <><Head title="Claude and ChatGPT" back={["/more", "More"]} sub="Link your own account and ask it to add clients, write quotes, draft invoices or tell you who owes you. It uses your subscription, so there is no key to buy." />
        <div class="next"><p><strong>The address to paste</strong><code>{url}</code></p><button type="button" class="primary" data-copy={url}>Copy address</button></div>
        <div class="split">
          <Section title="In Claude"><ol class="steps"><li>Open claude.ai in a browser and sign in to your own account.</li><li>Go to Customize, then Connectors.</li><li>Tap +, then Add custom connector. Name it Freelance and paste the address.</li><li>Tap Connect, sign in here if asked, then tap Connect again.</li><li>Ask: “What needs me today?”</li></ol></Section>
          <Section title="In ChatGPT"><ol class="steps"><li>Open chatgpt.com/plugins in a browser and sign in to your own account.</li><li>Tap +, then Add custom MCP server.</li><li>Name it Freelance, paste the address and choose OAuth.</li><li>Connect, sign in here if asked, then tap Connect.</li></ol><p class="hint">Not every ChatGPT plan has this.</p></Section>
        </div>
        <Section title="Linked to your account">{links.length ? <List>{links.map((l) => <Row title={l.app} sub={`Linked ${dateTime(l.created_at)}. ${l.last_used_at ? `Last used ${dateTime(l.last_used_at)}` : "Not used yet"}.`} status={<Act to={`/settings/ai/${l.id}/disconnect`} label="Disconnect" confirm={`Disconnect ${l.app}? It loses access straight away.`} />} />)}</List> : <Empty>Nothing is linked yet.</Empty>}</Section>
        <Section title="How sending works for you">
          <form class="page-form" method="post" action="/settings/ai/sending">
            <label class="check"><input type="radio" name="sending" value="app" checked={sending === "app"} /><span><b>Approve in the app.</b> The AI prepares messages and invoices. You get an alert, read it here and send it yourself.</span></label>
            <label class="check"><input type="radio" name="sending" value="chat" checked={sending === "chat"} /><span><b>Send from chat.</b> The AI shows you the message and sends it when you say yes. It can also issue and cancel invoices, and change standard messages.</span></label>
            <p class="hint">With Send from chat, keep Claude or ChatGPT set to ask before each action. If you tell it to always allow, nothing else checks it. Start a new chat after changing this.</p>
            <div class="stack"><button>Save</button></div>
          </form>
        </Section>
        <Section title="What it can never do"><p class="sub">Confirm payments, give refunds, change your MoMo or bank details, sign for a client, change a client's saved email or phone, or change who can sign in. Everything it does is in the <a href="/activity">activity log</a>.</p></Section></>
    ));
  });
  app.post("/settings/ai/sending", async (c) => {
    const v = (await form(c)).sending === "chat" ? "chat" : "app";
    await setSending(c.env, c.var.me, v);
    await audit(c.env, c.var.me, v === "chat" ? "let AI send from chat" : "set AI to approve in the app", "settings", "ai");
    return go(c, "/settings/ai", "Saved. Start a new chat for it to take effect.");
  });
  app.post("/settings/ai/:id/disconnect", async (c) => { await disconnect(c.env, c.req.param("id"), c.var.me, c.var.me); return go(c, "/settings/ai", "Disconnected."); });

  // ------------------------------------------------------------ Shortcuts
  app.get("/settings/shortcuts", (c) => shortcutsPage(c));
  app.post("/settings/shortcuts", async (c) => {
    const f = await form(c), scopes = ([f.scopes ?? []].flat() as string[]).filter((s): s is Scope => s in SCOPES);
    if (!scopes.length) throw new UserError("Choose at least one thing the key can do.");
    const key = `fos_${token(32)}`, kid = id();
    await run(c.env, "INSERT INTO api_tokens (id, name, token_hash, scopes, created_at, expires_at) VALUES (?,?,?,?,?,?)", kid, text(f.name, "Name", 60), await sha256(key), JSON.stringify(scopes), now(), later(180 * DAY));
    await audit(c.env, c.var.me, "shortcut key created", "api_token", kid, scopes.join(", "));
    // Shown once, straight in the response, so the key is never stored or put in a URL.
    return shortcutsPage(c, key);
  });
  app.post("/settings/shortcuts/:id/revoke", async (c) => {
    await run(c.env, "UPDATE api_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL", now(), c.req.param("id"));
    await audit(c.env, c.var.me, "shortcut key revoked", "api_token", c.req.param("id"));
    return go(c, "/settings/shortcuts", "Key revoked. It stopped working immediately.");
  });

  app.get("/activity", async (c) => {
    const rows = await all(c.env, `SELECT a.*, c.name AS who FROM audit_log a LEFT JOIN clients c ON a.actor = 'client:' || c.id ORDER BY a.id DESC LIMIT 200`);
    return page(c, "more", "Activity log", <><Head title="Activity log" back={["/more", "More"]} sub="The latest 200 events. Entries can't be changed or removed." /><List>{rows.map((r) => <Row lead={<>{shortDate(r.at)} <span>{r.at.slice(11, 16)}</span></>} title={r.action[0].toUpperCase() + r.action.slice(1)} sub={[r.who ?? (r.actor === c.var.me ? "You" : adminName(c.env, r.actor)), r.detail].filter(Boolean).join(", ")} />)}</List></>);
  });
}

async function shortcutsPage(c: Parameters<typeof page>[0], key?: string) {
  const tokens = await all(c.env, "SELECT * FROM api_tokens ORDER BY revoked_at IS NOT NULL, created_at DESC LIMIT 20");
  const base = `${c.env.ADMIN_ORIGIN}/api`;
  const Url = ({ m = "GET", p }: { m?: string; p: string }) => <code>{m} {base}{p}</code>;
  return page(c, "more", "Apple Shortcuts", (
    <><Head title="Apple Shortcuts" back={["/more", "More"]} sub="Run common jobs from your Home Screen, the Action button or Siri." />
      {key && <div class="next"><p><strong>Copy this key now. It won't be shown again.</strong><code>{key}</code></p><button type="button" class="primary" data-copy={key}>Copy key</button></div>}
      <Section title="Keys">
        {tokens.length > 0 && <List>{tokens.map((t) => <Row title={t.name} sub={`${JSON.parse(t.scopes).map((s: Scope) => SCOPES[s]).join("; ")}. ${t.last_used_at ? `Last used ${dateTime(t.last_used_at)}` : "Not used yet"}. Expires ${date(t.expires_at)}.`} status={t.revoked_at ? <span class="status">Revoked</span> : t.expires_at < now() ? <span class="status">Expired</span> : <Act to={`/settings/shortcuts/${t.id}/revoke`} label="Revoke" confirm="Revoke this key? Any shortcut using it stops working." />} />)}</List>}
        <More label="Create a key" open={!tokens.length && !key}>
          <form method="post" action="/settings/shortcuts" data-native>
            <Input label="Name" name="name" required placeholder="My iPhone" />
            {Object.entries(SCOPES).map(([k, l]) => <label class="check"><input type="checkbox" name="scopes" value={k} checked={k !== "send"} /><span>{l}</span></label>)}
            <p class="hint">Keys last 180 days and only work here. They never contain your Paystack, email or SMS keys.</p>
            <div class="stack"><button class="primary">Create key</button></div>
          </form>
        </More>
      </Section>
      <Section title="In every shortcut"><p class="sub">Use the action <b>Get Contents of URL</b>. Under Headers add <code>Authorization</code> with the value <code>Bearer</code>, a space, then your key. For POST, set Request Body to JSON.</p></Section>
      <Section title="Send a payment reminder">
        <ol class="steps">
          <li>Get Contents of URL: <Url p="/invoices" /></li>
          <li>Get Dictionary Value: <code>choices</code></li>
          <li>Choose from List. Each line reads like “Ama Mensah, INV-2026-0004, GHS 2,000.00 overdue”.</li>
          <li>Get the value for Chosen Item in <code>choices</code>. This is the invoice's id.</li>
          <li>Get Contents of URL: <Url m="POST" p="/reminders" /> with JSON <code>invoice</code> = that id. Add <code>channel</code> = email, sms or whatsapp if you want to choose.</li>
          <li>Show Alert with <code>preview</code> from the result and Cancel button on. This is your approval.</li>
          <li>Get Contents of URL: <Url m="POST" p="/send" /> with JSON <code>message</code> and <code>approval</code>, both from step 5.</li>
          <li>Show Notification with <code>text</code> from the result.</li>
        </ol>
        <p class="hint">The approval value matches that exact wording and recipient. If anything changed in between, sending is refused.</p>
      </Section>
      <Section title="Check what I'm owed"><ol class="steps"><li>Get Contents of URL: <Url p="/balance" /></li><li>Show Result, or Speak Text, with <code>text</code>.</li></ol></Section>
      <Section title="Add a lead"><ol class="steps"><li>Ask for Input: name, phone or email, and what they need.</li><li>Get Contents of URL: <Url m="POST" p="/leads" /> with JSON <code>name</code>, <code>phone</code>, <code>email</code>, <code>need</code>. Only name is required.</li><li>Show Notification with <code>text</code>.</li></ol></Section>
      <Section title="Save a call note"><ol class="steps"><li>Get Contents of URL: <Url p="/clients" />, then Choose from List on <code>choices</code>, as above.</li><li>Dictate Text.</li><li>Get Contents of URL: <Url m="POST" p="/notes" /> with JSON <code>client</code> = the id and <code>note</code> = the dictated text.</li></ol></Section></>
  ));
}
