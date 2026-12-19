#!/usr/bin/env python
"""Unit & AST regression tests for runtime TTS provider switching in jarvis/voice_agent.py."""
import ast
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

TARGET_NAMES = {
    "_TTS_PROVIDER_LOCK",
    "_CLOUD_TTS_CACHE",
    "_CLOUD_TTS_DOWN_CALLS",
    "_CLOUD_TTS_QUOTA_UNTIL",
    "_QUOTA_ERR_RE",
    "get_tts_provider_name",
    "get_tts_status",
    "_refresh_fillers_for_provider",
    "set_tts_provider",
    "speak",
}


def defined_names(node):
    if isinstance(node, ast.FunctionDef):
        return {node.name}
    if isinstance(node, ast.Assign):
        return {t.id for t in node.targets if isinstance(t, ast.Name)}
    return set()


def check_endpoints_in_ast(tree):
    make_app_fn = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "make_app"), None)
    assert make_app_fn is not None, "make_app not found"
    src = ast.get_source_segment(SOURCE.read_text(encoding="utf-8"), make_app_fn) or ""
    assert '@app.get("/tts/provider")' in src, "GET /tts/provider missing in make_app"
    assert '@app.post("/tts/provider")' in src, "POST /tts/provider missing in make_app"
    assert "if public:" in src and "status_code=403" in src, "POST /tts/provider must guard public=True"


def load_scope():
    text = SOURCE.read_text(encoding="utf-8")
    tree = ast.parse(text)
    check_endpoints_in_ast(tree)

    picked = [n for n in tree.body if defined_names(n) & TARGET_NAMES]
    found_names = set().union(*map(defined_names, picked))
    missing = TARGET_NAMES - found_names
    assert not missing, f"Missing expected symbols in voice_agent.py: {sorted(missing)}"

    calls = {"el": 0, "omni": 0}

    class FakeElevenLabs:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def synthesize_pcm24k(self, text, lang="th", emotion="friendly"):
            calls["el"] += 1
            return np.full(240, 0.2, dtype=np.float32)

        def stats(self):
            return {"enabled": True, "hits": calls["el"]}

    class FakeGemini:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def synthesize_pcm24k(self, text, lang="th", emotion="friendly"):
            return np.full(240, 0.15, dtype=np.float32)

        def stats(self):
            return {"enabled": True}

    fake_omni_model = types.SimpleNamespace(name="fake_omnivoice")
    fake_omni_prompt = {"speaker": "bc_default"}
    local_state = {"voice": None}

    def fake_local_tts_voice():
        if local_state["voice"] is None:
            local_state["voice"] = (fake_omni_model, fake_omni_prompt)
        return local_state["voice"]

    def fake_omnivoice_speak(model, prompt, norm, lang):
        assert model is fake_omni_model
        assert prompt is fake_omni_prompt
        calls["omni"] += 1
        return np.full((1, 240), 0.3, dtype=np.float32)

    cfg = types.SimpleNamespace(
        TTS_PROVIDER="elevenlabs",
        ELEVENLABS_API_KEY="test-el-key",
        ELEVENLABS_VOICE_ID="voice-1",
        ELEVENLABS_MODEL_ID="eleven_v4_turbo",
        ELEVENLABS_SPEED=1.0,
        ELEVENLABS_ECONOMY_MODE=True,
        GEMINI_API_KEY="test-gm-key",
        GEMINI_TTS_MODEL="gemini-tts",
        GEMINI_TTS_VOICE="Kore",
        TTS_CACHE_DIR="cache",
        TTS_CACHE_MAX_MB=100,
        TTS_MODEL="hotdogs/omnivoice-thai",
        TTS_SAMPLE_RATE=24000,
    )

    initial_el = FakeElevenLabs(api_key=cfg.ELEVENLABS_API_KEY)
    quiet = logging.getLogger("test-tts-provider")
    quiet.handlers.clear()
    quiet.addHandler(logging.NullHandler())

    fillers = {"hello": np.zeros((1, 10), np.float32), "wait_th_1": np.zeros((1, 10), np.float32)}
    filler_text = {
        "hello": "สวัสดีครับ",
        "phone_intro": "มีอะไรให้เจาร์วิสช่วยดูแลไหมครับ",
        "version_notice": "เวอร์ชันล่าสุด",
        "returning_ask": "สอบถามเรื่องเดิมไหมครับ",
        "wait_th_1": "รอสักครู่นะครับ",
    }

    scope = {
        "re": re,
        "time": time,
        "threading": threading,
        "np": np,
        "C": cfg,
        "log": quiet,
        "ElevenLabsTTS": FakeElevenLabs,
        "GeminiTTS": FakeGemini,
        "_LOCAL_TTS": local_state,
        "_local_tts_voice": fake_local_tts_voice,
        "_omnivoice_speak": fake_omnivoice_speak,
        "_prepare_tts_text": lambda text, lang: (text or "").strip(),
        "_tts_silence": lambda: np.zeros((1, 24), np.float32),
        "level": lambda arr: np.asarray(arr, dtype=np.float32).reshape(-1),
        "_note_voice_rms": lambda arr: None,
        "call_id": lambda: "call-1",
        "CALL_LANG": {},
        "FILLERS": fillers,
        "FILLER_TEXT": filler_text,
        "tts": ("elevenlabs", initial_el),
    }
    exec(compile(ast.fix_missing_locations(ast.Module(body=picked, type_ignores=[])), str(SOURCE), "exec"), scope)
    scope["_CLOUD_TTS_CACHE"]["elevenlabs"] = initial_el
    return scope, calls, cfg


