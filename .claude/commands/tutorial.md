---
description: Build a polished, studio-narrated 1920x1080 tutorial MP4 for a Sunlark feature using the tutorial-building and recorded-ui-test skills.
argument-hint: '<feature description or route, e.g. "parent online enrollment /enroll/sunlark-demo">'
---

Build a customer-facing, studio-narrated, cursor-following **1920×1080 @ 30fps MP4** tutorial video for Sunlark (`Astro 7 + Cloudflare Workers + D1 + Better Auth`).

## Workflow

1. **Read the skills first**:
   - `.claude/skills/tutorial-building/SKILL.md`
   - `.claude/skills/recorded-ui-test/SKILL.md`
2. **Storyboard & Zero-Jargon Script**:
   - Plan 4–6 scenes (30–60s total) in warm, parent- or staff-friendly language with zero engineering jargon.
3. **Start Local ERP Server**:
   - Ensure the local Wrangler dev server is running (`bunx wrangler dev --port 8790`) against local D1 with seeded demo data.
4. **Capture 4K CDP Screencast & Render Cursor-Follow Master**:
   - Drive the real UI in headless Chromium (`channel: 'chromium'`, `1536×864`, `--force-device-scale-factor=2.5`) using `.claude/skills/recorded-ui-test/assets/zoom-recorder.ts` and `cursor-overlay.ts`.
   - Render with `node .claude/skills/recorded-ui-test/assets/render-zoom.mjs <raw-zoom-dir> <raw-cursor-follow.mp4>`.
5. **Synthesize Voiceover, Captions & Final MP4**:
   - Build the final narrated MP4 into `tutorials/<slug>.mp4` via:
     ```bash
     uv run --with edge-tts --with pillow python3 \
       .claude/skills/tutorial-building/assets/build_tutorial_video.py \
       --config /tmp/<slug>-build/tutorial_config.json
     ```
6. **Verify & Visually Inspect**:
   - Run `.claude/skills/tutorial-building/assets/verify_tutorial.py` and visually inspect `tutorial-sheet.png` and cue frames before finishing.
7. **Clean Up**:
   - Shut down any temporary dev server started for recording.

Feature requested: $ARGUMENTS
