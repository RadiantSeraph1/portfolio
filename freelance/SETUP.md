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
2. **Turn on R2** (private file storage). It asks for a payment card.
3. **Use the Workers Paid plan.** The free plan allows 10 ms of processing per request, which password checks and PDFs can exceed.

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

The first deploy creates the two web addresses and their certificates.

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
