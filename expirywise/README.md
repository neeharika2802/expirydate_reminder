# ExpiryWise

ExpiryWise is a personal product-expiry tracker. This version has a quieter, editorial-style interface, Supabase email/password accounts, private cloud-synced product records, label scanning (OCR), and scheduled web-push reminders.

## What is included

- Email/password sign-up and sign-in with Supabase Auth.
- Each signed-in user sees only their own products (enforced with PostgreSQL Row Level Security).
- Product records are stored in Supabase, not only in the browser.
- Tesseract.js scans product-label photos for a possible expiry date. The user must verify the date.
- Web Push subscription registration through the browser service worker.
- A Supabase Edge Function sends reminders 7, 3, and 1 day before expiry, and on the expiry date.

## 1. Install the app

Requirements: Node.js 18+ and npm.

```bash
npm install
```

## 2. Create and configure Supabase

1. Create a project at [supabase.com](https://supabase.com/).
2. In **Project Settings → API**, copy the Project URL and the `anon` / publishable key.
3. Copy `.env.example` to a new file named `.env` in the project root. Fill in:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_SUPABASE_ANON_OR_PUBLISHABLE_KEY
VITE_VAPID_PUBLIC_KEY=YOUR_VAPID_PUBLIC_KEY
```

4. Open **SQL Editor** in the Supabase dashboard and run all of `supabase/schema.sql`.
5. In **Authentication → URL Configuration**, set the Site URL to your deployed website URL. For local development, add `http://localhost:5173` to the Redirect URLs.
6. Email confirmation may be enabled by default. If it is, users must click the confirmation email before signing in. Configure SMTP for production rather than relying on Supabase's test email service.

The frontend uses only the anon/publishable key. **Never put the Supabase service-role key in `.env` or frontend code.**

## 3. Generate Web Push keys

Install the Web Push command-line utility once, then generate a VAPID key pair:

```bash
npx web-push generate-vapid-keys
```

Copy the public key into `VITE_VAPID_PUBLIC_KEY` in `.env`. Keep the private key secret; it is used only by the Edge Function.

## 4. Deploy the notification function

Install the Supabase CLI and sign in, then link this folder to your Supabase project:

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
```

Set the Edge Function secrets (use your actual values):

```bash
supabase secrets set VAPID_PUBLIC_KEY="YOUR_VAPID_PUBLIC_KEY" VAPID_PRIVATE_KEY="YOUR_VAPID_PRIVATE_KEY" VAPID_SUBJECT="mailto:you@example.com"
```

Deploy the function:

```bash
supabase functions deploy send-expiry-notifications --no-verify-jwt
```

The function checks for the service-role bearer token itself. Supabase provides `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to deployed Edge Functions.

## 5. Schedule daily reminders

In the Supabase Dashboard, open **Edge Functions → send-expiry-notifications → Schedules** (or the Cron section for scheduled Edge Function invocations) and create a daily schedule, for example `0 3 * * *` (03:00 UTC).

The scheduled invocation must send a POST request with this header:

```text
Authorization: Bearer YOUR_SUPABASE_SERVICE_ROLE_KEY
```

Do not expose that key in the website. The scheduler/secret store must keep it server-side. If your dashboard's schedule form automatically authenticates function invocations, use its service-role/secret option. If it does not, configure a `pg_cron` + `pg_net` job that reads the service-role key from Supabase Vault and invokes the function; never paste the key into client code or commit it to this repository.

## 6. Run locally

After creating `.env`:

```bash
npm run dev
```

Open the local URL printed by Vite. Use `http://localhost` for local testing; deployed push notifications require HTTPS. Sign up, verify your email if confirmation is enabled, sign in, add products, then choose **Turn on reminders** and allow notifications in the browser.

## Notes and limitations

- Browser push notifications require permission, a supported browser, and HTTPS (localhost is allowed for development). A reminder is sent only to devices where the user enabled push.
- The scheduled Edge Function runs once daily. A reminder is sent on the configured days and is deduplicated per product/day.
- If a user signs in on multiple devices, each device should enable reminders separately.
- OCR is a helper, not a guarantee. It can confuse manufacturing and expiry dates. Always verify the date printed on the product.
- Product label photos are currently used locally for OCR and are not uploaded or retained in cloud storage.
- For production, configure a real SMTP provider, add a privacy policy, and test account recovery and notification delivery on your target browsers.
