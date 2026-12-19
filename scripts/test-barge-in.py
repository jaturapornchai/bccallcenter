#!/usr/bin/env python
"""Regression test for J.A.R.V.I.S stopping its answer when a phone caller talks over it (barge-in).

live_words() and hears_itself() are lifted out of BargeInReplyOnPause in jarvis/voice_agent.py by name, because
importing that module loads the speech models; the ears, the clock of the phrases and the levels are scripted here.

Usage: python scripts/test-barge-in.py [path/to/voice_agent.py]   -> exit 0 when every case passes
"""
import ast
import asyncio
import gc
import json
import logging
import re
import sys
import threading
import time
import types
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SOURCE = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "jarvis" / "voice_agent.py"
sys.path.insert(0, str(ROOT / "jarvis"))
import config as C  # noqa: E402  (the live thresholds)
import grounding  # noqa: E402  (the real word match)

MODULE_NAMES = {"_audio_dbfs", "LIVE_ERROR_LOG_GAP_S"}
CLASS_NAME = "BargeInReplyOnPause"
CLASS_NAMES = {"live_words", "hears_itself", "HESITATIONS", "BACKCHANNELS", "CUT_INS", "SIP_CUT_INS",
               "_BARGE_KEYWORDS", "_is_phone", "_live_error_at", "cut"}
SR = 16000
ASKING = "คุณถึงกำลังลองใช้อยู่ใช่ไหมครับ"
TELLING = "เรื่องระบบบัญชีแยกประเภทที่คุยค้างไว้ครั้งก่อนนะครับ"


def defined_names(node):
    if isinstance(node, ast.FunctionDef):
        return {node.name}
    if isinstance(node, ast.Assign):
        return {target.id for target in node.targets if isinstance(target, ast.Name)}
    return set()


class Records(logging.Handler):
    def __init__(self):
        super().__init__()
        self.lines = []

    def emit(self, record):
        self.lines.append(record.getMessage())


def tone(seconds, dbfs):
    """`seconds` of sound at a steady level."""
    return np.full(int(SR * seconds), 10 ** (dbfs / 20), dtype=np.float32)


def build(phone, final_text=""):
    """The handler class as the source has it, over scripted ears: (scope, log lines)."""
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    owner = next((n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == CLASS_NAME), None)
    if owner is None:
        sys.exit(f"not found in {SOURCE.name}: {CLASS_NAME}")
    methods = [n for n in owner.body if defined_names(n) & CLASS_NAMES]
    if not {"live_words", "hears_itself"} <= set().union(*map(defined_names, methods)):
        sys.exit(f"not found in {SOURCE.name}: live_words / hears_itself")
    picked = [n for n in tree.body if defined_names(n) & MODULE_NAMES]
    picked.append(ast.ClassDef(name="Handler", bases=[], keywords=[], body=methods, decorator_list=[], type_params=[]))
    records = Records()
    quiet = logging.getLogger(f"test-barge-in-{id(records)}")
    quiet.addHandler(records)
    quiet.setLevel(logging.INFO)
    quiet.propagate = False

    def transcribe(audio):
        return ""

    scope = {
        "np": np, "re": re, "time": time, "json": json, "C": C, "grounding": grounding, "log": quiet,
        "LIVE": {}, "EARLY": {}, "CALL_LANG": {}, "call_id": lambda: "test", "masked": lambda text: text,
        "to16k": lambda audio: audio[1],
        "voiced": lambda audio: audio[1][np.abs(audio[1]) > 1e-4],  # digital silence is no speech
        "transcribe": transcribe, "_DEFAULT_TRANSCRIBE": transcribe,
        "transcribe_final": lambda audio: final_text, "on_phone": lambda: phone,
    }
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), scope)
    return scope, records.lines


class Ear:
    """The streaming ear: one scripted text per pass."""

    def __init__(self, texts):
        self.texts = list(texts)

    def accept(self, pcm):
        text = self.texts.pop(0)
        if isinstance(text, Exception):
            raise text
        return text


def talk_over(phone, bot_phrase, passes):
    """Feed `passes` of (text heard so far, seconds of new sound, its dBFS) to live_words while `bot_phrase`
    plays: (cut-in reasons, partials sent, log lines)."""
    scope, lines = build(phone)
    cuts, sent = [], []

    class Fake(scope["Handler"]):
        def cut_off(self, reason):
            cuts.append(reason)
            self.cut = True

        def send_message_sync(self, message):
            sent.append(message)

    handler = Fake()
    now = time.monotonic()
    handler.playing = ((now - 1.0, now + 30.0, bot_phrase, False),)
    live = scope["LIVE"][id(handler)] = {"t": 0.0, "fed": 0, "text": "", "busy": True,
                                        "stream": Ear(text for text, _, _ in passes)}
    state = types.SimpleNamespace(started_talking=True, responding=True, stream=np.zeros(0, dtype=np.float32))
    for _, seconds, dbfs in passes:
        new = tone(seconds, dbfs)
        state.stream = np.concatenate((state.stream, new))
        live["fed"] = state.stream.size
        handler.live_words(SR, new, state, phone)
    return cuts, sent, lines


def turn_is_echo(phone, bot_phrase, heard):
    scope, _ = build(phone, final_text=heard)
    handler = scope["Handler"]()
    now = time.monotonic()
    handler.playing = ((now - 2.0, now + 1.0, bot_phrase, False),)
    return handler.hears_itself(types.SimpleNamespace(stream=tone(0.5, -21), sampling_rate=SR))


def check_live(name, phone, bot_phrase, passes, want_cut, want_log=None, want_sent=None):
    cuts, sent, lines = talk_over(phone, bot_phrase, passes)
    problems = []
    if bool(cuts) != want_cut:
        problems.append(f"cut-ins {cuts}, want {'one' if want_cut else 'none'}")
    if want_log is not None and sum(want_log in line for line in lines) != 1:
        problems.append(f"log has no single '{want_log}' line: {lines}")
    if want_sent is not None and len(sent) != want_sent:
        problems.append(f"{len(sent)} partials sent, want {want_sent}")
    return name, problems


def check_turn(name, phone, bot_phrase, heard, want):
    got = turn_is_echo(phone, bot_phrase, heard)
    return name, [] if got == want else [f"echo={got}, want {want}"]


