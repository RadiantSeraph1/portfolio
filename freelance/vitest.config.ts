import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { pbkdf2Sync, randomBytes } from "node:crypto";

// Made up fresh for every run, so nothing that looks like a key is kept in the repository.
const random = () => randomBytes(24).toString("hex");
const password = random(), salt = randomBytes(16);
const base32 = [...randomBytes(32)].map((n) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[n % 32]).join("");
const ownerHash = `pbkdf2$100000$${salt.toString("base64url")}$${pbkdf2Sync(password, salt, 100000, 32, "sha256").toString("base64url")}`;

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          MIGRATIONS: await readD1Migrations("./migrations"),
          // https, as in production: linking an AI app refuses anything else.
          ADMIN_ORIGIN: "https://admin.freelance.test",
          PORTAL_ORIGIN: "https://freelance.test",
          ADMIN_EMAIL: "owner@example.com",
          OWNER_PHONES: "0240000001, 0240000000",
          ADMIN_PASSWORD_HASH: ownerHash,
          TEST_PASSWORD: password,
          ADMIN_TOTP_SECRET: base32,
          TEAM: JSON.stringify([{ key: "ama", name: "Ama", phone: "0240000009" }]),
          CODE_PEPPER: random(),
          PAYSTACK_SECRET_KEY: `sk_test_${random()}`,
          PAYSTACK_WEBHOOK_SECRET: "",
          RESEND_WEBHOOK_SECRET: `whsec_${randomBytes(24).toString("base64")}`,
          META_APP_SECRET: random(),
          META_VERIFY_TOKEN: random(),
          VAPID_PUBLIC_KEY: "",
          VAPID_PRIVATE_KEY: "",
        },
      },
    })),
  ],
});
