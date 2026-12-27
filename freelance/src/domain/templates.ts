import { type Env, UserError } from "../env";
import { audit, saveSetting, settings } from "../lib/db";
import { text } from "../lib/format";

// Every automatic message, in two lengths. `short` is used for SMS and is also the exact text to submit to Meta
// as the WhatsApp template of the same name, with {placeholders} numbered in order.
// Keep `short` to plain characters: one curly quote or long dash more than doubles the cost of an SMS.
export const TEMPLATES = {
  quote: {
    label: "Quote", subject: "Your quote for {project}",
    email: "Hello {name},\n\nThank you for telling me about {project}. I have put together a quote covering the work, the price and how payment is split.\n\nRead it and accept it here:\n{link}\n\nIf anything needs changing, reply to this email and I will update it.",
    short: "Hello {name}, your quote for {project} is ready. Read and accept it here: {link} - Samuel Maclar",
  },
  agreement: {
    label: "Agreement", subject: "Agreement for {project}",
    email: "Hello {name},\n\nThank you for accepting the quote. The next step is the service agreement for {project}. It sets out what I will deliver, the payment schedule and the terms.\n\nPlease read it and sign it here:\n{link}",
    short: "Hello {name}, the agreement for {project} is ready to read and sign: {link} - Samuel Maclar",
  },
  invoice: {
    label: "Invoice", subject: "Invoice {number}: {amount}",
    email: "Hello {name},\n\nInvoice {number} for {project} is ready. The amount due is {amount}, payable by {due}.\n\nSee the invoice and pay here:\n{link}\n\nYou can pay by card or mobile money online, or send it directly and enter the reference on the same page.",
    short: "Hello {name}, invoice {number} for {project} is ready. {amount} is due by {due}. View and pay: {link} - Samuel Maclar",
  },
  reminder: {
    label: "Payment reminder", subject: "Reminder: {amount} on invoice {number}",
    email: "Hello {name},\n\nA reminder that {amount} is still to be paid on invoice {number} for {project}. The due date is {due}.\n\nYou can pay here:\n{link}\n\nIf you have already paid, enter the payment reference on that page and I will confirm it.",
    short: "Hello {name}, a reminder that {amount} is still to be paid on invoice {number}, due date {due}. Pay here: {link} - Samuel Maclar",
  },
  receipt: {
    label: "Receipt", subject: "Receipt {number}: {amount} received",
    email: "Hello {name},\n\nI have received {amount} for {project}. Thank you.\n\nYour receipt, {number}, is here:\n{link}",
    short: "Hello {name}, I have received {amount}. Thank you. Your receipt {number} is here: {link} - Samuel Maclar",
  },
  onboarding: {
    label: "Onboarding", subject: "What I need to start {project}",
    email: "Hello {name},\n\nWe are ready to start {project}. I need a few things from you first. The list is here, and you can upload files on the same page:\n{link}\n\nPlease don't put passwords there. If I need access to an account, I will ask you to invite me instead.",
    short: "Hello {name}, we are ready to start {project}. Please send the items on this list: {link} - Samuel Maclar",
  },
  milestone: {
    label: "Milestone ready", subject: "Ready for you to review: {milestone}",
    email: "Hello {name},\n\n{milestone} for {project} is ready for you to look at.\n\nReview it, then approve it or ask for changes here:\n{link}",
    short: "Hello {name}, {milestone} for {project} is ready for your review: {link} - Samuel Maclar",
  },
  handover: {
    label: "Handover", subject: "{project}: handover",
    email: "Hello {name},\n\n{project} is finished and fully paid. Thank you for trusting me with it.\n\nEverything that now belongs to you is listed here. Please check it and confirm you have received it:\n{link}",
    short: "Hello {name}, {project} is finished. Please check your handover list and confirm: {link} - Samuel Maclar",
  },
  custom: { label: "Message", subject: "", email: "Hello {name},\n\n", short: "" },
} as const;
export type Purpose = keyof typeof TEMPLATES;
/** The ones whose wording can be changed. */
export const PURPOSES: Purpose[] = (Object.keys(TEMPLATES) as Purpose[]).filter((p) => p !== "custom");
export interface Words { subject: string; email: string; short: string }
export type Wording = Partial<Record<Purpose, Words>>;
export const wordingOf = (saved: Wording, p: Purpose): Words & { label: string } => ({ ...TEMPLATES[p], ...saved[p] });

