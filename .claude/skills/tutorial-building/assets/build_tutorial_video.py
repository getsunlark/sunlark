"""Build a customer-facing, studio-narrated tutorial MP4 from a JSON config.

Usage:
    uv run --with edge-tts --with pillow python3 build_tutorial_video.py --config tutorial_config.json
"""

import argparse
import asyncio
import json
import math
import os
import shutil
import struct
import subprocess
import wave
from functools import lru_cache
from pathlib import Path

import edge_tts
from PIL import Image, ImageDraw, ImageFont

EMOJI_FONT_PATH = "/System/Library/Fonts/Apple Color Emoji.ttc"
SAMPLE_RATE = 48000


async def synth_neural_edge_tts(
    text: str, out_raw_wav: Path, voice: str, rate: str
) -> list[dict]:
    mp3_tmp = out_raw_wav.with_suffix(".mp3")
    last_err: Exception | None = None
    audio_buf = bytearray()
    words: list[dict] = []

    for attempt in range(4):
        try:
            comm = edge_tts.Communicate(
                text,
                voice,
                rate=rate,
                boundary="WordBoundary",
            )
            words = []
            audio_buf = bytearray()

            async def _stream(
                c: edge_tts.Communicate = comm,
                buf: bytearray = audio_buf,
                w_out: list[dict] = words,
            ):
                async for msg in c.stream():
                    if msg["type"] == "audio":
                        buf.extend(msg["data"])
                    elif msg["type"] == "WordBoundary":
                        w_out.append(
                            {
                                "text": msg["text"],
                                "offset_s": msg["offset"] / 10_000_000.0,
                                "dur_s": msg["duration"] / 10_000_000.0,
                            }
                        )

            await asyncio.wait_for(_stream(), timeout=30.0)
            if audio_buf:
                break
        except Exception as exc:
            last_err = exc
            await asyncio.sleep(0.8 * (attempt + 1))
    else:
        raise RuntimeError(f"edge_tts failed after retries: {last_err}")

    mp3_tmp.write_bytes(audio_buf)
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(mp3_tmp),
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            str(out_raw_wav),
        ],
        check=True,
    )
    mp3_tmp.unlink(missing_ok=True)
    return words


def trim_and_pad_mono_wav(
    raw_wav: Path, lead_in_s: float = 0.12, tail_pad_s: float = 0.22
) -> tuple[list[int], float, float]:
    with wave.open(str(raw_wav), "rb") as wf:
        n_frames = wf.getnframes()
        raw_bytes = wf.readframes(n_frames)
    samples = struct.unpack(f"<{n_frames}h", raw_bytes)
    thresh = 180
    first_idx = next((i for i, s in enumerate(samples) if abs(s) > thresh), 0)
    last_idx = next(
        (i for i in range(n_frames - 1, -1, -1) if abs(samples[i]) > thresh),
        n_frames - 1,
    )
    trim_start_s = first_idx / SAMPLE_RATE
    core = list(samples[first_idx : last_idx + 1])
    lead = [0] * round(lead_in_s * SAMPLE_RATE)
    tail = [0] * round(tail_pad_s * SAMPLE_RATE)
    return lead + core + tail, trim_start_s, lead_in_s


def write_exact_stereo_wav(
    mono_samples: list[int], target_frames: int, samples_per_frame: int, out_wav: Path
) -> None:
    target_samples = target_frames * samples_per_frame
    if len(mono_samples) < target_samples:
        mono_samples = mono_samples + [0] * (target_samples - len(mono_samples))
    else:
        mono_samples = mono_samples[:target_samples]
    buf = bytearray(target_samples * 4)
    for i, val in enumerate(mono_samples):
        struct.pack_into("<hh", buf, i * 4, val, val)
    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(buf)


def find_word_time(
    words: list[dict],
    word_target: str,
    occ_target: int,
    offset: int,
    seg_dur_s: float,
    trim_start_s: float,
    lead_in_s: float,
) -> float:
    if not words or not word_target:
        return round(seg_dur_s * 0.5, 3)
    target = word_target.lower()
    seen = 0
    for idx, w in enumerate(words):
        if w["text"].lower().strip(",.:;—-") == target:
            seen += 1
            if seen == occ_target:
                pick_idx = max(0, min(len(words) - 1, idx + offset))
                t = words[pick_idx]["offset_s"] - trim_start_s + lead_in_s
                return round(max(1.0, min(seg_dur_s - 1.0, t)), 3)
    return round(seg_dur_s * 0.5, 3)


