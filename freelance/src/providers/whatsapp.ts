import type { Env } from "../env";
import { mode } from "../env";
import { hmac, hex, safeEqual } from "../lib/crypto";
import { type Sent, mockSend, call } from "./shared";

const post = async (env: Env, payload: object): Promise<Sent> => {
  const r = await call<{ messages: { id: string }[] }>("WhatsApp", `https://graph.facebook.com/${env.GRAPH_VERSION}/${env.WHATSAPP_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...payload }),
  });
  return { providerId: r.messages[0]!.id, units: 1 };
};
const param = (text: string) => ({ type: "text", text });

export async function sendWhatsAppTemplate(env: Env, to: string, name: string, params: string[], rendered: string): Promise<Sent> {
  if (mode(env, "WHATSAPP") === "mock") return mockSend(env, "whatsapp", to, null, rendered, 1);
  return post(env, { to: to.slice(1), type: "template", template: { name, language: { code: "en" }, components: [{ type: "body", parameters: params.map(param) }] } });
}
/** Free text is only allowed within 24 hours of the client's last message to you. */
export async function sendWhatsAppText(env: Env, to: string, body: string): Promise<Sent> {
  if (mode(env, "WHATSAPP") === "mock") return mockSend(env, "whatsapp", to, null, body, 0);
  return { ...(await post(env, { to: to.slice(1), type: "text", text: { body, preview_url: false } })), units: 0 };
}
export async function sendWhatsAppCode(env: Env, to: string, code: string): Promise<Sent> {
  if (mode(env, "WHATSAPP") === "mock") return mockSend(env, "whatsapp-code", to, null, `${code} is your verification code.`, 1);
  return post(env, {
    to: to.slice(1), type: "template",
    template: {
      name: "sign_in_code", language: { code: "en" },
      components: [{ type: "body", parameters: [param(code)] }, { type: "button", sub_type: "url", index: "0", parameters: [param(code)] }],
    },
  });
}

export async function verifyMeta(env: Env, header: string | null, raw: string) {
  if (!env.META_APP_SECRET || !header) return false;
  return safeEqual(header, "sha256=" + hex(await hmac("SHA-256", env.META_APP_SECRET, raw)));
}