def check_audio_callback_no_barge_freeze():
    """2026-12-14 call 1797236538733-vkg58: barge-in draining 20s of queued audio caused AudioCallback.recv()
    to sleep ~20s on a future PTS instead of playing the next turn immediately."""
    name = "audio_callback: 20s PTS jump after barge-in never freezes recv()"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    patch_fn = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_patch_fastrtc_audio_callback"), None)
    if patch_fn is None:
        return name, ["_patch_fastrtc_audio_callback not found in voice_agent.py"]

    import fastrtc.tracks as ft
    ns = {"asyncio": asyncio, "time": time, "log": logging.getLogger("test-ac")}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[patch_fn], type_ignores=[])), str(SOURCE), "exec"), ns)
    ns["_patch_fastrtc_audio_callback"]()

    class _DummyHandler:
        output_sample_rate = 24000
        output_frame_size = 480  # 20ms
        channel_set = asyncio.Event()
        channel = object()

    class _DummyFrame:
        def __init__(self, t):
            self.time = t

    async def _run():
        handler = _DummyHandler()
        handler.channel_set.set()
        cb = ft.AudioCallback(None, handler, None, handler.channel)
        cb.has_started = True
        cb.start = lambda: asyncio.sleep(0)

        # Frame 1 at pts=30.0s establishes self._start = now - 30.0
        await cb.queue.put(_DummyFrame(30.0))
        f1 = await asyncio.wait_for(cb.recv(), timeout=0.5)
        if f1.time != 30.0:
            return [f"unexpected first frame time {f1.time}"]

        # Simulate barge-in draining 20s of frames from a worker thread while next frame arrives at pts=50.0s
        for k in range(1, 200):
            await cb.queue.put(_DummyFrame(30.0 + k * 0.02))
        t = threading.Thread(target=cb.clear_queue)
        t.start()
        t.join()
        await asyncio.sleep(0.01)  # allow call_soon_threadsafe drain to run
        if not cb.queue.empty():
            return [f"queue not drained after cross-thread clear_queue: size={cb.queue.qsize()}"]

        # Even if _start were somehow still anchored to 30.0 (worst-case race), pts=50.0 must NOT sleep 20s
        cb._start = time.time() - 30.0
        cb.last_timestamp = time.time()
        await cb.queue.put(_DummyFrame(50.0))
        t0 = time.perf_counter()
        try:
            f2 = await asyncio.wait_for(cb.recv(), timeout=0.5)
        except asyncio.TimeoutError:
            return ["recv() froze >0.5s on +20s PTS jump after barge-in!"]
        elapsed = time.perf_counter() - t0
        if f2.time != 50.0 or elapsed > 0.3:
            return [f"bad frame/elapsed after jump: time={f2.time}, elapsed={elapsed:.3f}s"]

        # Simulate clear_queue() waking recv() early while pacing a 200ms frame -> stale frame discarded, fresh frame delivered
        await cb.queue.put(_DummyFrame(50.20))
        recv_task = asyncio.create_task(cb.recv())
        await asyncio.sleep(0.02)
        t2 = threading.Thread(target=cb.clear_queue)
        t2.start()
        t2.join()
        await asyncio.sleep(0.01)
        await cb.queue.put(_DummyFrame(60.0))
        f3 = await asyncio.wait_for(recv_task, timeout=0.5)
        if f3.time != 60.0:
            return [f"expected fresh frame 60.0 after barge-in wakeup, got {f3.time}"]
        return []

    return name, asyncio.run(_run())


def check_fast_chat_wake_and_thanks():
    """2026-12-14 call 1797236538733-vkg58: wake-words ('จาวิทย์', 'ฮัลโห', 'ฮัลโหลยังอยู่ไหมครับ')
    and compound thanks ('เข้าใจแล้วครับขอบคุณมากเลย') must hit FAST_CHAT without brain lookup,
    while real questions with wake-word/thanks must still go to BC Brain."""
    name = "fast_chat: wake-word & compound thanks skip brain search safely"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    fc_node = next((n for n in tree.body if isinstance(n, ast.Assign)
                    and any(isinstance(t, ast.Name) and t.id == "FAST_CHAT" for t in n.targets)), None)
    if fc_node is None:
        return name, ["FAST_CHAT not found in voice_agent.py"]
    ns = {"re": re}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[fc_node], type_ignores=[])), str(SOURCE), "exec"), ns)
    fc = ns["FAST_CHAT"]
    problems = []
    for should_match in ("จาวิทย์", "จาร์วิสครับ", "ฮัลโห", "ฮัลโหลยังอยู่ไหมครับ", "เข้าใจแล้วครับขอบคุณมากเลย", "สวัสดีครับ"):
        if not fc.match(should_match):
            problems.append(f"missed FAST_CHAT: {should_match!r}")
    for must_not_match in ("จาร์วิส วิธีนับสต็อกครับ", "เข้าใจแล้วครับ แล้วราคาเท่าไหร่", "ขอบคุณครับ อยากถามเรื่องเช็คธนาคารต่อ"):
        if fc.match(must_not_match):
            problems.append(f"false FAST_CHAT match: {must_not_match!r}")
    return name, problems


def check_stock_count_intent_hint():
    """2026-12-14 call 1797236538733-vkg58: 'วิธีนับสต็อกครับ' missed howto-stock-count (2043/2044/2046)
    and returned menu 2050 stock-recalc instead, causing a 39s double-round repetition."""
    name = "intent_hint: 'วิธีนับสต็อกครับ' maps to stock-count menus 2043/2044/2046"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {"_PHONE_INTENT_HINTS", "_normalize_bc_stt_typos", "_expand_phone_intent_queries"}
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    expand = ns["_expand_phone_intent_queries"]
    problems = []
    for q in ("วิธีนับสต็อกครับ", "เรื่องนับสต๊อกวิธีนักสต็อกวุฒิการนัดสตอ๊อกครับผม"):
        hints = " ".join(expand(q))
        if not ("2043" in hints and "2044" in hints and "2046" in hints):
            problems.append(f"{q!r} -> {hints!r} (missing 2043/2044/2046)")
    return name, problems