def get_medium_font(px_size: int) -> ImageFont.FreeTypeFont:
    ttc = "/System/Library/Fonts/HelveticaNeue.ttc"
    if Path(ttc).exists():
        for idx in range(15):
            try:
                f = ImageFont.truetype(ttc, px_size, index=idx)
                if "Medium" in f.getname()[1]:
                    return f
            except Exception:
                break
    return ImageFont.truetype("/System/Library/Fonts/SFNS.ttf", px_size)


@lru_cache(maxsize=32)
def render_emoji_glyph(ch: str, target_h: int) -> Image.Image:
    ef = ImageFont.truetype(EMOJI_FONT_PATH, 160)
    canvas = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
    ed = ImageDraw.Draw(canvas)
    ed.text((20, 20), ch, font=ef, embedded_color=True)
    bbox = canvas.getbbox()
    cropped = canvas.crop(bbox)
    w = max(1, round(cropped.width * (target_h / cropped.height)))
    return cropped.resize((w, target_h), Image.Resampling.LANCZOS)


def tokenize_runs(line: str) -> list[tuple[str, str]]:
    runs: list[tuple[str, str]] = []
    buf: list[str] = []
    for ch in line:
        if ord(ch) > 0xFFFF:
            if buf:
                runs.append(("text", "".join(buf)))
                buf = []
            runs.append(("emoji", ch))
        else:
            buf.append(ch)
    if buf:
        runs.append(("text", "".join(buf)))
    return runs


def measure_line_runs(
    runs: list[tuple[str, str]],
    draw: ImageDraw.ImageDraw,
    font: ImageFont.FreeTypeFont,
    emoji_h: int,
) -> int:
    total_w = 0
    for kind, val in runs:
        if kind == "text":
            total_w += round(draw.textlength(val, font=font))
        else:
            eg = render_emoji_glyph(val, emoji_h)
            total_w += eg.width + 4
    return total_w


