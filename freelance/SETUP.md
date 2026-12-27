# Setting up Freelancer OS

Nothing here has been done yet. Work through it in order. Test mode comes first, and no real message or payment can happen until section 6.

| | Client side | Admin side |
|---|---|---|
| Production | freelance.samuelmaclar.com | admin.freelance.samuelmaclar.com |
| Test | freelance-test.samuelmaclar.com | admin.freelance-test.samuelmaclar.com |

## 1. Try it on your computer

Needs Node 22.12 or later.

```sh
cd freelance
npm install
npm run setup:admin     # choose an email and password, then add the key to your authenticator app
npm run dev
```

Open http://admin.localhost:8787 (you) and http://localhost:8787 (client). Every provider is a practice one. "Sent" messages, including sign-in codes, are stored in the `mock_outbox` table:

```sh
npx wrangler d1 execute DB --local --command "SELECT recipient, body FROM mock_outbox ORDER BY rowid DESC LIMIT 3"
```

`npm test` runs the whole sample project and the failure cases.

## 2. Cloudflare account

1. **Move the domain's DNS to Cloudflare.** Workers can only use a custom domain that is on Cloudflare. DNS is at Spaceship today. Add `samuelmaclar.com` in Cloudflare, compare the records it imports with the ones at Spaceship, and fix any difference. Set the records that point to Vercel to "DNS only". Only then change the nameservers at Spaceship. If a Vercel record is missed, your portfolio site goes down.
2. **Turn on R2** (private file storage). It asks for a payment card, and use beyond the free amount is charged. The app stops uploads at 8 GB of the free 10 GB. Also add a billing alert under **Manage Account > Billing**.
3. **Stay on the Workers Free plan.** The app is built to fit it, and nothing here upgrades it.

How it fits the free plan:

| Free limit | What the app does |
|---|---|
| 10 ms of processing per request | The whole app runs in a Durable Object, which gets 30 seconds. The Worker only passes requests to it, using about 1 ms |
| 50 database queries per request | Lists load all projects together. Scheduled work runs every minute, does what fits, and carries on the next minute. The tests fail if any request goes over |
| 10 GB of file storage | Files stream straight to storage, and uploads stop at 8 GB. **More > Connections** shows how much is used |
| 100,000 requests a day | One freelancer's clients should use a small part of this. At the limit Cloudflare returns errors until midnight UTC, and doesn't charge |

Measured on the test copy: the Worker used at most 1 ms a request, and the app inside the Durable Object up to 39 ms.

The Durable Object is created in Western Europe, beside the database. If you ever create the database somewhere else, change `locationHint` in `src/heavy.ts` before the first deploy.

## 3. Create the test and production copies

Do this once with `staging`. Repeat with `production` when you are happy.

```sh
npx wrangler login
npx wrangler d1 create freelancer-os-staging          # production: freelancer-os
npx wrangler r2 bucket create freelancer-os-staging   # production: freelancer-os
```

Put the database id it prints into `wrangler.jsonc` in place of `REPLACE_WITH_STAGING_ID` (or `REPLACE_WITH_PRODUCTION_ID`). Keep the bucket private: don't turn on its public URL.

```sh
npm run setup:admin -- staging     # uploads your sign-in and prints VAPID_PUBLIC_KEY
```

Put `VAPID_PUBLIC_KEY` in `wrangler.jsonc` under that environment, then:

```sh
npm run deploy:staging
```

The first deploy creates the two web addresses, their DNS records and a certificate for each one, including the longer `admin.` address. No paid certificate is needed. Open both in a browser and check the padlock before you repeat this for production.

## 4. Before the first client

- **Settings:** add your phone, MoMo and bank details, reminder days and spending limits.
- **Agreement terms:** the starter terms are not legal advice. Have someone qualified in Ghana read them, edit them, then mark them as reviewed. Agreements can't be sent until you do.

## 5. Connect the providers

Add each key as a secret. The command asks for the value, so it is never saved in a file:

```sh
npx wrangler secret put RESEND_API_KEY --env production
```

Keys are never put in `wrangler.jsonc`, in chat or in a Shortcut. **More > Connections** in the app shows what is still missing.

### Email: Resend

The free plan allows 100 emails a day and 3,000 a month, counting received ones. The app stops client messages at 80 a day, which leaves room for sign-in codes and replies. You can change that in Settings.