def check_cut_played_snapshot():
    """2026-12-14 call 1797236538733-vkg58: when barge-in stops a 5-sentence queue after only 1 sentence played,
    only actually-played phrases must be recorded into CALL_CUT_PLAYED so history never pretends unplayed sentences were heard."""
    name = "continuity: cut_off snapshots only actually-played phrases"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    owner = next((n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == CLASS_NAME), None)
    rec_fn = next((n for n in owner.body if isinstance(n, ast.FunctionDef) and n.name == "_record_cut_played"), None)
    if rec_fn is None:
        return name, ["_record_cut_played not found on BargeInReplyOnPause"]
    cls = ast.ClassDef(name="H", bases=[], keywords=[], body=[rec_fn], decorator_list=[], type_params=[])
    cut_played = {}
    ns = {"time": time, "CALL_CUT_PLAYED": cut_played, "call_id": lambda: "sip-test-1"}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[cls], type_ignores=[])), str(SOURCE), "exec"), ns)
    h = ns["H"]()
    now = time.monotonic()
    h.playing = (
        (now - 3.0, now - 2.0, "แป๊บนะครับ", True),           # wait filler (excluded)
        (now - 1.5, now + 2.0, "ประโยคหนึ่ง", False),          # playing now (included)
        (now + 2.0, now + 8.0, "ประโยคสองยังไม่เล่น", False),  # queued future (excluded)
        (now + 8.0, now + 14.0, "ประโยคสามยังไม่เล่น", False), # queued future (excluded)
    )
    h._record_cut_played()
    entry = cut_played.get("sip-test-1")
    if not entry:
        return name, ["CALL_CUT_PLAYED missing sip-test-1"]
    _, played = entry
    if played != {"ประโยคหนึ่ง"}:
        return name, [f"got played={played!r}, want {{'ประโยคหนึ่ง'}}"]
    return name, []


def check_qa_cache_blocks_callback_pii():
    """2026-12-14 call 1797239149281-qq0sl: callback confirmation containing caller's spoken phone number
    must NEVER be stored in QA_CACHE."""
    name = "qa_cache: rejects callback confirmation & spoken phone PII"
    import qa_cache
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        qc = qa_cache.QACache(str(Path(td) / "qa.json"))
        stored_cb = qc.store(
            "เอ่อตัวซ็อก",
            ["เดี๋ยวผมสรุปเรื่องให้ฝากไว้ในระบบให้เลยนะครับ แล้วจะให้ติดต่อกลับที่เบอร์ศูนย์ หก ห้า หนึ่ง หนึ่ง เก้า ห้า หก แปด หก ใช่ไหมครับ"],
            lang="th",
            phone_mode=True,
        )
        stored_digits = qc.store(
            "ฝากเบอร์ติดต่อด้วยครับ",
            ["รับทราบครับ เบอร์ศูนย์ แปด หนึ่ง สอง สาม สี่ ห้า หก เจ็ด แปด ครับ"],
            lang="th",
            phone_mode=True,
        )
        problems = []
        if stored_cb:
            problems.append("QA_CACHE stored callback confirmation with phone number!")
        if stored_digits:
            problems.append("QA_CACHE stored reply containing spoken phone digits!")
        return name, problems


def check_lead_nudge_catches_correct_confirm():
    """2026-12-14 call 1797239149281-qq0sl: caller confirmed 'ถูกต้อง' and AI said 'ฝากเรื่องให้โทรกลับเรียบร้อยแล้ว'
    without calling leave_message; lead_nudge regexes must match."""
    name = "lead_nudge: matches 'ถูกต้อง' confirm and 'ฝากเรื่องให้โทรกลับเรียบร้อยแล้ว'"
    src = SOURCE.read_text(encoding="utf-8")
    m_prev = re.search(r"prev_asked_cb\s*=\s*bool\(history\s+and\s+re\.search\(r\"([^\"]+)\"", src)
    m_conf = re.search(r"confirmed_same_phone\s*=\s*prev_asked_cb\s+and\s+bool\(re\.search\(r\"([^\"]+)\"", src)
    m_bot = re.search(r"bot_claimed_saved\s*=\s*bool\(re\.search\(r\"([^\"]+)\"", src)
    problems = []
    if not m_prev or not re.search(m_prev.group(1), "แล้วจะให้ติดต่อกลับที่เบอร์ศูนย์ หก ห้า ใช่ไหมครับ"):
        problems.append("prev_asked_cb missed 'ติดต่อกลับที่เบอร์'")
    if not m_conf or not re.search(m_conf.group(1), "ถูกต้อง"):
        problems.append("confirmed_same_phone missed 'ถูกต้อง'")
    if not m_bot or not re.search(m_bot.group(1), "ได้เลยครับ เดี๋ยวผมฝากเรื่องให้โทรกลับเรียบร้อยแล้วนะครับ"):
        problems.append("bot_claimed_saved missed 'ฝากเรื่องให้โทรกลับเรียบร้อยแล้ว'")
    return name, problems


def check_repeat_request_skips_brain_re_search():
    """2026-12-15 call 1797310173068-r3f81: caller said 'อะไรนะคะขออีกรอบ' after a grounded answer on steel trading;
    running a fresh quick_answer produced Abstain and made AI contradict itself. Repeat turns must reuse previous evidence."""
    name = "continuity: repeat request ('อะไรนะคะขออีกรอบ') skips fresh Abstain search"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {
        "_REAL_Q_OR_PRODUCT_RE", "_REPEAT_PREV_ANSWER_RE", "_BOILERPLATE_CTX_RE",
        "_is_repeat_request_phone_turn",
    }
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re, "C": type("C", (), {"SCREEN_MARK": "[จอ]", "SILENT_MARK": "[เงียบ]"})}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    fn = ns.get("_is_repeat_request_phone_turn")
    if not callable(fn):
        return name, ["_is_repeat_request_phone_turn not found in voice_agent.py"]
    history_with_answer = [
        {"role": "assistant", "content": "สวัสดีครับ ผมเจาร์วิส ผู้ช่วยเอไออัตโนมัติของบีซีคอลเซ็นเตอร์ครับ"},
        {"role": "user", "content": "เป็นเทรดขายเหล็กอะค่ะ"},
        {"role": "assistant", "content": "ขายเหล็กนี่เข้าทางเลยครับ ระบบรองรับหน่วยนับขนานอย่างเส้น มัด ตัน หรือตารางเมตรได้ในตัวเดียวครับ"},
    ]
    history_greet_only = [
        {"role": "assistant", "content": "สวัสดีครับ ผมเจาร์วิส ผู้ช่วยเอไออัตโนมัติของบีซีคอลเซ็นเตอร์ครับ"},
    ]
    problems = []
    for phrase in ("อะไรนะคะขออีกรอบ", "ขออีกรอบค่ะ", "พูดอีกทีได้ไหมครับ", "ฟังไม่ทันค่ะ", "ไม่ชัดขอใหม่ครับ", "พูดช้าๆ อีกรอบ"):
        if not fn(phrase, history_with_answer):
            problems.append(f"missed repeat request: {phrase!r}")
    if fn("อะไรนะคะขออีกรอบ", []):
        problems.append("matched repeat on empty history")
    if fn("อะไรนะคะขออีกรอบ", history_greet_only):
        problems.append("matched repeat when only startup greeting existed")
    for new_q in ("ขออีกรอบ เรื่องราคาแพ็กเกจเท่าไหร่", "พูดใหม่เรื่องระบบสต็อกหน่อยค่ะ", "เป็นเทรดขายเหล็กอะค่ะ"):
        if fn(new_q, history_with_answer):
            problems.append(f"false repeat match on new question: {new_q!r}")
    src = SOURCE.read_text(encoding="utf-8")
    if "CALL_LAST_BRAIN" not in src:
        problems.append("CALL_LAST_BRAIN cache missing from voice_agent.py")
    return name, problems


