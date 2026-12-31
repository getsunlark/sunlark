<p align="center">
  <a href="https://getsunlark.com">
    <img src="./public/assets/sunlark-og.png" alt="Sunlark — Warm classroom moments and inspection-ready daily care" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/getsunlark/sunlark/actions/workflows/ci.yml"><img src="https://github.com/getsunlark/sunlark/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL%20v3-0F4C5C?style=flat-square" alt="License: AGPL-3.0" /></a>
  <a href="https://getsunlark.com"><img src="https://img.shields.io/badge/Managed%20Cloud-getsunlark.com-B84118?style=flat-square" alt="Managed Cloud" /></a>
  <img src="https://img.shields.io/badge/Runtime-Cloudflare%20Workers%20%2B%20D1%20%2B%20R2-F4B942?style=flat-square&logo=cloudflare&logoColor=0F4C5C" alt="Cloudflare Workers + D1 + R2" />
  <img src="https://img.shields.io/badge/Framework-Astro%207.4-0F4C5C?style=flat-square" alt="Astro 7.4" />
  <img src="https://img.shields.io/badge/Runtime-Bun%201.4%2B-F4B942?style=flat-square&logo=bun&logoColor=0F4C5C" alt="Bun 1.4+" />
</p>

<p align="center">
  <a href="https://www.youtube.com/@getsunlark"><img src="https://img.shields.io/badge/YouTube-%40getsunlark-B84118?style=flat-square&logo=youtube&logoColor=white" alt="YouTube @getsunlark" /></a>
  <a href="https://www.instagram.com/getsunlark/"><img src="https://img.shields.io/badge/Instagram-%40getsunlark-0F4C5C?style=flat-square&logo=instagram&logoColor=white" alt="Instagram @getsunlark" /></a>
  <a href="https://www.threads.com/@getsunlark"><img src="https://img.shields.io/badge/Threads-%40getsunlark-14262B?style=flat-square&logo=threads&logoColor=white" alt="Threads @getsunlark" /></a>
  <a href="https://www.pinterest.com/getsunlark/"><img src="https://img.shields.io/badge/Pinterest-%40getsunlark-B84118?style=flat-square&logo=pinterest&logoColor=white" alt="Pinterest @getsunlark" /></a>
  <a href="https://x.com/getsunlark"><img src="https://img.shields.io/badge/X-%40getsunlark-14262B?style=flat-square&logo=x&logoColor=white" alt="X @getsunlark" /></a>
  <a href="https://www.reddit.com/user/getsunlark/"><img src="https://img.shields.io/badge/Reddit-u%2Fgetsunlark-0F4C5C?style=flat-square&logo=reddit&logoColor=white" alt="Reddit u/getsunlark" /></a>
</p>

# Sunlark

**Open-source childcare operations, compliance, billing, and family engagement platform (AGPL-3.0).**

Built on **Astro 7.4**, **Bun**, **Cloudflare Workers**, **Cloudflare D1 (SQLite)**, **Cloudflare R2**, **Drizzle ORM 0.45**, **Better Auth 1.7**, **Zod 4.6**, and **Tailwind CSS 4.3** — designed for independent licensed childcare centers, family childcare providers, and Montessori/faith-based/nonprofit schools.

