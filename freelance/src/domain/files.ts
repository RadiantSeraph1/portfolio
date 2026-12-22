import { type Env, UserError } from "../env";
import { audit, one, run } from "../lib/db";
import { id } from "../lib/crypto";
import { now } from "../lib/format";

const GB = 1024 ** 3;
/** Cloudflare includes 10 GB. Uploads stop at 8, which leaves room for signed documents and avoids a bill. */
export const STORAGE = { included: 10 * GB, uploads: 8 * GB };
export const storageUsed = async (env: Env) => (await one<{ n: number }>(env, "SELECT COALESCE(SUM(size),0) AS n FROM files"))!.n;

export interface Upload { name: string; type: string; size: number; body: ReadableStream }
export async function storeFile(env: Env, projectId: string, by: "admin" | "client", f: Upload, actor: string) {
  if ((await storageUsed(env)) + f.size > STORAGE.uploads) throw new UserError("There's no room for more files right now. Send a link to it instead.");
  const fid = id(), key = `projects/${projectId}/${fid}`;
  // Streamed straight to storage. FixedLengthStream refuses a body that isn't the size it claimed.
  await env.FILES.put(key, f.body.pipeThrough(new FixedLengthStream(f.size)), { httpMetadata: { contentType: f.type } });
  await run(env, "INSERT INTO files (id, project_id, uploaded_by, name, type, size, key, created_at) VALUES (?,?,?,?,?,?,?,?)", fid, projectId, by, f.name, f.type, f.size, key, now());
  await audit(env, actor, "file uploaded", "project", projectId, f.name);
}
export const fileSize = (n: number) => (n < 1024 ** 2 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < GB ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${+(n / GB).toFixed(1)} GB`);