def check_voice_gender_and_ctx_isolation():
    """2026-12-15 call 1797310173068-r3f81: asking for female voice/staff must not trigger accounting brain Abstain,
    and callback/repeat phrases must not hijack _extract_recent_topic."""
    name = "non_search: female-voice request skips brain & does not hijack recent topic"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {
        "_NON_SEARCH_STRIP_RE", "_CB_INTENT_ONLY_RE", "_REAL_Q_OR_PRODUCT_RE",
        "_CALL_META_ASK_RE", "_CLOSING_ONLY_RE", "_BOILERPLATE_CTX_RE",
        "_REPEAT_PREV_ANSWER_RE", "_INCOMPLETE_TAIL_RE", "_is_incomplete_thai_tail",
        "_extract_recent_topic", "_is_non_search_phone_turn",
    }
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re, "C": type("C", (), {"SCREEN_MARK": "[จอ]", "SILENT_MARK": "[เงียบ]"})}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    is_non = ns["_is_non_search_phone_turn"]
    extract = ns["_extract_recent_topic"]
    hist = [
        {"role": "user", "content": "เป็นเทรดขายเหล็กอะค่ะ"},
        {"role": "assistant", "content": "ระบบรองรับหน่วยนับขนานอย่างเส้น มัด ตันครับ"},
        {"role": "user", "content": "อะไรนะคะขออีกรอบ"},
        {"role": "user", "content": "ขอคุยกับพนักงานที่เป็นผู้หญิงได้ไหมคะไม่สะดวกใจคุยกับผู้ชาย"},
    ]
    problems = []
    for phrase in ("ไม่สามารถเปลี่ยนผู้หญิงให้ได้เหรอ", "เปลี่ยนเป็นเสียงผู้หญิงได้ไหมคะ", "ขอคุยกับพนักงานที่เป็นผู้หญิงได้ไหมคะ"):
        if not is_non(phrase, "", hist):
            problems.append(f"missed non-search on voice/staff request: {phrase!r}")
    if is_non("เปลี่ยนระบบบัญชีเป็นตัวใหม่ได้ไหม", "", hist):
        problems.append("false non-search on real product question")
    topic = extract(hist)
    if "ขายเหล็ก" not in topic:
        problems.append(f"_extract_recent_topic hijacked -> {topic!r} (expected 'เป็นเทรดขายเหล็กอะค่ะ')")
    return name, problems


def check_call_center_meta_and_closing_fixes():
    """2026-12-15 call 1797343189156-hh0dc: 'BC Core Center คืออะไร' misheard 'BC Call Center' and hit Brain Abstain,
    while 'วางสายเลย' / 'แต่ไม่มีเวลาคุยแล้ว' ran unnecessary quick_answer lookups."""
    name = "non_search: BC Call Center identity & hangup closing skip brain search"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {
        "_normalize_bc_stt_typos", "_NON_SEARCH_STRIP_RE", "_CB_INTENT_ONLY_RE",
        "_REAL_Q_OR_PRODUCT_RE", "_CALL_META_ASK_RE", "_CLOSING_ONLY_RE",
        "_is_non_search_phone_turn",
    }
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    norm = ns["_normalize_bc_stt_typos"]
    is_non = ns["_is_non_search_phone_turn"]
    problems = []
    for raw in ("BC Core Center คืออะไร", "บีซีคอร์เซ็นเตอร์คืออะไร"):
        fixed = norm(raw)
        if "BC Call Center" not in fixed:
            problems.append(f"normalize missed {raw!r} -> {fixed!r}")
    for phrase in ("BC Core Center คืออะไร", "คุณเป็นใคร", "วางสายเลย", "แต่ไม่มีเวลาคุยแล้ว", "วางสายวางซ้าย", "โอเคเท่านี้ครับขอบคุณครับ", "โอเคครับขอบคุณมากครัม"):
        if not is_non(phrase, "", []):
            problems.append(f"missed non-search: {phrase!r}")
    for real_q in ("โปรแกรม BC Ai Account คืออะไร", "ราคาแพ็กเกจเท่าไหร่"):
        if is_non(real_q, "", []):
            problems.append(f"false non-search on real product question: {real_q!r}")
    return name, problems


