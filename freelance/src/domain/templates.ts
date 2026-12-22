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

const PLACEHOLDER = /\{(\w+)\}/g;
export const fill = (t: string, vars: Record<string, string>) => t.replace(PLACEHOLDER, (_, k: string) => vars[k] ?? "");
export const placeholders = (t: string) => [...t.matchAll(PLACEHOLDER)].map((m) => m[1]!);
/** The template text as Meta wants it: {{1}}, {{2}}… */
export function metaText(p: Purpose) {
  let n = 0;
  return TEMPLATES[p].short.replace(PLACEHOLDER, () => `{{${++n}}}`);
}
export function fillParams(p: Purpose, params: string[]) {
  let n = 0;
  return TEMPLATES[p].short.replace(PLACEHOLDER, () => params[n++] ?? "");
}
