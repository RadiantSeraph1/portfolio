import type { Env } from "../env";
import { run } from "../lib/db";
import { id } from "../lib/crypto";
import { now } from "../lib/format";

export interface Sent { providerId: string; units: number }

/** `unknown` means the request may have been acted on, so it must not be repeated blindly. */
export class ProviderError extends Error {
  constructor(message: string, public unknown = false) { super(message); }
}

export async function call<T>(name: string, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch {
    // Never include the URL: mNotify carries its key in the query string.
    throw new ProviderError(`${name} didn't answer in time.`, true);
  }
  const body = await res.text();
  let data: any;
  try { data = JSON.parse(body); } catch { data = null; }
  if (!res.ok || !data) {
    const reason = data?.message ?? data?.error?.message ?? data?.error ?? `status ${res.status}`;
    throw new ProviderError(`${name} refused the request: ${String(typeof reason === "string" ? reason : JSON.stringify(reason)).slice(0, 300)}`, res.status >= 500 || (res.ok && !data));
  }
  return data as T;
}

export async function mockSend(env: Env, channel: string, to: string, subject: string | null, body: string, units = 0): Promise<Sent> {
  // Addresses containing "fail" let the failure path be tried by hand and in tests.
  if (to.includes("fail") || to.endsWith("0000000")) throw new ProviderError("Mock provider: delivery refused.");
  const mid = id();
  await run(env, "INSERT INTO mock_outbox (id, channel, recipient, subject, body, created_at) VALUES (?,?,?,?,?,?)", mid, channel, to, subject, body, now());
  return { providerId: `mock-${mid}`, units };
}