def check_public_prompt_no_owner_leak_and_stt_norm():
    """2026-12-16 call 1797355875947-7sgc6: public customer call leaked 'ลุง... เอ้ย' from owner-name lines in PUBLIC['prompt'],
    and raw 'VC Account คืออะไร' went to batch_ask/LLM before _normalize_bc_stt_typos converted VC -> BC."""
    name = "public_safety: PUBLIC prompt strips owner name & phone reply normalizes VC->BC"
    src = SOURCE.read_text(encoding="utf-8")
    tree = ast.parse(src)
    fn_node = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_sanitize_public_prompt"), None)
    problems = []
    if fn_node is None:
        problems.append("_sanitize_public_prompt not found in voice_agent.py")
    else:
        import config as C
        ns = {"re": re}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn_node], type_ignores=[])), str(SOURCE), "exec"), ns)
        cleaned = ns["_sanitize_public_prompt"](C.SYSTEM_PROMPT, C.USER_NAME)
        if C.USER_NAME in cleaned or "ลุง" in cleaned:
            problems.append(f"owner name still leaked in sanitized public prompt: {C.USER_NAME!r}")
        if "โปรแกรมบีซีเอไอแอคเคาท์" not in cleaned:
            problems.append("sanitized public prompt accidentally stripped core BC Ai Account instructions")
    if 'PUBLIC["prompt"] = _sanitize_public_prompt(' not in src:
        problems.append("PUBLIC['prompt'] does not call _sanitize_public_prompt()")
    if "heard = _normalize_bc_stt_typos(heard)" not in src:
        problems.append("reply() does not normalize heard with _normalize_bc_stt_typos() before search/LLM")
    return name, problems


def check_real_call_fxl4q_stt_and_intent_routing():
    """2026-12-17 call 1797445172239-fxl4q:
    (1) STT mishearings 'BCX เขา'/'บีซีเอ็กเคาท์'/'BCouth' -> 'BC Ai Account' and 'บีซีคอนเซนเตอร์บีทีคอลเซ็นเซอร' -> 'BC Call Center',
    (2) AI Copilot regex must NOT match 'เอไอ'/'AI' inside the product name 'บีซีเอไอแอคเคาท์'/'BC Ai Account',
    (3) Signup ('จะสมัครบีซีเอไอแอคเคาท์ได้อย่างไร'), overview ('BC Ai Account คืออะไร', 'ช่วยอธิบายความสามารถเบื้องต้นหน่อยได้ไหม'),
        and generic usage ('อยากจะรู้เรื่องการใช้งาน') must expand to canonical sales/start queries without ctx pollution."""
    name = "retrieval: call fxl4q STT norm, no brand-AI hijack, signup/overview/usage routing"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {
        "_PHONE_INTENT_HINTS", "_normalize_bc_stt_typos", "_expand_phone_intent_queries",
        "_NON_SEARCH_STRIP_RE", "_CB_INTENT_ONLY_RE", "_REAL_Q_OR_PRODUCT_RE",
        "_CALL_META_ASK_RE", "_CLOSING_ONLY_RE", "_BOILERPLATE_CTX_RE",
        "_REPEAT_PREV_ANSWER_RE", "_INCOMPLETE_TAIL_RE", "_is_incomplete_thai_tail",
        "_STANDALONE_TOPIC_RE", "_FOLLOWUP_START_RE", "_VAGUE_FOLLOWUP_RE",
        "_CONTINUATION_HINT_RE", "_EXPLICIT_TOPIC_SWITCH_RE",
        "_stt_ears_diverge", "_extract_recent_topic", "_is_non_search_phone_turn",
        "_build_phone_fallback_queries",
    }
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re, "C": type("C", (), {"SCREEN_MARK": "[จอ]", "SILENT_MARK": "[เงียบ]"})}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    norm = ns["_normalize_bc_stt_typos"]
    expand = ns["_expand_phone_intent_queries"]
    is_non = ns["_is_non_search_phone_turn"]
    extract = ns["_extract_recent_topic"]
    build_q = ns["_build_phone_fallback_queries"]
    problems = []

    for raw in ("BCX เขาคืออะไร", "บีซีเอ็กเคาท์คืออะไร", "BCouth คืออะไร"):
        fixed = norm(raw)
        if "BC Ai Account" not in fixed:
            problems.append(f"STT norm missed BC Ai Account: {raw!r} -> {fixed!r}")

    cc_fixed = norm("บีซีคอนเซนเตอร์บีทีคอลเซ็นเซอรคืออะไร")
    if "BC Call Center" not in cc_fixed:
        problems.append(f"STT norm missed BC Call Center: {cc_fixed!r}")
    if not is_non(cc_fixed, "", []):
        problems.append(f"BC Call Center ask not treated as non-search: {cc_fixed!r}")
    if extract([{"role": "user", "content": cc_fixed}]):
        problems.append(f"BC Call Center meta ask polluted _extract_recent_topic: {cc_fixed!r}")

    signup_hints = " ".join(expand("จะสมัครบีซีเอไอแอคเคาท์ได้อย่างไร"))
    if "Copilot" in signup_hints:
        problems.append(f"AI Copilot regex falsely hijacked signup query: {signup_hints!r}")
    if not ("Demo" in signup_hints and "@bcaccount" in signup_hints and "02-124-4148" in signup_hints):
        problems.append(f"signup query missed demo/pricing/contact hint: {signup_hints!r}")

    if "Copilot" in " ".join(expand("BC Ai Account ใช้งานยังไง")):
        problems.append("AI Copilot regex falsely hijacked 'BC Ai Account ใช้งานยังไง'")
    for ai_q in ("บทบาทของ AI ใน BC Ai Account ทำอะไรได้บ้าง", "เอไอช่วยอะไรได้บ้างในบีซีเอไอแอคเคาท์"):
        if "Copilot" not in " ".join(expand(ai_q)):
            problems.append(f"real AI Copilot ask missed hint: {ai_q!r}")
    if "Demo" in " ".join(expand("สมัครพาร์ตเนอร์สำนักงานบัญชียังไง")):
        problems.append("partner signup falsely hijacked to general purchase hint")

    for ov_q in ("BCX เขาคืออะไร", "BC Ai Account คืออะไร", "ช่วยอธิบายความสามารถเบื้องต้นหน่อยได้ไหม"):
        ov_hints = " ".join(expand(ov_q))
        if not ("ภาพรวมจุดเด่น BC Ai Account" in ov_hints and "15 ระบบ" in ov_hints):
            problems.append(f"overview ask missed sales-overview hint: {ov_q!r} -> {ov_hints!r}")

    usage_hints = " ".join(expand("อยากจะรู้เรื่องการใช้งาน"))
    if not ("วันแรกที่เริ่มใช้ BC Ai Account" in usage_hints and "7 ขั้นตอน" in usage_hints):
        problems.append(f"generic usage ask missed start-first-day hint: {usage_hints!r}")
    if "7 ขั้นตอน" in " ".join(expand("อยากจะรู้เรื่องการใช้งานระบบสต็อก")):
        problems.append("module-specific usage ask falsely matched generic 7-step hint")

    fb = build_q(
        "จะสมัครบีซีเอไอแอคเคาท์ได้อย่างไร",
        ["จะเป็นหมักดีที่จะสมัครได้อย่างไร"],
        [{"role": "user", "content": "อยากจะรู้เรื่องการใช้งาน"}],
    )
    if not fb or "Copilot" in fb[0] or "Demo" not in fb[0]:
        problems.append(f"fallback queries wrong for signup turn: {fb!r}")
    if any("อยากจะรู้เรื่องการใช้งาน" in q for q in fb):
        problems.append(f"standalone signup turn polluted by prior ctx_anchor: {fb!r}")

    return name, problems


