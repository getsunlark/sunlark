---
name: feature-showcase-script
description: Generate a non-engineer shooting script and demo account instructions for staff- or volunteer-recorded Sunlark highlight reels. Use when preparing a manual QuickTime recording session.
argument-hint: '<feature or audience>'
disable-model-invocation: true
---

# Feature Showcase Script — Sunlark

Generates a clear, non-engineer-friendly Markdown shooting script for recording highlight clips of Sunlark features (Parent Enrollment, Front Desk Kiosk, Parent Portal, Admin Roster, Billing, or Bookkeeping) using macOS QuickTime Player.

## Step 1 — Confirm Demo Environment & Accounts

Never record against a live production database with real families' data. Use a dedicated demo/staging center (`Sunlark Early Learning` demo seed):

- **Director/Admin login (`/login`)**: `hannah@sunlarkdemo.example` (demo seed password)
- **Parent Portal login (`/login` → `/portal`)**: `maya.brooks@example.com` (demo seed password)
- **Public Enrollment**: `/enroll/sunlark-demo`
- **Front Desk Kiosk**: `/kiosk/` (paired tablet, Family PIN `2468`)

Verify the seeded data actually supports every scene before writing the script.

## Step 2 — Write the Shooting Script

Produce `tutorials/showcase-script-{date}.md` with:

1. **How to record your screen** — QuickTime Player → File → New Screen Recording → select browser window → Start Recording → save clips as `NN-feature-slug.mov`.
2. **Demo credentials** — Keep live production passwords out of committed files; reference demo seed credentials or send staging credentials separately.
3. **One scene per feature**, each with:
   - Title + one-sentence parent/staff benefit to say out loud
   - Exact starting URL
   - Numbered click path naming the exact buttons and labels on screen
   - Visual pause point (what to hover or hold on for 2 seconds)
   - Target clip length (15–30 seconds)
4. **Post-production** — Optionally polish into a narrated MP4 using the `tutorial-building` skill.

$ARGUMENTS
