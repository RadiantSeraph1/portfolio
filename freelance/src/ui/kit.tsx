import type { Child, FC, PropsWithChildren } from "hono/jsx";
import { raw } from "hono/html";
import { money } from "../lib/format";
import { STAGES } from "../domain/projects";
import type { Item } from "../domain/invoices";

// Lucide icons (ISC licence), only the ones used.
const ICONS = {
  today: '<path d="M8 2v4M16 2v4M3 10h18"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="m9 16 2 2 4-4"/>',
  projects: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  clients: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  money: '<rect width="20" height="12" x="2" y="6" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/>',
  more: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
};
export const Icon: FC<{ name: keyof typeof ICONS }> = ({ name }) => (
  <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{raw(ICONS[name])}</svg>
);

const VERSION = "3";
export const Doc: FC<PropsWithChildren<{ title: string; surface: "admin" | "portal"; body?: string }>> = ({ title, surface, body, children }) => (
  <>
    {raw("<!doctype html>")}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>{title}</title>
        <meta name="robots" content="noindex" />
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#14120f" media="(prefers-color-scheme: dark)" />
        <meta name="apple-mobile-web-app-title" content={surface === "admin" ? "Freelance" : "Samuel Maclar"} />
        <link rel="manifest" href="/manifest.webmanifest" />
        <link rel="icon" href="/icons/icon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
        <link rel="preload" href="/fonts/onest.woff2" as="font" type="font/woff2" crossorigin="anonymous" />
        <link rel="stylesheet" href={`/app.css?v=${VERSION}`} />
        <link rel="preload" href="/fonts/archivo-condensed.woff2" as="font" type="font/woff2" crossorigin="anonymous" />
        {surface === "admin" && <link rel="stylesheet" href={`/admin.css?v=${VERSION}`} />}
        <script src={`/app.js?v=${VERSION}`} defer></script>
      </head>
      <body class={`${surface} ${body ?? ""}`}>{children}</body>
    </html>
  </>
);

export const Flash: FC<{ ok?: string; error?: string }> = ({ ok, error }) =>
  error ? <p class="flash bad" role="alert">{error}</p> : ok ? <p class="flash" role="status">{ok}</p> : null;

export const Head: FC<PropsWithChildren<{ title: string; back?: [string, string]; sub?: Child }>> = ({ title, back, sub, children }) => (
  <header class="head">
    {back && <a class="back" href={back[0]}><Icon name="back" />{back[1]}</a>}
    <div class="head-line"><div><h1>{title}</h1>{sub && <p class="sub">{sub}</p>}</div>{children && <div class="actions">{children}</div>}</div>
  </header>
);
export const Section: FC<PropsWithChildren<{ title: string; action?: Child; id?: string }>> = ({ title, action, id, children }) => (
  <section id={id}><div class="sec-line"><h2>{title}</h2>{action}</div>{children}</section>
);
export const List: FC<PropsWithChildren> = ({ children }) => <ul class="list">{children}</ul>;
/** `lead` sits in the left margin: a date, or what to do with the row. */
export const Row: FC<{ href?: string; lead?: Child; title: Child; sub?: Child; value?: Child; status?: Child }> = ({ href, lead, title, sub, value, status }) => {
  const inner = <>{lead && <span class="lead">{lead}</span>}<span class="row-main"><span class="row-title">{title}</span>{sub && <span class="row-sub">{sub}</span>}</span>{(value || status) && <span class="row-end">{value && <span class="num">{value}</span>}{status}</span>}</>;
  return <li>{href ? <a class="row" href={href}>{inner}</a> : <div class="row">{inner}</div>}</li>;
};
/** A step to tick off. Once done it stays ticked. */
export const Check: FC<{ to?: string; label: string; done: boolean; title: string; sub?: Child }> = ({ to, label, done, title, sub }) => (
  <li class={`tick${done ? " done" : ""}`}>
    {to && !done ? <form method="post" action={to}><button aria-label={`${label}: ${title}`} title={label}><i /></button></form> : <span class="box"><i>{done && <Icon name="check" />}</i></span>}
    <span class="row-main"><span class="row-title">{title}{done && <span class="sr">, done</span>}</span>{sub && <span class="row-sub prose">{sub}</span>}</span>
  </li>
);
/** A whole section that can be folded away when it isn't the current work. */
export const Fold: FC<PropsWithChildren<{ title: string; note?: string; id?: string; open: boolean }>> = ({ title, note, id, open, children }) => (
  <details class="fold" id={id} open={open}><summary><h2>{title}</h2>{note && <span class="status">{note}</span>}</summary>{children}</details>
);
/** One amount, large. */
export const Big: FC<{ amount: number; bad?: boolean }> = ({ amount, bad }) => {
  const [currency, figure] = money(amount).split(" ") as [string, string], [whole, part] = figure.split(".");
  return <p class={`big${bad ? " bad" : ""}`}><span>{currency}</span> {whole}<span>.{part}</span></p>;
};
export const Empty: FC<PropsWithChildren> = ({ children }) => <p class="empty">{children}</p>;

