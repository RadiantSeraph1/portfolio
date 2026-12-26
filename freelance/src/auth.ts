import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Env } from "./env";
import { UserError, mode } from "./env";
import { type Row, audit, one, rateLimit, run, settings } from "./lib/db";
import { DAY, HOUR, MIN, dateTime, later, now, parseEmail, parsePhone } from "./lib/format";
import { heavy } from "./heavy";
import { digits, hex, hmac, id, safeEqual, sha256, token, totpStep } from "./lib/crypto";
import { sendEmail } from "./providers/email";
import { sendSms, sendSmsCode, smsReaches } from "./providers/sms";
import { sendWhatsAppCode } from "./providers/whatsapp";
import { emailHtml } from "./domain/messages";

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

/** Only paths on this site; anything else could send someone to a look-alike page after signing in. */
export const safeNext = (v: unknown) => (typeof v === "string" && /^\/(?![/\\])[\w\-/#?=&.]*$/.test(v) ? v : "/");

// ---------------------------------------------------------------- Samuel

interface Admin { key: string; name: string; phones: string[]; hash: string; totp: string }
const phoneOrNull = (v: unknown) => { try { return parsePhone(v); } catch { return null; } };
const ownerPhones = (env: Env) => (env.OWNER_PHONES ?? "").split(",").flatMap((n) => phoneOrNull(n) ?? []);
/** Samuel first, then anyone he has given admin access. A broken TEAM value must never lock Samuel out. */
function admins(env: Env): Admin[] {
  let team: Admin[] = [];
  try {
    team = (JSON.parse(env.TEAM || "[]") as (Omit<Admin, "phones"> & { phone: string })[])
      .filter((t) => t.key && t.key !== OWNER && t.hash && t.totp).map((t) => ({ ...t, phones: [phoneOrNull(t.phone) ?? []].flat() }));
  } catch { console.error(JSON.stringify({ msg: "TEAM is not valid JSON" })); }
  return [{ key: OWNER, name: "Samuel", phones: ownerPhones(env), hash: env.ADMIN_PASSWORD_HASH, totp: env.ADMIN_TOTP_SECRET }, ...team];
}
export const OWNER = "samuel";
export const adminName = (env: Env, key: string) => admins(env).find((a) => a.key === key)?.name ?? key;
export const hasTeam = (env: Env) => admins(env).length > 1;
/** Who is signed in to the admin side. Someone who has been taken out no longer counts. */
export async function currentAdmin(c: C) {
  const s = await currentSession(c, "admin"), key = s?.contact ?? OWNER;
  return s && admins(c.env).some((a) => a.key === key) ? { session: s, key: key as string } : null;
}

export async function adminLogin(c: C, form: Row) {
  await rateLimit(c.env, `admin-ip:${ip(c)}`, 10, 15 * MIN);
  const all = admins(c.env), typed = String(form.email ?? "").trim().toLowerCase(), phone = typed.includes("@") ? null : phoneOrNull(typed);
  const found = (await safeEqual(typed, c.env.ADMIN_EMAIL.toLowerCase())) ? all[0] : phone ? all.find((a) => a.phones.includes(phone)) : undefined;
  // An unknown name still costs a full password check, so timing gives nothing away.
  const who = found ?? all[0]!;
  const [passwordOk, step] = await Promise.all([
    heavy(c.env).checkPassword(String(form.password ?? "").slice(0, 200), who.hash),
    totpStep(who.totp, String(form.code ?? "").replace(/\s/g, "")),
  ]);
  if (!found || !passwordOk || step === null) {
    await audit(c.env, "unknown", "admin sign-in failed", "session", "admin", ip(c));
    throw new UserError("That didn't match. Check the email or phone number, password and current code.", 401);
  }
  // Each authenticator code works once.
  const fresh = await one(c.env, "INSERT INTO settings (key, value) VALUES (?2, ?1) ON CONFLICT (key) DO UPDATE SET value=?1 WHERE CAST(value AS INTEGER) < ?1 RETURNING key", step, who.key === OWNER ? "totp-step" : `totp-step:${who.key}`);
  if (!fresh) throw new UserError("That code was already used. Wait for the next one.", 401);
  await startAdmin(c, who, "password");
}
async function startAdmin(c: C, who: Admin, how: string) {
  await startSession(c, "admin", undefined, who.key);
  await audit(c.env, who.key, "signed in", "session", "admin", `${ip(c)}, ${how}`);
  c.executionCtx.waitUntil(textOwner(c.env, who.name, c.req.header("user-agent") ?? ""));
}
/** mNotify only takes codes from a sender ID it has approved for codes, so nothing offers them until there is one. */
const smsCodes = (env: Env) => mode(env, "SMS") === "mock" || (mode(env, "SMS") === "live" && !!env.SMS_OTP_SENDER);
/** Admins sign in with a code to their own number. The password and authenticator stay as a way in when SMS is down. */
export const adminBySms = (env: Env) => smsCodes(env) && admins(env).some((a) => a.phones.length > 0);
/** Looks the same for any number, so it can't be used to find out whose they are. */
export async function requestAdminCode(c: C, form: Row) {
  const env = c.env, phone = parsePhone(form.phone);
  if (!phone) throw new UserError("Enter your phone number.");
  await rateLimit(env, `admin-code-ip:${ip(c)}`, 10, HOUR);
  await rateLimit(env, `admin-code:${phone}`, 4, 15 * MIN);
  const lid = id(), code = digits();
  // The prefix keeps these apart from client codes, so neither kind opens the other side.
  await run(env, "INSERT INTO login_codes (id, client_id, contact, code_hash, expires_at) VALUES (?,NULL,?,?,?)", lid, `admin:${phone}`, await codeHash(env, lid, code), later(10 * MIN));
  setCookie(c, cookieName(c, "login"), lid, cookieOptions(c, 600));
  if (adminBySms(env) && admins(env).some((a) => a.phones.includes(phone))) c.executionCtx.waitUntil(deliverCode(env, "sms", phone, code, null, true));
}
export async function verifyAdminCode(c: C, code: string) {
  const l = await checkCode(c, code);
  const used = await one(c.env, "UPDATE login_codes SET used_at=? WHERE id=? AND used_at IS NULL RETURNING id", now(), l.id);
  // The number must still belong to an admin at the moment of signing in.
  const who = admins(c.env).find((a) => a.phones.some((p) => l.contact === `admin:${p}`));
  if (!used || !who || !adminBySms(c.env)) {
    await audit(c.env, "unknown", "admin sign-in failed", "session", "admin", ip(c));
    throw new UserError(EXPIRED, 401);
  }
  deleteCookie(c, cookieName(c, "login"), { path: "/", secure: secure(c) });
  await startAdmin(c, who, "SMS code");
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

// ---------------------------------------------------------------- clients: one-time codes and links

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
  const lid = id(), code = digits(), link = channel === "email" ? token() : null;
  await run(env, "INSERT INTO login_codes (id, client_id, contact, code_hash, link_hash, expires_at) VALUES (?,?,?,?,?,?)",
    lid, client?.id ?? null, contact, await codeHash(env, lid, code), link && (await sha256(link)), later(10 * MIN));
  setCookie(c, cookieName(c, "login"), lid, cookieOptions(c, 600));
  if (client) c.executionCtx.waitUntil(deliverCode(env, channel, contact, code, link && `${env.PORTAL_ORIGIN}/login/${link}?next=${encodeURIComponent(safeNext(form.next))}`));
  return { contact, channel };
}
async function deliverCode(env: Env, channel: "email" | "sms" | "whatsapp", to: string, code: string, link: string | null, owner = false) {
  // Counted apart, so clients asking for codes can never use up Samuel's own.
  const kind = owner ? "sms-admin" : channel;
  let units = 0, error: string | null = null;
  try {
    if (channel !== "email") {
      const { limits } = await settings(env);
      const n = (await one<{ n: number }>(env, `SELECT COUNT(*) AS n FROM auth_sends WHERE channel IN (${owner ? "'sms-admin'" : "'sms','whatsapp'"}) AND ok=1 AND created_at > ?`, later(-DAY)))!.n;
      if (n >= limits.authSmsPerDay) throw new Error("Daily limit for sign-in codes reached.");
    }
    if (mode(env, channel === "email" ? "EMAIL" : channel === "sms" ? "SMS" : "WHATSAPP") === "off") throw new Error("Channel is off.");
    const text = `Your sign-in code is ${code}\n\nOr open this link to sign in:\n${link}\n\nBoth work once and stop working after 10 minutes. If you didn't ask for this, you can ignore it.`;
    const sent = channel === "email" ? await sendEmail(env, { id: id(), to, subject: `${code} is your sign-in code`, text, html: emailHtml(text) })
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
async function checkCode(c: C, code: string): Promise<Row> {
  const lid = getCookie(c, cookieName(c, "login"));
  if (!lid) throw new UserError(EXPIRED, 401);
  await rateLimit(c.env, `verify-ip:${ip(c)}`, 30, HOUR);
  // Counting the attempt first means parallel guesses can't get more than five tries.
  const l = await one(c.env, "UPDATE login_codes SET attempts = attempts + 1 WHERE id=? AND used_at IS NULL AND attempts < 5 AND expires_at > ? RETURNING *", lid, now());
  if (!l || !(await safeEqual(await codeHash(c.env, lid, code.replace(/\D/g, "")), l.code_hash))) throw new UserError(EXPIRED, 401);
  return l;
}
export async function verifyCode(c: C, code: string) { await finishLogin(c, await checkCode(c, code)); }
export const peekLink = async (env: Env, link: string) => one(env, "SELECT id FROM login_codes WHERE link_hash=? AND used_at IS NULL AND expires_at > ?", await sha256(link), now());
export async function verifyLink(c: C, link: string) {
  await rateLimit(c.env, `verify-ip:${ip(c)}`, 30, HOUR);
  const l = await one(c.env, "SELECT * FROM login_codes WHERE link_hash=? AND used_at IS NULL AND attempts < 5 AND expires_at > ?", await sha256(link), now());
  if (!l) throw new UserError("That link has expired or was already used. Ask for a new one.", 401);
  await finishLogin(c, l);
}
async function finishLogin(c: C, l: Row) {
  const used = await one(c.env, "UPDATE login_codes SET used_at=? WHERE id=? AND used_at IS NULL RETURNING id", now(), l.id);
  // The address must still belong to the same client at the moment of signing in.
  const client = l.client_id && (await one(c.env, "SELECT id FROM clients WHERE id=? AND status != 'archived' AND (lower(email)=? OR phone=?)", l.client_id, l.contact, l.contact));
  if (!used || !client) throw new UserError(EXPIRED, 401);
  deleteCookie(c, cookieName(c, "login"), { path: "/", secure: secure(c) });
  await startSession(c, "client", client.id, l.contact);
  await audit(c.env, `client:${client.id}`, "signed in", "session", client.id, l.contact);
}
