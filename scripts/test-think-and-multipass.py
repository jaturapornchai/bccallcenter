#!/usr/bin/env python
"""Regression & TDD tests for selective DeepSeek Think Mode, X-get-Y promotion hints,
sticky conversation note slugs, and multi-pass brain retrieval.
"""
import ast
import json
import logging
import re
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VA_SRC = ROOT / "jarvis" / "voice_agent.py"
sys.path.insert(0, str(ROOT / "jarvis"))
sys.path.insert(0, str(ROOT / "jarvis" / "_vendor"))

import config as C  # noqa: E402
from brain_mirror import BrainVaultMirror, _normalize_search_text  # noqa: E402

TARGET_NAMES = {
    "CALL_LAST_SLUGS",
    "_extract_note_slugs",
    "_PHONE_INTENT_HINTS",
    "_normalize_bc_stt_typos",
    "_expand_phone_intent_queries",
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

    print("test-think-and-multipass.py: ALL PASSED")


if __name__ == "__main__":
    main()
