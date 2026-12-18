---
name: tutorial-building
description: Build a parent- or staff-facing, studio-narrated, cursor-following product tutorial MP4 for any feature in Sunlark (Astro 7 + Cloudflare Workers + D1 + Better Auth). Use when asked to create a parent tutorial, staff onboarding walkthrough video, or narrated product demo.
---

# Tutorial Building — Sunlark

Produces a polished, customer-facing **1920×1080 @ 30fps MP4** with:

- **Calm, wide-first camera direction** (`z = 1.0` for 70%+ of the runtime, gentle `1.18×–1.35×` push-ins on full cards) rendered from a 4K (`3840×2160`) CDP screencast (sharp text, sub-pixel `perspective` pan/zoom — never blurry VP8 `recordVideo`).
- **Synchronized neural voiceover** (`edge-tts`, `en-US-AvaMultilingualNeural` at `+2%`, two-pass EBU R128 loudness normalized) with frame-accurate `tpad` holds so every explanation breathes naturally.
- **2× supersampled RGBA caption pills** (with inline Apple Color Emoji support and per-cue `left`/`center`/`right` alignment to never cover active UI controls) plus muxed `mov_text` soft subtitles.
- **Automated + visual verification** (zero-jargon copy audit, `ffprobe` TV-range BT.709 `yuv420p`, loudness/silence checks, and contact-sheet / per-cue frame inspection).

> **Which video skill to use?**
>
> - **Parent- or staff-facing narrated tutorial** of a real ERP feature → **this skill (`tutorial-building`)**
> - **Engineering verification clip** (short silent clip proving a bug fix/claim) → `recorded-ui-test`
> - **Non-engineer QuickTime shooting script** for staff/volunteers → `feature-showcase-script`
> - **HTML/CSS/JS motion-graphics export** (title cards, Claude Design) → `design-video`

---

## Prerequisites

- **ffmpeg / ffprobe** on `PATH` (`brew install ffmpeg`)
- **uv** (`uv run --with edge-tts --with pillow ...`)
- **Playwright Chromium** (`channel: 'chromium'`, not headless shell, for `deviceScaleFactor` CDP screencasts)
- **macOS fonts** for caption rendering: `/System/Library/Fonts/HelveticaNeue.ttc` (fallback `SFNS.ttf`) and `/System/Library/Fonts/Apple Color Emoji.ttc`
- **Local Sunlark server** running via `bunx wrangler dev --port 8795` (against local D1 with migrations applied + `scripts/bootstrap-sunlark-demo.mjs` seeded data)

---

## Phase 1 — Storyboard & Zero-Jargon Script

Before touching Playwright or ffmpeg, write a **4–6 scene storyboard** (target total length: **30–60s**).

### Rules for Parent- & Staff-Facing Copy

1. **Zero engineering jargon** in BOTH spoken voiceover (`spoken`) AND caption pills (`cue_a` / `cue_b` / `captions.srt`).
   - **Never say:** `D1`, `SQLite`, `Cloudflare`, `Workers`, `Better Auth`, `Astro`, `database`, `DB`, `API`, `endpoint`, `409`, `SSR`, `DOM`, `reload`, `fixture`, `cookie`, `token`, `PWA`, `localStorage`, or internal route/branch names.
   - **Translate internals into parent/staff outcomes:** e.g., instead of _"authenticates with a kiosk token and writes to D1"_, say _"your child is signed in right away, and the classroom roster updates immediately."_
2. **One clear action + outcome per scene** (~4–10s per scene):
   - `spoken`: 1–2 warm, conversational sentences (`en-US-AvaMultilingualNeural` at `+2%` rate — calm, unhurried delivery matching `700ms` cursor glides). Spell out PINs or numbers naturally if needed for pronunciation (e.g. `"two four six eight"` for `2468`, `"form twenty-four forty-one"` for `Form 2441`).
   - `cue_a` / `cue_b`: Short, scannable caption pills (≤ ~65 chars per line, max 2 lines via `\n` in `cue_*_png_text`).
   - `split_word`: The exact word in `spoken` where the scene switches from `cue_a` (subclip 1) to `cue_b` (subclip 2).

---

## Phase 2 — Deterministic Local Environment (Astro 7 + Wrangler + D1)

Tutorials must be **repeatable and free of flaky state**:

1. **Run against local Wrangler (`bunx wrangler dev --port 8795`)** with the migrated local D1 database (`sunlark-db`) and `scripts/bootstrap-sunlark-demo.mjs`:
   - Admin account: `hannah@sunlarkdemo.example` / `SunlarkDemo2026!`
   - Parent account: `maya.brooks@example.com` / `ParentDemo2026!`
   - Kiosk Family PIN: `2468` (Brooks Family — Leo Brooks)
   - Public Enrollment URL: `/enroll/sunlark-demo`
   - Front Desk Kiosk URL: `/kiosk/` (pair the tablet first via `/api/kiosk/devices` + `/api/kiosk/pair`, or through Settings → Kiosk Devices)
   - Parent Portal URL: `/portal` (and tax receipts at `/receipts/[id]`)
