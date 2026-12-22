import { describe, expect, it } from "vitest";
import { addMonths, parseMoney, parsePhone, smsParts } from "../src/lib/format";
import { encryptPush } from "../src/providers/push";
import { b64url, unb64 } from "../src/lib/crypto";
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
  it("matches the RFC 8291 push encryption example", async () => {
    const pub = unb64("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    const jwk = { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)) }, alg = { name: "ECDH", namedCurve: "P-256" };
    const keys = {
      publicKey: await crypto.subtle.importKey("jwk", jwk, alg, true, []),
      privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" }, alg, true, ["deriveBits"]),
    } as CryptoKeyPair;
    const out = await encryptPush({ endpoint: "", auth: "BTBZMqHH6r4Tts7J_aSIgg", p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4" }, "When I grow up, I want to be a watermelon", { salt: unb64("DGv6ra1nlYgDCS1FRnbzlw"), keys });
    expect(b64url(out)).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
  });
});
