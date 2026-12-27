import type { Context } from "hono";
import type { Child, FC, PropsWithChildren } from "hono/jsx";
import type { App } from "../auth";
import { flash } from "../http";
import { type Row as Rec, all, one } from "../lib/db";
import { type Project, asks, progress } from "../domain/projects";
import { Doc, Flash, Icon, Track } from "../ui/kit";

export type C = Context<App>;
export type Tab = "today" | "projects" | "clients" | "money" | "more";
const TABS: [Tab, string, string][] = [["today", "/", "Today"], ["projects", "/projects", "Projects"], ["clients", "/clients", "Clients"], ["money", "/money", "Money"], ["more", "/more", "More"]];

const Shell: FC<PropsWithChildren<{ title: string; tab: Tab; count: number; open: Rec[]; path: string; ok?: string }>> = ({ title, tab, count, open, path, ok, children }) => (
  <Doc title={`${title} · Freelance`} surface="admin">
    <nav class="tabs" aria-label="Main">
      <span class="wordmark">Samuel<br />Maclar</span>
      {TABS.map(([key, href, label]) => (
        <a href={href} aria-current={key === tab ? "page" : undefined}><Icon name={key} />{label}{key === "today" && count > 0 && <span class="count">{count}<span hidden> waiting</span></span>}</a>
      ))}
      {open.length > 0 && <div class="rail-jobs"><h2>Open projects</h2>{open.map((p) => <a href={`/projects/${p.id}`} aria-current={path === `/projects/${p.id}` ? "page" : undefined}>{p.name}</a>)}</div>}
    </nav>
    <main><Flash ok={ok} />{children}</main>
  </Doc>
);
export async function page(c: C, tab: Tab, title: string, body: Child) {
  const [n, open] = await Promise.all([one<{ n: number }>(c.env,
    `SELECT (SELECT COUNT(*) FROM messages WHERE status IN ('pending','failed')) + (SELECT COUNT(*) FROM payment_view WHERE status='pending' OR unallocated > 0)
          + (SELECT COUNT(*) FROM invoices WHERE status='draft')
          + (SELECT COUNT(*) FROM json_each((SELECT value FROM settings WHERE key='wordingIdeas'))) AS n`),
    all(c.env, "SELECT id, name FROM projects WHERE status='active' ORDER BY created_at DESC LIMIT 7")]);
  return c.html(<Shell title={title} tab={tab} count={n!.n} open={open} path={c.req.path} ok={flash(c)}>{body}</Shell>);
}

/** Projects with their place on the line from quote to handover. */
export const Jobs: FC<{ projects: Project[] }> = ({ projects }) => (
  <ul class="list jobs">{projects.map((p) => (
    <li><a class="row" href={`/projects/${p.project.id}`}>
      <span class="row-main"><span class="row-title">{p.project.name}</span><span class="row-sub">{p.project.client_name}</span></span>
      <Track {...progress(p)} stopped={p.project.status === "on_hold" ? "On hold" : undefined} note={p.project.status === "active" && !progress(p).done ? asks(p)[0]?.note ?? "Your move" : undefined} />
    </a></li>))}</ul>
);