2. **Keep demo data warm and realistic** — never expose real families' PII, SSNs, or live production data.
3. **Hide dev chrome before first paint** via `page.addInitScript(...)`:
   - Hide `astro-dev-toolbar` if ever running under `astro dev`.
   - Wait for `document.fonts.ready` before starting the recorder so fonts never swap mid-shot.

---

## Phase 3 — Capture 4K Source & Cursor-Followed Master

Use `.claude/skills/recorded-ui-test/assets/zoom-recorder.ts` + `cursor-overlay.ts` (or a standalone Node/Playwright recorder script using `CDP` `Page.startScreencast` with `1536×864` viewport + `--force-device-scale-factor=2.5` = `3840×2160` 4K frames):

- **Wide-first camera pacing**: keep `z = 1.0` for 70%+ of the runtime; use gentle `1.18×–1.35×` focus push-ins on cards, forms, and confirmations; always pull back to `wide` before scene boundaries so `tpad` holds settle on wide framing.
- Render the 4K recording directory to `1920×1080 @ 30fps`:
  ```bash
  node .claude/skills/recorded-ui-test/assets/render-zoom.mjs \
    /tmp/<tutorial>-build/raw-zoom \
    /tmp/<tutorial>-build/raw-cursor-follow.mp4
  ```
- For **portrait mobile** flows (e.g., parents filling out `/enroll/sunlark-demo` on a phone), record at mobile viewport (`390×844` @ `2.5x` or `3x`) and frame cleanly on a branded `1920×1080` canvas, or record in a crisp `1536×864` desktop/tablet browser view with `ZOOM_USE`.

---

## Phase 4 — Synchronized Voiceover, Pacing & Captions

1. **Inspect `marks.json`** from `render-zoom.mjs` (and optionally sample frames) to confirm exact `start_frame` and `end_frame` (`round(t * 30)`) for each scene's subclips.
2. **Write `tutorial_config.json`** in `/tmp/<tutorial>-build/tutorial_config.json`:

   ```json
   {
     "build_dir": "/tmp/kiosk-checkin-build",
     "raw_video": "/tmp/kiosk-checkin-build/raw-cursor-follow.mp4",
     "output": "tutorials/02-front-desk-kiosk-checkin.mp4",
     "extra_copies": [],
     "voice": "en-US-AvaMultilingualNeural",
     "rate": "+2%",
     "width": 1920,
     "height": 1080,
     "fps": 30,
     "footer_clearance_px": 24,
     "footer_height_px": 40,
     "scenes": [
       {
         "id": "scene1",
         "spoken": "At the front desk tablet, tap your four-digit family PIN to sign in.",
         "split_word": "sign",
         "split_offset_words": 0,
         "subclips": [[0, 60], [60, 130]],
         "cue_a": "Enter your 4-digit family PIN on the front desk tablet",
         "cue_b": "Tap Sign In to view your children",
         "cue_b_align": "center"
       }
     ]
   }
   ```

3. **Run the builder**:
   ```bash
   uv run --with edge-tts --with pillow python3 \
     .claude/skills/tutorial-building/assets/build_tutorial_video.py \
     --config /tmp/<tutorial>-build/tutorial_config.json
   ```

---

## Phase 5 — Independent Verification Gate (Never Skip)

Run the verification script and **inspect the rendered PNGs**:

```bash
uv run --with pillow python3 \
  .claude/skills/tutorial-building/assets/verify_tutorial.py \
  --build-dir /tmp/<tutorial>-build \
  --video tutorials/<name>.mp4
```

Verify every gate passes:

1. **Copy Audit**: `0` forbidden engineering jargon hits across spoken VO + `captions.srt`.
2. **Stream Audit (`ffprobe`)**: `h264`, `1920×1080`, `yuv420p` (`tv` / `bt709`), `30/1 fps`, `aac` `48000 Hz` `stereo`, `mov_text` (`eng`) soft subtitles, `abs(video_dur - audio_dur) <= 0.15s`.
3. **Audio Audit**: `mean_volume` between `-20.0 dB` and `-14.0 dB`, `max_volume <= -0.5 dB`, no unexpected dead-silent gaps.
4. **Camera Budget Check (`raw-zoom/camera.json`)**: `max(z) <= 1.65`, 70%+ of timeline at `z = 1.0`, no subclip cut while zoomed in.
5. **Visual Inspection**: Open `tutorial-sheet.png` and `tutorial_cue_*.png` to verify no caption pill covers an active button, input, or cursor click, and opening/closing frames are clean.
