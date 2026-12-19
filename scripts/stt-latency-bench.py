"""How long each Triple-Ear STT ear takes on real caller turns (offline, the live agent untouched).

transcribe_final() runs Ear 1 (Typhoon Whisper Turbo, GPU) and Ears 2/3 (OpenThai th-TH + th-mix, CPU) in parallel
and waits for both, so the slower ear is the time a caller waits for their words after the pause. This times Ear 1 and
both ways of running Ears 2/3 (one batched B=2 pass on one session, or one B=1 pass per prompt on its own session at
once, as load_ear23_stt() does) on caller turns cut from the recordings by scripts/eot-bench.py's replay, and checks
that the two ways hear the same words. Ear 1 beam 1 or without the VAD filter saved nothing (2026-12-19).

Inputs: data/eot/replay_<policy>.jsonl (run scripts/eot-bench.py first), data/recordings/<session>.wav
Usage:  PYTHONUTF8=1 python scripts/stt-latency-bench.py [--turns 60] [--force]   (run while no call is active)
"""
from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import sys
from concurrent.futures import ThreadPoolExecutor
import time
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("eot_bench", ROOT / "scripts" / "eot-bench.py")
eb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eb)
C = eb.C
LEAD_S, TAIL_S = 0.5, 0.35  # live STT gets the turn plus the carried-over buffer before it and the pause after it


def stt_prompt() -> str:
    """BC_STT_PROMPT exactly as voice_agent.py gives it to Ear 1."""
    tree = ast.parse((ROOT / "jarvis" / "voice_agent.py").read_text(encoding="utf-8"))
    node = next(n for n in tree.body if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "BC_STT_PROMPT")
    return ast.literal_eval(node.value)


def caller_turns(policy: str, n: int) -> list[np.ndarray]:
    """n caller turns of 1-8 s, spread over the recordings, as 16 kHz audio like transcribe_final() receives."""
    rows = [json.loads(line) for line in open(eb.OUT_DIR / f"replay_{policy}.jsonl", encoding="utf-8")]
    rows = [r for r in rows if 1.0 <= r["speech_end"] - r["turn_start"] <= 8.0]
    picked, audio = rows[:: max(1, len(rows) // n)][:n], {}
    for r in picked:
        if r["session"] not in audio:
            x, _ = sf.read(eb.REC_DIR / f"{r['session']}.wav", dtype="float32", always_2d=True)
            audio[r["session"]] = eb.to16k(x[:, 0])  # recordings are 8 kHz: left = caller
    return [audio[r["session"]][int(max(0.0, r["turn_start"] - LEAD_S) * eb.SR16):int((r["speech_end"] + TAIL_S) * eb.SR16)]
            for r in picked]


def timed(fn, turns: list) -> list[float]:
    fn(turns[0])  # warm-up, not counted
    out = []
    for x in turns:
        t0 = time.perf_counter()
        fn(x)
        out.append(time.perf_counter() - t0)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--turns", type=int, default=60)
    ap.add_argument("--policy", default="thai3-0.55-0.90-1.35")
    ap.add_argument("--force", action="store_true", help="run even while a call is active")
    args = ap.parse_args()
    if not args.force and not eb.system_idle():
        sys.exit("a call is active; rerun when the line is idle (or --force)")
    import torch  # noqa: F401  loads the CUDA libraries (cublas) ctranslate2 uses, as voice_agent.py's import does
    from faster_whisper import WhisperModel
    from openthai_asr import OpenThaiASR

    turns, prompt = caller_turns(args.policy, args.turns), stt_prompt()
    whisper = WhisperModel(C.FINAL_STT_MODEL_DIR, device="cuda", compute_type=C.FINAL_STT_COMPUTE_TYPE)
    openthai = OpenThaiASR(C.STT_MODEL_DIR, lang=C.STT_LANGUAGE, intra_threads=C.STT_THREADS)
    sessions = {lang: openthai if lang == openthai.lang else OpenThaiASR(C.STT_MODEL_DIR, lang=lang, intra_threads=C.STT_THREADS)
                for lang in ("th-TH", "th-mix")}
    pool = ThreadPoolExecutor(max_workers=2)

    def ears23_at_once(x):
        f2, f3 = (pool.submit(sessions[lang].transcribe, x) for lang in ("th-TH", "th-mix"))
        return f2.result().strip(), f3.result().strip()

    def ear1(beam: int, vad: bool):
        def run(x):
            segments, _ = whisper.transcribe(
                x, language="th", beam_size=beam, initial_prompt=prompt, repetition_penalty=1.15, no_repeat_ngram_size=3,
                vad_filter=vad, vad_parameters=C.STT_VAD_PARAMS if vad else None, without_timestamps=True,
                condition_on_previous_text=False)
            return "".join(s.text for s in segments)
        return run

    secs = sum(x.size for x in turns) / eb.SR16 / len(turns)
    print(f"{len(turns)} caller turns, mean {secs:.1f} s of audio each")
    e1, b2, once = "ear1 (beam 2, vad, GPU)", "ears 2/3 one B=2 pass", "ears 2/3 two sessions at once"
    results = {e1: timed(ear1(2, True), turns), b2: timed(openthai.transcribe_dual_prompts, turns),
               once: timed(ears23_at_once, turns)}
    results["STT wait with " + b2] = [max(a, b) for a, b in zip(results[e1], results[b2])]
    results["STT wait with " + once] = [max(a, b) for a, b in zip(results[e1], results[once])]
    for name, v in results.items():
        print(f"{name:48} p50 {eb.pct(v, 0.5):.2f} s  p90 {eb.pct(v, 0.9):.2f} s")
    for name in (b2, once):
        print(f"{name} slower than ear1 on {sum(b > a for a, b in zip(results[e1], results[name]))}/{len(turns)} turns")
    same = sum(tuple(t.strip() for t in openthai.transcribe_dual_prompts(x)) == ears23_at_once(x) for x in turns)
    print(f"same words both ways on {same}/{len(turns)} turns")


if __name__ == "__main__":
    main()
