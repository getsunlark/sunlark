#!/usr/bin/env node
/**
 * Render a zoom-recorder.ts directory into a Cursorful-style auto-zoomed MP4.
 *
 *   node render-zoom.mjs <recording-dir> <out.mp4>    # 1920x1080, 30 fps, H.264, no audio
 *   node render-zoom.mjs --test                       # camera self-check
 *
 * Zoom/pan rules follow OpenScreen (MIT, github.com/siddharthvaddem/openscreen,
 * src/components/video-editor/videoPlayback/zoomRegionUtils.ts): one zoom region
 * per action, focus clamped so the crop never leaves the frame, and regions that
 * sit close in time are joined by a pan instead of zooming out and back in.
 *
 * The camera is emitted as per-frame expressions for ffmpeg's `perspective`
 * filter, which samples at sub-pixel positions. `zoompan` and `crop` round to
 * whole pixels, which is the visible shimmer in most ffmpeg zoom tutorials.
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Tuning knobs. Seconds unless noted.
export const K = {
  LEAD: 0.45, // camera starts moving this long before the action
  IN: 1.15, // zoom-in duration
  OUT: 1.25, // zoom-out duration
  PAN: 1.15, // pan duration between chained actions
  AFTER: 0.65, // hold after the result settles before zooming out
  CHAIN_GAP: 0.85, // next action starts within this of the zoom-out? pan if nearby
  MAX_PAN_DIST: 0.35, // max pan distance (as share of W) before zooming out to wide instead
  Z: 1.35, // default zoom
  ZMIN: 1.15,
  ZMAX: 1.6,
  FIT: 0.78, // zoomed view keeps the whole target within this share of the frame
  FPS: 30,
  OUT_W: 1920,
  OUT_H: 1080,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Camera keyframes [{t, z, cx, cy}] in source px, t relative to the first frame. */
export function cameraKeyframes(events, W, H, scale, t0) {
  const full = { z: 1, cx: W / 2, cy: H / 2 };
  const kfs = [{ t: 0, ...full }];
  const push = (t, cam) => kfs.push({ ...cam, t: Math.max(t, kfs.at(-1).t) });
  let open = null;
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    const b = e.box;
    // An explicit level (e.g. 1 for a wide shot, 1.3 for a big region) wins over the fit.
    const z =
      e.z != null
        ? clamp(e.z, 1, K.ZMAX)
        : clamp(
            Math.min(K.Z, (K.FIT * W) / (b.width * scale), (K.FIT * H) / (b.height * scale)),
            K.ZMIN,
            K.ZMAX
          );
    const cam = {
      z,
      cx: clamp((b.x + b.width / 2) * scale, W / (2 * z), W - W / (2 * z)),
      cy: clamp((b.y + b.height / 2) * scale, H / (2 * z), H - H / (2 * z)),
    };
    const start = e.t - t0 - K.LEAD;
    const dist = open ? Math.hypot(cam.cx - open.cam.cx, cam.cy - open.cam.cy) : 0;
    if (open && start <= open.end + K.CHAIN_GAP && dist <= K.MAX_PAN_DIST * W) {
      push(start, open.cam);
      push(start + K.PAN, cam);
    } else {
      if (open) {
        push(open.end, open.cam);
        push(open.end + K.OUT, full);
      }
      push(start, full);
      push(start + K.IN, cam);
    }
    open = { cam, end: Math.max(e.settle - t0 + K.AFTER, kfs.at(-1).t) };
  }
  if (open) {
    push(open.end, open.cam);
    push(open.end + K.OUT, full);
  }
  return kfs;
}

/**
 * Source time -> output time, playing each `speed` segment `factor` times faster.
 * Segments are in absolute seconds (the recorder's clock); t is relative to t0.
 */
export function timeRemap(speed = [], t0 = 0) {
  const segs = speed
    .map(s => ({ a: s.t0 - t0, b: s.t1 - t0, f: s.factor }))
    .filter(s => s.b > s.a && s.f > 0)
    .sort((x, y) => x.a - y.a);
  return t => {
    let out = t;
    for (const s of segs) {
      if (t <= s.a) break;
      out -= (Math.min(t, s.b) - s.a) * (1 - 1 / s.f);
    }
    return out;
  };
}

const n = v => Number(v.toFixed(4));
const EASE = 'if(lt(ld(0),0.5),4*pow(ld(0),3),1-pow(2-2*ld(0),3)/2)'; // easeInOutCubic of ld(0)

/** ffmpeg expression for one crop edge over time. which: left|top|right|bottom. */
function edgeExpr(kfs, W, H, which) {
  const horiz = which === 'left' || which === 'right';
  const size = horiz ? W : H;
  const far = which === 'right' || which === 'bottom';
  const edge = (z, c) => {
    const half = size / (2 * z);
    const lo = clamp(c - half, 0, size - 2 * half);
    return far ? lo + 2 * half : lo;
  };
  const T = `in/${K.FPS}`;
  let expr = n(edge(kfs.at(-1).z, horiz ? kfs.at(-1).cx : kfs.at(-1).cy));
  for (let i = kfs.length - 2; i >= 0; i--) {
    const [a, b] = [kfs[i], kfs[i + 1]];
    if (b.t <= a.t) continue;
    const [ca, cb] = horiz ? [a.cx, b.cx] : [a.cy, b.cy];
    let seg;
    if (a.z === b.z && ca === cb) seg = n(edge(a.z, ca));
    else {
      // st(0) = progress, st(1) = eased, st(2) = zoom (log-lerped: constant perceived speed), st(3) = centre
      const z = `${n(a.z)}*pow(${n(b.z / a.z)},ld(1))`;
      const half = `${size}/(2*ld(2))`;
      // ffmpeg's clip() returns NaN when max < min, and float error puts max at -1e-13 as z reaches 1.
      const lo = `clip(ld(3)-${half},0,max(0,${size}-2*${half}))`;
      seg =
        `st(0,clip((${T}-${n(a.t)})/${n(b.t - a.t)},0,1));st(1,${EASE});st(2,${z});` +
        `st(3,${n(ca)}+${n(cb - ca)}*ld(1));${far ? `${lo}+2*${half}` : lo}`;
    }
    expr = `if(lt(${T},${n(b.t)}),${seg},${expr})`;
  }
  return expr;
}

