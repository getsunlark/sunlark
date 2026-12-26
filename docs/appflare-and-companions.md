# Appflare Deployment & Hosted Companion Apps Runbook

This runbook covers two workflows:

1. **Self-hosting Sunlark via Appflare** (repository install, custom catalog, and preparing the official `appflare/catalog` PR).
2. **Deploying and wiring companion apps** alongside the managed `getsunlark.com` deployment on Cloudflare.

---

## Part 1 — Installing Sunlark via Appflare

Sunlark runs on **Astro 5.18**, **Cloudflare Workers**, **D1** (`DB`), **R2** (`DOCS_BUCKET`), and optional **Cloudflare Email Sending** (`EMAIL`). It ships with:

- [`.dev.vars.example`](../.dev.vars.example) — annotated secrets list with `(optional)` markers for Appflare's repository installer.
- [`appflare/appflare.jsonc`](../appflare/appflare.jsonc) — Appflare v1 catalog manifest ready for custom catalogs and the future official catalog PR.
- [`/api/health`](../src/pages/api/health.ts) — lightweight D1 readiness check (`200 { ok: true, db: "ready", version: "0.2.0", edition }` or `503 { ok: false, db: "not_ready" }`).
- [`/setup`](../src/pages/setup.astro) — director/admin-only readiness checklist (verifies bindings and secret presence without ever printing secret values).

### A. Install directly from GitHub (available now)

If you already run an Appflare instance, use its "Install from a repository" flow:

```text
https://<your-appflare-domain>/install/github/getsunlark/sunlark
```

Appflare reads `wrangler.jsonc` and `.dev.vars.example`:

