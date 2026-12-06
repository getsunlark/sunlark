# Sunlark Brand & Design Specification

## 1. Brand Identity
- **Brand Name:** Sunlark
- **Category:** Childcare Operations & Family App *(never "Childcare ERP")*
- **Tagline:** Warm classroom moments and inspection-ready daily care.
- **Voice & Tone:** Sunny, Straightforward, Dependable. Clear, plain-spoken language built for busy childcare directors, classroom teachers, and families. Zero AI clichés or inflated marketing jargon.

---

## 2. Color Palette
All text pairings meet **WCAG 2.1 AA (>= 5.2:1)** contrast.

| Token | Hex | Name | Usage |
| :--- | :--- | :--- | :--- |
| `--color-sl-primary` | `#0F4C5C` | Deep Morning Teal | Primary actions, headings, top bars, core brand anchor |
| `--color-sl-primary-hover` | `#166275` | Morning Teal Hover | Primary button hover state |
| `--color-sl-accent` | `#B84118` | Sunrise Persimmon | Secondary accent, highlights, alert emphasis |
| `--color-sl-sun` | `#F4B942` | Warm Honey Sun | Warm highlight & high-emphasis CTAs — **paired ONLY with `#14262B` or `#0F4C5C`, never as text on white or porcelain** |
| `--color-sl-canvas` | `#FDFBF6` | Sunlit Porcelain | Page canvas background |
| Card Surface | `#FFFFFF` | Pure White | Cards, forms, modals, and data tables |
| `--color-sl-ink` | `#14262B` | Deep Slate Ink | Primary body copy and high-contrast labels |
| `--color-sl-muted` | `#4B6066` | Slate Muted | Secondary labels, captions, helper copy |
| `--color-sl-line` | `#DCE5E6` | Soft Horizon Line | Card borders and table dividers |

### Classroom Tints
Used for age-group badges, room cards, and attendance groupings:
- **Infants:** `#FDF0E8` (`--color-sl-infant`)
- **Toddlers:** `#FEF6D8` (`--color-sl-toddler`)
- **Preschool:** `#E6F5F0` (`--color-sl-preschool`)
- **School-Age:** `#E7F1FA` (`--color-sl-schoolage`)

---

## 3. Typography
- **Display & Headings (`h1`, `h2`, `h3`):** `Bricolage Grotesque` (weights `600`, `700`, `800`; `letter-spacing: -0.025em`)
- **Body & UI:** `Plus Jakarta Sans` (weights `400`, `500`, `600`, `700`)
- **Codes & Identifiers:** `JetBrains Mono` (weights `500`, `700`) via `.sl-mono` for 8-character kiosk pairing codes, license numbers, and reference IDs
- **Financial & Compliance Numerals:** `font-variant-numeric: tabular-nums lining-nums` via `.sl-tabular` for live staff-to-child ratios, attendance counts, invoices, and double-entry ledgers

---

## 4. Brand Assets (`public/assets/`)
- `sunlark-icon.svg` — 512x512 vector app mark: `#0F4C5C` rounded square, `#F4B942` rising sun semicircle, `#FDFBF6` songbird silhouette with `#B84118` wing accent.
- `sunlark-wordmark.svg` — Horizontal lockup pairing the Sunlark icon with `"Sunlark"` in geometric bold typography (`#0F4C5C`).
- `sunlark-icon-512.png`, `sunlark-icon-192.png`, `sunlark-favicon.png` — Rasterized PNG icons (`512x512`, `192x192`, `64x64`) for PWA manifests and browser tabs.
- `sunlark-og.png` — `1200x630` Open Graph social card on `#0F4C5C` displaying the Sunlark icon, brand name, tagline, and Ohio DCY & PFCC readiness summary.

---

## 5. Two-Layer White-Label Boundary
Sunlark separates **platform surfaces** from **enrolled childcare center workspaces** so every center feels like its own home without losing platform consistency:

1. **Platform, Public & Auth Routes (100% Sunlark):**
   - Marketing home (`/`), onboarding (`/onboarding`), legal pages (`/privacy`, `/terms`), documentation (`/docs`), login (`/login`), signup (`/signup`), magic-link (`/auth/magic-link`), and family invite acceptance (`/join-family/[token]`) always present the Sunlark brand, palette, and assets.
2. **Enrolled Center Workspaces (Tenant-Branded):**
   - Authenticated portal, director operations, enrollment, application, kiosk, and receipt pages display the center's `org.name` and tagline (`settings.tagline`, defaulting to `Licensed Childcare Operations`).
   - **Logo & Monogram:** Renders the center's custom `settings.logoUrl` if configured; otherwise displays a crisp rounded-square initial monogram (`getOrgInitials(org.name)`) styled with the center's validated accent color.
   - **Contrast-Checked Accent (`resolveTenantAccent`):** Uses `settings.primaryColor` on the top license/capacity strip and center heading only when it is a valid `#RRGGBB` hex color achieving `>= 4.5:1` WCAG AA contrast against `#FFFFFF`; otherwise falls back safely to `#0F4C5C`.
   - **Platform Attribution:** Enrolled workspaces carry a quiet `"Powered by Sunlark"` footer link (`/`).
