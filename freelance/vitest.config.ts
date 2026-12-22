import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          MIGRATIONS: await readD1Migrations("./migrations"),
          // Test-only values. None of these is used anywhere real.
          ADMIN_EMAIL: "owner@example.com",
          ADMIN_PASSWORD_HASH: "pbkdf2$100000$c2FsdHNhbHRzYWx0c2FsdA$sdYydF5He40GlJg95GSPyzajb_2JdMQM4fwtggzGaZc",
          ADMIN_TOTP_SECRET: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
          CODE_PEPPER: "test-pepper",
          PAYSTACK_SECRET_KEY: "sk_test_example",
          PAYSTACK_WEBHOOK_SECRET: "",
          RESEND_WEBHOOK_SECRET: "whsec_dGVzdHNlY3JldHRlc3RzZWNyZXQ=",
          META_APP_SECRET: "meta-test-secret",
          META_VERIFY_TOKEN: "verify-me",
          VAPID_PUBLIC_KEY: "",
          VAPID_PRIVATE_KEY: "",
        },
      },
    })),
  ],
});
