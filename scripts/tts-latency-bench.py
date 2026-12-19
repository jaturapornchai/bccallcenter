"""When the caller first hears a phrase: whole-phrase TTS against the pieces of voice_agent.level_pieces().

Sends real first phrases of the bot's answers (from the J.A.R.V.I.S log, prepared for TTS the way speak() does) to
the same ElevenLabs model and voice through level_pieces() as stream_bot_out() does, and reports:
  first chunk  - request sent -> first 0.12 s chunk from ElevenLabs
  whole phrase - request sent -> last chunk + level(): when the whole-phrase path can play
  first piece  - request sent -> level_pieces()' first piece: when the streamed path plays
  ran dry      - pieces that came after the audio before them had finished playing, and the worst gap
  join error   - largest sample difference between the joined pieces and one pass over the whole phrase with the
                 speech RMS the pieces used (0.14 rms speech, so 1e-3 is about -43 dB under it)
  loudness     - joined pieces against level(whole phrase), in dB of active-speech rms; the voice's level starts
                 from 32 phrases of the TTS disk cache, as warm-up's fillers give it in the agent
  speed        - how many times faster than it plays ElevenLabs sends the audio
Nothing is read from or written to the TTS disk cache; spend is capped at --max-chars characters sent.

Usage:  python scripts/tts-latency-bench.py [--phrases 10] [--max-chars 600]   (needs ELEVENLABS_API_KEY in .env.local)
"""
from __future__ import annotations

import argparse
import importlib.util
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "jarvis"))
import config as C  # noqa: E402
import numpy as np  # noqa: E402
from elevenlabs_tts import SAMPLE_RATE, ElevenLabsTTS  # noqa: E402



def first_phrases(n: int) -> list[str]:
    """The first spoken phrase of n caller turns, spread over lengths, without masked digits."""
    out, open_turn = [], set()
    for line in open(ROOT / "jarvis" / "logs" / "voice_agent.log", encoding="utf-8", errors="replace"):
        m = re.match(r"\S+ \S+ (sip-\S+) (USER \(|BOT  \([\d.]+s \| boss [^)]*\): )(.*)", line)
        if not m:
            continue
        if m.group(2).startswith("USER"):
            open_turn.add(m.group(1))
        elif m.group(1) in open_turn:
            open_turn.discard(m.group(1))
            if "#" not in m.group(3) and 15 <= len(m.group(3)) <= 120 and m.group(3) not in out:
                out.append(m.group(3).strip())
    out.sort(key=len)
    return out[:: max(1, len(out) // n)][:n]


def percentile(v: list[float], q: float) -> float:
    v = sorted(v)
    return v[min(len(v) - 1, int(q * len(v)))] if v else 0.0


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--phrases", type=int, default=10)
    ap.add_argument("--max-chars", type=int, default=600)
    ap.add_argument("--head", type=float, default=C.TTS_STREAM_HEAD_S, help="seconds of audio before the first piece")
    ap.add_argument("--step", type=float, default=C.TTS_STREAM_STEP_S, help="seconds of audio per later piece")
    args = ap.parse_args()
    spec = importlib.util.spec_from_file_location("voice_agent", ROOT / "jarvis" / "voice_agent.py")
    va = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(va)
    el = ElevenLabsTTS(api_key=C.ELEVENLABS_API_KEY, voice_id=C.ELEVENLABS_VOICE_ID, model_id=C.ELEVENLABS_MODEL_ID,
                       speed=C.ELEVENLABS_SPEED, cache_dir=None, economy_mode=C.ELEVENLABS_ECONOMY_MODE)
    list(el.stream_pcm24k("สวัสดีครับ", lang="th"))  # opens the connection, as a call already has it open
    for path in sorted(Path(C.TTS_CACHE_DIR).glob("*.pcm"))[:32]:  # read only, nothing is written back
        va._note_voice_rms(np.frombuffer(path.read_bytes(), dtype="<i2").astype(np.float32) / 32768.0)
    sent, rows = 10, []
    for text in first_phrases(args.phrases):
        norm = va._prepare_tts_text(text, "th")
        if sent + len(norm) > args.max_chars:
            break
        sent += len(norm)
        t0, chunks, arrivals, pieces, piece_at = time.perf_counter(), [], [], [], []

        def tapped(stream):
            for chunk in stream:
                arrivals.append(time.perf_counter() - t0)
                chunks.append(chunk.reshape(-1))
                yield chunk

        used_rms = float(np.median(va._EL_SPEECH_RMS))
        for piece in va.level_pieces(tapped(el.stream_pcm24k(norm, lang="th")), head_s=args.head, step_s=args.step,
                                     voice_rms=va._EL_SPEECH_RMS):
            piece_at.append(time.perf_counter() - t0)
            pieces.append(piece)
        raw = np.concatenate(chunks)
        t1 = time.perf_counter()
        whole = va.level(raw)
        whole_s = arrivals[-1] + time.perf_counter() - t1
        joined = np.concatenate(pieces)
        bp = va._tts_bandpass(raw)
        target = va._tts_shape(bp, used_rms) if len(pieces) > 1 else whole
        before = np.cumsum([0] + [p.size for p in pieces[:-1]]) / SAMPLE_RATE
        gaps = [at - (piece_at[0] + b) for at, b in zip(piece_at, before)]
        rms = lambda x: float(np.sqrt(np.mean(x[np.abs(x) > 0.02] ** 2)))  # noqa: E731
        rows.append({"chars": len(norm), "audio": raw.size / SAMPLE_RATE, "first_chunk": arrivals[0], "whole": whole_s,
                     "first_piece": piece_at[0], "pieces": len(pieces), "dry": max(gaps), "same_len": joined.size == raw.size,
                     "join_err": float(np.max(np.abs(joined - target))) if joined.size == target.size else float("nan"),
                     "loud_db": 20 * np.log10(rms(joined) / rms(whole)),
                     "speed": raw.size / SAMPLE_RATE / max(0.05, arrivals[-1] - arrivals[0])})
    print(f"{len(rows)} phrases, {sent} characters sent, chars p50 {percentile([r['chars'] for r in rows], .5):.0f}, "
          f"audio p50 {percentile([r['audio'] for r in rows], .5):.1f} s, head {args.head} s, step {args.step} s")
    for name in ("first_chunk", "whole", "first_piece"):
        print(f"{name:12} p50 {percentile([r[name] for r in rows], .5):.2f} s  p90 {percentile([r[name] for r in rows], .9):.2f} s")
    dry = [r["dry"] for r in rows if r["dry"] > 0.005]
    print(f"pieces per phrase p50 {percentile([r['pieces'] for r in rows], .5)} | ran dry {len(dry)}/{len(rows)}"
          + (f", worst {max(dry):.2f} s" if dry else "") + f" | same length as the phrase {sum(r['same_len'] for r in rows)}/{len(rows)}")
    print(f"join error max {max(r['join_err'] for r in rows):.1e} | loudness vs whole phrase "
          f"{min(r['loud_db'] for r in rows):+.1f}..{max(r['loud_db'] for r in rows):+.1f} dB | "
          f"ElevenLabs {percentile([r['speed'] for r in rows], .5):.1f}x faster than it plays (p50)")

if __name__ == "__main__":
    main()