- **Self-Hosted Open Source:** Deploy free on your own Cloudflare account (`Workers + D1 + R2`) with zero license keys or paywalls (`SUNLARK_EDITION="self_hosted"`).
- **Managed Cloud:** Prefer zero-ops hosting with managed email, SMS, encrypted backups, and automatic state-rule updates? Visit **[https://getsunlark.com](https://getsunlark.com)**.

> **Tech Stack Versions:** Astro `7.4` (`@astrojs/cloudflare` `14.4`) · Bun `1.4+` · Wrangler `4.171` · Drizzle ORM `0.45` · Better Auth `1.7.29` · Zod `4.6` · Tailwind CSS `4.3` · TypeScript `6.0` · `bun:test` · Playwright `1.65`

**Contributing & State Requests:** PRs and AI-assisted contributions are welcome under [CONTRIBUTING.md](./CONTRIBUTING.md) and [AI_POLICY.md](./AI_POLICY.md).
Center directors and contributors wanting another state's licensing rules can open a State Pack Request issue or follow [Adding a State Compliance Pack](./docs/adding-a-state.md).

---

## Key Features

- **Live Classroom Ratios & Capacity (`/dashboard`):** Real-time staff-to-child ratios updated automatically by front-desk check-ins and staff clock-ins, powered by your center's state compliance pack.
- **Multistate Compliance Packs & Custom Ratios:** Built-in regulatory presets for **Ohio (DCY)**, **Pennsylvania (DHS OCDEL)**, **Texas (HHSC CCR)**, and **Generic / Custom US** (with per-classroom ratio and group-size overrides in Settings). Want to add another state? See [Adding a State Compliance Pack](./docs/adding-a-state.md).
- **Zero-Trust Front-Desk Kiosk PWA (`/kiosk/`):** Installable tablet check-in app paired via a revocable 8-character one-time code (`HttpOnly; SameSite=Strict` cookie). Families check in with a 4-digit PIN; restricted-pickup alerts are enforced; director pages, billing, and books stay completely locked out.
- **Online Enrollment & Family Portal (`/enroll/[slug]`, `/portal`):** Public online intake applications, director approval queue, 30-day immunization tracking, versioned signed attendance schedules, Today at School daily care logs & opt-in photo sharing (Family Circle), and printable IRS Form 2441 tax receipts (`/receipts/[id]`).
- **Ohio KinderConnect & PFCC Auditing (`/attendance`):** Weekly KinderConnect CSV import with automatic late-pickup detection, 60-minute strike tracking, PFCC 0-hour copayment waivers (OAC 5180:6-1-09), and a certified KinderBridge API adapter.
- **Emergency Grab-and-Go Binder & Compliance (`/emergency-binder`, `/staff`):** One-click printable evacuation binder, DCY 01299 incident logs, fire/tornado/lockdown drill records, staff OPR/BCI/FBI/CPR clearance tracking, and State Inspection & Payroll CSV exports.
- **Billing & Double-Entry General Ledger (`/billing`, `/books`):** Automated weekly tuition runs, double-entry journal (`SUM(Debits) === SUM(Credits)`), expense tracking, and CPA/QuickBooks CSV exports.
- **Encrypted Document Vault:** AES-256-GCM encrypted document and compliance-photo storage in Cloudflare R2 (`DOCS_BUCKET`), plus self-serve center logo uploads (`/api/tenant/logo`).

---

## Self-Hosted Quickstart (< 10 Minutes on Cloudflare)

### Prerequisites
- **[Bun](https://bun.sh/) `1.4+`** (`Node.js >=22.23.4` optional for standalone CLI wrappers)
- A free or paid **[Cloudflare](https://dash.cloudflare.com/)** account (`bunx wrangler login`)

### 1. Clone & Install

```bash
git clone https://github.com/getsunlark/sunlark.git
cd sunlark
bun install
```

### 2. Local Development & Demo Center

Apply the D1 schema locally and start the dev server:

```bash
bun run db:migrate:local
bun run dev
```

Open `http://localhost:4321/signup` to create your first director account and configure your center.

Want a pre-seeded demo center (*Sunlark Early Learning*, Columbus, OH) with sample Private Pay & PFCC families, staff clearances, care logs, billing, and a kiosk pairing code? Build and run Wrangler locally, then run the demo bootstrap script:

```bash
bun run build
bunx wrangler dev --port 8795
# In another terminal:
bun run bootstrap:demo
```

### 3. Deploy to Your Own Cloudflare Account

1. **Create a D1 database and R2 bucket:**
   ```bash
   bunx wrangler d1 create sunlark-db
   bunx wrangler r2 bucket create sunlark-docs
   ```
2. **Update `wrangler.jsonc`:**
   - Replace `database_id` (`"00000000-0000-0000-0000-000000000000"`) with the ID printed by `wrangler d1 create`.
   - Set `"APP_URL"` to your production URL (e.g. `"https://portal.yourcenter.org"`).
   - Keep `"SUNLARK_EDITION": "self_hosted"` (the default — all center features are unlocked with no Stripe billing gates).
3. **Set your required auth secret:**
   ```bash
   openssl rand -base64 32 | bunx wrangler secret put BETTER_AUTH_SECRET
   ```
4. **Apply remote migrations and deploy:**
   ```bash
   bun run db:migrate:remote
   bun run deploy
   ```

---

## Optional Environment Variables & Secrets

Self-hosted Sunlark works out of the box with just `BETTER_AUTH_SECRET`, D1 (`DB`), and R2 (`DOCS_BUCKET`). Configure these optional secrets via `bunx wrangler secret put <NAME>` (or `.dev.vars` locally) when needed:

| Variable | Purpose |
| :--- | :--- |
| `BETTER_AUTH_SECRET` | **Required in production.** 32+ char signing secret for Better Auth sessions. |
| `APP_URL` / `BETTER_AUTH_URL` | Canonical origin for auth callbacks and magic-link emails. |
| `DOCUMENT_ENCRYPTION_KEY` | Enables AES-256-GCM encryption at rest for R2 vault documents & incident/drill evidence photos. |
| `EMAIL_FROM` / `EMAIL_FROM_NAME` | Sender address and display name for transactional emails (uses Cloudflare `EMAIL` binding by default). |
| `RESEND_API_KEY` | Optional Resend API key fallback when Cloudflare Email Sending (`EMAIL`) is not bound. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID` | Recommended for Parent Portal 6-digit SMS login codes via Twilio Verify v2 (no A2P 10DLC campaign wait). |
| `TWILIO_FROM_NUMBER` | Optional Programmable SMS sender number fallback when `TWILIO_VERIFY_SERVICE_SID` is not set (and for parent SMS alerts). |
| `KINDERBRIDGE_API_URL`, `KINDERBRIDGE_PROVIDER_ID`, `KINDERBRIDGE_API_KEY` | Enables live KinderBridge API sync for Ohio CCTAP providers. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*` | Only needed for Managed Cloud SaaS billing (`SUNLARK_EDITION="cloud"`). |

---

## Testing & Verification

```bash
bun run check
```

(`bun run check` runs governance & skills checks, static API auth checks, `astro check`, `tsc --noEmit`, `TZ=UTC bun test tests/unit`, `astro build`, and client-bundle secret/leak checks.)

Full-stack E2E and Playwright browser suites (`bun run test:e2e`, `bun run test:ui`) target a running local Wrangler server on `http://localhost:8794` (or `ERP_TEST_URL`).

---

## Documentation

Role-based operations manuals live in [`docs/`](./docs/README.md):

- [Center Director / Administrator Guide](./docs/director-guide.md)
- [Employee / Teacher Guide](./docs/employee-guide.md)
- [Parent / Family Guide](./docs/parent-guide.md)
- [Owner, CPA & State Licensing Inspector Guide](./docs/owner-cpa-inspector-guide.md)
- [Adding a State Compliance Pack](./docs/adding-a-state.md) (contributor guide)

---

## License & Trademarks

- **Source Code:** Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](./LICENSE).
- **Trademarks:** The **Sunlark** name, songbird logo, and `getsunlark.com` marks are governed by [TRADEMARK.md](./TRADEMARK.md).
- **Security:** Report vulnerabilities privately per [SECURITY.md](./SECURITY.md).
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md).