def check_real_call_hdlgs_version_sales_and_apology():
    """2026-12-17 call 1797472260727-hdlgs (คุณทอม):
    (1) STT 'บีเซ็กเขา'/'บีเซฟเขา' -> 'BC Ai Account' and 'เวิร์ฉันไร้' -> 'เวอร์ชันอะไร',
    (2) Latest-version ask maps to sales-overview and sales-feature ask maps to howto-sale-overview (not rpt-sale-so),
    (3) Long preamble utterance preserves the tail question instead of slicing off the end at [:120],
    (4) Pure short apology ('โอเคขออภัย', 'ขอโทษทีครับ') skips Brain search to avoid Abstain talk-over."""
    name = "retrieval: call hdlgs version/sales hints, long-utterance tail, apology guard"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {
        "_PHONE_INTENT_HINTS", "_normalize_bc_stt_typos", "_expand_phone_intent_queries",
        "_NON_SEARCH_STRIP_RE", "_CB_INTENT_ONLY_RE", "_REAL_Q_OR_PRODUCT_RE",
        "_CALL_META_ASK_RE", "_CLOSING_ONLY_RE", "_BOILERPLATE_CTX_RE",
        "_REPEAT_PREV_ANSWER_RE", "_INCOMPLETE_TAIL_RE", "_is_incomplete_thai_tail",
        "_STANDALONE_TOPIC_RE", "_FOLLOWUP_START_RE", "_VAGUE_FOLLOWUP_RE",
        "_CONTINUATION_HINT_RE", "_EXPLICIT_TOPIC_SWITCH_RE",
        "_stt_ears_diverge", "_extract_recent_topic", "_is_non_search_phone_turn",
        "_build_phone_fallback_queries",
    }
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re, "C": type("C", (), {"SCREEN_MARK": "[จอ]", "SILENT_MARK": "[เงียบ]"})}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    norm = ns["_normalize_bc_stt_typos"]
    expand = ns["_expand_phone_intent_queries"]
    is_non = ns["_is_non_search_phone_turn"]
    build_q = ns["_build_phone_fallback_queries"]
    problems = []

    v_norm = norm("เออตอนนี้บีเซ็กเขามีเวอร์ชั่นใหม่ล่าสุดเวิร์ฉันไร้เอ่ย")
    if "BC Ai Account" not in v_norm or "เวอร์ชันอะไร" not in v_norm:
        problems.append(f"version STT norm failed: {v_norm!r}")
    if "BC Ai Account" not in norm("เออตอนนี้บีเซฟเขามีเวอร์ชันใหม่ล่าสุด"):
        problems.append("STT norm missed 'บีเซฟเขา'")

    v_hints = " ".join(expand("เออตอนนี้บีเซ็กเขามีเวอร์ชั่นใหม่ล่าสุดเวิร์ฉันไร้เอ่ย"))
    if "ภาพรวมจุดเด่น BC Ai Account" not in v_hints:
        problems.append(f"latest-version ask missed sales-overview hint: {v_hints!r}")

    long_sales_q = "โอเคขออภัย เมื่อกี้มีเสียงหัวเราะดังเข้าไปก็เลยงงนิดหน่อย แต่ว่าอยากจะรู้เกี่ยวกับว่านี้เนี่ยฟีเจอร์เก็ตการขายเนี้ยมีอะไรใหม่น่าสนใจบ้าง"
    s_hints = expand(long_sales_q)
    if not s_hints or "ภาพรวมระบบขายสินค้า" not in s_hints[0]:
        problems.append(f"sales-feature ask missed howto-sale-overview hint: {s_hints!r}")
    if "ภาพรวมระบบขายสินค้า" in " ".join(expand("อยากดูรายงานการขายแยกสาขา")):
        problems.append("sales-report ask falsely hijacked by sales-feature hint")

    fb = build_q(long_sales_q, [], [{"role": "user", "content": "ขอบคุณครัฐค่ะ เอาต้อนรถเกิดนะคะ"}])
    if not fb or "ภาพรวมระบบขายสินค้า" not in fb[0]:
        problems.append(f"fallback query missed sales hint: {fb!r}")
    if not any("น่าสนใจบ้าง" in q or "ภาพรวมระบบขายสินค้า" in q for q in fb):
        problems.append(f"long utterance tail lost: {fb!r}")
    if len(fb) >= 2 and "น่าสนใจบ้าง" not in fb[1]:
        problems.append(f"long raw query truncated tail instead of preamble: {fb[1]!r}")

    for apol in ("โอเคขออภัย", "ขออภัยครับ", "ขอโทษทีครับ"):
        if not is_non(apol, "", []):
            problems.append(f"pure apology not skipped as non-search: {apol!r}")
    if is_non(long_sales_q, "", []):
        problems.append("apology + real sales question falsely skipped as non-search")

    return name, problems


