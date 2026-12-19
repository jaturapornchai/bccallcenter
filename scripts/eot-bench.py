"""Thai end-of-turn bench: label real call turns and replay turn-taking policies offline.

Measures how often J.A.R.V.I.S ends a Thai caller's turn while the caller is still talking, and compares pause
policies on the same recordings before any change reaches a live call.

Inputs (read only):
  data/recordings/<session>.wav  left = caller, right = J.A.R.V.I.S, 8 kHz, time-aligned (lib/call-recorder.mjs)
  jarvis/logs/voice_agent.log    the live decisions: TRIPLE-EAR (STT time), "heard", USER and BOT lines
Outputs (data/ is git-ignored):
  data/eot/real_turns.jsonl      one row per live turn decision, labelled from the recording
  data/eot/replay_<policy>.jsonl one row per simulated decision
  data/eot/text_cache.json       OpenThai partials already decoded (reruns skip them)
  data/eot/summary.json

A decision is "cut early" when the caller speaks again before J.A.R.V.I.S starts answering: live, from the answer
audio in the right channel; in replay, within --answer-window seconds (default = live median time to the first
sentence, 1.96 s over 356 turns, 2026-12-10..18).

Policies: baseline (the live "legacy" rule), fixed-<pause>, thai3-<question>-<open>-<incomplete> (the
"thai3" rule, pause by _thai_turn_end_kind); --grid replays a grid of thai3 pauses. Every policy is also
summarised for the older and the newer half of the recordings, so a value picked on one half shows on the other.

Usage: PYTHONUTF8=1 python scripts/eot-bench.py [--limit N] [--answer-window 2.0] [--threads 2] [--grid] [--force]
"""
from __future__ import annotations

import argparse
import ast
import base64
import bisect
import datetime as dt
import io
import json
import math
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import butter, resample_poly, sosfilt

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "jarvis"))
import config as C  # noqa: E402

REC_DIR = ROOT / "data" / "recordings"
LOG_PATH = ROOT / "jarvis" / "logs" / "voice_agent.log"
OUT_DIR = ROOT / "data" / "eot"
SR16 = 16000
HP_SOS_16K = butter(4, 80.0, btype="highpass", fs=SR16, output="sos")  # same 80 Hz high-pass as to16k() in voice_agent
AGENT_MIN_DBFS = -45.0  # the right channel is clean TTS; this only drops line hiss

LINE_RE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3}) ")
SIP_RE = re.compile(r"sip-\d+-[0-9a-f]+")
EVENT_RES = (
    ("triple", re.compile(r"TRIPLE-EAR(?:-MULTI)? \(([0-9.]+)s[^)]*\)(?: picked=([^|]*))?")),
    ("heard", re.compile(r"heard ([0-9.]+)s of speech")),
    ("user", re.compile(r"USER \([0-9.]+s\): (.*)$")),
    ("bot", re.compile(r"BOT  \(([0-9.]+)s \|")),
)


# ---------------------------------------------------------------- live log
def parse_event(rest: str):
    for kind, rx in EVENT_RES:
        m = rx.search(rest)
        if not m:
            continue
        if kind == "triple":
            return kind, (float(m.group(1)), (m.group(2) or "").strip())
        if kind == "user":
            return kind, m.group(1).strip()
        return kind, float(m.group(1))
    return None


def parse_log(lines) -> dict:
    """{sip id: {"first": epoch s, "events": [(epoch s, kind, value)]}}. Log times are the PC's local time."""
    calls: dict = {}
    for line in lines:
        m = LINE_RE.match(line)
        sip = SIP_RE.search(line) if m else None
        if not sip:
            continue
        t = dt.datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S,%f").timestamp()
        call = calls.setdefault(sip.group(0), {"first": t, "events": []})
        ev = parse_event(line[m.end():].rstrip("\r\n"))
        if ev:
            call["events"].append((t, *ev))
    return calls


def match_sip(t0: float, calls: dict, used: set):
    """The log call that started with this recording (CALLER-SYNC/GREET come a few seconds after the answer)."""
    near = [(abs(c["first"] - t0), sip) for sip, c in calls.items() if sip not in used and -2.0 <= c["first"] - t0 <= 20.0]
    return min(near)[1] if near else None


