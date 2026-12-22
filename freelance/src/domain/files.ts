import type { Env } from "../env";
import { audit, run } from "../lib/db";
import { id } from "../lib/crypto";
import { now } from "../lib/format";

export async function storeFile(env: Env, projectId: string, by: "admin" | "client", f: File, actor: string) {
  const fid = id(), key = `projects/${projectId}/${fid}`;
  await env.FILES.put(key, f.stream(), { httpMetadata: { contentType: f.type } });
  await run(env, "INSERT INTO files (id, project_id, uploaded_by, name, type, size, key, created_at) VALUES (?,?,?,?,?,?,?,?)", fid, projectId, by, f.name.slice(0, 200), f.type, f.size, key, now());
  await audit(env, actor, "file uploaded", "project", projectId, f.name.slice(0, 200));
}
export const fileSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
