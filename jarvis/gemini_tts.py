"""Real-time Streaming TTS via Google AI Studio Gemini TTS (PCM 24 kHz, zero GPU usage) with local disk PCM cache."""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import threading
from typing import Iterator

import httpx
import numpy as np

from elevenlabs_tts import SPEAKABLE_RE

log = logging.getLogger("voice")

SAMPLE_RATE = 24000
# ~120 ms per streamed PCM chunk at 24 kHz int16 mono (24000 * 0.12 * 2 bytes = 5760 bytes)
CHUNK_BYTES = 5760


class GeminiTTS:
    """Persistent HTTP keep-alive streaming client for Gemini TTS (`pcm_24000`) with atomic disk caching."""

    def __init__(
        self,
        api_key: str,
        model_id: str = "gemini-3.8-flash-tts",
        voice_name: str = "Orus",
        timeout: float = 20.0,
        cache_dir: str | None = None,
        max_cache_mb: int = 500,
    ) -> None:
        self.api_key = (api_key or "").strip()
        self.model_id = (model_id or "gemini-3.8-flash-tts").strip()
        self.voice_name = (voice_name or "Orus").strip()
        self.cache_dir = cache_dir
        self.max_cache_bytes = max(20, int(max_cache_mb)) * 1024 * 1024
        self._cache_lock = threading.Lock()
        self.cache_hits = 0
        self.cache_misses = 0
        self.chars_saved = 0
        if self.cache_dir:
            os.makedirs(self.cache_dir, exist_ok=True)
        self._client = httpx.Client(
            base_url="https://generativelanguage.googleapis.com",
            timeout=httpx.Timeout(connect=5.0, read=timeout, write=10.0, pool=5.0),
            headers={
                "x-goog-api-key": self.api_key,
                "Content-Type": "application/json",
            },
        )

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def _cache_path(self, text: str, lang: str | None) -> str | None:
        if not self.cache_dir:
            return None
        key_src = f"gemini|{self.model_id}|{self.voice_name}|{lang or 'auto'}|{text}"
        digest = hashlib.sha256(key_src.encode("utf-8")).hexdigest()[:24]
        return os.path.join(self.cache_dir, f"{digest}.pcm")

    def _read_cache(self, path: str | None) -> bytes | None:
        if not path or not os.path.exists(path):
            return None
        try:
            with open(path, "rb") as f:
                raw = f.read()
            if len(raw) < 400:
                return None
            try:
                os.utime(path, None)
            except OSError:
                pass
            return raw
        except OSError:
            return None

    def _write_cache(self, path: str | None, raw: bytes) -> None:
        if not path or len(raw) < 400:
            return
        tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with self._cache_lock:
                with open(tmp, "wb") as f:
                    f.write(raw)
                os.replace(tmp, path)
                self._evict_if_needed()
        except OSError:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass

    def _evict_if_needed(self) -> None:
        if not self.cache_dir:
            return
        try:
            entries = []
            total = 0
            for name in os.listdir(self.cache_dir):
                if not name.endswith(".pcm"):
                    continue
                fp = os.path.join(self.cache_dir, name)
                try:
                    st = os.stat(fp)
                    entries.append((st.st_mtime, st.st_size, fp))
                    total += st.st_size
                except OSError:
                    continue
            if total <= self.max_cache_bytes:
                return
            entries.sort(key=lambda x: x[0])
            target = int(self.max_cache_bytes * 0.85)
            for _, sz, fp in entries:
                if total <= target:
                    break
                try:
                    os.remove(fp)
                    total -= sz
                except OSError:
                    pass
        except OSError:
            pass

    @staticmethod
    def _yield_pcm_chunks(raw: bytes) -> Iterator[np.ndarray]:
        usable = len(raw) - (len(raw) % 2)
        for off in range(0, usable, CHUNK_BYTES):
            piece = raw[off:min(off + CHUNK_BYTES, usable)]
            if len(piece) >= 2:
                arr = np.frombuffer(piece, dtype="<i2").astype(np.float32) / 32768.0
                yield arr.reshape(1, -1)

    def _payload(self, text: str) -> dict:
        return {
            "contents": [{"role": "user", "parts": [{"text": text}]}],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {
                        "prebuiltVoiceConfig": {"voiceName": self.voice_name}
                    }
                },
            },
        }

    def stream_pcm24k(self, text: str, lang: str | None = None, emotion: str = "friendly") -> Iterator[np.ndarray]:
        """Yield (1, N) float32 24 kHz chunks from local disk cache (<1ms, 0 credits) or live Gemini SSE stream."""
        cleaned = (text or "").strip()
        if not self.enabled or not cleaned or not SPEAKABLE_RE.search(cleaned):
            return
        cpath = self._cache_path(cleaned, lang)
        cached = self._read_cache(cpath)
        if cached is not None:
            self.cache_hits += 1
            self.chars_saved += len(cleaned)
            log.info("TTS-CACHE HIT [gemini] (0 credits, saved %d chars total): %s", self.chars_saved, cleaned[:60])
            yield from self._yield_pcm_chunks(cached)
            return

        self.cache_misses += 1
        url = f"/v1beta/models/{self.model_id}:streamGenerateContent?alt=sse"
        buf = bytearray()
        full_pcm = bytearray()
        completed = False
        try:
            with self._client.stream("POST", url, json=self._payload(cleaned)) as resp:
                if resp.status_code != 200:
                    err_body = resp.read().decode("utf-8", errors="replace")[:240]
                    raise RuntimeError(f"Gemini TTS HTTP {resp.status_code}: {err_body}")
                for line in resp.iter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if not data_str or data_str == "[DONE]":
                        continue
                    obj = json.loads(data_str)
                    for cand in obj.get("candidates", []):
                        for part in cand.get("content", {}).get("parts", []):
                            b64 = (part.get("inlineData") or {}).get("data")
                            if not b64:
                                continue
                            raw = base64.b64decode(b64)
                            if not raw:
                                continue
                            buf.extend(raw)
                            while len(buf) >= CHUNK_BYTES:
                                take = bytes(buf[:CHUNK_BYTES])
                                del buf[:CHUNK_BYTES]
                                full_pcm.extend(take)
                                arr = np.frombuffer(take, dtype="<i2").astype(np.float32) / 32768.0
                                yield arr.reshape(1, -1)
            rem = len(buf) - (len(buf) % 2)
            if rem > 0:
                tail = bytes(buf[:rem])
                full_pcm.extend(tail)
                arr = np.frombuffer(tail, dtype="<i2").astype(np.float32) / 32768.0
                yield arr.reshape(1, -1)
            if not full_pcm:
                raise RuntimeError("Gemini TTS returned empty audio")
            completed = True
        finally:
            if completed and full_pcm:
                self._write_cache(cpath, bytes(full_pcm))

    def synthesize_pcm24k(self, text: str, lang: str | None = None, emotion: str = "friendly") -> np.ndarray:
        """Synthesize a complete phrase cleanly with 5ms edge fades (eliminates chunk-boundary clicks/stutters)."""
        parts = list(self.stream_pcm24k(text, lang=lang, emotion=emotion))
        if not parts:
            return np.zeros((1, SAMPLE_RATE // 10), np.float32)
        arr = np.concatenate(parts, axis=1).reshape(-1)
        fade = min(120, arr.size // 4)  # 5ms linear fade-in/out @ 24 kHz
        if fade > 1:
            ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
            arr[:fade] *= ramp
            arr[-fade:] *= ramp[::-1]
        return arr.reshape(1, -1)

    def stats(self) -> dict:
        files = 0
        total_bytes = 0
        if self.cache_dir and os.path.isdir(self.cache_dir):
            for name in os.listdir(self.cache_dir):
                if name.endswith(".pcm"):
                    files += 1
                    try:
                        total_bytes += os.path.getsize(os.path.join(self.cache_dir, name))
                    except OSError:
                        pass
        return {
            "provider": "gemini",
            "model": self.model_id,
            "voice": self.voice_name,
            "files": files,
            "size_mb": round(total_bytes / (1024 * 1024), 2),
            "hits": self.cache_hits,
            "misses": self.cache_misses,
            "chars_saved": self.chars_saved,
        }
