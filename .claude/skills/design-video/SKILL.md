---
name: design-video
description: Render an HTML/CSS/JS motion-graphics animation (e.g., branded intro/outro cards or Claude Design exports) to a frame-perfect MP4/WebM/GIF.
argument-hint: '<path/to/animation.html> [--out file] [--fps N] [--format mp4|webm|gif] [--scale 2]'
disable-model-invocation: true
---

# Render an HTML Animation to Video — Sunlark

Turns a timeline-driven HTML/CSS/JS animation (such as a Sunlark Early Learning intro card, outro card, or Claude Design export exposing `window.__tl`) into a frame-perfect video by stepping headless Chromium frame-by-frame and piping frames into `ffmpeg`.

## Prerequisites

- **ffmpeg** on `PATH` (`brew install ffmpeg`)
- **Node 22+**
- **Playwright Chromium** cached on the machine

## Usage

Drive the animation in headless Chromium at `1920×1080` (or `2×` scale), capture PNG frames deterministically at 30fps or 60fps, and encode with TV-range BT.709 `yuv420p`:

```bash
ffmpeg -y -framerate 30 -i frames/f_%05d.png \
  -c:v libx264 -preset medium -crf 17 -pix_fmt yuv420p \
  -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
  -movflags +faststart out.mp4
```

Combine with `tutorial-building` when adding branded title or closing cards to parent/staff walkthrough videos.
