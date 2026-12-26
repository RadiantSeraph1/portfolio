export type Mode = "off" | "mock" | "live";

// Bindings and vars come from wrangler.jsonc (`npm run types`); these are the secrets, which are never in config.
export interface Secrets {
  ADMIN_EMAIL: string;
  ADMIN_PASSWORD_HASH: string;
  ADMIN_TOTP_SECRET: string;
  CODE_PEPPER: string;
  FORWARD_TO?: string;
  /** Other admins, as JSON: [{"key":"ama","name":"Ama","phone":"024..."}]. Each chooses their own email and password. Taking someone out signs them out. */
  TEAM?: string;
  /** Samuel's own numbers, comma-separated. Each gets a text when someone signs in to the admin side. */
  OWNER_PHONES?: string;
  RESEND_API_KEY?: string;
  RESEND_WEBHOOK_SECRET?: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_WEBHOOK_SECRET?: string;
  MNOTIFY_API_KEY?: string;
  META_ACCESS_TOKEN?: string;
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  VAPID_PRIVATE_KEY?: string;
}
type Vars =
  | "ENVIRONMENT" | "PORTAL_ORIGIN" | "ADMIN_ORIGIN" | "EMAIL_MODE" | "SMS_MODE" | "WHATSAPP_MODE" | "PAYSTACK_MODE"
  | "EMAIL_FROM" | "SMS_SENDER" | "SMS_OTP_SENDER" | "SMS_ALERT_SENDER" | "WHATSAPP_PHONE_ID" | "GRAPH_VERSION" | "VAPID_PUBLIC_KEY";
export type Env = Omit<Cloudflare.Env, Vars> & Record<Vars, string> & Secrets;

export type Service = "EMAIL" | "SMS" | "WHATSAPP" | "PAYSTACK";

/** Production never falls back to a mock: a message marked "sent" there was really sent. */
export function mode(env: Env, service: Service): Mode {
  const value = env[`${service}_MODE`];
  if (value === "live") return "live";
  if (value === "mock" && env.ENVIRONMENT !== "production") return "mock";
  return "off";
}

/** An error whose message is safe and useful to show to the person who triggered it. */
export class UserError extends Error {
  constructor(message: string, public status: 400 | 401 | 403 | 404 | 409 | 429 = 400) {
    super(message);
  }
}
