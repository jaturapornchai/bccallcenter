"""How long the boss LLM takes to its first spoken phrase on a phone turn (offline; no call, no voice, no tools run).

Each request is a phone turn as reply() builds it after the brain prefetch: the public-line system prompt + PHONE_PROMPT,
the light tool list, and a caller question taken from the J.A.R.V.I.S log with the brain's real quick_answer result
beside it (the wording of the system note around that result is shortened here). It goes through
voice_agent.deepseek_tokens() and chunk_sentences() like a live turn and times:
  first word   - request sent -> first token of text or tool call (connection + queue + reading the input)
  first phrase - request sent -> the first phrase a live turn would hand to the judge and the voice
  done         - the whole answer
on a connection already open ("warm") and on a new one each time ("cold", as after more than the 120 s keep-alive).
Spend is counted from the usage DeepSeek returns and the run stops at --budget-usd.

Usage:  python scripts/llm-latency-bench.py [--questions 12] [--budget-usd 0.10]   (needs the DeepSeek key in .env.local)
"""
from __future__ import annotations

import argparse
import importlib.util
import re
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "jarvis"))
USD_PER_M_IN, USD_PER_M_OUT = 0.15, 0.60  # lib/call-cost.mjs rates, every input token at the uncached price
LIGHT_TOOLS = {"leave_message", "lookup_menu", "calc", "batch_read"}  # reply(): phone turn with brain results


def load_agent():
    spec = importlib.util.spec_from_file_location("voice_agent", ROOT / "jarvis" / "voice_agent.py")
    va = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(va)
    va.load_mcp_tools()
    va.load_workers()
    return va


def caller_questions(n: int) -> list[str]:
    """n distinct caller questions from phone turns the brain was asked about, oldest log first."""
    out, last_user = [], {}
    for line in open(ROOT / "jarvis" / "logs" / "voice_agent.log", encoding="utf-8", errors="replace"):
        m = re.match(r"\S+ \S+ (sip-\S+) (USER \(|TOOLS \[\('(?:quick_answer|batch_ask)')(.*)", line)
        if not m:
            continue
        if m.group(2).startswith("USER"):
            last_user[m.group(1)] = m.group(3).split("): ", 1)[-1].strip()
        elif (q := last_user.pop(m.group(1), "")) and len(q) >= 12 and q not in out:
            out.append(q)
    return out[-n:]


def percentile(v: list[float], q: float) -> float:
    v = sorted(v)
    return v[min(len(v) - 1, int(q * len(v)))]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--questions", type=int, default=12)
    ap.add_argument("--budget-usd", type=float, default=0.10)
    args = ap.parse_args()
    va = load_agent()
    C = va.C
    system = va.PUBLIC["prompt"] + C.PHONE_PROMPT
    specs = [s for s in va.PUBLIC["specs"] if s["function"]["name"] in LIGHT_TOOLS]
    turns = []
    for q in caller_questions(args.questions):
        _, found = va.run_tool("quick_answer", {"question": q}, va.PUBLIC["tools"])
        now = (f"{q}\n(ระบบ: คำพูดนี้น่าจะหมายถึง {q} ลูกทีม Swarm ค้นสมองให้แล้ว {found} "
               "ใช้เฉพาะข้อมูลที่มีอยู่จริงในผลค้นสมองนี้เท่านั้น ห้ามเดาหรือแต่งเติมเองเด็ดขาด)")
        turns.append([{"role": "system", "content": system}, {"role": "user", "content": now}])
    print(f"{len(turns)} caller questions, system prompt {len(system):,} chars, tools {[s['function']['name'] for s in specs]}")

    spent = [0.0]

    def ask(messages) -> dict:
        if spent[0] >= args.budget_usd:
            raise SystemExit(f"budget reached: ${spent[0]:.4f}")
        stats, calls, t0, first_phrase = {}, [], time.perf_counter(), None
        tokens = va.deepseek_tokens(messages, calls, specs, max_tokens=C.LLM_PHONE_MAX_TOKENS, stats=stats)
        for phrase in va.chunk_sentences(tokens, min_chars=18, max_chars=150):
            if first_phrase is None and phrase.strip():
                first_phrase = (time.perf_counter() - t0, len(phrase.strip()))
        use = stats.get("usage") or {}
        spent[0] += (use.get("prompt_tokens", 0) * USD_PER_M_IN + use.get("completion_tokens", 0) * USD_PER_M_OUT) / 1e6
        stats["first_phrase_s"], stats["first_phrase_chars"] = first_phrase or (stats["done_s"], 0)
        stats["tool_call"] = bool(calls)
        return stats

    results = {"warm": [], "cold": []}
    ask(turns[0])  # opens the connection and lets DeepSeek cache the system prompt
    for msgs in turns:
        results["warm"].append(ask(msgs))
        va.DEEPSEEK.close()
        va.DEEPSEEK = httpx.Client(limits=httpx.Limits(max_connections=64, max_keepalive_connections=24, keepalive_expiry=120))
        results["cold"].append(ask(msgs))
    for name, rows in results.items():
        spoken = [r for r in rows if not r["tool_call"]]
        cached = sum((r.get("usage") or {}).get("prompt_cache_hit_tokens", 0) for r in rows)
        total_in = sum((r.get("usage") or {}).get("prompt_tokens", 0) for r in rows) or 1
        print(f"{name}: first word p50 {percentile([r['first_word_s'] for r in rows], .5):.2f} "
              f"p90 {percentile([r['first_word_s'] for r in rows], .9):.2f} s | "
              f"first phrase p50 {percentile([r['first_phrase_s'] for r in spoken] or [0], .5):.2f} "
              f"p90 {percentile([r['first_phrase_s'] for r in spoken] or [0], .9):.2f} s "
              f"({percentile([r['first_phrase_chars'] for r in spoken] or [0], .5)} chars p50) | "
              f"done p50 {percentile([r['done_s'] for r in rows], .5):.2f} s | input cached {cached / total_in:.0%} | "
              f"tool call first {sum(r['tool_call'] for r in rows)}/{len(rows)}")
    out_tok = [(r.get("usage") or {}).get("completion_tokens", 0) / max(0.05, r["done_s"] - r["first_word_s"])
               for r in results["warm"] if not r["tool_call"]]
    print(f"output speed p50 {percentile(out_tok or [0], .5):.0f} tokens/s after the first word; spent ~${spent[0]:.4f}")


if __name__ == "__main__":
    main()
