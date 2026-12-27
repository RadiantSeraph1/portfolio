import type { Purpose } from "./templates";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const BUTTON: Partial<Record<Purpose, string>> = {
  quote: "Read the quote", agreement: "Read and sign", invoice: "See the invoice and pay", reminder: "See the invoice and pay",
  receipt: "See your receipt", onboarding: "Open the list", milestone: "Review the work", handover: "Check the handover list",
};

/**
 * The branded email. Everything in it comes from the subject and body that were approved, so the design can't say
 * anything the text doesn't. No images: they are often blocked, and picture-heavy mail is more likely to be spam.
 */
export function emailHtml({ subject, body, purpose, code }: { subject: string; body: string; purpose?: Purpose; code?: string }) {
  // "Invoice INV-1: GHS 500.00" becomes a heading and a large figure.
  const amount = purpose && ["invoice", "reminder", "receipt"].includes(purpose) ? /^(.+?):? (GHS [\d,]+(?:\.\d+)?)(.*)$/.exec(subject) : null;
  const heading = code ? "Your sign-in code" : amount ? amount[1]! : subject;
  const figure = (value: string, after = "", spacing = "-.01em") =>
    `<p class="rule" style="margin:0 0 28px;padding:18px 0 20px;border-top:2px solid #1b1a17;border-bottom:1px solid #e4e1da;font-family:${FIGURE};font-size:44px;line-height:1.05;font-weight:700;letter-spacing:${spacing}">${esc(value)}${after ? `<span class="soft" style="display:block;margin-top:6px;font:16px/1.5 ${SANS};letter-spacing:0;color:#625d53">${esc(after)}</span>` : ""}</p>`;
  let button = purpose && BUTTON[purpose];
  const link = (u: string) => `<a class="ink" href="${u}" style="color:#1b1a17;font-weight:600;overflow-wrap:anywhere">${u}</a>`;
  const text = body.split(/\n{2,}/).filter((p) => p.trim()).map((p) => {
    if (code && p.includes(code)) return figure(code, "", ".12em");
    // The approved link, on a line of its own, is the button.
    const own = button ? /^([\s\S]*?)\n?(https?:\/\/\S+)\s*$/.exec(p) : null;
    if (own && (own[1] === "" || p.includes(`\n${own[2]}`))) {
      const label = button!, url = esc(own[2]!);
      button = undefined;
      return `${own[1] ? para(esc(own[1]).replace(/\n/g, "<br>")) : ""}<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 10px"><tr><td bgcolor="#d9a441" style="background:#d9a441;border-radius:6px"><a class="btn" href="${url}" style="display:inline-block;padding:14px 24px;font-weight:700;color:#1b1a17;text-decoration:none">${label}</a></td></tr></table><p class="soft" style="margin:0 0 24px;font-size:14px;color:#625d53">Opens ${esc(new URL(own[2]!).host)}</p>`;
    }
    return para(esc(p).replace(/\n/g, "<br>").replace(/https?:\/\/[^\s<]+/g, link));
  }).join("");
  return `<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(subject)}</title><style>
@media (prefers-color-scheme:dark){.page{background:#14120f!important}.band{background:#2b2720!important}.card{background:#1d1a16!important}.card,.ink{color:#efe9dd!important}.soft{color:#a59e91!important}.rule{border-top-color:#efe9dd!important;border-bottom-color:#2f2b25!important}.btn{color:#1b1a17!important}}
</style></head><body class="page" style="margin:0;padding:0;background:#f6f5f2"><div lang="en" dir="ltr"><table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f5f2"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font:16px/1.55 ${SANS}">
<tr><td class="band" bgcolor="#1b1a17" style="background:#1b1a17;padding:26px 28px 24px;font-family:${FIGURE};font-size:30px;line-height:.98;font-weight:700;color:#f4efe5">SAMUEL<br>MACLAR</td></tr>
<tr><td class="card" bgcolor="#ffffff" style="background:#ffffff;color:#1b1a17;padding:32px 28px 16px"><h1 style="margin:0 0 20px;font-size:24px;line-height:1.25;font-weight:700">${esc(heading)}</h1>${amount ? figure(amount[2]!, amount[3]!.trim()) : ""}${text}</td></tr>
<tr><td class="soft" style="padding:20px 28px;font-size:14px;color:#625d53">Samuel Maclar, full-stack developer<br><a class="soft" href="https://samuelmaclar.com" style="color:#625d53">samuelmaclar.com</a></td></tr>
</table></td></tr></table></div></body></html>`;
}
const FIGURE = "'Archivo Condensed','HelveticaNeue-CondensedBold','Arial Narrow','Roboto Condensed',Arial,sans-serif";
const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const para = (html: string) => `<p style="margin:0 0 16px">${html}</p>`;
