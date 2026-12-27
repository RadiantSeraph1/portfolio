import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Env } from "./env";
import { UserError, mode } from "./env";
import { type Row, all, audit, one, rateLimit, run, settings } from "./lib/db";
import { DAY, HOUR, MIN, dateTime, later, now, parseEmail, parsePhone } from "./lib/format";
import { heavy } from "./heavy";
import { digits, hex, hmac, id, safeEqual, sha256, token, totpStep } from "./lib/crypto";
import { sendEmail } from "./providers/email";
import { sendSms, sendSmsCode, smsReaches } from "./providers/sms";
import { sendWhatsAppCode } from "./providers/whatsapp";
import { emailHtml } from "./domain/email";

export type App = { Bindings: Env; Variables: { me: string; client: Row; session: Row; scopes: string[]; tokenName: string } };
type C = Context<App>;

const secure = (c: C) => new URL(c.req.url).protocol === "https:";
// __Host- pins the cookie to this exact hostname, so the portal and admin can never read each other's.
const cookieName = (c: C, name: string) => (secure(c) ? `__Host-${name}` : name);
const cookieOptions = (c: C, maxAge: number) => ({ httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/", maxAge }) as const;
export const ip = (c: C) => c.req.header("cf-connecting-ip") ?? "local";

const LIFETIME = { admin: 30 * DAY, client: 14 * DAY };
async function startSession(c: C, kind: "admin" | "client", clientId?: string, contact?: string) {
  const t = token();
  await run(c.env, "INSERT INTO sessions (token_hash, kind, client_id, contact, user_agent, created_at, last_seen_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
    await sha256(t), kind, clientId ?? null, contact ?? null, (c.req.header("user-agent") ?? "").slice(0, 300), now(), now(), later(LIFETIME[kind]));
  setCookie(c, cookieName(c, "session"), t, cookieOptions(c, LIFETIME[kind] / 1000));
}
export async function currentSession(c: C, kind: "admin" | "client"): Promise<Row | null> {
  const t = getCookie(c, cookieName(c, "session"));
  if (!t) return null;
  const s = await one(c.env, "SELECT * FROM sessions WHERE token_hash=? AND kind=? AND expires_at > ?", await sha256(t), kind, now());
  if (!s) return null;
  if (s.last_seen_at < later(-HOUR)) await run(c.env, "UPDATE sessions SET last_seen_at=? WHERE token_hash=?", now(), s.token_hash);
  return s;
}
export async function endSession(c: C) {
  const t = getCookie(c, cookieName(c, "session"));
  if (t) await run(c.env, "DELETE FROM sessions WHERE token_hash=?", await sha256(t));
  deleteCookie(c, cookieName(c, "session"), { path: "/", secure: secure(c) });
}

/** Where to go once signed in. Only the page that links an AI app asks for this. */
export const rememberNext = (c: C, to: string) => setCookie(c, cookieName(c, "next"), to, cookieOptions(c, (15 * MIN) / 1000));
export function takeNext(c: C) {
  const to = getCookie(c, cookieName(c, "next"));
  if (to) deleteCookie(c, cookieName(c, "next"), { path: "/", secure: secure(c) });
  return to?.startsWith("/authorize?") ? to : "/";
}

/** Only paths on this site; anything else could send someone to a look-alike page after signing in. */
export const safeNext = (v: unknown) => (typeof v === "string" && /^\/(?![/\\])[\w\-/#?=&.]*$/.test(v) ? v : "/");

// ---------------------------------------------------------------- Samuel

interface Admin { key: string; name: string; phones: string[] }
interface Login extends Admin { emails: string[]; codeTo?: string; hash?: string; totp?: string }
const phoneOrNull = (v: unknown) => { try { return parsePhone(v); } catch { return null; } };
const ownerPhones = (env: Env) => (env.OWNER_PHONES ?? "").split(",").flatMap((n) => phoneOrNull(n) ?? []);
/** Samuel first, then anyone he has given admin access. A broken TEAM value must never lock Samuel out. */
export function admins(env: Env): Admin[] {
  let team: Admin[] = [];
  try {
    team = (JSON.parse(env.TEAM || "[]") as { key: string; name: string; phone: string }[])
      .filter((t) => t.key && t.key !== OWNER).map((t) => ({ key: t.key, name: t.name, phones: [phoneOrNull(t.phone) ?? []].flat() }));
  } catch { console.error(JSON.stringify({ msg: "TEAM is not valid JSON" })); }
  return [{ key: OWNER, name: "Samuel", phones: ownerPhones(env) }, ...team];
}
/** The same people with what they sign in with: what they chose themselves, or for Samuel the server's own until he does. */
async function logins(env: Env): Promise<Login[]> {
  const rows = await all(env, "SELECT * FROM admin_logins");
  return admins(env).map((a) => {
    const own = rows.find((r) => r.key === a.key), owner = a.key === OWNER;
    return {
      ...a, totp: owner ? env.ADMIN_TOTP_SECRET : undefined, hash: own?.password_hash ?? (owner ? env.ADMIN_PASSWORD_HASH : undefined),
      codeTo: own?.email ?? (owner ? env.FORWARD_TO || env.ADMIN_EMAIL : undefined),
      emails: [own?.email, ...(owner ? [env.ADMIN_EMAIL, env.FORWARD_TO] : [])].flatMap((e) => (e ? [e.toLowerCase()] : [])),
    };
  });
}
export const OWNER = "samuel";
export const adminName = (env: Env, key: string): string => (key.startsWith("ai:") ? `${adminName(env, key.slice(3))}'s AI` : admins(env).find((a) => a.key === key)?.name ?? key);
export const hasTeam = (env: Env) => admins(env).length > 1;
/** Who is signed in to the admin side. Someone who has been taken out no longer counts. */
export async function currentAdmin(c: C) {
  const s = await currentSession(c, "admin"), key = s?.contact ?? OWNER;
  return s && admins(c.env).some((a) => a.key === key) ? { session: s, key: key as string } : null;
}

/** Email or phone, then password. The second step is a code sent to the address linked to that login. */
export async function adminLogin(c: C, form: Row) {
  await rateLimit(c.env, `admin-ip:${ip(c)}`, 10, 15 * MIN);
  const people = await logins(c.env), typed = String(form.email ?? "").trim().toLowerCase(), phone = typed.includes("@") ? null : phoneOrNull(typed);
  const found = people.find((p) => p.emails.includes(typed) || (phone && p.phones.includes(phone)));
  // An unknown name still costs a full password check, so timing gives nothing away.
  const ok = await heavy(c.env).checkPassword(String(form.password ?? "").slice(0, 200), found?.hash ?? c.env.ADMIN_PASSWORD_HASH);
  if (!found?.hash || !found.codeTo || !ok) {
    await audit(c.env, "unknown", "admin sign-in failed", "session", "admin", ip(c));
    throw new UserError("That didn't match. Check the email or phone number and the password.", 401);
  }
  await emailAdminCode(c, `admin-email:${found.key}`, found.key, found.codeTo);
}
async function emailAdminCode(c: C, contact: string, key: string, to: string) {
  await rateLimit(c.env, `admin-email:${key}`, 6, 15 * MIN);
  const code = await newAdminCode(c, contact);
  c.executionCtx.waitUntil(deliverCode(c.env, "email", to, code, { owner: true }));
}
/** Every admin code's contact starts with "admin", which keeps them apart from client codes: neither kind opens the other side. */
async function newAdminCode(c: C, contact: string) {
  const lid = id(), code = digits();
  await run(c.env, "INSERT INTO login_codes (id, client_id, contact, code_hash, expires_at) VALUES (?,NULL,?,?,?)", lid, contact, await codeHash(c.env, lid, code), later(10 * MIN));
  setCookie(c, cookieName(c, "login"), lid, cookieOptions(c, 600));
  return code;
}

/** Makes a private link for choosing an email and password. A new link cancels the last one. */
export async function makeSetupLink(env: Env, key: string, by: string) {
  if (!admins(env).some((a) => a.key === key)) throw new UserError("That person doesn't have admin access.", 404);
  const t = token(32);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_links WHERE key=?").bind(key),
    env.DB.prepare("INSERT INTO admin_links (token_hash, key, expires_at) VALUES (?,?,?)").bind(await sha256(t), key, later(3 * DAY)),
  ]);
  await audit(env, by, "set-up link made", "admin", key);
  return `${env.ADMIN_ORIGIN}/setup/${t}`;
}
export async function setupLink(env: Env, t: string) {
  const l = await one(env, "SELECT * FROM admin_links WHERE token_hash=? AND used_at IS NULL AND expires_at > ?", await sha256(t), now());
  const who = l && admins(env).find((a) => a.key === l.key);
  return l && who ? { ...l, who } as Row & { who: Admin } : null;
}
const mustLink = async (env: Env, t: string) => {
  const l = await setupLink(env, t);
  if (!l) throw new UserError("This link has expired or was already used. Ask Samuel for a new one.", 401);
  return l;
};
export async function setupPhone(c: C, t: string, form: Row) {
  await rateLimit(c.env, `setup-ip:${ip(c)}`, 10, HOUR);
  const l = await mustLink(c.env, t);
  if (!l.who.phones.includes(parsePhone(form.phone) ?? "")) throw new UserError("That isn't the number this link was made for.", 401);
  await run(c.env, "UPDATE admin_links SET phone_ok=1 WHERE token_hash=?", l.token_hash);
}
export async function setupLogin(c: C, t: string, form: Row) {
  await rateLimit(c.env, `setup-ip:${ip(c)}`, 10, HOUR);
  const l = await mustLink(c.env, t), email = parseEmail(form.email), password = String(form.password ?? "");
  if (!l.phone_ok) throw new UserError("Enter your phone number first.");
  if (!email) throw new UserError("Enter your email address.");
  if (password.length < 10 || password.length > 200) throw new UserError("Choose a password of at least 10 characters.");
  if ((await logins(c.env)).some((p) => p.key !== l.key && p.emails.includes(email))) throw new UserError("That email can't be used here. Try another one.");
  await run(c.env, "UPDATE admin_links SET email=?, password_hash=? WHERE token_hash=?", email, await heavy(c.env).makePassword(password), l.token_hash);
  await emailAdminCode(c, `admin-setup:${l.token_hash}`, l.key, email);
}
async function startAdmin(c: C, who: Admin, how: string) {
  await startSession(c, "admin", undefined, who.key);
  await audit(c.env, who.key, "signed in", "session", "admin", `${ip(c)}, ${how}`);
  c.executionCtx.waitUntil(textOwner(c.env, who.name, c.req.header("user-agent") ?? ""));
}
/** mNotify only takes codes from a sender ID it has approved for codes, so nothing offers them until there is one. */
const smsCodes = (env: Env) => mode(env, "SMS") === "mock" || (mode(env, "SMS") === "live" && !!env.SMS_OTP_SENDER);
/** Admins sign in with a code to their own number. Email and password is the other way in. */
export const adminBySms = (env: Env) => smsCodes(env) && admins(env).some((a) => a.phones.length > 0);
/** Looks the same for any number, so it can't be used to find out whose they are. */
export async function requestAdminCode(c: C, form: Row) {
  const env = c.env, phone = parsePhone(form.phone);
  if (!phone) throw new UserError("Enter your phone number.");
  await rateLimit(env, `admin-code-ip:${ip(c)}`, 10, HOUR);
  await rateLimit(env, `admin-code:${phone}`, 4, 15 * MIN);
  const code = await newAdminCode(c, `admin:${phone}`);
  if (adminBySms(env) && admins(env).some((a) => a.phones.includes(phone))) c.executionCtx.waitUntil(deliverCode(env, "sms", phone, code, { owner: true }));
}
export async function verifyAdminCode(c: C, code: string) {
  const env = c.env;
  // Samuel's authenticator app still works in place of the emailed code, so an email outage can't lock him out.
  const l = await checkCode(c, code, async (l) => {
    const step = l.contact === `admin-email:${OWNER}` ? await totpStep(env.ADMIN_TOTP_SECRET, code.replace(/\D/g, "")) : null;
    return step !== null && !!(await one(env, "INSERT INTO settings (key, value) VALUES ('totp-step', ?1) ON CONFLICT (key) DO UPDATE SET value=?1 WHERE CAST(value AS INTEGER) < ?1 RETURNING key", step));
  });
  const used = await one(env, "UPDATE login_codes SET used_at=? WHERE id=? AND used_at IS NULL RETURNING id", now(), l.id);
  const [kind, value] = [l.contact.slice(0, l.contact.indexOf(":")), l.contact.slice(l.contact.indexOf(":") + 1)];
  // Whoever it is must still be an admin at the moment of signing in.
  let who: Admin | undefined;
  if (used && kind === "admin" && adminBySms(env)) who = admins(env).find((a) => a.phones.includes(value));
  if (used && kind === "admin-email") who = admins(env).find((a) => a.key === value);
  if (used && kind === "admin-setup") {
    const link = await one(env, "UPDATE admin_links SET used_at=?1 WHERE token_hash=?2 AND used_at IS NULL AND expires_at > ?1 AND email IS NOT NULL RETURNING *", now(), value);
    who = link ? admins(env).find((a) => a.key === link.key) : undefined;
    if (link && who) {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO admin_logins (key, email, password_hash, set_at) VALUES (?1,?2,?3,?4) ON CONFLICT (key) DO UPDATE SET email=?2, password_hash=?3, set_at=?4").bind(who.key, link.email, link.password_hash, now()),
        // A new password ends every session and AI connection opened with the old one.
        env.DB.prepare("DELETE FROM sessions WHERE kind='admin' AND COALESCE(contact, ?)=?").bind(OWNER, who.key),
        env.DB.prepare("UPDATE ai_connections SET revoked_at=? WHERE admin=? AND revoked_at IS NULL").bind(now(), who.key),
      ]);
      await audit(env, who.key, "chose an email and password", "admin", who.key, link.email);
    }
  }
  if (!who) {
    await audit(env, "unknown", "admin sign-in failed", "session", "admin", ip(c));
    throw new UserError(EXPIRED, 401);
  }
  deleteCookie(c, cookieName(c, "login"), { path: "/", secure: secure(c) });
  await startAdmin(c, who, kind === "admin" ? "SMS code" : "password and code");
}
/** Tells Samuel about every admin sign-in. It runs after the response, so a failed text never blocks signing in. */
async function textOwner(env: Env, name: string, agent: string) {
  if (mode(env, "SMS") === "off") return;
  const device = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(agent)?.[0].replace("Macintosh", "Mac") ?? "unknown device";
  const text = `Freelancer OS: ${name} signed in, ${dateTime(now())}, ${device}. Not expected? Open More and sign out on all devices.`;
  await Promise.all(ownerPhones(env).map(async (n) => {
    let units = 0, error: string | null = null;
    try { units = (await sendSms(env, n, text, env.SMS_ALERT_SENDER)).units; }
    catch (e) {
      error = e instanceof Error ? e.message : String(e);
      console.error(JSON.stringify({ msg: "sign-in alert not sent", error }));
    }
    await run(env, "INSERT INTO auth_sends (id, channel, units, ok, error, created_at) VALUES (?,?,?,?,?,?)", id(), "sms-alert", units, error ? 0 : 1, error, now());
  }));
}

