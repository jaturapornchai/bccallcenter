#!/usr/bin/env python
"""Regression & TDD tests for selective DeepSeek Think Mode, X-get-Y promotion hints,
sticky conversation note slugs, and multi-pass brain retrieval.
"""
import ast
import json
import logging
import re
import sys
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VA_SRC = ROOT / "jarvis" / "voice_agent.py"
sys.path.insert(0, str(ROOT / "jarvis"))
sys.path.insert(0, str(ROOT / "jarvis" / "_vendor"))

import config as C  # noqa: E402
from brain_mirror import BrainVaultMirror, _normalize_search_text, _tokenize_query  # noqa: E402

TARGET_NAMES = {
    "CALL_LAST_SLUGS",
    "_extract_note_slugs",
    "_PHONE_INTENT_HINTS",
    "_ASPECT_ANGLE_RULES",
    "_normalize_bc_stt_typos",
    "_expand_phone_intent_queries",
    "_decompose_multi_angle_queries",
    "_STANDALONE_TOPIC_RE",
    "_EXPLICIT_TOPIC_SWITCH_RE",
    "_FOLLOWUP_START_RE",
    "_is_explicit_topic_switch",
    "_TOPIC_FAMILY_RES",
    "_INCOMPLETE_TAIL_RE",
    "_is_incomplete_thai_tail",
    "_DANGLING_FRAGMENT_RE",
    "_is_dangling_fragment_turn",
    "_FOREIGN_SLIP_RE",
    "_sanitize_thai_reply_text",
    "_COMPLEX_THINK_RE",
    "_should_use_think_mode",
    "DSML_BAR",
    "DSML_START",
    "deepseek_tokens",
    "llm_tokens",
}


def defined_names(node):
    if isinstance(node, ast.FunctionDef):
        return {node.name}
    if isinstance(node, ast.Assign):
        return {t.id for t in node.targets if isinstance(t, ast.Name)}
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        return {node.target.id}
    return set()


def load_voice_agent_subset():
    text = VA_SRC.read_text(encoding="utf-8")
    tree = ast.parse(text)
    picked = [n for n in tree.body if defined_names(n) & TARGET_NAMES]
    found = set().union(*map(defined_names, picked))
    missing = TARGET_NAMES - found
    assert not missing, f"Missing symbols in voice_agent.py: {sorted(missing)}"

    sent_bodies = []

    class FakeStreamResponse:
        def __init__(self, lines):
            self.status_code = 200
            self._lines = lines

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self):
            return iter(self._lines)

    class FakeHttpClient:
        def stream(self, method, url, json=None, timeout=None, headers=None):
            sent_bodies.append(json)
            chunks = [
                'data: {"choices":[{"delta":{"reasoning_content":"ลองวิเคราะห์ข้อมูลก่อน "}}]}',
                'data: {"choices":[{"delta":{"reasoning_content":"สรุปคำตอบ"}}]}',
                'data: {"choices":[{"delta":{"content":"มีแบบซื้อครบแถม"}}]}',
                'data: {"choices":[{"delta":{"content":"ในระบบครับ"}}]}',
                'data: {"choices":[],"usage":{"prompt_tokens":1200,"prompt_cache_hit_tokens":1024,"completion_tokens":9}}',
                'data: [DONE]',
            ]
            return FakeStreamResponse(chunks)

    cfg = types.SimpleNamespace(
        DEEPSEEK_MODEL="deepseek-flash",
        DEEPSEEK_URL="https://api.deepseek.com/v1",
        DEEPSEEK_API_KEY="test-key",
        DEEPSEEK_TIMEOUT=15,
        LLM_TEMPERATURE=0.2,
        DEEPSEEK_THINK_ENABLED=True,
        DEEPSEEK_THINK_EFFORT="low",
        LLM_PHONE_THINK_MAX_TOKENS=1024,
    )
    quiet = logging.getLogger("test-think-multipass")
    quiet.handlers.clear()
    quiet.addHandler(logging.NullHandler())

    scope = {
        "re": re,
        "json": json,
        "time": time,
        "C": cfg,
        "log": quiet,
        "DEEPSEEK": FakeHttpClient(),
        "FAST_CHAT": re.compile(r"^(?:สวัสดี|ขอบคุณ|ครับ|ค่ะ|โอเค)[\s.!?…]*$", re.I),
        "BRAIN_DOWN": "ขอโทษครับ ตอนนี้ระบบตอบไม่ได้ชั่วคราว",
        "httpx": types.SimpleNamespace(HTTPError=Exception),
        "dsml_calls": lambda m: [],
    }
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(VA_SRC), "exec"), scope)
    return scope, sent_bodies, cfg


