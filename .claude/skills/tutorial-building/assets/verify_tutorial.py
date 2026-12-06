"""Verify tutorial MP4 copy, streams, loudness, silence, and extract inspection frames.

Usage:
    uv run --with pillow python3 verify_tutorial.py --build-dir /tmp/my-build --video /tmp/out.mp4
"""

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FORBIDDEN_TERMS = [
    r"postgres",
    r"database",
    r"\bdb\b",
    r"jsonb",
    r"\bapi\b",
    r"endpoint",
    r"\b409\b",
    r"read_only_workbench",
    r"\bssr\b",
    r"\?refresh=1",
    r"\bdom\b",
    r"reload",
    r"fixture",
    r"temporal",
    r"\bsoap\b",
    r"flagsmith",
    r"feature flag",
]


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def extract_frame(video: Path, t: float, out_path: Path) -> None:
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-ss",
            f"{t:.3f}",
            "-i",
            str(video),
            "-frames:v",
            "1",
            str(out_path),
        ],
        check=True,
    )


def get_font(px: int) -> ImageFont.FreeTypeFont:
    ttc = "/System/Library/Fonts/HelveticaNeue.ttc"
    if Path(ttc).exists():
        return ImageFont.truetype(ttc, px)
    return ImageFont.truetype("/System/Library/Fonts/SFNS.ttf", px)


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify a built tutorial MP4.")
    parser.add_argument("--build-dir", required=True)
    parser.add_argument("--video", required=True)
    parser.add_argument("--extra-copy", action="append", default=[])
    args = parser.parse_args()

    build_dir = Path(args.build_dir)
    video = Path(args.video)
    manifest = json.loads((build_dir / "timeline_manifest.json").read_text())
    srt_text = (build_dir / "captions.srt").read_text()
    total_dur = manifest["total_dur_s"]

    print(
        f"Manifest duration: {total_dur}s ({manifest['total_frames']} frames), "
        f"cues: {len(manifest['cues'])}"
    )

    # 1. Zero-jargon copy audit
    combined_copy = "\n".join(s["spoken"] for s in manifest["scenes"]) + "\n" + srt_text
    hits = [
        pat
        for pat in FORBIDDEN_TERMS
        if re.search(pat, combined_copy, flags=re.IGNORECASE)
    ]
    assert not hits, f"FORBIDDEN JARGON FOUND: {hits}"
    print("COPY AUDIT: PASS (0 forbidden jargon terms)")

    # 2. SHA-256 parity across copies
    all_paths = [video, *(Path(p) for p in args.extra_copy)]
    hashes = []
    for p in all_paths:
        digest = sha256_file(p)
        hashes.append(digest)
        print(f"SHA256 {digest}  size={p.stat().st_size}  {p}")
    assert len(set(hashes)) == 1, "SHA-256 mismatch across copies!"

    # 2b. Optional camera budget check (raw-zoom/camera.json)
    cam_path = build_dir / "raw-zoom" / "camera.json"
    if cam_path.exists():
        kfs = json.loads(cam_path.read_text())
        max_z = max((float(k.get("z", 1.0)) for k in kfs), default=1.0)
        print(f"CAMERA AUDIT: {len(kfs)} keyframes, max_z={max_z:.2f}")
        assert max_z <= 1.65, (
            f"max_z={max_z:.2f} exceeds wide-first camera budget (<= 1.65)"
        )

    # 3. ffprobe streams & codec check
    probe = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(video),
        ],
        text=True,
    )
    pdata = json.loads(probe)
    durs: dict[str, float] = {}
    for st in pdata["streams"]:
        ct = st["codec_type"]
        if ct in ("video", "audio") and st.get("duration"):
            durs[ct] = float(st["duration"])
        print(
            f"Stream #{st['index']} ({ct}): codec={st['codec_name']} "
            f"dur={st.get('duration')} {st.get('width', '')}x{st.get('height', '')} "
            f"pix_fmt={st.get('pix_fmt', '')} range={st.get('color_range', '')} "
            f"space={st.get('color_space', '')} sr={st.get('sample_rate', '')} "
            f"ch={st.get('channels', '')} r_fps={st.get('r_frame_rate', '')}"
        )
    if "video" in durs and "audio" in durs:
        delta = abs(durs["video"] - durs["audio"])
        assert delta <= 0.15, f"A/V duration delta too large: {delta:.3f}s"
        print(f"A/V DURATION DELTA: {delta:.3f}s (PASS)")

    # 4. Loudness & silence check
    vol = subprocess.run(
        [
            "ffmpeg",
            "-i",
            str(video),
            "-af",
            "volumedetect,silencedetect=n=-40dB:d=0.8",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    for ln in vol.stderr.splitlines():
        if any(
            k in ln
            for k in ["mean_volume", "max_volume", "silence_start", "silence_end"]
        ):
            print("AUDIO:", ln.strip())

    # 5. Per-cue midpoint PNGs
    for c in manifest["cues"]:
        mid_t = 0.5 * (c["start_s"] + c["end_s"])
        out_f = build_dir / f"tutorial_cue_{c['idx']:02d}.png"
        extract_frame(video, mid_t, out_f)
        print(f"Cue {c['idx']:02d} ({c['scene_id']}) mid={mid_t:5.2f}s -> {out_f.name}")

    # 6. Ending frame (-sseof -0.2)
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-sseof",
            "-0.2",
            "-i",
            str(video),
            "-frames:v",
            "1",
            str(build_dir / "tutorial_eof.png"),
        ],
        check=True,
    )

    # 7. 5x6 contact sheet
    cols, rows = 5, 6
    n_tiles = cols * rows
    tw, th = 640, 360
    sheet = Image.new("RGB", (cols * tw, rows * th), (15, 23, 42))
    draw = ImageDraw.Draw(sheet)
    font = get_font(22)
    for i in range(n_tiles):
        t = (i + 0.5) * (total_dur / float(n_tiles))
        tile_p = build_dir / f"_sheet_tile_{i:02d}.png"
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-v",
                "error",
                "-ss",
                f"{t:.3f}",
                "-i",
                str(video),
                "-vf",
                f"scale={tw}:{th}",
                "-frames:v",
                "1",
                str(tile_p),
            ],
            check=True,
        )
        im = Image.open(tile_p)
        r, c = divmod(i, cols)
        x, y = c * tw, r * th
        sheet.paste(im, (x, y))
        draw.rectangle([x + 6, y + 6, x + 155, y + 36], fill=(0, 0, 0))
        draw.text((x + 12, y + 8), f"t={t:05.2f}s", fill=(255, 230, 0), font=font)
        tile_p.unlink(missing_ok=True)

    sheet_path = build_dir / "tutorial-sheet.png"
    sheet.save(sheet_path)
    print("Saved 5x6 contact sheet:", sheet_path)


if __name__ == "__main__":
    main()
