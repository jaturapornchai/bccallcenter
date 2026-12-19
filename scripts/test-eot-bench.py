"""Unit tests for scripts/eot-bench.py: log parsing, live-decision labels, offset search and the replay loop."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("eot_bench", ROOT / "scripts" / "eot-bench.py")
eb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eb)

LOG = [
    "2026-12-18 08:05:24,988 - CALLER-SYNC (sip-1-abc123): phone=### name=x\n",
    "2026-12-18 08:05:31,979 sip-1-abc123 TRIPLE-EAR (0.78s | req=th det=th 100%) picked=อยากถามโปรโมชั่น | e1=a | e2=b | e3=c\n",
    "2026-12-18 08:05:31,979 sip-1-abc123 heard 1.28s of speech at -25 dBFS\n",
    "2026-12-18 08:05:31,981 sip-1-abc123 USER (0.00s): อยากถามโปรโมชั่น\n",
    "2026-12-18 08:05:33,500 sip-1-abc123 BOT  (1.52s | boss 0.83 judge 0.05 voice 0.60): ได้ครับ\n",
    "2026-12-18 08:05:40,000 sip-1-0fe9 TRIPLE-EAR-MULTI (0.50s | x)\n",
    "2026-12-18 08:06:00,000 - unrelated line without a call id\n",
]


def test_parse_log_keeps_events_per_call():
    calls = eb.parse_log(LOG)
    assert set(calls) == {"sip-1-abc123", "sip-1-0fe9"}
    kinds = [k for _, k, _ in calls["sip-1-abc123"]["events"]]
    assert kinds == ["triple", "heard", "user", "bot"], kinds
    t, _, (stt_s, picked) = calls["sip-1-abc123"]["events"][0]
    assert stt_s == 0.78 and picked == "อยากถามโปรโมชั่น"
    assert calls["sip-1-0fe9"]["events"][0][2] == (0.5, "")  # MULTI lines carry no picked text
    assert calls["sip-1-abc123"]["first"] < t


def test_live_decision_is_triple_time_minus_stt():
    ev = [(10.0, "triple", (0.8, "ก")), (10.0, "heard", 1.2), (10.01, "user", "ก ข"), (11.5, "bot", 1.5),
          (20.0, "triple", (0.5, "ค")), (20.0, "heard", 0.9)]
    d = eb.live_decisions(ev)
    assert [round(x["t"], 2) for x in d] == [9.2, 19.5]
    assert d[0]["text"] == "ก ข" and d[0]["bot_t"] == 11.5
    assert d[1]["text"] == "ค" and d[1]["bot_t"] is None  # no USER line: falls back to the STT pick


def test_label_cut_early_only_when_caller_resumes_before_the_answer():
    caller = [(1.0, 2.0), (2.8, 3.5), (9.0, 10.0)]
    agent = [(4.0, 6.0)]
    cut = eb.label_decision(2.55, caller, agent, bot_t=3.9)
    assert cut["speech_end"] == 2.0 and cut["pause"] == 0.55 and cut["resume_gap"] == 0.8 and cut["cut_early"]
    done = eb.label_decision(4.05, caller, agent, bot_t=3.9)  # caller next speaks at 9.0, after the answer at 4.0
    assert done["speech_end"] == 3.5 and not done["cut_early"]


def test_offset_search_recovers_the_ringing_shift():
    caller = [(1.0, 2.0), (5.0, 6.5), (10.0, 11.0)]
    agent = [(3.0, 4.0), (7.5, 9.0), (12.0, 13.0)]
    shift = 1.4  # log times run 1.4 s ahead of the recording
    decisions = [{"t": e + 0.55 + shift} for _, e in caller]
    bots = [s - 0.1 + shift for s, _ in agent]
    delta, score = eb.estimate_offset(decisions, bots, caller, agent)
    assert abs(delta - shift) <= 0.12 and score == 6, (delta, score)


def test_replay_ends_turns_by_policy_and_marks_cut_early():
    caller = [(0.0, 1.0), (1.6, 2.0), (6.0, 7.0)]
    fixed = (0.55, lambda text: 0.55)
    rows = eb.simulate(caller, fixed, lambda s, e: "", answer_window=2.0)
    assert [r["decision"] for r in rows] == [1.55, 2.55, 7.55]
    assert [r["cut_early"] for r in rows] == [True, False, False]  # 1.6 s came 0.05 s after the 1.55 s decision
    patient = (0.55, lambda text: 1.35 if text().endswith("แล้ว") else 0.55)
    rows = eb.simulate(caller, patient, lambda s, e: "ถามเรื่องโปรแล้ว" if e == 1.0 else "ครับ", answer_window=2.0)
    assert [r["decision"] for r in rows] == [2.55, 7.55]  # the trailing "แล้ว" kept the turn open across 0.6 s


def test_replay_never_decodes_gaps_too_short_to_end_a_turn():
    seen = []
    caller = [(0.0, 1.0), (1.2, 2.0)]
    eb.simulate(caller, (0.55, lambda text: 0.55 if text() is not None else 0.55), lambda s, e: seen.append(e) or "",
                answer_window=2.0)
    assert seen == [2.0], seen


def test_live_rule_is_the_agents_own():
    is_incomplete = eb.load_live_rules()["_is_incomplete_thai_tail"]
    assert is_incomplete("อยากรู้ว่า") is True
    assert is_incomplete("ราคาเท่าไหร่ครับ") is False


def test_thai_turn_end_kinds():
    kind = eb.load_live_rules()["_thai_turn_end_kind"]
    for text in ("ราคาเท่าไหร่ครับ", "ใช้ได้ไหมคะ", "ต้องทำยังไง", "มีกี่สาขาครับ", "ได้มั้ย", "ปิดงวดแล้วหรอครับ", "อันไหน?"):
        assert kind(text) == "question", text
    for text in ("อยากรู้ว่า", "แล้วถ้า", "ใช้โปรแกรมอยู่แล้ว"):
        assert kind(text) == "incomplete", text
    for text in ("สอบถามเรื่องโปรโมชั่นครับ", "ครับ", "", "ไหมขัดฟันสองม้วน", "ถามว่าใช้ยังไงไปแล้วครับ"):
        assert kind(text) == "open", text


def test_thai3_policy_pauses_by_kind():
    kind = eb.load_live_rules()["_thai_turn_end_kind"]
    min_pause, pause_for = eb.thai3(kind, 0.55, 0.9, 1.35)
    assert min_pause == 0.55
    assert pause_for(lambda: "ราคาเท่าไหร่ครับ") == 0.55
    assert pause_for(lambda: "สอบถามเรื่องโปรโมชั่นครับ") == 0.9
    assert pause_for(lambda: "อยากรู้ว่า") == 1.35


def test_decision_policy_only_reshapes_open_turns():
    kind = eb.load_live_rules()["_thai_turn_end_kind"]
    p = {"สอบถามเรื่องโปรโมชั่นครับ": 0.97, "ใช้โปรแกรมอยู่ครับ": 0.02, "พอดีว่าใช้อยู่ครับ": 0.5}
    asked = []
    def p_done(turn):
        asked.append(turn())
        return p.get(turn())
    _, pause_for = eb.with_turn_done(kind, p_done, 0.9, 0.05, 0.55, 0.9, 1.35)
    assert pause_for(lambda: "สอบถามเรื่องโปรโมชั่นครับ") == 0.55  # sure it is done: answer at the question pause
    assert pause_for(lambda: "ใช้โปรแกรมอยู่ครับ") == 1.35  # sure it is not: wait like a trailing connector
    assert pause_for(lambda: "พอดีว่าใช้อยู่ครับ") == 0.9  # unsure: thai3's open pause
    assert pause_for(lambda: "ราคาเท่าไหร่ครับ") == 0.55 and pause_for(lambda: "อยากรู้ว่า") == 1.35
    assert "ราคาเท่าไหร่ครับ" not in asked and "อยากรู้ว่า" not in asked, "question/incomplete never call the API"


def test_long_numbers_are_masked_before_the_api():
    assert eb.TurnDone.masked(" เบอร์ 123-456-7890 ครับ ") == "เบอร์ <เลข> ครับ"
    assert eb.TurnDone.masked("ราคา 30000 บาท") == "ราคา 30000 บาท"


def test_voice_clip_is_what_a_live_request_would_have():
    x16 = np.arange(20 * eb.SR16, dtype=np.float32)
    turn = eb.Turn(2.0, 10.0, lambda s, e: "โทรมาสอบถามครับ", "sid-1", x16)
    clip = turn.clip()
    assert clip[0] == (10.0 - eb.CLIP_S) * eb.SR16, "the turn's last CLIP_S seconds"
    assert clip.size == int((eb.CLIP_S + eb.CLIP_TAIL_S) * eb.SR16), "plus the start of the pause, nothing later"
    assert eb.Turn(9.0, 10.0, None, "", x16).clip()[0] == (9.0 - 0.1) * eb.SR16, "a short turn starts at its first word"
    assert turn.key == "sid-1|2.00|10.00" and turn() == "โทรมาสอบถามครับ"


def test_decision_payload_per_input_mode():
    td = eb.TurnDone(Path("unused.json"), "")
    turn = eb.Turn(0.0, 1.0, lambda s, e: "เบอร์ 1234567 ครับ", "", np.zeros(2 * eb.SR16, dtype=np.float32))
    assert td.payload(turn, "text") == "เบอร์ <เลข> ครับ"
    voice = td.payload(turn, "audio")
    assert len(voice) == 1 and voice[0]["type"] == "audio" and voice[0]["mime_type"] == "audio/wav"
    both = td.payload(turn, "both")
    assert both[0] == {"type": "text", "text": "Live speech-to-text so far: เบอร์ <เลข> ครับ\n"} and both[1] == voice[0]


def test_budget_cap_stops_before_sending():
    td = eb.TurnDone(Path("unused.json"), "no-key", budget_usd=0.01)
    td.tokens = 100_001  # $0.0100001 spent
    try:
        td.ask("ราคาเท่าไหร่ครับ")
    except SystemExit as e:
        assert "budget" in str(e)
    else:
        raise AssertionError("a run past its budget must stop, not call the API")
    assert td.tokens == 100_001


def test_halves_split_by_session_time():
    rows = [{"session": "100-a", "cut_early": True, "pause": 0.5},
            {"session": "200-b", "cut_early": False, "pause": 1.0}]
    halves = eb.by_half(rows, "200-b")
    assert (halves["older"]["cut_early"], halves["newer"]["cut_early"]) == (1, 0)
    assert eb.summarize(rows)["pause_mean"] == 0.75


def main() -> int:
    tests = [v for k, v in globals().items() if k.startswith("test_")]
    for fn in tests:
        fn()
    print(f"{len(tests)}/{len(tests)} eot-bench cases passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
