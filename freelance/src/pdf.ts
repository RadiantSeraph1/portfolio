import { PDFDocument, type PDFFont, type PDFPage, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import regular from "../fonts/Onest-400.ttf";
import semibold from "../fonts/Onest-600.ttf";
import type { Env } from "./env";
import { type Row, settings } from "./lib/db";
import { date, dateTime, money } from "./lib/format";
import type { AgreementContent, QuoteContent } from "./domain/documents";
import { type Item, itemsTotal } from "./domain/invoices";

const INK = rgb(0.106, 0.102, 0.09), SOFT = rgb(0.37, 0.35, 0.31), RULE = rgb(0.86, 0.85, 0.82), GOLD = rgb(0.851, 0.643, 0.255);
const W = 595.28, H = 841.89, M = 56, RIGHT = W - M;

class Sheet {
  page!: PDFPage;
  y = 0;
  private constructor(public doc: PDFDocument, public r: PDFFont, public b: PDFFont, private foot: string) { this.newPage(); }
  static async open(title: string, author: string, foot: string) {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    doc.setTitle(title);
    doc.setAuthor(author);
    const [r, b] = await Promise.all([doc.embedFont(regular, { subset: true }), doc.embedFont(semibold, { subset: true })]);
    return new Sheet(doc, r, b, foot);
  }
  newPage() { this.page = this.doc.addPage([W, H]); this.y = H - M; }
  room(h: number) { if (this.y - h < M + 24) this.newPage(); }
  lines(text: string, font: PDFFont, size: number, width: number) {
    const out: string[] = [];
    for (const para of text.split("\n")) {
      let line = "";
      for (let word of para.split(" ")) {
        // A single word wider than the column (a long link) is broken rather than run off the page.
        while (font.widthOfTextAtSize(word, size) > width) {
          let n = word.length - 1;
          while (n > 1 && font.widthOfTextAtSize(word.slice(0, n), size) > width) n--;
          if (line) { out.push(line); line = ""; }
          out.push(word.slice(0, n));
          word = word.slice(n);
        }
        const next = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(next, size) > width) { out.push(line); line = word; } else line = next;
      }
      out.push(line);
    }
    return out;
  }
  text(s: string, o: { size?: number; bold?: boolean; soft?: boolean; x?: number; width?: number; gap?: number } = {}) {
    const { size = 10, bold = false, soft = false, x = M, width = RIGHT - x, gap = 6 } = o;
    const font = bold ? this.b : this.r;
    for (const line of this.lines(s, font, size, width)) {
      this.room(size * 1.5);
      this.y -= size * 1.5;
      this.page.drawText(line, { x, y: this.y + size * 0.4, size, font, color: soft ? SOFT : INK });
    }
    this.y -= gap;
  }
  heading(s: string) { this.room(60); this.y -= 14; this.text(s, { size: 12, bold: true, gap: 4 }); }
  rule() { this.page.drawLine({ start: { x: M, y: this.y }, end: { x: RIGHT, y: this.y }, thickness: 0.6, color: RULE }); }
  row(left: string, right: string, o: { bold?: boolean; note?: string; size?: number } = {}) {
    const size = o.size ?? 10, font = o.bold ? this.b : this.r;
    const ls = this.lines(left, font, size, 330), notes = o.note ? this.lines(o.note, this.r, 8.5, 330) : [];
    const h = ls.length * size * 1.45 + notes.length * 12.5 + 12;
    this.room(h);
    let y = this.y - 6 - size;
    this.page.drawText(right, { x: RIGHT - font.widthOfTextAtSize(right, size), y, size, font, color: INK });
    for (const l of ls) { this.page.drawText(l, { x: M, y, size, font, color: INK }); y -= size * 1.45; }
    for (const l of notes) { this.page.drawText(l, { x: M, y: y + 1, size: 8.5, font: this.r, color: SOFT }); y -= 12.5; }
    this.y -= h;
    this.rule();
  }
  async bytes() {
    const pages = this.doc.getPages();
    pages.forEach((p, i) => {
      p.drawText(this.foot, { x: M, y: 34, size: 8, font: this.r, color: SOFT });
      const n = `Page ${i + 1} of ${pages.length}`;
      p.drawText(n, { x: RIGHT - this.r.widthOfTextAtSize(n, 8), y: 34, size: 8, font: this.r, color: SOFT });
    });
    return this.doc.save();
  }
}

