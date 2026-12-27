import { emailHtml } from "../src/domain/email";
import { describe, expect, it } from "vitest";
import { addMonths, parseMoney, parsePhone, smsParts } from "../src/lib/format";
import { encryptPush } from "../src/providers/push";
import { b64url } from "../src/lib/crypto";
import { TEMPLATES, fill } from "../src/domain/templates";
import { mode } from "../src/env";
import { env } from "./helpers";

describe("units", () => {
  it("reads money exactly", () => {
    expect(parseMoney("GHS 1,234.5")).toBe(123450);
    expect(parseMoney("0.29")).toBe(29);
    for (const bad of ["-5", "1.234", "abc", ""]) expect(() => parseMoney(bad)).toThrow();
  });
  it("normalises Ghanaian numbers", () => {
    for (const n of ["024 123 4567", "233241234567", "+233 24 123 4567", "00233241234567"]) expect(parsePhone(n)).toBe("+233241234567");
    expect(() => parsePhone("12345")).toThrow();
  });
  it("bills month ends without drifting", () => expect([1, 2, 3].map((n) => addMonths("2027-01-31", n))).toEqual(["2027-02-28", "2027-03-31", "2027-04-30"]));
  it("counts SMS parts", () => {
    expect(smsParts("a".repeat(160)).parts).toBe(1);
    expect(smsParts("a".repeat(161)).parts).toBe(2);
    expect(smsParts("ɛ".repeat(71)).parts).toBe(2);
  });
  it("keeps every short template cheap to text", () => {
    const vars = { name: "Emmanuel", project: "Website redesign", amount: "GHS 12,500.00", number: "INV-2026-0001", due: "31 Dec 2026", milestone: "Design approved", link: "https://freelance.samuelmaclar.com/i/3f1c1c5e-8f0f-4a55-9c39-3a0c55d0a001" };
    for (const [k, t] of Object.entries(TEMPLATES)) { const s = smsParts(fill(t.short, vars)); expect(s.unicode, k).toBe(false); expect(s.parts, k).toBeLessThanOrEqual(2); }
  });
  it("never uses a mock in production", () => {
    expect(mode({ ...env, ENVIRONMENT: "production", EMAIL_MODE: "mock" }, "EMAIL")).toBe("off");
  });
  it("encrypts alerts so that only the device can read them", async () => {
    const alg = { name: "ECDH", namedCurve: "P-256" }, enc = new TextEncoder();
    const device = (await crypto.subtle.generateKey(alg, true, ["deriveBits"])) as CryptoKeyPair, auth = crypto.getRandomValues(new Uint8Array(16));
    const pub = new Uint8Array((await crypto.subtle.exportKey("raw", device.publicKey)) as ArrayBuffer);
    const out = await encryptPush({ endpoint: "", auth: b64url(auth), p256dh: b64url(pub) }, "A payment came in");
    // What a phone does with it, written from RFC 8291 using the built-in HKDF rather than the app's own.
    const hkdf = async (ikm: ArrayBuffer | Uint8Array, salt: Uint8Array, info: Uint8Array, len: number) =>
      crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), len * 8);
    const salt = out.slice(0, 16), sender = out.slice(21, 86);
    expect([...out.slice(16, 21)]).toEqual([0, 0, 16, 0, 65]);
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", sender, alg, false, []) } as any, device.privateKey, 256);
    const ikm = await hkdf(shared, auth, new Uint8Array([...enc.encode("WebPush: info\0"), ...pub, ...sender]), 32);
    const key = await crypto.subtle.importKey("raw", await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["decrypt"]);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12) }, key, out.slice(86)));
    expect(new TextDecoder().decode(plain)).toBe("A payment came in\x02");
  });
});

describe("the branded email", () => {
  const body = "Hello Ama <b>,\n\nInvoice INV-1 is ready.\n\nSee the invoice and pay here:\nhttps://freelance.example.com/i/1?a=1&b=2\n\nThank you.";
  it("turns the approved link into one button and the amount into a figure, and escapes the rest", () => {
    const html = emailHtml({ subject: "Invoice INV-1: GHS 1,500.00", body, purpose: "invoice" });
    expect(html.match(/<a class="btn"/g)).toHaveLength(1);
    expect(html).toContain('href="https://freelance.example.com/i/1?a=1&#38;b=2"');
    expect(html).toContain(">Invoice INV-1</h1>");
    expect(html).toContain(">GHS 1,500.00</p>");
    expect(html).toContain("Ama &#60;b&#62;,");
    expect(html).toContain("Thank you.");
    expect(html).not.toContain("<img");
  });
  it("keeps every word of a message without a button, and shows a code once", () => {
    const custom = emailHtml({ subject: "Hello", body, purpose: "custom" });
    expect(custom).not.toContain('class="btn"');
    expect(custom).toContain(">https://freelance.example.com/i/1?a=1&#38;b=2</a>");
    const code = emailHtml({ subject: "123456 is your code", body: "Hello Ama,\n\nYour sign-in code is 123456\n\nIgnore it if you didn't ask.", code: "123456" });
    expect(code.split("<body")[1]!.match(/123456/g)).toHaveLength(1);
  });
});