def check_real_call_fh2qh_etax_voice_closing_and_reg():
    """2026-12-17 call 1797477144903-fh2qh:
    (1) STT 'เสี่ยงผู้หญิง' -> 'เสียงผู้หญิง' and 'วางขายได้เลยครับ' -> closing 'วางสายได้เลยครับ',
    (2) 'ต้องการทราบวิธีการใช้ระบบอีแท็ก' switches topic cleanly (no signup ctx pollution) and hits e-Tax hint,
    (3) 'โปรแกรม สามารถออก ใบกำกับภาษีในระบบอีแท็กได้หรือไม่' hits sys-etax-invoice hint (not 5017/1004 fallback),
    (4) 'ต้องการทราบการลงทะเบียนใช้โปรแกรมก่อน' matches demo/trial/contact hint, and 'ต้องการรู้วิธีใช้ BC Account' hits start-first-day."""
    name = "retrieval: call fh2qh e-Tax topic switch, voice-gender typo, hangup norm, reg/usage routing"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    wanted = {
        "_PHONE_INTENT_HINTS", "_normalize_bc_stt_typos", "_expand_phone_intent_queries",
        "_NON_SEARCH_STRIP_RE", "_CB_INTENT_ONLY_RE", "_REAL_Q_OR_PRODUCT_RE",
        "_CALL_META_ASK_RE", "_CLOSING_ONLY_RE", "_BOILERPLATE_CTX_RE",
        "_REPEAT_PREV_ANSWER_RE", "_INCOMPLETE_TAIL_RE", "_is_incomplete_thai_tail",
        "_STANDALONE_TOPIC_RE", "_FOLLOWUP_START_RE", "_VAGUE_FOLLOWUP_RE",
        "_CONTINUATION_HINT_RE", "_EXPLICIT_TOPIC_SWITCH_RE", "_is_explicit_topic_switch", "_TOPIC_FAMILY_RES",
        "_stt_ears_diverge", "_extract_recent_topic", "_is_non_search_phone_turn",
        "_build_phone_fallback_queries",
    }
    picked = [n for n in tree.body if defined_names(n) & wanted]
    ns = {"re": re, "C": type("C", (), {"SCREEN_MARK": "[จอ]", "SILENT_MARK": "[เงียบ]"})}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), ns)
    norm = ns["_normalize_bc_stt_typos"]
    expand = ns["_expand_phone_intent_queries"]
    is_non = ns["_is_non_search_phone_turn"]
    is_switch = ns["_is_explicit_topic_switch"]
    build_q = ns["_build_phone_fallback_queries"]
    problems = []

    v_fix = norm("ขอเปลี่ยนเสียงของคุณเป็นเสี่ยงผู้หญิงได้ไหมครับ")
    if "เสียงผู้หญิง" not in v_fix or not is_non(v_fix, "", []):
        problems.append(f"voice-gender typo not normalized/skipped: {v_fix!r}")

    close_fix = norm("โอเคครับอย่างนั้นขอบคุณมากวางขายได้เลยครับ")
    if "วางสาย" not in close_fix or not is_non(close_fix, "", []):
        problems.append(f"hangup STT 'วางขายได้เลยครับ' not normalized/skipped: {close_fix!r}")

    if not is_switch("ต้องการทราบวิธีการใช้ระบบอีแท็ก"):
        problems.append("'ต้องการทราบวิธีการใช้ระบบอีแท็ก' not detected as topic switch")
    etax_fb = build_q(
        "ต้องการทราบวิธีการใช้ระบบอีแท็ก",
        [],
        [{"role": "user", "content": "ต้องการทราบการลงทะเบียนใช้โปรแกรมก่อน"}],
    )
    if not etax_fb or "e-Tax" not in etax_fb[0] or any("ลงทะเบียน" in q for q in etax_fb):
        problems.append(f"e-Tax query polluted or missing e-Tax hint: {etax_fb!r}")

    etax_issue_hints = " ".join(expand("โปรแกรม สามารถออก ใบกำกับภาษีในระบบอีแท็กได้หรือไม่"))
    if "4017" not in etax_issue_hints or "ETDA" not in etax_issue_hints:
        problems.append(f"e-Tax issue ask missed sys-etax hint: {etax_issue_hints!r}")

    reg_hints = " ".join(expand("ต้องการทราบการลงทะเบียนใช้โปรแกรมก่อน"))
    if "Demo" not in reg_hints or "@bcaccount" not in reg_hints:
        problems.append(f"registration ask missed demo/contact hint: {reg_hints!r}")

    use_hints = " ".join(expand("ต้องการรู้วิธีใช้ BC Account"))
    if "7 ขั้นตอน" not in use_hints:
        problems.append(f"'ต้องการรู้วิธีใช้ BC Account' missed start-first-day hint: {use_hints!r}")

    sw_buy_hints = " ".join(expand("ถ้าฉันอยากซื้อซอฟต์แวร์เกี่ยวกับร้านอุปกรณ์ไฟฟ้า"))
    if "3 รุ่น" not in sw_buy_hints or "@bcaccount" not in sw_buy_hints:
        problems.append(f"software purchase ask missed pricing/contact hint: {sw_buy_hints!r}")

    return name, problems


LOUD, FAR = -24.0, -40.0  # a caller at the phone; a voice the line or the room keeps far off
def check_stream_holes_are_logged():
    """2026-12-19 call 1797689402098-qu0jj: the first answer went silent 0.43 s mid-word, the first filler 0.64 s.
    A streamed piece that comes after its phrase has played out, and an event loop that wakes late (with the full
    GC that ran inside it), each leave a log line, so the next hole says which one it was."""
    name = "stream holes: a late TTS piece, a stalled event loop and a full GC inside it are logged"
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    owner = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == CLASS_NAME)
    emit = [n for n in owner.body if isinstance(n, ast.FunctionDef) and n.name == "emit"]
    picked = [n for n in tree.body if (defined_names(n) & {"_LAST_FULL_GC", "_time_full_gc"})
              or (isinstance(n, ast.AsyncFunctionDef) and n.name == "watch_loop_stalls")]
    if len(emit) != 1 or len(picked) != 3:
        return name, [f"not found in {SOURCE.name}: emit / _LAST_FULL_GC / _time_full_gc / watch_loop_stalls"]
    picked.append(ast.ClassDef(name="Handler", bases=[ast.Name("Base", ast.Load())], keywords=[], body=emit,
                               decorator_list=[], type_params=[]))
    records = Records()
    quiet = logging.getLogger(f"test-holes-{id(records)}")
    quiet.addHandler(records)
    quiet.setLevel(logging.INFO)
    quiet.propagate = False

    class AdditionalOutputs:
        def __init__(self, *args):
            self.args = args

    class Base:
        def emit(self):
            return self.next_out

    scope = {"np": np, "time": time, "asyncio": asyncio, "log": quiet, "masked": lambda text: text,
             "call_id": lambda: "test", "AdditionalOutputs": AdditionalOutputs, "Base": Base}
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), scope)
    problems = []

    h = scope["Handler"]()
    h.generator, h.playing = None, ()
    h.next_out = ((24000, np.zeros((1, 14400), np.float32)), AdditionalOutputs({"kind": "bot", "text": "ได้เลยครับ"}))
    h.emit()  # first piece: 0.6 s
    h.next_out = (24000, np.zeros((1, 12000), np.float32))
    h.emit()  # next piece while 0.6 s is still queued: no hole
    if any("ran dry" in line for line in records.lines):
        problems.append(f"an on-time piece was logged as a hole: {records.lines}")
    s, e, text, filler = h.playing[-1]
    h.playing = ((s, time.monotonic() - 0.4, text, filler),)  # the queued audio ran out 0.4 s ago
    h.emit()
    dry = [int(m.group(1)) for line in records.lines if (m := re.search(r"ran dry (\d+) ms", line))]
    if len(dry) != 1 or not 380 <= dry[0] <= 480:
        problems.append(f"a piece 0.4 s late should log one hole of ~400 ms: {records.lines}")

    records.lines.clear()

    async def stall_twice():
        watch = asyncio.create_task(scope["watch_loop_stalls"](period=0.02, warn_s=0.1))
        await asyncio.sleep(0.06)
        time.sleep(0.25)  # something holds the loop, no GC
        await asyncio.sleep(0.06)
        gc.callbacks.append(scope["_time_full_gc"])
        try:
            began = time.perf_counter()
            while time.perf_counter() - began < 0.25:  # full collections hold the loop
                gc.collect()
        finally:
            gc.callbacks.remove(scope["_time_full_gc"])
        await asyncio.sleep(0.06)
        watch.cancel()

    asyncio.run(stall_twice())
    stalls = [line for line in records.lines if "event loop stalled" in line]
    if len(stalls) != 2 or "full GC" in stalls[0] or "full GC" not in stalls[1]:
        problems.append(f"want two stalls, the second naming its full GC: {records.lines}")
    return name, problems