async function open(env: Env, kind: string, number: string, to: string[], facts: [string, string][]) {
  const { business: b } = await settings(env);
  const s = await Sheet.open(`${kind} ${number}`, b.name, `${kind} ${number}`);
  s.page.drawRectangle({ x: M, y: H - M - 6, width: 22, height: 6, color: GOLD });
  s.y -= 20;
  s.text(b.name, { size: 11, bold: true, gap: 0 });
  s.text([b.address, b.phone, b.email].filter(Boolean).join("  ·  "), { size: 9, soft: true, gap: 22 });
  s.text(kind, { size: 24, bold: true, gap: 0 });
  s.text(number, { size: 11, soft: true, gap: 14 });
  const top = s.y;
  s.text("For", { size: 8.5, soft: true, gap: 0 });
  for (const t of to.filter(Boolean)) s.text(t, { width: 230, gap: 0 });
  const left = s.y;
  s.y = top;
  for (const [k, v] of facts) {
    const y = s.y - 13;
    s.page.drawText(k, { x: 320, y, size: 9, font: s.r, color: SOFT });
    s.page.drawText(v, { x: RIGHT - s.b.widthOfTextAtSize(v, 9.5), y, size: 9.5, font: s.b, color: INK });
    s.y -= 16;
  }
  s.y = Math.min(left, s.y) - 18;
  return s;
}

function itemRows(s: Sheet, items: Item[]) {
  s.rule();
  for (const i of items)
    s.row(i.description, money(i.qty * i.unit), { note: [i.qty > 1 && `${i.qty} × ${money(i.unit)}`, i.passthrough && "Third-party charge, billed at cost"].filter(Boolean).join(". ") || undefined });
}
function quoteBody(s: Sheet, q: QuoteContent) {
  s.heading("What I will do");
  s.text(q.summary);
  s.heading("Price");
  itemRows(s, q.items);
  s.row("Total", money(itemsTotal(q.items)), { bold: true, size: 11 });
  s.heading("Payment schedule");
  s.rule();
  for (const p of q.schedule) s.row(p.title, money(p.amount), { note: p.detail || undefined });
  if (q.excluded) { s.heading("Not included"); s.text(q.excluded); }
}

export interface Signature { name: string; contact: string; at: string; statement: string }
export async function documentPdf(env: Env, d: Row, sig?: Signature) {
  const content = JSON.parse(d.content) as QuoteContent & AgreementContent;
  const quote = d.kind === "quote";
  const s = await open(env, quote ? "Quote" : "Service agreement", d.number, [d.client_name, d.company, d.project_name], [
    ["Version", String(d.version)],
    quote ? ["Valid until", date(content.validUntil)] : ["Based on quote", content.quoteNumber],
  ]);
  if (quote) quoteBody(s, content);
  else {
    s.text(`This agreement is between Samuel Maclar (“the developer”) and ${content.client} (“the client”).`);
    quoteBody(s, content.quote);
    s.heading("Terms");
    s.text(content.terms);
  }
  if (sig) {
    s.room(150);
    s.heading(quote ? "Accepted" : "Signed");
    s.text(`“${sig.statement}”`);
    s.text(sig.name, { size: 16, bold: true, gap: 2 });
    s.text(`${dateTime(sig.at)} UTC, signed in as ${sig.contact}`, { size: 9, soft: true });
    s.text(`Document fingerprint (SHA-256): ${d.sha256}`, { size: 8, soft: true });
  }
  return s.bytes();
}

export async function invoicePdf(env: Env, inv: Row, client: Row) {
  const { payTo } = await settings(env);
  const s = await open(env, "Invoice", inv.number, [client.name, client.company, client.email], [
    ["Issued", date(inv.issued_at)], ["Due", date(inv.due_on)], ...(inv.project_name ? [["Project", inv.project_name.slice(0, 34)] as [string, string]] : []),
  ]);
  itemRows(s, JSON.parse(inv.items));
  s.row("Total", money(inv.total), { bold: true });
  if (inv.paid > 0) s.row("Paid", money(-inv.paid));
  s.row(inv.status === "void" ? "Void" : "Balance due", money(inv.balance), { bold: true, size: 13 });
  if (inv.balance > 0) {
    s.heading("How to pay");
    s.text(`Online: ${env.PORTAL_ORIGIN}/i/${inv.id}`);
    if (payTo.momo) s.text(`Mobile money: ${payTo.momo}`);
    if (payTo.bank) s.text(`Bank transfer: ${payTo.bank}`);
    s.text(`Please use ${inv.number} as the reference.`, { soft: true });
  }
  return s.bytes();
}

export const METHOD: Record<string, string> = { paystack: "Paystack", momo: "Mobile money", bank: "Bank transfer" };
export async function receiptPdf(env: Env, r: Row, client: Row) {
  const s = await open(env, "Receipt", r.number, [client.name, client.company], [["Received", date(r.confirmed_at)], ["Method", METHOD[r.method]!]]);
  s.rule();
  s.row(`Payment for invoice ${r.invoice_number}`, money(r.amount), { note: `Reference ${r.reference}` });
  s.row("Amount received", money(r.amount), { bold: true, size: 13 });
  s.row("Left to pay on this invoice after this payment", money(r.balance_after));
  s.y -= 16;
  s.text("Thank you.");
  return s.bytes();
}
