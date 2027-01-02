# Turning on paid subscriptions

Everything here is built and tested but off. Until step 6, customers see the
"email us to upgrade" panel, and the billing function answers `not_configured`.

Do the steps in this order; each one is safe with whatever came before it.

1. **Stripe account.** Finish business verification and payouts in the Tax Deed
   Radar Stripe account (stripe.com). Identity, tax and bank details are entered
   there by the owner and nowhere else.
2. **Prices.** The account needs exactly one active recurring price at **$297 per
   month** and one at **$997 per year**, in US dollars. Checkout finds them by
   amount and refuses to open if they don't match what the site says. If there are
   ever two prices with the same amount, set `STRIPE_PRICE_MONTHLY` /
   `STRIPE_PRICE_YEARLY` in step 5. Turn off the two old payment links
   (buy.stripe.com/...), which bypass this checkout.
3. **Database.** Apply `supabase/migrations/20270102060000_safe_saves.sql`, then
   `20270102060100_stripe_billing.sql`. Both only add columns, a trigger and
   functions and tighten permissions; the app version already live keeps working.
   **This must happen before the app is deployed**, because the new app reads the
   new `rev` column.
4. **Functions.** Deploy `billing`, `stripe-webhook` and `analyze-property`, all
   with JWT verification off (each checks its caller itself).
   Before this, add the sandbox's `sk_test_` key as the GitHub repository secret
   `STRIPE_SANDBOX_KEY` and run "Stripe sandbox test": the real functions against real
   Stripe with test money.
5. **Secrets and webhook.** In Stripe, add a webhook endpoint (payload format
   **Snapshot**, not Thin) for
   `https://refjpdposfqlihsfbrri.supabase.co/functions/v1/stripe-webhook` with the events
   `checkout.session.completed`, `customer.subscription.created`, `.updated` and
   `.deleted`. In Supabase, under Edge Functions > Secrets, set
   `STRIPE_WEBHOOK_SECRET` (that endpoint's signing secret) and `STRIPE_SECRET_KEY`
   (a restricted key with write access to Checkout Sessions, Customers and Customer
   portal, and read access to Prices and Subscriptions).
   In Stripe's billing settings, under failed payments, choose to **cancel the
   subscription** once all retries fail. Left at "past due", a customer whose card
   never works again would keep access.
6. **Switch on.** Set `PAYMENTS_LIVE = true` in `dashboard/index.html` and merge.
   Merging to `main` deploys the site.
7. **Prove it.** Subscribe with a real card on a fresh account, check Settings
   shows the renewal date, cancel under Manage billing, then refund it in Stripe.

To switch off again: set `PAYMENTS_LIVE = false` and merge. Existing subscribers
keep their access, and the webhook keeps working.

## How access follows Stripe

| Stripe says | The account has |
| --- | --- |
| active, trialing | Full access |
| past_due (card failed, Stripe is retrying) | Full access, with a notice to update the card |
| active, cancels at period end | Full access until that date |
| canceled, unpaid, incomplete | Free, if the access came from Stripe |

- The webhook treats an event as a nudge and re-reads the subscription, so repeated
  or out-of-order events are harmless. Any failure returns 500 and Stripe retries.
- Access given by hand (comps, the demo) is never charged and never switched off.
- A refund alone does not end access. Cancel the subscription in Stripe as well.

## Saving at the same time

Each saved row has a revision number the server advances. The app re-reads the row,
applies only its own change, and writes only if the revision hasn't moved; otherwise
it tries again. Different changes by two people are all kept. If two people change
the very same field at the same moment, the later save wins.

## Tests

- `tests/*.cjs`, `tests/browser`: app logic with everything faked (`app-session-tests.yml`).
- `tests/backend`: the real app and functions on a throwaway local Supabase, with a
  stand-in Stripe (`backend-tests.yml`). Runs on every pull request, holds no
  credentials, and refuses to run against anything but the local machine.
- Checked by hand in Stripe's own sandbox on Jan 2, 2027: both prices, the customer,
  the checkout page (amount, renewal wording), the portal configuration and session,
  a paid start, an automatic $297 renewal, a declined first payment (`incomplete`), a declined renewal
  (`past_due`), cancel at period end, and the end (`canceled`). Every status and
  field matches what the code reads.
- `stripe-sandbox.yml`: the two functions against that sandbox, with webhooks Stripe
  sends itself. Waits for the `STRIPE_SANDBOX_KEY` secret. A card typed on Stripe's
  page is the one step left for a person.