1. **Provision resources:** Appflare creates the D1 database (`DB`), applies `migrations/` (`0000`–latest), and provisions the R2 bucket (`DOCS_BUCKET`).
   - **Requirement:** R2 must be enabled on the target Cloudflare account (note: Cloudflare's free R2 tier still requires a payment method on file).
2. **Configure secrets & vars:**
   - Generate `BETTER_AUTH_SECRET` (32+ chars / base64).
   - Generate `DOCUMENT_ENCRYPTION_KEY` (32-byte base64 for AES-256-GCM vault & integration encryption).
   - Generate `VAPID_PRIVATE_KEY` (32-byte unpadded base64url P-256 private key; `VAPID_PUBLIC_KEY` is derived automatically).
   - Set `APP_URL` to your deployed `https://` origin.
   - Skip optional secrets (`TWILIO_*`, `KINDERBRIDGE_*`, `STRIPE_*`) unless you need them.
3. **Workers Free-plan Email Caveat:**
   - Sunlark prefers the native Cloudflare `EMAIL` (`send_email`) binding.
   - On Workers Free or before verifying a sending domain in Cloudflare Email Service, `env.EMAIL.send()` can fail.
   - Set `RESEND_API_KEY` (and a Resend-verified `EMAIL_FROM`) so `src/lib/email.ts` **automatically falls back to the Resend REST API** whenever `env.EMAIL.send()` throws.
4. **Verify after deploy:**
   - Check `https://<your-domain>/api/health` returns HTTP `200` with `"db": "ready"`.
   - Visit `https://<your-domain>/signup` to create your first director account.
   - Sign in and open `https://<your-domain>/setup` to confirm every core check is green.

### B. Publishing a custom Appflare catalog (before 50 stars)

If you want to offer Sunlark as a one-click app to your own team or community before it lands in the official catalog:

1. Create a catalog repository from the `appflare/catalog` template (`TEMPLATE.md`).
2. Copy `appflare/appflare.jsonc` into `apps/sunlark/appflare.jsonc` and pin `source.sha` to a tagged release commit SHA.
3. Sign and publish the catalog `index.json` + Ed25519 public key JSON via GitHub Actions / Pages.
4. In Appflare, go to **Settings → Catalogs** and register your `index.json` URL with the corresponding `{ "keyId": "...", "publicKeyBase64": "..." }` public key.

### C. Official `appflare/catalog` PR checklist (at 50 GitHub stars)

Once `getsunlark/sunlark` reaches **50 GitHub stars**:

1. Pin `source.sha` in `appflare/appflare.jsonc` to the latest audited commit SHA on `main`.
2. Confirm `tagline` is `<= 80` characters with no trailing period (currently 72 chars).
3. Confirm `license` is `AGPL-3.0-only`, `plan` is `"free"`, `requires` includes `"r2"`, and `install.health.path` is `"/api/health"`.
4. Confirm `VAPID_PRIVATE_KEY` is **not** marked optional (required by Appflare's `vapid-public-key` derive rule for `VAPID_PUBLIC_KEY`).
5. Confirm `dist/_worker.js` total size is well under Appflare's **32 MiB** upload limit.
6. Confirm `npm ci --ignore-scripts && npm run build` succeeds on Linux CI (note: `esbuild` and `workerd` have install scripts in `package-lock.json`, but ship optional platform-specific binary packages so `--ignore-scripts` still resolves their binaries cleanly).
7. Open a PR copying `appflare/appflare.jsonc` to `apps/sunlark/appflare.jsonc` in `appflare/catalog`.

---

## Part 2 — Companion Apps on the Hosted `getsunlark.com` Account

Deploy these lightweight open-source companions on the same Cloudflare account (isolated in their own Workers/D1/R2/Analytics Engine bindings so they share no database or secret scope with Sunlark).

### Recommended Architecture & Subdomains

| Companion | Purpose | Suggested Hostname | Cloudflare Primitives | Sunlark Touchpoint |
| :--- | :--- | :--- | :--- | :--- |
| **Atalaya** or **StatusBeam** | Uptime monitoring & public status page | `status.getsunlark.com` | Worker, Cron Trigger, D1/KV | Polls `https://getsunlark.com/api/health` every 1–5 min |
| **Usage Guard Collector** | Cloudflare quota & spend surge alerts | internal / `ops-usage.getsunlark.com` | Worker, Cron Trigger, API Token (read-only) | Monitors D1 reads/writes, R2 ops/storage, Worker requests |
| **Counterscale** or **Edgemetry** | Cookieless web analytics | `analytics.getsunlark.com` | Worker, Analytics Engine | **Public marketing pages only** (never `/portal`, `/dashboard`, `/kiosk/`) |
| **ResolveHQ** | Support helpdesk & knowledge base | `support.getsunlark.com` | Worker, D1, R2, Email Routing | Routes `support@getsunlark.com` replies and KB links |
| **FeedLog** | Public roadmap & changelog | `feedback.getsunlark.com` | Worker, D1 | Linked from marketing footer & director release notes |
| **EmDash** | Astro marketing blog & state-compliance guides | `blog.getsunlark.com` | Worker (Astro), D1, R2 | Publishes OH/PA/TX compliance guides linking to `/signup` |
| **Cap Worker** | Privacy-friendly SHA-256 Proof-of-Work anti-spam | `cap.getsunlark.com` | Worker, KV/D1/DO | Optional verification on public `/signup`, `/enroll/[slug]`, `/apply/[slug]` |

### Wiring Notes

#### 1. Uptime & Status Page (Atalaya or StatusBeam)
- Configure HTTP checks against:
  - `https://getsunlark.com/api/health` — expect HTTP `200` and JSON `"ok": true, "db": "ready"`.
  - `https://getsunlark.com/` — expect HTTP `200`.
  - `https://getsunlark.com/login` — expect HTTP `200`.
- Set alert notifications to your ops email/Slack/Discord webhook so a `503` (`db: "not_ready"`) pages immediately after a bad migration.
- Link `https://status.getsunlark.com` from ResolveHQ and the marketing footer.

#### 2. Quota & Spend Surge Alerts (Usage Guard Collector)
- Create a **read-only** Cloudflare API token scoped to Account Analytics / D1 / R2 / Workers metrics (never reuse a deploy token).
- Alert on sudden spikes in:
  - D1 rows read/written (guards against unindexed queries or bot scraping).
  - R2 Class A/B operations and total stored bytes.
  - Worker CPU time and request volume.
- Note: Do **not** auto-disable the main Sunlark Worker on quota spikes — childcare check-in kiosks and emergency evacuation binders are safety-critical. Alert ops humans instead.

#### 3. Cookieless Web Analytics (Counterscale or Edgemetry)
- Deploy to `analytics.getsunlark.com` backed by Cloudflare Workers Analytics Engine (no cookies, no IP storage, no third-party ad pixels).
- **Strict privacy boundary:** Add the tracking snippet **only** to public marketing/docs/guide pages (and EmDash blog). **Never** load analytics scripts inside authenticated workspaces (`/dashboard`, `/portal`, `/attendance`, `/enrollment`, `/staff`, `/billing`, `/books`, `/settings`, `/kiosk/`, `/pay/*`, `/join-family/*`).

#### 4. Helpdesk & Knowledge Base (ResolveHQ)
- Route `support@getsunlark.com` via Cloudflare Email Routing into ResolveHQ.
- Keep `EMAIL_FROM` (e.g. `notices@getsunlark.com`) strictly separate from `support@getsunlark.com`, and set `replyTo` to the center's or support inbox so replies land in a human queue.
- Publish common director/parent troubleshooting articles (kiosk tablet pairing, iOS Home Screen Web Push install, IRS 2441 receipts, KinderConnect CSV import).
- **Data hygiene:** Never paste unredacted child medical records, SSNs, or API secrets into support tickets; direct centers to share only opaque `organizationId` or invoice numbers.

#### 5. Public Roadmap & Changelog (FeedLog)
- Deploy to `feedback.getsunlark.com` to collect state compliance-pack requests (e.g. next state after OH/PA/TX) and publish release notes for each Sunlark tag.
- Link new changelog entries directly to GitHub Releases and `docs/`.

#### 6. Marketing Blog & State-Compliance Guides (EmDash)
- EmDash is an Astro-native CMS running on Cloudflare Workers, D1, and R2 — matching Sunlark's stack.
- Deploy on `blog.getsunlark.com` (or route `/guides/*`) for SEO landing pages and state-by-state licensing checklists (Ohio DCY, Pennsylvania DHS OCDEL, Texas HHSC CCR).
- Keep EmDash completely isolated from Sunlark's `DB` and `BETTER_AUTH_SECRET`.

#### 7. Anti-Spam Proof-of-Work (Cap Worker)
- Cap uses browser-solved SHA-256 Proof-of-Work challenges with no cookies or invasive fingerprinting (avoiding false blocks on privacy browsers).
- Deploy to `cap.getsunlark.com` and gate **public unauthenticated write endpoints** first:
  - `/api/auth/magic-link` (prevents email bombing)
  - `/api/public/enroll` (public enrollment intake)
  - `/api/public/apply` (public job applications)
  - `/signup` account creation
- Keep the front-desk `/kiosk/` PIN flow completely free of CAPTCHA/PoW friction.
- Verify Cap tokens server-side with a short timeout; configure an explicit rate-limit fallback if `cap.getsunlark.com` is temporarily unreachable.

### Isolation Checklist Before Launching Companion Apps

- [ ] Every companion app has its **own** D1 database, R2 bucket, and signing secrets (never share `DB`, `DOCS_BUCKET`, `BETTER_AUTH_SECRET`, or `DOCUMENT_ENCRYPTION_KEY` with Sunlark).
- [ ] All companion admin UIs sit behind strong auth (Passkeys, 2FA, or Cloudflare Access).
- [ ] `status.getsunlark.com` monitors `/api/health` and alerts on non-`200` responses.
- [ ] Analytics scripts are excluded from all authenticated, kiosk, and family-facing routes.
- [ ] `support@getsunlark.com` delivers cleanly to ResolveHQ and test tickets send replies back via verified SPF/DKIM/DMARC.