def main():
    # 1. Config knobs check
    assert hasattr(C, "DEEPSEEK_THINK_ENABLED"), "Missing C.DEEPSEEK_THINK_ENABLED"
    assert hasattr(C, "DEEPSEEK_THINK_EFFORT"), "Missing C.DEEPSEEK_THINK_EFFORT"
    assert hasattr(C, "LLM_PHONE_THINK_MAX_TOKENS"), "Missing C.LLM_PHONE_THINK_MAX_TOKENS"
    assert int(C.LLM_PHONE_THINK_MAX_TOKENS) >= 1024

    # 2. Load voice_agent symbols
    scope, sent_bodies, cfg = load_voice_agent_subset()
    expand = scope["_expand_phone_intent_queries"]
    should_think = scope["_should_use_think_mode"]
    deepseek_tokens = scope["deepseek_tokens"]
    extract_slugs = scope["_extract_note_slugs"]

    # 3. X แถม Y intent expansion without "ซื้อ"
    for q in ("ถ้าเจ็ดแถมสองล่ะ", "7แถม2", "ผมจะตั้งเป็นเจ็ดแถมสองอ่ะทำยังไง", "มีแบบสองแถมหนึ่งไหม"):
        hints = expand(q)
        joined = " ".join(hints)
        assert "โปรโมชันอัตโนมัติ" in joined and "2015" in joined, f"Expected promo hints for {q!r}, got {hints!r}"

    # 4. brain_mirror normalization & retrieval on "ถ้าเจ็ดแถมสองล่ะ"
    norm_q = _normalize_search_text("ถ้าเจ็ดแถมสองล่ะ")
    assert "โปรโมชัน" in norm_q and "2015" in norm_q, f"Expected promo normalization, got {norm_q!r}"
    bm = BrainVaultMirror(vault_dir=str(ROOT / "bcbrain" / "vault"))
    bm.load_from_dir()
    for q in ("ถ้าเจ็ดแถมสองล่ะ", "ผมจะตั้งเป็นเจ็ดแถมสองอ่ะทำยังไง"):
        meta = bm.search_with_meta(q, audience="user", limit=3)
        slugs = [h["slug"] for h in meta["hits"]]
        assert "howto-pos-hardware-display-promo" in slugs, f"Expected promo note for {q!r}, got {slugs!r}"
        assert "howto-line-modals-pack-replacement" not in slugs, f"Unexpected LINE note drift for {q!r}"

    # 5. Selective Think Mode heuristics
    assert should_think("สวัสดีครับ", []) is False
    assert should_think("เบอร์โทรติดต่ออะไร", []) is False
    assert should_think("ถ้าเจ็ดแถมสองล่ะ", []) is True
    assert should_think("ผมจะตั้งเป็นเจ็ดแถมสองอ่ะทำยังไง", []) is True
    assert should_think("ต้นทุนเฉลี่ยกับ FIFO ต่างกันยังไง", []) is True
    assert should_think("คำถามสั้นๆ", [], multi_pass=True) is True

    # 6. deepseek_tokens payload & reasoning_content isolation
    rbuf = []
    calls = []
    out_text = "".join(deepseek_tokens(
        [{"role": "user", "content": "hi"}],
        calls,
        tools=None,
        max_tokens=320,
        reasoning_effort="low",
        reasoning_out=rbuf,
    ))
    assert out_text == "มีแบบซื้อครบแถมในระบบครับ", f"reasoning leaked into content: {out_text!r}"
    assert "".join(rbuf) == "ลองวิเคราะห์ข้อมูลก่อน สรุปคำตอบ", f"unexpected reasoning_buf: {rbuf!r}"
    b0 = sent_bodies[-1]
    assert b0["reasoning_effort"] == "low"
    assert "temperature" not in b0, "temperature must be omitted when reasoning_effort != none"
    assert b0["max_tokens"] >= 1024

    # 6b. every boss call reports its first-word time and DeepSeek's cache use (stream_options only on api.deepseek.com)
    assert b0.get("stream_options") == {"include_usage": True}, f"usage not asked for: {b0.get('stream_options')}"
    stats = {}
    "".join(deepseek_tokens([{"role": "user", "content": "hi"}], [], tools=None, stats=stats))
    assert stats["usage"]["prompt_cache_hit_tokens"] == 1024 and stats["usage"]["completion_tokens"] == 9, stats
    assert 0 <= stats["first_word_s"] <= stats["done_s"], stats
    cfg.DEEPSEEK_URL = "https://ollama.com/v1"
    "".join(deepseek_tokens([{"role": "user", "content": "hi"}], [], tools=None))
    assert "stream_options" not in sent_bodies[-1], "other OpenAI-style hosts get the request as before"
    cfg.DEEPSEEK_URL = "https://api.deepseek.com/v1"

    rbuf_none = []
    "".join(deepseek_tokens(
        [{"role": "user", "content": "hi"}],
        calls,
        tools=None,
        max_tokens=320,
        reasoning_effort="none",
        reasoning_out=rbuf_none,
    ))
    b1 = sent_bodies[-1]
    assert b1["reasoning_effort"] == "none"
    assert b1["temperature"] == cfg.LLM_TEMPERATURE
    assert b1["max_tokens"] == 320

    # 7. _extract_note_slugs helper
    extracted = extract_slugs([
        "slug: howto-pos-hardware-display-promo\ncontent...",
        "อีกอัน slug: howto-pos-hardware-display-promo และ slug: menu-cat-2-stock",
    ])
    assert extracted == ["howto-pos-hardware-display-promo", "menu-cat-2-stock"], extracted

    # 8. Multi-angle decomposition & fusion triggers
    decomp = scope["_decompose_multi_angle_queries"]
    ang_promo_alert = decomp("8 แถม 2 จะมีเตือนมั้ย")
    joined_pa = " | ".join(ang_promo_alert)
    assert len(ang_promo_alert) >= 2, f"Expected multi-angle for 8-get-2 alert, got {ang_promo_alert!r}"
    assert "โปรโมชันอัตโนมัติ" in joined_pa and "2015" in joined_pa
    assert "เสียงแจ้งเตือน" in joined_pa and ("POS" in joined_pa or "หน้าจอแสดงผล" in joined_pa)

    ang_followup = decomp("ถ้ายิงเจ็ดชิ้นมันจะเตือนไหม", "ถ้าซื้อครบแปดแถมสามชิ้น")
    joined_fu = " | ".join(ang_followup)
    assert len(ang_followup) >= 2, f"Expected multi-angle for scan+alert follow-up, got {ang_followup!r}"
    assert "เสียงแจ้งเตือน" in joined_fu

    ang_cost = decomp("ถ้าขายก่อนซื้อต้นทุนจะเพี้ยนไหมแล้วแก้ยังไง")
    assert len(ang_cost) >= 2, f"Expected multi-angle for negative-stock costing, got {ang_cost!r}"
    assert any("2050" in a or "ต้นทุน" in a for a in ang_cost)

    ang_simple = decomp("เบอร์โทรติดต่ออะไร")
    assert len(ang_simple) <= 2, f"Expected lean queries for simple question, got {ang_simple!r}"

    assert should_think("8 แถม 2 จะมีเตือนมั้ย", []) is True
    assert should_think("คำถามสั้น", [], multi_angle=True) is True

    # 9. _sanitize_thai_reply_text replaces stray foreign slips while preserving tech acronyms
    san = scope["_sanitize_thai_reply_text"]
    assert san("อยู่ใน fórmula ซื้อครบแถม") == "อยู่ใน สูตร ซื้อครบแถม"
    assert san("ตั้งค่า POS FIFO และ VAT 7% เมนู 2015") == "ตั้งค่า POS FIFO และ VAT 7% เมนู 2015"

    # 10. Incomplete tail + dangling fragment guards
    is_frag = scope["_is_dangling_fragment_turn"]
    is_inc = scope["_is_incomplete_thai_tail"]
    for frag in ("แล้วถ้า", "แล้วถ้าเกิด", "คือว่า", "หมายถึง"):
        assert is_frag(frag) is True, f"Expected fragment=True for {frag!r}"
    for real_q in ("ถ้าซื้อครบแปดแถมสามชิ้น", "แล้วถ้าเจ็ดแถมสองล่ะ"):
        assert is_frag(real_q) is False, f"Expected fragment=False for {real_q!r}"
    assert is_inc("ไม่ใช่เสียงเตือนมีระบบ") is True

    # 11. AST verification: THINK-MODE log runs AFTER chunk_sentences(words) loop in reply()
    src_text = VA_SRC.read_text(encoding="utf-8")
    tree = ast.parse(src_text)
    reply_fn = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "reply"), None)
    assert reply_fn is not None
    reply_src = ast.get_source_segment(src_text, reply_fn) or ""
    idx_loop = reply_src.find("for chunk in chunk_sentences(words")
    idx_log = reply_src.find('"THINK-MODE (effort=%s')
    assert idx_loop != -1 and idx_log != -1 and idx_log > idx_loop, "THINK-MODE log must execute after chunk_sentences(words)"

    # 11b. /brain/ask hands Gemini Live the nearby text, not the repr of the whole search_nearby() dict
    assert '_compact_local(nearby["text"])' in src_text and "_compact_local(nearby)" not in src_text

    # 12. Call ch0eo: "มีระบบสะสมแต้มหรือเปล่า ... วิธีตัดแต้มทำยังไง" abstained with topCosine 0.0 although the note exists
    fix_stt = scope["_normalize_bc_stt_typos"]
    heard_points = "เอ่อคุณมีระบบสะสมแต้มหรือเปล่าสะทมแตมแล้วก็ วิธีสะสมวิถีตัดแต้มทำยังไง"
    fixed_points = fix_stt(heard_points)
    assert "สะทมแตม" not in fixed_points and "วิถี" not in fixed_points, f"STT points typos not repaired: {fixed_points!r}"
    assert "สะสมแต้ม" in fixed_points and "วิธีตัดแต้ม" in fixed_points, f"STT points typos not repaired: {fixed_points!r}"
    assert fix_stt("พิธีสะสมแต้มทำยังไง") == "วิธีสะสมแต้มทำยังไง"
    assert fix_stt("วิถีชีวิตชุมชน") == "วิถีชีวิตชุมชน", "a real word outside the points context must stay"

    pg = bm._get_pg()
    if pg is not None and pg.stats().get("ready"):
        # 12a. The vector leg is an exact scan: its best chunk is the true nearest chunk, never an HNSW near-miss
        q_points = "มีระบบสะสมแต้มหรือเปล่า วิธีสะสมแต้ม วิธีตัดแต้มทำยังไง"
        embed_points = f"{q_points} {' '.join(_tokenize_query(q_points, expand_synonyms=False, keep_codes=True)[:6])}"
        knn = pg.hybrid_search(q_points, tokens=[], audience="user", limit=1, embed_text=embed_points)
        truth = pg.slug_cosines(embed_points, ["howto-ar-member-points"], audience="user")
        assert knn["ok"] and knn["hits"][0]["slug"] == "howto-ar-member-points", f"vector leg missed the nearest chunk: {knn['hits'][:1]}"
        assert abs(knn["hits"][0]["cosine"] - truth["howto-ar-member-points"]) < 1e-3, (knn["hits"][0]["cosine"], truth)

        # 12b. A note that wins on words but sits outside the vector top-K reports its true cosine, not 0.0
        res_cut = bm.search_with_meta("วิธีตัดแต้มทำยังไง", limit=4, audience="user")
        assert res_cut["hits"][0]["slug"] == "howto-ar-member-points" and res_cut["hits"][0]["cosine"] > 0.3, res_cut["hits"][:1]

        # 12c. The caller's wording (raw STT, repaired STT, each half asked alone) is answered with the right menus
        for q, must in (
            (heard_points, ("1022",)),
            (fixed_points, ("1022", "บันทึกตัดแต้ม")),
            ("วิธีตัดแต้มทำยังไง", ("บันทึกตัดแต้ม", "6010")),
            ("วิธีสะสมแต้มทำยังไง", ("1022",)),
        ):
            ans = bm.quick_answer(q, audience="user", mode="ultra", max_chars=2500)
            assert "🛑 Abstain" not in ans, f"points question must not abstain: {q!r} -> {ans[:160]}"
            assert "slug: howto-ar-member-points" in ans.splitlines()[0], f"wrong note for {q!r}: {ans.splitlines()[0]}"
            assert all(k in ans for k in must), f"answer for {q!r} lacks {must}"

        # 12d. The semantic OOV gate still blocks off-topic questions that share a word with a note
        for oov in ("ราคาทองคำแท่งวันนี้บาทละเท่าไหร่ครับ", "อากาศที่เชียงใหม่พรุ่งนี้ฝนจะตกไหม"):
            assert "🛑 Abstain" in bm.quick_answer(oov, audience="user"), f"off-topic question must abstain: {oov}"

    print("test-think-and-multipass.py: ALL PASSED")


if __name__ == "__main__":
    main()