const PLACEHOLDER = /\{(\w+)\}/g;
export const fill = (t: string, vars: Record<string, string>) => t.replace(PLACEHOLDER, (_, k: string) => vars[k] ?? "");
export const placeholders = (t: string) => [...t.matchAll(PLACEHOLDER)].map((m) => m[1]!);
/** The template text as Meta wants it: {{1}}, {{2}}… */
export function metaText(short: string) {
  let n = 0;
  return short.replace(PLACEHOLDER, () => `{{${++n}}}`);
}
export function fillParams(short: string, params: string[]) {
  let n = 0;
  return short.replace(PLACEHOLDER, () => params[n++] ?? "");
}

// ---------------------------------------------------------------- changing the wording
/** The blanks the app can fill for this message. */
export const blanks = (p: Purpose) => [...new Set([TEMPLATES[p].subject, TEMPLATES[p].email, TEMPLATES[p].short].flatMap(placeholders))];
function checkWords(p: Purpose, w: Record<string, unknown>): Words {
  if (!PURPOSES.includes(p)) throw new UserError("Unknown message.", 404);
  const out = { subject: text(w.subject, "Subject", 200).replace(/\s+/g, " "), email: text(w.email, "Email", 5000), short: text(w.short, "Short version", 600).replace(/\s+/g, " ") };
  const wrong = Object.values(out).flatMap(placeholders).find((k) => !blanks(p).includes(k));
  if (wrong) throw new UserError(`{${wrong}} can't be used here. Choose from ${blanks(p).map((k) => `{${k}}`).join(", ")}.`);
  if (!/^\{link\}$/m.test(out.email)) throw new UserError("Keep {link} on a line of its own in the email. It becomes the button.");
  if (!out.short.includes("{link}")) throw new UserError("Keep {link} in the short version.");
  return out;
}
async function storeWords(env: Env, p: Purpose, w: Words | null, actor: string) {
  const s = await settings(env), { [p]: old, ...rest } = s.wording, { [p]: _, ...ideas } = s.wordingIdeas;
  await saveSetting(env, "wording", w ? { ...rest, [p]: w } : rest);
  await saveSetting(env, "wordingIdeas", ideas);
  // Meta approves exact text, so new short wording needs its approval again.
  if ((old?.short ?? TEMPLATES[p].short) !== (w?.short ?? TEMPLATES[p].short)) await saveSetting(env, "whatsappApproved", s.whatsappApproved.filter((x) => x !== p));
  await audit(env, actor, w ? "standard wording changed" : "standard wording put back", "settings", p, TEMPLATES[p].label);
}
export const saveWording = (env: Env, p: Purpose, w: Record<string, unknown>, actor: string) => storeWords(env, p, checkWords(p, w), actor);
export const resetWording = (env: Env, p: Purpose, actor: string) => storeWords(env, p, null, actor);
/** Kept aside until someone accepts it. */
export async function suggestWording(env: Env, p: Purpose, w: Record<string, unknown>, actor: string) {
  const words = checkWords(p, w);
  await saveSetting(env, "wordingIdeas", { ...(await settings(env)).wordingIdeas, [p]: words });
  await audit(env, actor, "wording suggested", "settings", p, TEMPLATES[p].label);
}
export async function dropSuggestion(env: Env, p: Purpose) {
  const { [p]: _, ...ideas } = (await settings(env)).wordingIdeas;
  await saveSetting(env, "wordingIdeas", ideas);
}