type Tone = "wait" | "good" | "bad" | "mute";
const STATUS: Record<string, [string, Tone]> = {
  "message:pending": ["Needs approval", "wait"], "message:approved": ["Approved", "good"], "message:sending": ["Sending", "mute"], "message:sent": ["Sent", "mute"],
  "message:delivered": ["Delivered", "good"], "message:failed": ["Failed", "bad"], "message:cancelled": ["Cancelled", "mute"],
  "invoice:draft": ["To issue", "wait"], "invoice:issued": ["Unpaid", "mute"], "invoice:part": ["Part paid", "mute"], "invoice:overdue": ["Overdue", "bad"], "invoice:paid": ["Paid", "good"], "invoice:disputed": ["Disputed", "bad"], "invoice:void": ["Void", "mute"],
  "document:draft": ["Draft", "wait"], "document:ready": ["Ready to send", "wait"], "document:sent": ["With client", "mute"], "document:accepted": ["Accepted", "good"], "document:declined": ["Declined", "bad"], "document:void": ["Void", "mute"],
  "milestone:planned": ["Planned", "mute"], "milestone:in_progress": ["In progress", "mute"], "milestone:submitted": ["In review", "wait"], "milestone:changes": ["Changes asked", "bad"], "milestone:approved": ["Approved", "good"],
  "payment:pending": ["To confirm", "wait"], "payment:confirmed": ["Confirmed", "good"], "payment:rejected": ["Not received", "bad"],
  "project:active": ["Active", "mute"], "project:on_hold": ["On hold", "wait"], "project:cancelled": ["Cancelled", "mute"], "project:completed": ["Completed", "good"],
};
export const Status: FC<{ of: string; label?: string }> = ({ of, label }) => {
  const [text, tone] = STATUS[of] ?? [of, "mute"];
  return <span class={`status ${tone}`}>{label ?? text}</span>;
};
export const invoiceState = (i: Record<string, any>, today: string) =>
  `invoice:${i.status === "issued" ? (i.due_on < today ? "overdue" : i.paid > 0 ? "part" : "issued") : i.status}`;