CHECKS = [
    # the caller's first word is one the secretary is saying: no echo on a phone line, so it is the caller
    lambda: check_live("phone: cut-in starting with the secretary's own word", True, TELLING,
                       [("เรื่อง", 0.8, LOUD)], True),
    lambda: check_live("phone: cut-in repeating the question's words", True, ASKING,
                       [("ใช่", 0.8, LOUD), ("ใช่ลองใช้อยู่", 0.3, LOUD)], True),
    # 2026-11-23 16:18: the line turned the caller down mid-sentence and the answer was never stopped
    lambda: check_live("phone: caller turned down by the line mid-sentence", True, TELLING,
                       [("นะครับ", 0.8, LOUD), ("นะครับราคาโปรแกรม", 0.5, FAR)], True),
    lambda: check_live("phone: far-off voice does not cut in, logged once", True, TELLING,
                       [("ราคา", 0.8, FAR), ("ราคาโปรแกรม", 0.3, FAR), ("ราคาโปรแกรมเท่าไหร่", 0.3, FAR)], False,
                       want_log="too quiet to cut in"),
    lambda: check_live("phone: loud clear words cut in at once", True, TELLING, [("หยุดก่อน", 0.8, LOUD)], True),
    lambda: check_live("phone: a hesitation alone does not cut in", True, TELLING, [("เอ่อ", 0.8, LOUD)], False),
    lambda: check_live("phone: an error in the live ear is logged", True, TELLING,
                       [(RuntimeError("ear down"), 0.8, LOUD)], False, want_log="live words failed"),
    # the browser has a speaker next to the mic: its echo guard stays
    lambda: check_live("browser: its own words back from the speaker are not shown", False, TELLING,
                       [("เรื่องระบบบัญชี", 0.8, LOUD)], False, want_sent=0),
    lambda: check_live("browser: the caller's words are shown", False, TELLING,
                       [("ขอถามราคาหน่อย", 0.8, LOUD)], False, want_sent=1),
    # 2026-11-24: 1-syllable glitches ("แห่"), bare digits ("660"), and -35 dBFS side chatter must not cut off
    lambda: check_live("phone: 1-syllable misheard glitch does not cut in", True, TELLING,
                       [("แห่", 0.8, -28.0)], False, want_log="too quiet to cut in"),
    lambda: check_live("phone: bare digits alone do not cut in", True, TELLING,
                       [("660", 0.8, -25.0)], False, want_log="too quiet to cut in"),
    lambda: check_live("phone: -35 dBFS side chatter rejected by -31 dBFS threshold", True, TELLING,
                       [("ราคาโปรแกรม", 0.8, -35.0)], False, want_log="too quiet to cut in"),
    # 2026-11-23 17:00:00: the caller's "ใช่" to "...ใช่ไหมครับ" was dropped as the secretary's own voice
    lambda: check_turn("phone: a yes made of the question's word is a turn", True, ASKING, "ใช่", False),
    lambda: check_turn("browser: its own words back are still echo", False, ASKING, "ใช่ไหมครับ", True),
    # 2026-12-14 call 1797236538733-vkg58 continuity fixes
    lambda: check_live("phone: -30 dBFS side chatter does not cut in", True, TELLING,
                       [("จากชื่อในเมือง", 0.8, -30.0)], False, want_log="too quiet to cut in"),
    lambda: check_live("phone: bare 'ครับ' backchannel while AI speaks does not cut in", True, TELLING,
                       [("ครับ", 0.5, LOUD)], False),
    check_audio_callback_no_barge_freeze,
    check_fast_chat_wake_and_thanks,
    check_stock_count_intent_hint,
    check_cut_played_snapshot,
    check_qa_cache_blocks_callback_pii,
    check_lead_nudge_catches_correct_confirm,
    check_repeat_request_skips_brain_re_search,
    check_voice_gender_and_ctx_isolation,
    check_call_center_meta_and_closing_fixes,
    check_public_prompt_no_owner_leak_and_stt_norm,
    check_real_call_fxl4q_stt_and_intent_routing,
    check_real_call_hdlgs_version_sales_and_apology,
    check_real_call_fh2qh_etax_voice_closing_and_reg,
    check_stream_holes_are_logged,
]


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    failed = 0
    for check in CHECKS:
        name, problems = check()
        if problems:
            failed += 1
            print(f"FAIL {name}: {'; '.join(problems)}")
    print(f"{len(CHECKS) - failed}/{len(CHECKS)} barge-in cases passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
