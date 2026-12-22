// Creates your sign-in and the app's own keys.
//   npm run setup:admin                 writes .dev.vars for local use
//   npm run setup:admin -- production   uploads them as Worker secrets (also: staging)
import { webcrypto as crypto, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

const target = process.argv[2] ?? "local";
if (!["local", "staging", "production"].includes(target)) throw new Error("Use local, staging or production.");
if (target === "local" && existsSync(".dev.vars")) { console.log(".dev.vars already exists. Delete it first if you want new keys."); process.exit(1); }
const ask = createInterface({ input: process.stdin, output: process.stdout });
const email = (await ask.question("Your sign-in email: ")).trim().toLowerCase();
const password = await ask.question("Choose a password (14 characters or more, shown as you type): ");
ask.close();
if (!email.includes("@") || password.length < 14) { console.error("Needs a real email and a password of at least 14 characters."); process.exit(1); }

const b64url = (b) => Buffer.from(b).toString("base64url");
const salt = randomBytes(16), iterations = 100000; // the most Workers allows
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
const hash = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
const totp = [...randomBytes(32)].map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[b & 31]).join("");
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
const vapidPublic = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
const secrets = {
  ADMIN_EMAIL: email,
  ADMIN_PASSWORD_HASH: `pbkdf2$${iterations}$${b64url(salt)}$${b64url(hash)}`,
  ADMIN_TOTP_SECRET: totp,
  CODE_PEPPER: b64url(randomBytes(32)),
  VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey("jwk", pair.privateKey)).d,
};

if (target === "local") {
  writeFileSync(".dev.vars", Object.entries({ ...secrets, VAPID_PUBLIC_KEY: vapidPublic }).map(([k, v]) => `${k}='${v}'\n`).join(""), { mode: 0o600 });
  console.log("\nSaved to .dev.vars.");
} else {
  const r = spawnSync("npx", ["wrangler", "secret", "bulk", "--env", target], { input: JSON.stringify(secrets), stdio: ["pipe", "inherit", "inherit"] });
  if (r.status !== 0) process.exit(1);
  console.log(`\nPut this in wrangler.jsonc under env.${target}.vars, then deploy:\n  "VAPID_PUBLIC_KEY": "${vapidPublic}"`);
}
console.log(`\nAdd this to your authenticator app (enter a setup key, time-based, 6 digits):\n  ${totp.match(/.{4}/g).join(" ")}\n\nKeep a copy in your password manager. It isn't shown again.`);