1. Add `samuelmaclar.com` in Resend, with receiving on. Copy the DNS records it gives you into Cloudflare. The domain has no mail records today, so receiving won't replace an existing mailbox.
2. Add a webhook to `https://freelance.samuelmaclar.com/webhooks/resend` for `email.delivered`, `email.bounced`, `email.failed`, `email.suppressed`, `email.complained` and `email.received`.
3. Secrets: `RESEND_API_KEY` (full access, which reading replies needs), `RESEND_WEBHOOK_SECRET`, and `FORWARD_TO` (the Gmail address that should get replies).

### Payments: Paystack

1. Webhook URL: `https://freelance.samuelmaclar.com/webhooks/paystack`.
2. Secret: `PAYSTACK_SECRET_KEY`. Test copies accept only `sk_test_` keys and production accepts only `sk_live_` keys.
3. If your dashboard gives the webhook its own signing secret (`whsec_...`), add it as `PAYSTACK_WEBHOOK_SECRET`. Without it, the older signature is checked instead.

### SMS: mNotify

1. Get a sender ID approved for ordinary messages, and one approved for one-time codes. Codes sent under an ordinary sender ID are refused.
2. Check the current price per SMS and set your monthly limit in Settings.
3. Secret: `MNOTIFY_API_KEY`. In `wrangler.jsonc`: `SMS_SENDER` and `SMS_OTP_SENDER`.
4. To sign in to the admin side with a texted code, and get a text at each sign-in, add the secret `OWNER_PHONES` (your numbers, separated by commas) and set `SMS_ALERT_SENDER` to an approved ordinary sender ID.
5. To give someone else admin access, add them to the secret `TEAM` (the format is in `src/env.ts`). Taking them out ends their access at once.

mNotify reaches Ghana, Senegal and Côte d'Ivoire only. The app refuses other numbers.

### WhatsApp: Meta Cloud API

1. Create a Meta app with WhatsApp, add your number, and make a permanent system-user token.
2. Webhook URL: `https://freelance.samuelmaclar.com/webhooks/whatsapp`, with the `messages` field.
3. Secrets: `META_ACCESS_TOKEN`, `META_APP_SECRET`, and `META_VERIFY_TOKEN` (any long random text, the same in Meta and here). In `wrangler.jsonc`: `WHATSAPP_PHONE_ID`.
4. Submit the templates shown in **More > Connections**, word for word, and tick each once approved. Also create an Authentication template called `sign_in_code` with a copy-code button.
5. Check Meta's current message prices for Ghana.

Until then, "Send it yourself instead" opens WhatsApp with the approved text filled in.

## 6. Go live

Switch one provider at a time from `"off"` to `"live"` in `wrangler.jsonc` (`EMAIL_MODE`, `PAYSTACK_MODE`, `SMS_MODE`, `WHATSAPP_MODE`), run `npm run deploy:production`, and check it before the next. Email goes first, because clients need it to sign in.

Try each on the test copy first, with yourself as the client:

- [ ] Email arrives, isn't in spam, and a reply reaches your Gmail
- [ ] A Paystack test payment gives a receipt. Leaving the page without paying doesn't
- [ ] SMS and WhatsApp arrive and later show as delivered
- [ ] On your iPhone: open the admin side in Safari, Share, Add to Home Screen, sign in, then **More > Phone alerts** and send a test. Tapping it opens the right page
- [ ] Each Shortcut in **More > Apple Shortcuts** works, and stops working when you revoke its key

## If something goes wrong

- **Lost phone:** sign out everywhere from **More**, revoke its Shortcut key, and run `npm run setup:admin -- production` for a new password and authenticator key. Alerts then need the new `VAPID_PUBLIC_KEY`, a deploy, and turning on again.
- **Stop all messages of one kind:** set that provider to `"off"` and deploy.
- **Restore the database:** `npx wrangler d1 time-travel --help`.
- **Logs:** `npx wrangler tail --env production`.

## Claude and ChatGPT

Each admin links their own account under **More > Claude and ChatGPT**. No AI key is needed. Claude and ChatGPT reach the app at `ADMIN_ORIGIN/mcp`, sign in through the normal admin sign-in, and act as that person.

- Each environment needs a KV namespace bound as `OAUTH_KV`: `npx wrangler kv namespace create <name>`, then put its id in `wrangler.jsonc`.
- Only `claude.ai`, `claude.com` and `chatgpt.com` can be linked. The list is `APPS` in `src/ai/connect.tsx`.
- The tools are in `src/ai/mcp.ts`. Confirming payments, refunds, payment details, signing, and sign-in are left out on purpose.
- It needs https, so it can't be linked from plain `npm run dev`.