# ---------------------------------------------------------------- audio
def dbfs(x: np.ndarray) -> float:
    return 20.0 * math.log10(max(float(np.sqrt(np.mean(x.astype(np.float32) ** 2))) if x.size else 0.0, 1e-5))


_VAD: list = []


def speech_segments(x16: np.ndarray, min_dbfs: float, min_len_s: float) -> list[tuple[float, float]]:
    """Silero speech chunks with the live options (FastRTC model, min speech VAD_MIN_SPEECH_MS, silence 100 ms)."""
    if not _VAD:
        from fastrtc.pause_detection.silero import SileroVadOptions, get_silero_model

        opts = SileroVadOptions(min_speech_duration_ms=C.VAD_MIN_SPEECH_MS, min_silence_duration_ms=100, speech_pad_ms=0)
        _VAD.extend((get_silero_model(), opts))
    _, chunks = _VAD[0].vad((SR16, x16), _VAD[1])
    segs = []
    for c in chunks:
        a, b = int(c["start"]), int(c["end"])
        if (b - a) / SR16 >= min_len_s and dbfs(x16[a:b]) >= min_dbfs:
            segs.append((round(a / SR16, 3), round(b / SR16, 3)))
    return segs


def to16k(x8k: np.ndarray) -> np.ndarray:
    out = resample_poly(x8k.astype(np.float32), 2, 1).astype(np.float32)
    return sosfilt(HP_SOS_16K, out).astype(np.float32) if out.size >= 32 else out


def load_call(wav: Path):
    audio, sr = sf.read(str(wav), dtype="float32", always_2d=True)
    if sr != 8000 or audio.shape[1] < 2:
        raise ValueError(f"{wav.name}: expected 8 kHz stereo, got {sr} Hz x{audio.shape[1]}")
    caller16, agent16 = to16k(audio[:, 0]), to16k(audio[:, 1])
    caller = speech_segments(caller16, C.SIP_MIN_SPEECH_DBFS, C.SIP_MIN_TURN_SPEECH_S)
    agent = speech_segments(agent16, AGENT_MIN_DBFS, 0.1)
    return caller, agent, caller16


# ---------------------------------------------------------------- labels from the live calls
def label_decision(decision: float, caller: list, agent: list, bot_t) -> dict:
    """Where the caller's words stopped, and whether they went on before the answer audio began."""
    ends = [e for _, e in caller if e <= decision + 0.05]
    speech_end = ends[-1] if ends else None
    resume = next((s for s, _ in caller if speech_end is not None and s > speech_end + 0.05), None)
    answer = next((s for s, _ in agent if bot_t is not None and s >= bot_t - 0.3), None)
    cut = resume is not None and resume - decision <= C.CARRY_MERGE_S and (answer is None or resume < answer)
    pause = round(decision - speech_end, 2) if speech_end is not None else None
    return {
        "decision": round(decision, 2),
        "speech_end": speech_end,
        "pause": pause,
        # a live decision sits 0.4-1.35 s after a word; far from any caller word means the recording missed that
        # speech (too quiet for the -38 dBFS gate) or the shift is off, so the row is kept but left out of the rates
        "aligned": pause is not None and 0.2 <= pause <= 1.6,
        "resume_gap": round(resume - speech_end, 2) if resume is not None and speech_end is not None else None,
        "answer_at": answer,
        "cut_early": bool(cut),
    }


def live_decisions(ev: list) -> list[dict]:
    """One per "heard" line: determine_pause() ended the turn at the TRIPLE-EAR log time minus its STT time."""
    heard = [i for i, e in enumerate(ev) if e[1] == "heard"]
    out = []
    for n, i in enumerate(heard):
        stop = heard[n + 1] if n + 1 < len(heard) else len(ev)
        triple = next((ev[j] for j in range(i, -1, -1) if ev[j][1] == "triple" and ev[i][0] - ev[j][0] <= 1.0), None)
        stt_s, picked = triple[2] if triple else (0.0, "")
        out.append({
            "t": (triple[0] if triple else ev[i][0]) - stt_s,
            "text": next((e[2] for e in ev[i:stop] if e[1] == "user"), picked),
            "stt_text": picked,
            "bot_t": next((e[0] for e in ev[i:stop] if e[1] == "bot"), None),
        })
    return out