def render_caption_png(
    text: str,
    out_png: Path,
    *,
    width: int = 1920,
    height: int = 1080,
    footer_height_px: int = 40,
    footer_clearance_px: int = 24,
    align: str = "center",
) -> None:
    scale = 2
    w_s, h_s = width * scale, height * scale
    img = Image.new("RGBA", (w_s, h_s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    font = get_medium_font(29 * scale)

    ref_bbox = draw.textbbox((0, 0), "HgypQ()", font=font)
    line_h = ref_bbox[3] - ref_bbox[1]
    emoji_h = round(line_h * 0.88)
    line_gap = 10 * scale

    lines = text.split("\n")
    line_runs = [tokenize_runs(ln) for ln in lines]
    widths = [measure_line_runs(r, draw, font, emoji_h) for r in line_runs]

    text_w = max(widths)
    text_h = line_h * len(lines) + line_gap * (len(lines) - 1)
    pad_x = 28 * scale
    pad_y = 14 * scale

    pill_w = text_w + 2 * pad_x
    pill_h = text_h + 2 * pad_y
    pill_bottom = (height - footer_height_px - footer_clearance_px) * scale
    pill_top = pill_bottom - pill_h
    margin_x = 44 * scale
    if align == "right":
        pill_right = w_s - margin_x
        pill_left = pill_right - pill_w
    elif align == "left":
        pill_left = margin_x
        pill_right = pill_left + pill_w
    else:
        pill_left = (w_s - pill_w) // 2
        pill_right = pill_left + pill_w

    draw.rounded_rectangle(
        [pill_left, pill_top + 3 * scale, pill_right, pill_bottom + 3 * scale],
        radius=14 * scale,
        fill=(15, 23, 42, 68),
    )
    draw.rounded_rectangle(
        [pill_left, pill_top, pill_right, pill_bottom],
        radius=14 * scale,
        fill=(15, 23, 42, 228),
        outline=(255, 255, 255, 52),
        width=3,
    )

    cur_y = pill_top + pad_y
    for runs, lw in zip(line_runs, widths, strict=True):
        cur_x = pill_left + (pill_w - lw) // 2
        for kind, val in runs:
            if kind == "text":
                draw.text(
                    (cur_x, cur_y - ref_bbox[1]),
                    val,
                    font=font,
                    fill=(255, 255, 255, 255),
                )
                cur_x += round(draw.textlength(val, font=font))
            else:
                eg = render_emoji_glyph(val, emoji_h)
                ey = cur_y + (line_h - emoji_h) // 2
                img.alpha_composite(eg, (cur_x + 2, ey))
                cur_x += eg.width + 4
        cur_y += line_h + line_gap

    out = img.resize((width, height), Image.Resampling.LANCZOS)
    out.save(out_png)


def fmt_srt_time(sec: float) -> str:
    ms_total = round(sec * 1000)
    hrs, rem = divmod(ms_total, 3_600_000)
    mins, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"


async def build_from_config(cfg: dict) -> None:
    build_dir = Path(cfg["build_dir"])
    raw_video = Path(cfg["raw_video"])
    output_path = Path(cfg["output"])
    extra_copies = [Path(p) for p in cfg.get("extra_copies", [])]

    voice = cfg.get("voice", "en-US-AvaMultilingualNeural")
    rate = cfg.get("rate", "+2%")
    width = int(cfg.get("width", 1920))
    height = int(cfg.get("height", 1080))
    fps = int(cfg.get("fps", 30))
    footer_height_px = int(cfg.get("footer_height_px", 40))
    footer_clearance_px = int(cfg.get("footer_clearance_px", 24))
    samples_per_frame = SAMPLE_RATE // fps

    os.makedirs(build_dir, mode=0o700, exist_ok=True)
    srt_path = build_dir / "captions.srt"
    print(f"TTS engine: edge-tts neural ({voice}, rate={rate})")

    subclip_specs: list[tuple[int, int, int]] = []
    scene_wavs: list[Path] = []
    cues: list[dict] = []
    scene_timeline: list[dict] = []

    cursor_frames = 0
    for sc in cfg["scenes"]:
        sid = sc["id"]
        raw_wav = build_dir / f"{sid}_mono.wav"
        words = await synth_neural_edge_tts(sc["spoken"], raw_wav, voice, rate)

        mono_padded, trim_start_s, lead_in_s = trim_and_pad_mono_wav(raw_wav)
        audio_frames = math.ceil(len(mono_padded) / samples_per_frame)
        raw_total_frames = sum(ef - sf for sf, ef in sc["subclips"])
        seg_frames = max(raw_total_frames, audio_frames)
        seg_dur_s = seg_frames / fps

        split_local_s = find_word_time(
            words,
            sc.get("split_word", ""),
            sc.get("split_occurrence", 1),
            sc.get("split_offset_words", 0),
            seg_dur_s,
            trim_start_s,
            lead_in_s,
        )

        extra_split_abs_s = None
        sub2_split_abs_s = None
        subclips = sc["subclips"]
        if len(subclips) == 1:
            sf, ef = subclips[0]
            extra = seg_frames - (ef - sf)
            subclip_specs.append((sf, ef, extra))
            cue_split_local_s = split_local_s
        elif len(subclips) == 2:
            (sf_a, ef_a), (sf_b, ef_b) = subclips
            raw_a = ef_a - sf_a
            raw_b = ef_b - sf_b
            frames_a = max(raw_a, min(seg_frames - raw_b, round(split_local_s * fps)))
            frames_b = seg_frames - frames_a
            if frames_b < raw_b:
                frames_b = raw_b
                seg_frames = frames_a + frames_b
                seg_dur_s = seg_frames / fps
            subclip_specs.append((sf_a, ef_a, frames_a - raw_a))
            subclip_specs.append((sf_b, ef_b, frames_b - raw_b))
            cue_split_local_s = frames_a / fps
        elif len(subclips) == 3:
            (sf_a, ef_a), (sf_b, ef_b), (sf_c, ef_c) = subclips
            raw_a = ef_a - sf_a
            raw_b = ef_b - sf_b
            raw_c = ef_c - sf_c
            extra_local_s = find_word_time(
                words,
                sc.get("extra_split_word", ""),
                sc.get("extra_split_occurrence", 1),
                0,
                seg_dur_s,
                trim_start_s,
                lead_in_s,
            )
            frames_a = max(raw_a, round(extra_local_s * fps))
            frames_ab_target = max(frames_a + raw_b, round(split_local_s * fps))
            frames_b = max(raw_b, frames_ab_target - frames_a)
            frames_c = seg_frames - (frames_a + frames_b)
            if frames_c < raw_c:
                frames_c = raw_c
                seg_frames = frames_a + frames_b + frames_c
                seg_dur_s = seg_frames / fps
            subclip_specs.append((sf_a, ef_a, frames_a - raw_a))
            subclip_specs.append((sf_b, ef_b, frames_b - raw_b))
            subclip_specs.append((sf_c, ef_c, frames_c - raw_c))
            extra_split_abs_s = (cursor_frames + frames_a) / fps
            sub2_split_abs_s = (cursor_frames + frames_a + frames_b) / fps
            if sc.get("cue_split_after_subclip", 2) == 1:
                cue_split_local_s = frames_a / fps
            else:
                cue_split_local_s = (frames_a + frames_b) / fps
        else:
            raise ValueError(f"Scene {sid} must have 1, 2, or 3 subclips")

        seg_wav = build_dir / f"{sid}_paced.wav"
        write_exact_stereo_wav(mono_padded, seg_frames, samples_per_frame, seg_wav)
        scene_wavs.append(seg_wav)

        seg_start_s = cursor_frames / fps
        seg_end_s = (cursor_frames + seg_frames) / fps
        cue_split_abs_s = seg_start_s + cue_split_local_s

        if sc.get("cue_b"):
            cue_ranges = [
                ("cue_a", seg_start_s + 0.04, cue_split_abs_s - 0.03),
                ("cue_b", cue_split_abs_s + 0.03, seg_end_s - 0.05),
            ]
        else:
            cue_ranges = [("cue_a", seg_start_s + 0.04, seg_end_s - 0.05)]

        for key, st_s, en_s in cue_ranges:
            c_idx = len(cues) + 1
            c_png = build_dir / f"cue_{c_idx:02d}.png"
            render_caption_png(
                sc.get(f"{key}_png_text", sc[key]),
                c_png,
                width=width,
                height=height,
                footer_height_px=footer_height_px,
                footer_clearance_px=footer_clearance_px,
                align=sc.get(f"{key}_align", "center"),
            )
            cues.append(
                {
                    "idx": c_idx,
                    "scene_id": sid,
                    "start_s": round(st_s, 3),
                    "end_s": round(en_s, 3),
                    "text": sc[key],
                    "png": c_png,
                }
            )

        entry = {
            "scene_id": sid,
            "start_s": round(seg_start_s, 3),
            "end_s": round(seg_end_s, 3),
            "dur_s": round(seg_dur_s, 3),
            "split_s": round(cue_split_abs_s, 3),
            "spoken": sc["spoken"],
            "cue_a": sc["cue_a"],
            "cue_b": sc.get("cue_b", ""),
        }
        if extra_split_abs_s is not None:
            entry["sub1_end_s"] = round(extra_split_abs_s, 3)
        if sub2_split_abs_s is not None:
            entry["sub2_end_s"] = round(sub2_split_abs_s, 3)
        scene_timeline.append(entry)

        print(
            f"[{sid}] {seg_start_s:5.2f}s -> {seg_end_s:5.2f}s "
            f"(dur={seg_dur_s:4.2f}s, cue_split={cue_split_abs_s:5.2f}s)"
        )
        cursor_frames += seg_frames
        raw_wav.unlink(missing_ok=True)

    total_dur_s = cursor_frames / fps
    print(f"Total timeline: {cursor_frames} frames = {total_dur_s:.3f}s")

    srt_lines: list[str] = []
    for c in cues:
        srt_lines.append(str(c["idx"]))
        srt_lines.append(f"{fmt_srt_time(c['start_s'])} --> {fmt_srt_time(c['end_s'])}")
        srt_lines.append(c["text"])
        srt_lines.append("")
    srt_path.write_text("\n".join(srt_lines), encoding="utf-8")

    concat_raw_wav = build_dir / "master_vo_raw.wav"
    norm_wav = build_dir / "master_vo_norm.wav"
    with wave.open(str(concat_raw_wav), "wb") as wf_master:
        wf_master.setnchannels(2)
        wf_master.setsampwidth(2)
        wf_master.setframerate(SAMPLE_RATE)
        for sw in scene_wavs:
            with wave.open(str(sw), "rb") as rwf:
                wf_master.writeframes(rwf.readframes(rwf.getnframes()))

    pass1 = subprocess.run(
        [
            "ffmpeg",
            "-i",
            str(concat_raw_wav),
            "-af",
            "loudnorm=I=-14.5:TP=-1.0:LRA=11:print_format=json",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    stderr_txt = pass1.stderr
    ln_stats = json.loads(stderr_txt[stderr_txt.rfind("{") : stderr_txt.rfind("}") + 1])
    ln_filter = (
        f"loudnorm=I=-14.5:TP=-1.0:LRA=11:"
        f"measured_I={ln_stats['input_i']}:"
        f"measured_TP={ln_stats['input_tp']}:"
        f"measured_LRA={ln_stats['input_lra']}:"
        f"measured_thresh={ln_stats['input_thresh']}:"
        f"offset={ln_stats['target_offset']}:linear=true,"
        f"aresample={SAMPLE_RATE},"
        f"apad=whole_dur={total_dur_s:.6f},"
        f"atrim=0:{total_dur_s:.6f}"
    )
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(concat_raw_wav),
            "-af",
            ln_filter,
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "2",
            "-c:a",
            "pcm_s16le",
            str(norm_wav),
        ],
        check=True,
    )

    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-i",
        str(raw_video),
        "-i",
        str(norm_wav),
        "-i",
        str(srt_path),
    ]
    for c in cues:
        cmd.extend(["-i", str(c["png"])])

    fc_parts: list[str] = []
    v_labels: list[str] = []
    for idx, (sf, ef, stop_f) in enumerate(subclip_specs):
        chain = f"[0:v]trim=start_frame={sf}:end_frame={ef},setpts=PTS-STARTPTS"
        if stop_f > 0:
            chain += f",tpad=stop_mode=clone:stop={stop_f}"
        chain += f"[sv{idx}]"
        fc_parts.append(chain)
        v_labels.append(f"[sv{idx}]")

    fc_parts.append(
        f"{''.join(v_labels)}concat=n={len(v_labels)}:v=1:a=0,fps={fps},"
        f"scale=in_range=tv:out_range=tv:out_color_matrix=bt709,format=yuv420p[vcat]"
    )

    prev_lbl = "[vcat]"
    for idx, c in enumerate(cues):
        in_idx = 3 + idx
        is_last = idx == len(cues) - 1
        out_lbl = "[vrawout]" if is_last else f"[vo{idx}]"
        fc_parts.append(
            f"{prev_lbl}[{in_idx}:v]overlay=0:0:format=auto:eof_action=repeat:"
            f"enable='between(t,{c['start_s']:.3f},{c['end_s']:.3f})'{out_lbl}"
        )
        prev_lbl = out_lbl
    fc_parts.append(
        "[vrawout]scale=out_range=tv:out_color_matrix=bt709,format=yuv420p[vout]"
    )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    cmd.extend(
        [
            "-filter_complex",
            ";".join(fc_parts),
            "-map",
            "[vout]",
            "-map",
            "1:a:0",
            "-map",
            "2:s:0",
            "-c:v",
            "libx264",
            "-preset",
            "slow",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-color_range",
            "tv",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-r",
            str(fps),
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "2",
            "-c:s",
            "mov_text",
            "-metadata:s:s:0",
            "language=eng",
            "-movflags",
            "+faststart",
            str(output_path),
        ]
    )
    print("Encoding final H.264 + AAC + mov_text MP4...")
    subprocess.run(cmd, check=True)

    for cp in extra_copies:
        cp.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(output_path, cp)

    meta_out = {
        "total_frames": cursor_frames,
        "total_dur_s": round(total_dur_s, 3),
        "scenes": scene_timeline,
        "cues": [
            {k: (str(v) if isinstance(v, Path) else v) for k, v in c.items()}
            for c in cues
        ],
    }
    (build_dir / "timeline_manifest.json").write_text(
        json.dumps(meta_out, indent=2), encoding="utf-8"
    )
    print("Saved output:", output_path)
    for cp in extra_copies:
        print("Copied to:", cp)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build a narrated + captioned customer tutorial MP4."
    )
    parser.add_argument("--config", required=True, help="Path to tutorial_config.json")
    args = parser.parse_args()
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    asyncio.run(build_from_config(cfg))


if __name__ == "__main__":
    main()