def main():
    scope, calls, cfg = load_scope()
    get_name = scope["get_tts_provider_name"]
    get_status = scope["get_tts_status"]
    set_prov = scope["set_tts_provider"]
    speak = scope["speak"]

    assert get_name() == "elevenlabs"
    st = get_status()
    assert st["provider"] == "elevenlabs"
    assert st["elevenlabsAvailable"] is True
    assert st["omnivoiceAvailable"] is True

    speak("สวัสดีครับ")
    assert calls["el"] == 1 and calls["omni"] == 0

    # Switch to omnivoice -> loads local voice, invalidates stale wait filler, routes speak to OmniVoice
    res = set_prov("omnivoice")
    assert res["ok"] is True
    assert res["provider"] == "omnivoice"
    assert res["switched"] is True
    assert res["omnivoiceLoaded"] is True
    assert "wait_th_1" not in scope["FILLERS"], "stale wait filler must be cleared on provider switch"
    assert "hello" in scope["FILLERS"], "core greeting filler should be re-rendered on switch"

    calls["el"] = 0
    calls["omni"] = 0
    speak("สวัสดีครับ")
    assert calls["omni"] == 1 and calls["el"] == 0

    # Switch back to elevenlabs -> clears quota lock, uses cached ElevenLabs again
    scope["_CLOUD_TTS_QUOTA_UNTIL"] = time.monotonic() + 600.0
    scope["_CLOUD_TTS_DOWN_CALLS"].add("call-1")
    res_back = set_prov("elevenlabs")
    assert res_back["ok"] is True
    assert res_back["provider"] == "elevenlabs"
    assert res_back["switched"] is True
    assert res_back["quotaFallbackActive"] is False
    assert "call-1" not in scope["_CLOUD_TTS_DOWN_CALLS"]

    calls["el"] = 0
    calls["omni"] = 0
    speak("ทดสอบกลับเป็นอีเลฟเว่นแล็บ")
    assert calls["el"] == 1 and calls["omni"] == 0

    # Invalid provider rejected without corrupting current provider
    bad = set_prov("invalid_tts")
    assert bad["ok"] is False
    assert get_name() == "elevenlabs"

    # Missing ElevenLabs key cannot switch to elevenlabs
    cfg.ELEVENLABS_API_KEY = ""
    scope["tts"] = scope["_local_tts_voice"]()
    no_key = set_prov("elevenlabs")
    assert no_key["ok"] is False
    assert get_name() == "omnivoice"

    print("test-tts-provider.py: ALL PASSED")


if __name__ == "__main__":
    main()
