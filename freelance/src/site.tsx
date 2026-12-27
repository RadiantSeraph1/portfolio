import { Hono } from "hono";
import type { App } from "./auth";
import type { Env } from "./env";
import { errorText, sameOrigin, secureHeaders } from "./http";
import { admin } from "./admin/app";
import { portal } from "./portal/app";
import { api } from "./api";
import { aiServer, consent } from "./ai/connect";
import { webhooks } from "./webhooks";
import { Doc, Head } from "./ui/kit";

function site(surface: "admin" | "portal") {
  const app = new Hono<App>();
  app.use(secureHeaders);
  app.onError((e, c) => {
    const { message, status } = errorText(e);
    if (c.req.header("x-form") || c.req.path.startsWith("/api/") || c.req.path.startsWith("/oauth/") || c.req.path.startsWith("/push/")) return c.json({ error: message, text: message }, status);
    if (c.req.path.startsWith("/webhooks/")) return c.text(status === 500 ? "error" : message, status);
    return c.html(<Doc title="Freelance" surface="portal" body="narrow"><main><Head title={status === 404 ? "Not found" : "That didn't work"} sub={message} /><a class="button" href="/">Go to the start page</a></main></Doc>, status);
  });
  app.notFound((c) => c.html(<Doc title="Not found" surface="portal" body="narrow"><main><Head title="Not found" sub="There's nothing at this address." /><a class="button" href="/">Go to the start page</a></main></Doc>, 404));
  app.get("/manifest.webmanifest", (c) => c.json({
    name: surface === "admin" ? "Freelance" : "Samuel Maclar: client portal", short_name: surface === "admin" ? "Freelance" : "S. Maclar",
    id: "/", start_url: "/", scope: "/", display: "standalone", background_color: "#ffffff", theme_color: "#ffffff",
    icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }, { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }],
    ...(surface === "admin" && { shortcuts: [{ name: "Add client", url: "/clients/new" }, { name: "Money", url: "/money" }] }),
  }, 200, { "Content-Type": "application/manifest+json" }));
  return app;
}

const adminSite = site("admin").route("/api", api).route("/", aiServer).use(sameOrigin).route("/", consent).route("/", admin);
const portalSite = site("portal").route("/webhooks", webhooks).use(sameOrigin).route("/", portal);

/** Each hostname gets only its own app; anything else gets nothing. Runs inside the Durable Object: see heavy.ts. */
export function serve(request: Request, env: Env, ctx: ExecutionContext) {
  const { host } = new URL(request.url);
  if (host === new URL(env.ADMIN_ORIGIN).host) return adminSite.fetch(request, env, ctx);
  if (host === new URL(env.PORTAL_ORIGIN).host) return portalSite.fetch(request, env, ctx);
  return new Response("Not found", { status: 404 });
}
