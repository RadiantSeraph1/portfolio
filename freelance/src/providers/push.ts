import type { Env } from "../env";
import { all, run } from "../lib/db";
import { b64url, bytes, hmac, unb64 } from "../lib/crypto";

type Sub = { endpoint: string; p256dh: string; auth: string };
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) =>
  (await hmac("SHA-256", await hmac("SHA-256", salt, ikm), concat(info, new Uint8Array([1])))).slice(0, len);

/** RFC 8291 message encryption. `test` lets the RFC's published example be reproduced exactly. */
export async function encryptPush(sub: Sub, message: string, test?: { salt: Uint8Array; keys: CryptoKeyPair }) {
  const client = unb64(sub.p256dh);
  const keys = test?.keys ?? ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const salt = test?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const server = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const clientKey = await crypto.subtle.importKey("raw", client, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: clientKey } as any, keys.privateKey, 256));
  const ikm = await hkdf(unb64(sub.auth), shared, concat(bytes("WebPush: info\0"), client, server), 32);
  const cek = await hkdf(salt, ikm, bytes("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, bytes("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(bytes(message), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0, server.length]), server, sealed);
}

async function vapid(env: Env, endpoint: string) {
  const pub = unb64(env.VAPID_PUBLIC_KEY);
  const key = await crypto.subtle.importKey("jwk",
    { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)), d: env.VAPID_PRIVATE_KEY },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (o: object) => b64url(bytes(JSON.stringify(o)));
  const head = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.PORTAL_ORIGIN })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, bytes(head));
  return `vapid t=${head}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

/** Tells Samuel's devices something needs him. Text is kept free of client names and amounts: it shows on a lock screen. */
export async function notify(env: Env, title: string, path: string) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;
  const subs = await all<Sub>(env, "SELECT * FROM push_subscriptions");
  await Promise.all(subs.map(async (s) => {
    try {
      const res = await fetch(s.endpoint, {
        method: "POST",
        headers: { Authorization: await vapid(env, s.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal" },
        body: await encryptPush(s, JSON.stringify({ title, path })),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404 || res.status === 410) await run(env, "DELETE FROM push_subscriptions WHERE endpoint = ?", s.endpoint);
      else if (!res.ok) console.error(JSON.stringify({ msg: "push refused", status: res.status }));
    } catch (e) {
      console.error(JSON.stringify({ msg: "push failed", error: String(e) }));
    }
  }));
}
