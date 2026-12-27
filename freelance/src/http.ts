import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { App } from "./auth";
import { UserError } from "./env";
import { type Row, must } from "./lib/db";
import type { Upload } from "./domain/files";

type C = Context<App>;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self' https://checkout.paystack.com; base-uri 'none'; frame-ancestors 'none'";

export const secureHeaders: MiddlewareHandler<App> = async (c, next) => {
  await next();
  if (!c.res.headers.has("Content-Security-Policy")) c.header("Content-Security-Policy", CSP);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("Strict-Transport-Security", "max-age=31536000");
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
};

/** Refuses form posts that didn't come from this exact site, including from the other subdomain. */
export const sameOrigin: MiddlewareHandler<App> = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const site = c.req.header("sec-fetch-site");
    if (site ? site !== "same-origin" : c.req.header("origin") !== new URL(c.req.url).origin) throw new UserError("That request didn't come from this site.", 403);
  }
  await next();
};

/** Form fields; repeated names become arrays. */
export const form = async (c: C) => (await c.req.parseBody({ all: true })) as Row;

/** After a form: go to a page, optionally with a one-time notice. */
export function go(c: C, to: string, ok?: string) {
  if (ok) setCookie(c, "flash", ok, { path: "/", maxAge: 30, httpOnly: true, sameSite: "Lax", secure: c.req.url.startsWith("https:") });
  return c.req.header("x-form") ? c.json({ to }) : c.redirect(to, 303);
}
export function flash(c: C) {
  const ok = getCookie(c, "flash");
  if (ok) setCookie(c, "flash", "", { path: "/", maxAge: 0 });
  return ok;
}
export function errorText(e: unknown): { message: string; status: UserError["status"] | 500 } {
  if (e instanceof UserError) return { message: e.message, status: e.status };
  console.error(JSON.stringify({ msg: "request failed", error: e instanceof Error ? (e.stack ?? e.message) : String(e) }));
  return { message: "Something went wrong on our side. Nothing was lost; please try again.", status: 500 };
}

export const pdf = (data: Uint8Array | ReadableStream, name: string) =>
  new Response(data as BodyInit, { headers: { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${name.replace(/[^\w.-]/g, "_")}.pdf"`, "Cache-Control": "private, no-store" } });

// ---------------------------------------------------------------- project files
const MAX = 25 * 1024 * 1024;
const TYPES = /^(image\/(png|jpeg|gif|webp|heic|heif|svg\+xml)|application\/(pdf|zip|x-zip-compressed|msword|vnd\.openxmlformats-officedocument\.[\w.]+|vnd\.ms-(excel|powerpoint)|postscript|illustrator)|text\/(plain|csv)|font\/\w+|video\/(mp4|quicktime))$/;
/** A file sent as the whole request body, so it can be streamed to storage without being held in memory. */
export function checkUpload(c: C): Upload {
  const size = Number(c.req.header("content-length")), type = (c.req.header("content-type") ?? "").split(";")[0]!.trim(), body = c.req.raw.body;
  let name = "";
  try { name = decodeURIComponent(c.req.header("x-file-name") ?? "").trim().slice(0, 200); } catch { /* handled below */ }
  if (!body || !size || !name) throw new UserError("Choose a file first.");
  if (size > MAX) throw new UserError("That file is over 25 MB. Send a link to it instead.");
  if (!TYPES.test(type)) throw new UserError("That kind of file can't be uploaded. Use images, PDF, Office files, text, fonts, video or a zip.");
  return { name, type, size, body: body as ReadableStream };
}
export async function sendFile(c: C, fileId: string, clientId?: string) {
  const f = clientId
    ? await must(c.env, "File", "SELECT f.* FROM files f JOIN projects p ON p.id = f.project_id WHERE f.id=? AND p.client_id=? AND (f.shared=1 OR f.uploaded_by='client')", fileId, clientId)
    : await must(c.env, "File", "SELECT * FROM files WHERE id=?", fileId);
  const obj = await c.env.FILES.get(f.key);
  if (!obj) throw new UserError("File not found.", 404);
  // Always a download: an uploaded SVG or HTML must never run on this site.
  return new Response(obj.body, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, "Content-Security-Policy": "sandbox", "Cache-Control": "private, no-store" } });
}
