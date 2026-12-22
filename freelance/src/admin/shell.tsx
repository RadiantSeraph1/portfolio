import type { Context } from "hono";
import type { Child, FC, PropsWithChildren } from "hono/jsx";
import type { App } from "../auth";
import { flash } from "../http";
import { one } from "../lib/db";
import { Doc, Flash, Icon } from "../ui/kit";

export type C = Context<App>;
export type Tab = "today" | "projects" | "clients" | "money" | "more";
const TABS: [Tab, string, string][] = [["today", "/", "Today"], ["projects", "/projects", "Projects"], ["clients", "/clients", "Clients"], ["money", "/money", "Money"], ["more", "/more", "More"]];

const Shell: FC<PropsWithChildren<{ title: string; tab: Tab; count: number; ok?: string }>> = ({ title, tab, count, ok, children }) => (
  <Doc title={`${title} · Freelance`} surface="admin">
    <nav class="tabs" aria-label="Main">
      <span class="mark">Samuel Maclar</span>
      {TABS.map(([key, href, label]) => (
        <a href={href} aria-current={key === tab ? "page" : undefined}><Icon name={key} />{label}{key === "today" && count > 0 && <span class="count">{count}<span hidden> waiting</span></span>}</a>
      ))}
    </nav>
    <main><Flash ok={ok} />{children}</main>
  </Doc>
);
export async function page(c: C, tab: Tab, title: string, body: Child) {
  const n = await one<{ n: number }>(c.env,
    `SELECT (SELECT COUNT(*) FROM messages WHERE status IN ('pending','failed')) + (SELECT COUNT(*) FROM payment_view WHERE status='pending' OR unallocated > 0)
          + (SELECT COUNT(*) FROM invoices WHERE status='draft') AS n`);
  return c.html(<Shell title={title} tab={tab} count={n!.n} ok={flash(c)}>{body}</Shell>);
}