export const Field: FC<PropsWithChildren<{ label: string; hint?: Child; for?: string }>> = ({ label, hint, children }) => (
  <label class="field"><span class="label">{label}</span>{children}{hint && <span class="hint">{hint}</span>}</label>
);
export const Input: FC<{ label: string; name: string; value?: any; type?: string; hint?: Child; required?: boolean; [k: string]: any }> = ({ label, hint, value, ...rest }) => (
  <Field label={label} hint={hint}><input {...rest} value={value ?? ""} /></Field>
);
export const Area: FC<{ label: string; name: string; value?: any; hint?: Child; rows?: number; [k: string]: any }> = ({ label, hint, value, ...rest }) => (
  <Field label={label} hint={hint}><textarea {...rest}>{value ?? ""}</textarea></Field>
);
export const Select: FC<{ label: string; name: string; value?: any; options: [string, string][]; hint?: Child }> = ({ label, hint, value, options, ...rest }) => (
  <Field label={label} hint={hint}><select {...rest}>{options.map(([v, l]) => <option value={v} selected={v === value}>{l}</option>)}</select></Field>
);
/** A form with one button. `confirm` asks before submitting. */
export const Act: FC<PropsWithChildren<{ to: string; label: string; kind?: "primary" | "plain" | "danger"; confirm?: string; fields?: Record<string, string> }>> = ({ to, label, kind = "plain", confirm, fields, children }) => (
  <form method="post" action={to} class="act" data-confirm={confirm}>
    {Object.entries(fields ?? {}).map(([k, v]) => <input type="hidden" name={k} value={v} />)}
    {children}
    <button class={kind}>{label}</button>
  </form>
);
export const More: FC<PropsWithChildren<{ label: string; open?: boolean }>> = ({ label, open, children }) => <details class="more" open={open}><summary>{label}</summary><div class="more-body">{children}</div></details>;

export const Track: FC<{ stage: number; done: boolean; stopped?: string; note?: string }> = ({ stage, done, stopped, note }) => (
  <div class="track-wrap">
    <ol class={`track${stopped ? " stopped" : ""}`} aria-hidden="true">
      {STAGES.map((s, i) => <li class={done || i < stage ? "past" : i === stage ? "here" : ""}><span>{s}</span></li>)}
    </ol>
    <p class="track-text">{stopped ?? (done ? "Handed over" : `Stage ${stage + 1} of ${STAGES.length}: ${STAGES[stage]}`)}{note && <span class="turn">{note}</span>}</p>
  </div>
);

export const Items: FC<{ items: Item[]; total: number; paid?: number; balance?: number }> = ({ items, total, paid, balance }) => (
  <table class="items">
    <thead><tr><th>Item</th><th class="r">Amount</th></tr></thead>
    <tbody>{items.map((i) => (
      <tr><td>{i.description}{(i.qty > 1 || i.passthrough) && <span class="row-sub">{[i.qty > 1 && `${i.qty} × ${money(i.unit)}`, i.passthrough && "Third-party charge, billed at cost"].filter(Boolean).join(". ")}</span>}</td><td class="r num">{money(i.qty * i.unit)}</td></tr>
    ))}</tbody>
    <tfoot>
      <tr><th>Total</th><td class="r num">{money(total)}</td></tr>
      {!!paid && <tr><th>Paid</th><td class="r num">{money(-paid)}</td></tr>}
      {balance !== undefined && (paid || balance !== total) ? <tr class="due"><th>Balance due</th><td class="r num">{money(balance)}</td></tr> : null}
    </tfoot>
  </table>
);

const emptyItem = { description: "", qty: 1, unit: 0 } as Item;
export const ItemEditor: FC<{ items: Item[] }> = ({ items }) => (
  <fieldset class="rows" data-rows="items">
    <legend>Items</legend>
    {(items.length ? items : [emptyItem]).map((i) => (
      <div class="edit-row item-row">
        <input name="item_desc" value={i.description} placeholder="What it is" aria-label="Description" />
        <label>Type<select name="item_type"><option value="service">My work</option><option value="passthrough" selected={!!i.passthrough}>Domain, hosting</option></select></label>
        <label>Quantity<input name="item_qty" value={String(i.qty)} inputmode="numeric" /></label>
        <label>Price each (GHS)<input name="item_unit" value={i.unit ? (i.unit / 100).toFixed(2) : ""} inputmode="decimal" placeholder="0.00" /></label>
        <button type="button" class="x" data-remove aria-label="Remove this item">×</button>
      </div>
    ))}
    <div class="rows-foot"><button type="button" data-add>Add item</button><output data-total></output></div>
  </fieldset>
);
