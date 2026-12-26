const enc = new TextEncoder();
export const bytes = (s: string) => enc.encode(s);

export const id = () => crypto.randomUUID();
export function token(size = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(size)));
}
export function digits(n = 6) {
  // Rejection sampling keeps every code equally likely.
  const max = 10 ** n;
  const limit = Math.floor(2 ** 32 / max) * max;
  for (;;) {
    const [v] = crypto.getRandomValues(new Uint32Array(1));
    if (v! < limit) return String(v! % max).padStart(n, "0");
  }
}

export function b64url(data: ArrayBuffer | Uint8Array) {
  const u = data instanceof Uint8Array ? data : new Uint8Array(data);
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64(s: string) {
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}
export const hex = (data: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data))].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256(data: string | Uint8Array) {
  return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? bytes(data) : (data as Uint8Array<ArrayBuffer>)));
}
export async function hmac(hash: "SHA-1" | "SHA-256" | "SHA-512", key: Uint8Array | string, data: Uint8Array | string) {
  const raw = (typeof key === "string" ? bytes(key) : key) as Uint8Array<ArrayBuffer>;
  const k = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, (typeof data === "string" ? bytes(data) : data) as Uint8Array<ArrayBuffer>));
}
export async function safeEqual(a: string, b: string) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", bytes(s))));
  return crypto.subtle.timingSafeEqual(x!, y!);
}

export async function pbkdf2(password: string, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey("raw", bytes(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, iterations }, key, 256);
}
/** Stored form: pbkdf2$iterations$salt$hash, as scripts/setup-admin.mjs writes it. 100,000 is the most Workers allows. */
export async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$100000$${b64url(salt)}$${b64url(await pbkdf2(password, salt, 100000))}`;
}
export async function verifyPassword(password: string, stored: string) {
  const [, iterations, salt, hash] = stored.split("$");
  if (!iterations || !salt || !hash) return false;
  return safeEqual(b64url(await pbkdf2(password, unb64(salt), Number(iterations))), hash);
}

/** Returns the matching time step so the caller can refuse to accept the same code twice. */
export async function totpStep(secret: string, code: string, now = Date.now()): Promise<number | null> {
  const step = Math.floor(now / 30000);
  let found: number | null = null;
  for (const s of [step - 1, step, step + 1]) if (await safeEqual(await totp(secret, s), code)) found = s;
  return found;
}
export async function totp(secret: string, step: number) {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setBigUint64(0, BigInt(step));
  const mac = await hmac("SHA-1", unbase32(secret), msg);
  const o = mac[19]! & 15;
  const n = ((mac[o]! & 127) << 24) | (mac[o + 1]! << 16) | (mac[o + 2]! << 8) | mac[o + 3]!;
  return String(n % 1e6).padStart(6, "0");
}
function unbase32(s: string) {
  let bits = "";
  for (const c of s.replace(/[=\s]/g, "").toUpperCase()) bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0");
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], (b) => parseInt(b, 2));
}
