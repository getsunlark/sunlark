---
name: recording-sunlark-walkthroughs
description: Record headless Chromium MP4 walkthrough proof videos for Sunlark UX-impacting PRs using Wrangler D1 demo data, auto-zoom capture, visual inspection, and gh --attach.
---

# Recording Sunlark Walkthroughs

Every PR that adds or changes user-facing UI/UX **must** include a recorded MP4 proof walkthrough attached directly to the PR (`gh pr edit --attach` or `gh pr comment --attach`). Pair this repo playbook with the recording assets in [`.claude/skills/recorded-ui-test/`](../../../.claude/skills/recorded-ui-test/SKILL.md).

## 1. Name the Claim

Write one falsifiable sentence before scripting:

> _"Doing X on `<route>` makes Y happen."_

Keep one claim per focused flow. For PRs touching multiple surfaces (e.g., public estimator, director enrollment, billing), walk each surface cleanly in sequence without filler.

## 2. Local Environment Setup (One Port Per Worktree)

Never commit real child, family, staff, or center PII. Always record against the local seeded `sunlark-demo` organization:

```bash
bun run db:migrate:local
bun run build
bunx wrangler dev --port 8796
```

*(Note: run `bunx wrangler dev` **without** `--bun` so Wrangler runs on Node.js; `bunx --bun wrangler dev` returns 503 due to `oven-sh/bun#39247`.)*

In a second shell (wait until `http://localhost:8796/docs` returns `200`):

```bash
ERP_URL=http://localhost:8796 bun run bootstrap:demo
```

Seeded demo accounts (from `scripts/bootstrap-sunlark-demo.mjs`):
- **Director / Admin:** `hannah@sunlarkdemo.example` / `SunlarkDemo2026!`
- **Parent Portal:** `maya.brooks@example.com` / `ParentDemo2026!`
- **Staff:** `clara@sunlarkdemo.example` / `StaffDemo2026!`
- **Public org slug:** `sunlark-demo` (e.g. `/enroll/sunlark-demo`, `/estimate/sunlark-demo`)

## 3. Author & Probe Headless First

Use [`tests/ui/walkthrough-helper.ts`](../../../tests/ui/walkthrough-helper.ts) (built on `playwright` + `.claude/skills/recorded-ui-test/assets/`):

- **Always run headless** (never launch headed Chromium on macOS).
- Hide non-claim chrome before first paint via `hideSunlarkChrome(context)` (`#sl-support-root`, `astro-dev-toolbar`).
- Wait for fonts & layout via `waitForPageReady(page)` (`load` + `document.fonts.ready`).
- Re-attach the cursor after full-page Astro MPA navigations (`installCursorOverlay(page)`).
- Assert **outcomes**, not triggers — and verify the assertion fails for the right reason before recording.
- Run once in plain mode (`WALKTHROUGH_BASE=http://localhost:8796 bun run tests/ui/walkthrough-<name>.ts`) before turning on `PW_VIDEO=1`.

## 4. Record Wide-First Auto-Zoom MP4

```bash
PW_VIDEO=1 \
  WALKTHROUGH_BASE=http://localhost:8796 \
  WALKTHROUGH_OUT=/tmp/pr-<num>-proof.mp4 \
  bun run tests/ui/walkthrough-<name>.ts
```

Framing rules (for `ZOOM_USE` `1536×864` @ `deviceScaleFactor: 2.5` → `3840×2160` source → `1920×1080` @ 30fps H.264):
- Keep **70%+ of runtime wide** (`z = 1.0`).
- Pass `{ zoom: false }` on `rec.click()` / `rec.type()` for routine navigation and inline edits.
- Use `rec.focus(locator, 1800, { zoom: 1.18, cursor: false })` sparingly for key readouts, followed by `await rec.hold(1500)` so the zoom-out completes cleanly.
- `renderZoomVideo(recordingDir, outMp4Path)` calls `node .claude/skills/recorded-ui-test/assets/render-zoom.mjs` and requires `ffmpeg` + `ffprobe` on `PATH`.

## 5. Visually Inspect Before Attaching

Use `generateInspectionFrames(mp4Path, sheetPngPath, lastFramePngPath)` to produce:
- A 5×5 contact sheet (`fps = Math.max(0.5, 25 / duration)`) spanning the entire clip.
- The true final frame (`-sseof -0.1`).

Open **both** PNGs and confirm: cursor visible, claim moment legible, no loading skeleton or unpainted frame, no clipped columns during zoom, and no real PII or dev chrome visible.

## 6. Attach to the PR with a Structured Claim Block

```bash
gh pr comment <number> --body-file /tmp/pr-<num>-proof.md \
  --attach '/tmp/pr-<num>-proof.mp4#PR <num> UX Walkthrough'
```

Or include in the PR body via `gh pr edit <number> --body-file body.md --attach ...`. Verify `gh pr view <number> --comments` (or `--json body`) contains a `github.com/user-attachments/assets/` URL.

Every proof comment must state:
1. **Claim** — the one-sentence observable change.
2. **Script & Commit** — `tests/ui/walkthrough-<name>.ts` and commit SHA.
3. **Environment** — base URL + seeded source (`sunlark-demo` local D1 via `bootstrap:demo`).
4. **Red Check** — what failed when you verified the assertion before fixing or with a mutation.
5. **Untested Boundary** — anything mocked, local-only, or outside this recording (e.g., remote D1 migration, Stripe webhook, physical kiosk tablet).

## 7. Keep the Worktree Clean

Stop the Wrangler server when done. Never commit `.mp4`, `.png`, `test-results/`, or `walkthrough-out/` artifacts (gitignored).