function render(dir, out) {
  const tl = JSON.parse(fs.readFileSync(path.join(dir, 'timeline.json'), 'utf8'));
  if (!tl.frames.length) throw new Error('no frames recorded');
  const [W, H] = execFileSync('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height',
    '-of',
    'csv=p=0',
    path.join(dir, tl.frames[0].file),
  ])
    .toString()
    .trim()
    .split(',')
    .map(Number);
  if (W < 2 * tl.viewport.width)
    console.warn(
      `warning: source is ${W}px wide for a ${tl.viewport.width}px viewport; zoomed text will be soft. Use ZOOM_USE.`
    );
  const t0 = tl.frames[0].t;
  const remap = timeRemap(tl.speed, t0);
  // Camera is planned in source time, then moved onto the sped-up output clock.
  const kfs = cameraKeyframes(tl.events, W, H, W / tl.viewport.width, t0).map(k => ({
    ...k,
    t: remap(k.t),
  }));
  const end = Math.max(remap(tl.end - t0), kfs.at(-1).t);

  // Variable-rate screencast -> concat list with real durations, so holds survive.
  const list = tl.frames.map((f, i) => {
    const next = i + 1 < tl.frames.length ? remap(tl.frames[i + 1].t - t0) : end;
    return `file '${path.resolve(dir, f.file)}'\nduration ${Math.max(next - remap(f.t - t0), 0.001).toFixed(4)}`;
  });
  list.push(`file '${path.resolve(dir, tl.frames.at(-1).file)}'`); // concat demuxer drops the last duration otherwise
  fs.writeFileSync(path.join(dir, 'frames.txt'), list.join('\n'));

  const [l, t, r, b] = ['left', 'top', 'right', 'bottom'].map(w => edgeExpr(kfs, W, H, w));
  const graph =
    `fps=${K.FPS},format=yuv444p,perspective=eval=frame:interpolation=cubic:` +
    `x0='${l}':y0='${t}':x1='${r}':y1='${t}':x2='${l}':y2='${b}':x3='${r}':y3='${b}',` +
    `scale=${K.OUT_W}:${K.OUT_H}:flags=lanczos,format=yuv420p`;
  fs.writeFileSync(path.join(dir, 'filter.txt'), graph);
  fs.writeFileSync(path.join(dir, 'camera.json'), JSON.stringify(kfs, null, 1));
  const marks = (tl.marks ?? []).map(m => ({ t: n(remap(m.t - t0)), label: m.label }));
  fs.writeFileSync(path.join(dir, 'marks.json'), JSON.stringify({ end: n(end), marks }, null, 1));
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      path.join(dir, 'frames.txt'),
      '-/vf',
      path.join(dir, 'filter.txt'),
      '-an',
      '-r',
      String(K.FPS),
      '-c:v',
      'libx264',
      '-preset',
      'slow',
      '-crf',
      '16',
      '-movflags',
      '+faststart',
      out,
    ],
    { stdio: 'inherit' }
  );
  console.log(`${out}: ${kfs.length} camera keyframes, source ${W}x${H}`);
}

function selfTest() {
  const ev = (t, x, y, settle = t + 0.3) => ({ t, settle, box: { x, y, width: 40, height: 20 } });
  // Two actions 0.5s apart chain into a pan: zoom in once, pan, zoom out once.
  let k = cameraKeyframes([ev(10, 100, 100), ev(10.5, 600, 400)], 1600, 900, 1, 9);
  assert(
    k.filter(f => f.z === 1).length === 3,
    'chained: full, full before zoom-in, full after zoom-out'
  );
  // Corner target clamps so the crop stays inside the frame.
  assert(k[2].cx === 1600 / (2 * k[2].z) && k[2].cy === 900 / (2 * k[2].z), 'clamped to top-left');
  // Far-apart actions zoom out between them.
  k = cameraKeyframes([ev(10, 100, 100), ev(20, 600, 400)], 1600, 900, 1, 9);
  assert(k.filter(f => f.z === 1).length === 5, 'separate regions zoom out in between');
  assert(
    k.every((f, i) => i === 0 || f.t >= k[i - 1].t),
    'keyframes monotonic'
  );
  // Explicit z: 1 holds wide, and overrides the fit.
  k = cameraKeyframes([{ ...ev(10, 100, 100), z: 1 }], 1600, 900, 1, 9);
  assert(
    k.every(f => f.z === 1 && f.cx === 800),
    'z=1 stays wide and centred'
  );
  // A 4x segment from 2 s to 6 s takes 1 s of output.
  const r = timeRemap([{ t0: 12, t1: 16, factor: 4 }], 10);
  assert(r(1) === 1 && r(4) === 2.5 && r(6) === 3 && r(10) === 7, 'speed remap');
  console.log('render-zoom self-test passed');
}

if (process.argv[2] === '--test') selfTest();
else if (process.argv.length === 4) render(process.argv[2], process.argv[3]);
else if (import.meta.url === `file://${process.argv[1]}`) {
  console.error('usage: node render-zoom.mjs <recording-dir> <out.mp4> | --test');
  process.exit(2);
}