// ---------------------------------------------------------------- clients: one-time codes

const codeHash = async (env: Env, lid: string, code: string) => hex(await hmac("SHA-256", env.CODE_PEPPER, `${lid}:${code}`));

/**
 * Sends a sign-in code the client asked for. This is deliberately separate from business messages:
 * it needs no approval, carries nothing but the code, and has its own limits.
 * The page looks the same whether or not the address is known, so it can't be used to find out who the clients are.
 */
export async function requestCode(c: C, form: Row) {
  const env = c.env;
  const channel = form.channel === "sms" || form.channel === "whatsapp" ? form.channel : "email";
  const contact = channel === "email" ? parseEmail(form.contact) : parsePhone(form.contact);
  if (!contact) throw new UserError(channel === "email" ? "Enter your email address." : "Enter your phone number.");
  await rateLimit(env, `code-ip:${ip(c)}`, 15, HOUR);
  await rateLimit(env, `code:${contact}`, 4, 15 * MIN);
  const client = await one(env, channel === "email" ? "SELECT * FROM clients WHERE lower(email)=? AND status != 'archived'" : "SELECT * FROM clients WHERE phone=? AND status != 'archived'", contact);
  const lid = id(), code = digits();
  await run(env, "INSERT INTO login_codes (id, client_id, contact, code_hash, expires_at) VALUES (?,?,?,?,?)",
    lid, client?.id ?? null, contact, await codeHash(env, lid, code), later(10 * MIN));
  setCookie(c, cookieName(c, "login"), lid, cookieOptions(c, 600));
  if (client) c.executionCtx.waitUntil(deliverCode(env, channel, contact, code, { name: client.name.split(" ")[0] }));
  return { contact, channel };
}
async function deliverCode(env: Env, channel: "email" | "sms" | "whatsapp", to: string, code: string, { owner = false, name = "" }) {
  // Counted apart, so clients asking for codes can never use up Samuel's own.
  const kind = owner ? `${channel}-admin` : channel;
  let units = 0, error: string | null = null;
  try {
    if (channel !== "email") {
      const { limits } = await settings(env);
      const n = (await one<{ n: number }>(env, `SELECT COUNT(*) AS n FROM auth_sends WHERE channel IN (${owner ? "'sms-admin'" : "'sms','whatsapp'"}) AND ok=1 AND created_at > ?`, later(-DAY)))!.n;
      if (n >= limits.authSmsPerDay) throw new Error("Daily limit for sign-in codes reached.");
    }
    if (mode(env, channel === "email" ? "EMAIL" : channel === "sms" ? "SMS" : "WHATSAPP") === "off") throw new Error("Channel is off.");
    // Says who it's from, what it's for and why it came, and has no long link: a bare code and a random link look like a scam to a spam filter.
    const text = owner ? `Your admin sign-in code is ${code}\n\nEnter it on the Freelancer OS page you're signing in to. It works once and stops working after 10 minutes.\n\nIf you didn't try to sign in, someone may know your password: sign in and change it.`
      : `Hello ${name},\n\nYour sign-in code is ${code}\n\nEnter it on the page where you asked for it, to see your project, documents and invoices with Samuel Maclar. It works once and stops working after 10 minutes.\n\nIf you didn't ask for this, you can ignore it.`;
    const subject = owner ? `${code} is your Freelancer OS sign-in code` : `${code} is your code to sign in to your project with Samuel Maclar`;
    const sent = channel === "email" ? await sendEmail(env, { id: id(), to, subject, text, html: emailHtml({ subject, body: text, code }) })
      : channel === "sms" ? await sendSmsCode(env, to, code) : await sendWhatsAppCode(env, to, code);
    units = sent.units;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ msg: "sign-in code not sent", channel: kind, error }));
  }
  await run(env, "INSERT INTO auth_sends (id, channel, units, ok, error, created_at) VALUES (?,?,?,?,?,?)", id(), kind, units, error ? 0 : 1, error, now());
}
export const codeChannels = (env: Env) => ({ email: mode(env, "EMAIL") !== "off", sms: smsCodes(env), whatsapp: mode(env, "WHATSAPP") !== "off" });
export const canText = smsReaches;

