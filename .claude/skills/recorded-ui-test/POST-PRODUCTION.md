# Post-production

Reached from step 7 of [`SKILL.md`](SKILL.md). Everything here is optional — a clean short run often needs none of it.

## Trim the setup

The interesting part usually starts well after the run does. Find the cut from the contact sheet, then **sample individual frames around your intended cut point before committing to it**:

```bash
for t in 4.5 5 5.5 6; do ffmpeg -y -ss $t -i out.mp4 -frames:v 1 -vf scale=420:-1 f-$t.png; done
```

A fixture reset reloads the page, so a cut chosen from a 1fps sheet can land the opening frame on a reload flash or an empty content pane. Cut to a frame that shows the app at rest.

```bash
ffmpeg -ss 6.0 -i out.mp4 -c:v libx264 -pix_fmt yuv420p -movflags +faststart -an trimmed.mp4
```

Write to a new filename and keep the untrimmed original. Every later decision — a different cut, a zoom, a segment edit — re-cuts from it, and overwriting in place forfeits all of them for a re-run.

Re-encode rather than stream-copy: `-c copy` starts at the nearest keyframe, which drifts from the cut you chose.

Pick the opening frame for what it _communicates_, not just for being past the setup. When an app's genuine resting state reads like a failure — an empty list saying "No results found", a blank chart before a filter is applied — opening there makes the feature look broken to anyone who does not already know the app. Either open on a frame where the data is present, or keep it and say so in the handover; do not let a viewer draw the wrong conclusion in the first second.

## Zoom into a detail too small to read

The zoom recorder handles camera push-ins via `rec.focus` (reserve it for 4–5 key readouts so 70%+ of the video stays wide at `z = 1.0`, and follow `rec.focus` with `await rec.hold(2000)` before the next `rec.mark(...)` so the `1.25s` zoom-out completes before `tpad=stop_mode=clone` freezes the end frame). Tune the renderer's `K` knobs (`Z`, `ZMIN`, `ZMAX`, `MAX_PAN_DIST`, `AFTER`, `CHAIN_GAP`) before reaching for a manual crop. For a video made without it, a badge, a dot or a state flip is unreadable at full viewport, and slowing down does not fix scale. Crop to the region and scale back up:

```bash
ffmpeg -i out.mp4 -vf "crop=680:383:50:140,scale=1280:720:flags=lanczos" zoomed.mp4
```

`crop=W:H:X:Y`. Take the rectangle from a probe rather than guessing — if the feature is canvas-painted, the pixel scan in [`ASSERTING.md`](ASSERTING.md) already returns it.

## Cut segments with different framing

When the action moves — tight on a detail, then wide because a centred modal would clip — render each segment separately and concat. One filter graph across the whole timeline is harder to reason about and harder to adjust.

```bash
seg() { # start end filter speed name
  ffmpeg -v error -y -ss "$1" -to "$2" -i "$SRC" -vf "$3,setpts=PTS/$4" \
    -an -r 30 -c:v libx264 -pix_fmt yuv420p -crf 20 "$T/$5.mp4"
  echo "file '$T/$5.mp4'" >> "$T/list.txt"
}
seg 1.5  11.0 "$WIDE"  3 01   # setup, 3x — context, not the point
seg 11.0 20.3 "$TIGHT" 1 02   # the claim coming true
ffmpeg -v error -y -f concat -safe 0 -i "$T/list.txt" \
  -c:v libx264 -pix_fmt yuv420p -crf 20 -movflags +faststart out.mp4
```

Every segment must share resolution and frame rate or concat produces garbage — re-encode each, do not copy.

**Hand-tuned timestamps rot silently.** Change the spec's pacing and the cuts land in the wrong places with nothing failing. For a one-off video that is fine. For one that will be regenerated, have the spec log a timestamp at each beat and derive the cut list from that output:

```ts
const cue = (label: string) =>
  RECORDING && console.log(`CUE ${((Date.now() - t0) / 1000).toFixed(1)}s ${label}`);
```

[`assets/caption-overlay.ts`](assets/caption-overlay.ts) exports this `cue()` (call `startCues()` before `goto`), and every `caption()` logs one too. To speed up a long, repetitive stretch, such as signing off sixty rows, bracket it with `cue('fast-start')` and `cue('fast-end')`, read those times back from the run's output, render that segment with `setpts=PTS/6` using `seg` above and the rest at 1×, and say so in a caption shown during it ("shown at 6× speed").

## Sharing

Deliver H.264 in an `.mp4` with `+faststart`. GitHub inline-renders video only from its own attachment CDN, reached by **dragging the file into the description in a browser** — there is no API for it, so `gh` cannot attach it. Note that an embedded browser view may not accept OS file drops; a normal browser window will.