def _follows_pause(t: float, ends: list, starts: list) -> bool:
    """t lies 0.25-1.5 s after a caller word with no new word in between (what a live decision looks like)."""
    k = bisect.bisect_right(ends, t) - 1
    if k < 0 or not 0.25 <= t - ends[k] <= 1.5:
        return False
    return bisect.bisect_right(starts, t) - 1 <= k


def estimate_offset(decisions: list[dict], bots: list, caller: list, agent: list) -> tuple[float, int]:
    """Seconds the recording starts after the session id's clock. The id is minted at the INVITE and the recorder
    at answer, so ringing time shifts every log time; keep the shift where most live decisions fall just after a
    caller pause and most BOT lines land just before J.A.R.V.I.S audio."""
    ends, starts, agent_starts = [e for _, e in caller], [s for s, _ in caller], [s for s, _ in agent]
    best, plateau = -1, []
    for step in range(-150, 400):  # -3.0 .. +8.0 s in 20 ms steps
        delta = step / 50
        score = sum(_follows_pause(d["t"] - delta, ends, starts) for d in decisions)
        for b in bots:
            k = bisect.bisect_left(agent_starts, b - delta - 0.1)
            score += bool(k < len(agent_starts) and agent_starts[k] <= b - delta + 0.6)
        if score > best:
            best, plateau = score, [delta]
        elif score == best:
            plateau.append(delta)
    # every shift on the best plateau fits the tolerances equally; its middle is the least biased pick
    return round(plateau[len(plateau) // 2], 2), best


def real_turns(events: list, t0: float, caller: list, agent: list) -> list[dict]:
    ev = [(t - t0, kind, val) for t, kind, val in events]
    decisions = live_decisions(ev)
    delta, score = estimate_offset(decisions, [t for t, k, _ in ev if k == "bot"], caller, agent)
    rows = []
    for d in decisions:
        bot_t = d["bot_t"] - delta if d["bot_t"] is not None else None
        rows.append(label_decision(d["t"] - delta, caller, agent, bot_t)
                    | {"text": d["text"], "stt_text": d["stt_text"], "offset": delta, "offset_score": score})
    return rows


# ---------------------------------------------------------------- replay
def simulate(caller: list, policy: tuple, text_at, answer_window: float, sid: str = "", x16=None) -> list[dict]:
    """determine_pause() on the recorded caller channel: a turn ends once the silence after a word reaches the
    policy's pause. policy = (shortest pause it ever uses, pause_for(lazy text getter)); a gap shorter than the
    shortest pause cannot end the turn, so its words are never decoded."""
    min_pause, pause_for = policy
    rows, i = [], 0
    while i < len(caller):
        start, j = caller[i][0], i
        while True:
            end = caller[j][1]
            nxt = caller[j + 1][0] if j + 1 < len(caller) else math.inf
            pause = pause_for(Turn(start, end, text_at, sid, x16)) if nxt - end >= min_pause else math.inf
            if nxt - end >= pause:
                decision = end + pause
                rows.append({
                    "turn_start": start, "speech_end": end, "decision": round(decision, 2), "pause": pause,
                    "resume_gap": round(nxt - end, 2) if nxt != math.inf else None,
                    "cut_early": nxt - decision < answer_window,
                })
                i = j + 1
                break
            j += 1
    return rows


def load_live_rules() -> dict:
    """The live Thai turn-end rules exactly as voice_agent.py defines them (nothing else of the agent is loaded)."""
    wanted = {"_INCOMPLETE_TAIL_RE", "_is_incomplete_thai_tail", "_TURN_QUESTION_END_RE", "_thai_turn_end_kind"}
    body = []
    for node in ast.parse((ROOT / "jarvis" / "voice_agent.py").read_text(encoding="utf-8")).body:
        names = {node.name} if isinstance(node, ast.FunctionDef) else {
            t.id for t in getattr(node, "targets", []) if isinstance(t, ast.Name)}
        if names & wanted:
            body.append(node)
    scope = {"re": re}
    exec(compile(ast.Module(body=body, type_ignores=[]), "voice_agent.py", "exec"), scope)
    return scope


def thai3(end_kind, question: float, open_: float, incomplete: float) -> tuple:
    """Pause by how the Thai partial ends (_thai_turn_end_kind): question / open / incomplete."""
    pauses = {"question": question, "open": open_, "incomplete": incomplete}
    return min(pauses.values()), lambda text: pauses[end_kind(text())]


def with_turn_done(end_kind, p_done, hi: float, lo: float, question: float, open_: float, incomplete: float) -> tuple:
    """thai3, except a turn the rule calls "open" ends at the question pause when p_done(text) >= hi and waits the
    incomplete pause when p_done(text) <= lo (p_done: TurnDone, Gemini Decision 2)."""
    def pause_for(text):
        t = text()
        kind = end_kind(t)
        if kind != "open":
            return question if kind == "question" else incomplete
        p = p_done(text)
        if p is None:
            return open_
        return question if p >= hi else incomplete if p <= lo else open_
    return question, pause_for


def make_policies(rules: dict, grid: bool, p_done=None, modes=("text",)) -> dict:
    """baseline = the live phone rule; fixed-* = one pause for every turn (the speed/cut trade-off curve);
    thai3-Q-O-I = the turn-end kinds, a grid of them with --grid; d2-HI-LO = thai3 + Gemini Decision 2 (--decision)."""
    base, slow = C.SIP_PAUSE_SILENCE_S, C.SIP_INCOMPLETE_PAUSE_S
    is_incomplete, end_kind = rules["_is_incomplete_thai_tail"], rules["_thai_turn_end_kind"]
    policies = {"baseline": (base, lambda text: slow if is_incomplete(text()) else base)}
    for p in (0.55, 0.7, 0.9, 1.1, 1.35):
        policies[f"fixed-{p:.2f}"] = (p, lambda text, p=p: p)
    configured = (C.SIP_QUESTION_PAUSE_S, C.SIP_OPEN_PAUSE_S, C.SIP_INCOMPLETE_PAUSE_S)
    combos = {configured}
    if grid:
        combos |= {(q, o, slow) for q in (0.45, 0.55) for o in (0.7, 0.8, 0.9, 1.0, 1.1)}
    for q, o, i in sorted(combos):
        policies[f"thai3-{q:.2f}-{o:.2f}-{i:.2f}"] = thai3(end_kind, q, o, i)
    for mode in modes if p_done else ():
        ask = lambda turn, mode=mode: p_done(turn, mode)  # noqa: E731
        for hi in (0.8, 0.9, 0.95):
            for lo in (0.0, 0.05, 0.15):
                name = f"d2{'' if mode == 'text' else '-' + mode}-{hi:.2f}-{lo:.2f}"
                policies[name] = with_turn_done(end_kind, ask, hi, lo, *configured)
    return policies


class LiveText:
    """The OpenThai partial determine_pause() sees as live_txt for caller audio [start, end], cached on disk."""

    def __init__(self, cache_path: Path, threads: int) -> None:
        self.path, self.threads, self.asr = cache_path, threads, None
        self.cache = json.loads(cache_path.read_text(encoding="utf-8")) if cache_path.exists() else {}

    def get(self, sid: str, x16: np.ndarray, start: float, end: float) -> str:
        key = f"{sid}|{start:.2f}|{end:.2f}"
        if key not in self.cache:
            self.cache[key] = self._decode(x16[int(max(0.0, start - 0.1) * SR16):int((end + 0.1) * SR16)])
        return self.cache[key]

    def _decode(self, x: np.ndarray) -> str:
        if self.asr is None:
            from openthai_asr import OpenThaiASR

            self.asr = OpenThaiASR(C.STT_MODEL_DIR, lang=C.STT_LANGUAGE, intra_threads=self.threads)
        stream, text = self.asr.stream(), ""
        for k in range(0, x.size, SR16):  # 1 s pieces keep the stream's long-speech roll like the live feed
            text = stream.accept(x[k:k + SR16])
        return text

    def save(self) -> None:
        self.path.write_text(json.dumps(self.cache, ensure_ascii=False), encoding="utf-8")


DECISION_URL = "https://generativelanguage.googleapis.com/v1beta/decisions"
TURN_DONE_QUESTION = {"done": {
    "type": "noul",
    "instructions": ("This is the live speech-to-text of a Thai caller on a support line for accounting software, "
                     "taken when the caller paused. Has the caller finished what they wanted to say, so the agent "
                     "should answer now?"),
    "criteria": {"true_description": "finished: a complete question or request, the agent should answer now",
                 "false_description": "not finished: the caller is mid-sentence, listing, or about to say more"}}}
TURN_DONE_VOICE_QUESTION = {"done": TURN_DONE_QUESTION["done"] | {
    "instructions": ("This is the voice of a Thai caller on a support line for accounting software, up to the moment "
                     "they paused (with their live speech-to-text when given). Has the caller finished what they "
                     "wanted to say, so the agent should answer now?")}}
LONG_NUMBER_RE = re.compile(r"[0-9๐-๙](?:[ -]?[0-9๐-๙]){6,}")  # 7+ digits: phone/ID numbers, not prices
USD_PER_M_INPUT_TOKENS = 0.10  # gemini-decision-2 paid tier; output tokens are free (Gemini API model page, 2026-12)
CLIP_S, CLIP_TAIL_S = 4.0, 0.25  # voice sent: the turn's last 4 s, plus the 0.25 s of pause a live request would have


class Turn:
    """One candidate turn end a pause policy is asked about. Calling it gives the caller's live partial (decoded only
    when asked); clip() gives their voice up to CLIP_TAIL_S into the pause, as much as a live request would have."""

    def __init__(self, start: float, end: float, text_at, sid: str = "", x16=None) -> None:
        self.start, self.end, self.text_at, self.sid, self.x16 = start, end, text_at, sid, x16

    def __call__(self) -> str:
        return self.text_at(self.start, self.end)

    @property
    def key(self) -> str:
        return f"{self.sid}|{self.start:.2f}|{self.end:.2f}"

    def clip(self) -> np.ndarray:
        return self.x16[int(max(self.start - 0.1, self.end - CLIP_S) * SR16):int((self.end + CLIP_TAIL_S) * SR16)]


class TurnDone:
    """Gemini Decision 2's probability that a Thai caller finished their turn (Decisions API), cached on disk.
    mode "text": the live partial with long numbers masked; "audio": the voice clip; "both": the two together."""

    def __init__(self, cache_path: Path, api_key: str, budget_usd: float = 0.20, model: str = "gemini-decision-2") -> None:
        self.path, self.key, self.model, self.budget_usd = cache_path, api_key, model, budget_usd
        self.cache = json.loads(cache_path.read_text(encoding="utf-8")) if cache_path.exists() else {}
        self.latency_ms: dict[str, list] = {}  # mode -> round trips of the requests this run made
        self.tokens, self.lock = 0, threading.Lock()  # input tokens this run paid for (cached answers are free)

    def spent_usd(self) -> float:
        return self.tokens * USD_PER_M_INPUT_TOKENS / 1e6

    @staticmethod
    def masked(text: str) -> str:
        """Phone-number-like digit runs never leave the machine."""
        return LONG_NUMBER_RE.sub("<เลข>", (text or "").strip())

    def payload(self, turn: Turn, mode: str):
        text = self.masked(turn())
        if mode == "text":
            return text or None
        buf = io.BytesIO()
        sf.write(buf, turn.clip(), SR16, format="WAV", subtype="PCM_16")
        voice = {"type": "audio", "data": base64.b64encode(buf.getvalue()).decode(), "mime_type": "audio/wav"}
        return [{"type": "text", "text": f"Live speech-to-text so far: {text}\n"}, voice] if mode == "both" and text else [voice]

    def ask(self, payload, mode: str = "text") -> float:
        if self.spent_usd() >= self.budget_usd:
            raise SystemExit(f"stopped: Decisions API spend reached the --budget-usd {self.budget_usd} cap "
                             f"({self.tokens} input tokens); answers so far stay cached")
        question = TURN_DONE_QUESTION if mode == "text" else TURN_DONE_VOICE_QUESTION
        body = json.dumps({"model": self.model, "input": payload, "questions": question}).encode()
        req = urllib.request.Request(DECISION_URL, body, {"x-goog-api-key": self.key, "Content-Type": "application/json"})
        for wait in (1, 4, 16, None):
            t0 = time.perf_counter()
            try:
                with urllib.request.urlopen(req, timeout=20) as r:
                    out = json.load(r)
                with self.lock:
                    self.tokens += int(out.get("usage", {}).get("total_input_tokens", 0))
                self.latency_ms.setdefault(mode, []).append((time.perf_counter() - t0) * 1000)
                return float(out["answers"]["done"]["noul"])
            except urllib.error.HTTPError as e:
                if e.code != 429 or wait is None:
                    raise
                time.sleep(wait)

    def prefetch(self, texts, workers: int = 4) -> None:
        """Text mode only: the partials replay already decoded, asked in parallel."""
        todo = sorted({self.masked(t) for t in texts} - {""} - self.cache.keys())
        try:
            with ThreadPoolExecutor(workers) as pool:
                for text, p in zip(todo, pool.map(self.ask, todo)):
                    self.cache[text] = p
        finally:
            self.save()

    def __call__(self, turn: Turn, mode: str = "text"):
        """None when there is nothing to judge (the rule-based kind decides then)."""
        key = self.masked(turn()) if mode == "text" else f"{mode}|{turn.key}"
        if key and key not in self.cache:
            payload = self.payload(turn, mode)
            if payload is None:
                return None
            self.cache[key] = self.ask(payload, mode)
        return self.cache[key] if key else None

    def save(self) -> None:
        self.path.write_text(json.dumps(self.cache, ensure_ascii=False), encoding="utf-8")


# ---------------------------------------------------------------- report
def pct(values: list, q: float):
    v = sorted(x for x in values if x is not None)
    return round(v[min(len(v) - 1, int(q * len(v)))], 2) if v else None


def summarize(rows: list[dict]) -> dict:
    cut = sum(r["cut_early"] for r in rows)
    pauses = [r["pause"] for r in rows if r["pause"] is not None]
    return {"decisions": len(rows), "cut_early": cut, "cut_rate": round(cut / len(rows), 3) if rows else None,
            "pause_mean": round(sum(pauses) / len(pauses), 2) if pauses else None,
            "pause_p50": pct(pauses, 0.5), "pause_p95": pct(pauses, 0.95)}


def by_half(rows: list[dict], split_sid: str) -> dict:
    """Older and newer calls apart, so a rule tuned on one half can be checked on the other."""
    return {"older": summarize([r for r in rows if r["session"] < split_sid]),
            "newer": summarize([r for r in rows if r["session"] >= split_sid])}


def fidelity(real: list[dict], sim: list[dict], tol: float = 0.4) -> dict:
    """How many live decisions the baseline replay reproduces (and vice versa) within tol seconds."""
    a, b = [r["decision"] for r in real], [r["decision"] for r in sim]
    return {"real": len(a), "real_reproduced": sum(any(abs(x - y) <= tol for y in b) for x in a),
            "replay": len(b), "replay_in_live": sum(any(abs(x - y) <= tol for x in a) for y in b)}


# ---------------------------------------------------------------- run
def system_idle() -> bool:
    try:
        with urllib.request.urlopen("http://127.0.0.1:3000/api/internal/idle", timeout=5) as r:
            return bool(json.loads(r.read().decode("utf-8")).get("idle"))
    except OSError:
        return True  # the call server is down, so no call can be using the CPU


def lower_priority() -> None:
    """Live calls share this PC's CPU; the bench must never slow one down."""
    try:
        import psutil

        proc = psutil.Process()
        proc.nice(psutil.BELOW_NORMAL_PRIORITY_CLASS if hasattr(psutil, "BELOW_NORMAL_PRIORITY_CLASS") else 10)
    except Exception as e:  # a bench that cannot lower itself still runs; say so
        print(f"warning: could not lower process priority: {e}")


def run_call(sid, t0, wav, calls, used, policies, live, window) -> tuple[list, dict]:
    caller, agent, x16 = load_call(wav)
    sip = match_sip(t0, calls, used)
    real = []
    if sip:
        real = real_turns(calls[sip]["events"], t0, caller, agent)
        used.add(sip)
    text_at = lambda a, b: live.get(sid, x16, a, b)  # noqa: E731
    sims = {name: simulate(caller, pol, text_at, window, sid, x16) for name, pol in policies.items()}
    for row in real + [r for rows in sims.values() for r in rows]:
        row["session"] = sid
    return real, sims


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--limit", type=int, default=0, help="first N recordings only (0 = all)")
    ap.add_argument("--answer-window", type=float, default=2.0, help="replay: caller speech this soon after a decision = cut early")
    ap.add_argument("--threads", type=int, default=2, help="OpenThai CPU threads (live calls keep the rest)")
    ap.add_argument("--force", action="store_true", help="run even while a call is active")
    ap.add_argument("--grid", action="store_true", help="replay a grid of thai3 pauses, not just the configured one")
    ap.add_argument("--budget-usd", type=float, default=0.20,
                    help="stop once this run's Decisions API calls cost this much (cached answers are free)")
    ap.add_argument("--decision", nargs="?", const="text", default="",
                    help="also replay thai3 + Gemini Decision 2 for these inputs, comma-separated: text (the partial, "
                         "long numbers masked), audio (the caller's last 4 s of voice), both; sent to the Decisions "
                         "API with GEMINI_LIVE_API_KEY")
    args = ap.parse_args()
    if not args.force and not system_idle():
        sys.exit("a call is active; rerun when the line is idle (or --force)")
    lower_priority()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with open(LOG_PATH, encoding="utf-8", errors="ignore") as f:
        calls = parse_log(f)
    wavs = sorted(REC_DIR.glob("*.wav"))[: args.limit or None]
    live, used, p_done = LiveText(OUT_DIR / "text_cache.json", args.threads), set(), None
    modes = [m for m in args.decision.split(",") if m]
    if not set(modes) <= {"text", "audio", "both"}:
        sys.exit(f"--decision takes text, audio, both; got {args.decision}")
    if modes:
        if not os.environ.get("GEMINI_LIVE_API_KEY"):
            sys.exit("--decision needs GEMINI_LIVE_API_KEY (.env.local)")
        p_done = TurnDone(OUT_DIR / "decision_cache.json", os.environ["GEMINI_LIVE_API_KEY"], args.budget_usd)
        if "text" in modes:
            p_done.prefetch(live.cache.values())
    policies = make_policies(load_live_rules(), args.grid, p_done, modes)
    real_all, sim_all, fid_real, skipped = [], {p: [] for p in policies}, [], []
    try:
        for wav in wavs:
            sid = wav.stem
            try:
                real, sims = run_call(sid, int(sid.split("-")[0]) / 1000.0, wav, calls, used, policies, live, args.answer_window)
            except (ValueError, OSError) as e:
                skipped.append(f"{sid}: {e}")
                continue
            real_all += real
            if real:
                fid_real.append(fidelity(real, sims["baseline"]))
            for name, rows in sims.items():
                sim_all[name] += rows
    finally:  # a run stopped by the budget cap keeps every answer it paid for
        live.save()
        if p_done:
            p_done.save()
            print(f"Decisions API this run: {p_done.tokens} input tokens = ${p_done.spent_usd():.4f} "
                  f"(cap ${p_done.budget_usd})")
            for mode, ms in p_done.latency_ms.items():
                print(f"Decisions API round trip ({mode}, {len(ms)} requests): p50 {pct(ms, 0.5)} ms, p90 {pct(ms, 0.9)} ms")
    report(real_all, sim_all, fid_real, skipped, [w.stem for w in wavs], args.answer_window)


def report(real_all, sim_all, fid_real, skipped, sids, window) -> None:
    write_jsonl(OUT_DIR / "real_turns.jsonl", real_all)
    for name, rows in sim_all.items():
        write_jsonl(OUT_DIR / f"replay_{name}.jsonl", rows)
    fid = {k: sum(f[k] for f in fid_real) for k in ("real", "real_reproduced", "replay", "replay_in_live")}
    aligned = [r for r in real_all if r["aligned"]]
    split_sid = sids[len(sids) // 2] if sids else ""  # session ids start with the call's epoch ms: older half < split
    summary = {"recordings": len(sids), "skipped": skipped, "answer_window_s": window, "split_session": split_sid,
               "live": summarize(aligned) | {"unaligned_left_out": len(real_all) - len(aligned)},
               "replay_fidelity": fid,
               "replay": {name: summarize(rows) | by_half(rows, split_sid) for name, rows in sim_all.items()}}
    (OUT_DIR / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"recordings {len(sids)} (skipped {len(skipped)}) | live decisions labelled {len(real_all)}")
    print(f"live     : {summary['live']}")
    print(f"fidelity : {fid}")
    print(f"{'policy':24} {'cut':>11} {'rate':>6} {'mean':>5} {'p50':>5} {'p95':>5} | {'older':>6} {'newer':>6}")
    for name, s in summary["replay"].items():
        print(f"{name:24} {s['cut_early']:>5}/{s['decisions']:<5} {s['cut_rate']:>6} {s['pause_mean']:>5} "
              f"{s['pause_p50']:>5} {s['pause_p95']:>5} | {s['older']['cut_rate']!s:>6} {s['newer']['cut_rate']!s:>6}")


if __name__ == "__main__":
    main()