const EXPIRED = "That code is wrong or has expired. Ask for a new one.";
async function checkCode(c: C, code: string, orElse?: (l: Row) => Promise<boolean>): Promise<Row> {
  const lid = getCookie(c, cookieName(c, "login"));
  if (!lid) throw new UserError(EXPIRED, 401);
  await rateLimit(c.env, `verify-ip:${ip(c)}`, 30, HOUR);
  // Counting the attempt first means parallel guesses can't get more than five tries.
  const l = await one(c.env, "UPDATE login_codes SET attempts = attempts + 1 WHERE id=? AND used_at IS NULL AND attempts < 5 AND expires_at > ? RETURNING *", lid, now());
  if (!l || !((await safeEqual(await codeHash(c.env, lid, code.replace(/\D/g, "")), l.code_hash)) || (await orElse?.(l)))) throw new UserError(EXPIRED, 401);
  return l;
}
export async function verifyCode(c: C, code: string) { await finishLogin(c, await checkCode(c, code)); }
async function finishLogin(c: C, l: Row) {
  const used = await one(c.env, "UPDATE login_codes SET used_at=? WHERE id=? AND used_at IS NULL RETURNING id", now(), l.id);
  // The address must still belong to the same client at the moment of signing in.
  const client = l.client_id && (await one(c.env, "SELECT id FROM clients WHERE id=? AND status != 'archived' AND (lower(email)=? OR phone=?)", l.client_id, l.contact, l.contact));
  if (!used || !client) throw new UserError(EXPIRED, 401);
  deleteCookie(c, cookieName(c, "login"), { path: "/", secure: secure(c) });
  await startSession(c, "client", client.id, l.contact);
  await audit(c.env, `client:${client.id}`, "signed in", "session", client.id, l.contact);
}
