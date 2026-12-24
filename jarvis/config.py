"""Central settings for the Thai phone-style voice assistant."""
import os

import ctranslate2

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Secrets (DEEPSEEK_API_KEY) live in .env next to this file, never in code; a real environment variable wins.
if os.path.exists(_env := os.path.join(BASE_DIR, ".env")):
    with open(_env, encoding="utf-8") as _f:
        for _k, _, _v in (_l.strip().partition("=") for _l in _f):
            if _k and not _k.startswith("#"):
                os.environ.setdefault(_k, _v)

# Also load ONLY shared AI/TTS/Brain-PG keys from root ../.env.local (never pull Next.js PORT=3000!)
_SHARED_ROOT_KEYS = {
    "ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "ELEVENLABS_MODEL_ID", "ELEVENLABS_ECONOMY_MODE", "TTS_PROVIDER",
    "GEMINI_API_KEY", "GEMINI_LIVE_API_KEY", "GEMINI_TTS_MODEL", "GEMINI_TTS_VOICE",
    "JARVIS_LLM_BASE_URL", "JARVIS_LLM_MODEL", "JARVIS_LLM_API_KEY",
    "OLLAMA_BASE_URL", "OLLAMA_MODEL", "OLLAMA_API_KEY",
    "BRAIN_PG_HOST", "BRAIN_PG_PORT", "BRAIN_PG_DB", "BRAIN_PG_USER", "BRAIN_PG_PASSWORD",
    "BRAIN_PG_ENABLED", "BRAIN_EMBED_URL", "BRAIN_EMBED_MODEL",
    "FINAL_STT_COMPUTE_TYPE", "FORCE_CPU",
}
_root_env = os.path.join(os.path.dirname(BASE_DIR), ".env.local")
if os.path.exists(_root_env):
    with open(_root_env, encoding="utf-8") as _f:
        for _k, _, _v in (_l.strip().partition("=") for _l in _f):
            if _k in _SHARED_ROOT_KEYS and _v:
                os.environ.setdefault(_k, _v)

# --- Device: CUDA if a GPU is visible, else CPU (set FORCE_CPU=1 to test CPU mode) ---
HAS_CUDA = ctranslate2.get_cuda_device_count() > 0 and os.environ.get("FORCE_CPU") != "1"
DEVICE = "cuda" if HAS_CUDA else "cpu"

# --- STT (OpenThai 2.0 ASR Streaming ONNX on CPU) ---
# Streaming Zipformer-RNNT Thai + mixed English model (iApp). Runs incremental chunked decode on CPU so the GPU
# stays free for Ollama + the TTS. Prompt index: "th-TH" (32) or "th-mix" (63).
STT_MODEL = os.environ.get("STT_MODEL", "iapp/OpenThai2.0-ASR-Streaming-ONNX")
STT_MODEL_DIR = os.environ.get("STT_MODEL_DIR", os.path.join(BASE_DIR, "models", "openthai2_asr_fp32"))
STT_LANGUAGE = os.environ.get("STT_LANGUAGE", "th-mix")
STT_THREADS = int(os.environ.get("STT_THREADS", "4"))  # 4 threads/job avoids oversubscription across 10-15+ concurrent calls on 24-core CPU
# Default single ONNX session (batched B=2) saves ~2.5 GB RAM; set EAR23_DUAL_SESSION=1 to run Ear 2/3 on two separate sessions.
EAR23_DUAL_SESSION = os.environ.get("EAR23_DUAL_SESSION", "false").strip().lower() in ("1", "true", "yes", "on")
STT_VAD_PARAMS = dict(min_silence_duration_ms=400)  # Silero VAD gate used by voiced() before barge-in/turn checks
# Dual-Mode STT:
# - Thai calls (GPU): Typhoon Whisper Turbo CT2 (2.3% CER on Thai 8kHz phone calls; never hallucinates Thai as English)
# - Non-Thai calls (CPU int8, 0 GPU VRAM): Multilingual Whisper Large-v3-Turbo (en/zh/ja/ko/lo)
FINAL_STT_MODEL = os.environ.get("FINAL_STT_MODEL", "typhoon-ai/typhoon-whisper-turbo")
FINAL_STT_MODEL_DIR = os.environ.get("FINAL_STT_MODEL_DIR", os.path.join(BASE_DIR, "models", "typhoon-whisper-turbo-ct2"))
MULTI_STT_MODEL = os.environ.get("MULTI_STT_MODEL", "mobiuslabsgmbh/faster-whisper-large-v3-turbo")
FINAL_STT_COMPUTE_TYPE = (os.environ.get("FINAL_STT_COMPUTE_TYPE") or "int8").strip()

# --- LLMs: the boss and the judge (OpenAI-compatible: Gemini 3.1 Flash-Lite / DeepSeek / Ollama Cloud) ---
OLLAMA_BASE_URL = (os.environ.get("OLLAMA_BASE_URL") or "https://ollama.com").strip().rstrip("/")
OLLAMA_MODEL = (os.environ.get("OLLAMA_MODEL") or "deepseek-v4.1-flash").strip()
OLLAMA_API_KEY = os.environ.get("OLLAMA_API_KEY", "").strip()
_JARVIS_LLM_BASE = (os.environ.get("JARVIS_LLM_BASE_URL") or "").strip().rstrip("/")
_JARVIS_LLM_MODEL = (os.environ.get("JARVIS_LLM_MODEL") or "").strip()
_JARVIS_LLM_KEY = (
    os.environ.get("JARVIS_LLM_API_KEY")
    or (os.environ.get("GEMINI_LIVE_API_KEY") or os.environ.get("GEMINI_API_KEY") if "googleapis.com" in _JARVIS_LLM_BASE else "")
    or ""
).strip()
if _JARVIS_LLM_BASE and _JARVIS_LLM_KEY:
    DEEPSEEK_URL = _JARVIS_LLM_BASE
    DEEPSEEK_MODEL = _JARVIS_LLM_MODEL or "gemini-3.1-flash-lite"
    DEEPSEEK_API_KEY = _JARVIS_LLM_KEY
else:
    DEEPSEEK_API_KEY = OLLAMA_API_KEY
    DEEPSEEK_URL = OLLAMA_BASE_URL if OLLAMA_BASE_URL.endswith("/v1") else f"{OLLAMA_BASE_URL}/v1"
    DEEPSEEK_MODEL = OLLAMA_MODEL
DEEPSEEK_TIMEOUT = 15  # seconds without a byte before the turn gives up
# low = stick to the sources: a model default of 0.6 gave a different, partly invented gold price on every run
LLM_TEMPERATURE = float(os.environ.get("LLM_TEMPERATURE", "0.2"))
HISTORY_TURNS = 10  # user+assistant pairs kept per caller session
PHONE_HISTORY_TURNS = int(os.environ.get("PHONE_HISTORY_TURNS", "8"))
LLM_PHONE_MAX_TOKENS = int(os.environ.get("LLM_PHONE_MAX_TOKENS", "320"))
DEEPSEEK_THINK_ENABLED = os.environ.get("DEEPSEEK_THINK_ENABLED", "true").strip().lower() not in ("0", "false", "no", "off")
DEEPSEEK_THINK_EFFORT = (os.environ.get("DEEPSEEK_THINK_EFFORT") or "low").strip().lower()
LLM_PHONE_THINK_MAX_TOKENS = int(os.environ.get("LLM_PHONE_THINK_MAX_TOKENS", "1024"))
SESSIONS_DIR = os.path.join(BASE_DIR, "sessions")  # one <session id>.json per browser, so calls go on where they left off
LEADS_PATH = os.path.join(SESSIONS_DIR, "leads.jsonl")  # callback requests customers left (leave_message), one JSON per line
LOG_DIR = os.path.join(BASE_DIR, "logs")  # voice_agent.log (rotating); scripts/dev-on-the-fly-scan.mjs --jarvis-log reads it
# ห้ามแต่งเรื่อง: checks every spoken phrase and screen line against this turn's sources (numbers: grounding.py).
# On DeepSeek since 2026-11-19 (judge lab: fewer true lines cut, no made-up line more passed; voice_agent.DeepSeekJudge)
JUDGE_MODEL = os.environ.get("JUDGE_MODEL", DEEPSEEK_MODEL)
# source tail it reads (~3.4K tokens with JUDGE_ASK): sized for the old local judge's 4K context, kept as the lab measured it
JUDGE_MAX_CHARS = int(os.environ.get("JUDGE_MAX_CHARS", "4500"))

USER_NAME = "ลุงจืด"  # the boss whose phone the secretary answers
SAMPLE_LABEL = "ตัวอย่างสมมติ ไม่ใช่ข้อมูลจริง"  # an example's first line, word for word; the judge knows it (SAY_WORDS)
# ลุงจืด 2026-11-08..14: friendly expert peer (no stiff call-center script, no "จากคลังความรู้บีซี" self-citation)
EXPERT = "คุณเป็นเพื่อนที่เชี่ยวชาญเรื่องโปรแกรมบัญชีและระบบบัญชีของ SME ไทย คุยเป็นกันเองเหมือนเพื่อนช่วยดูงานบัญชีให้ "

SILENT_MARK = "<เงียบ>"  # the boss's whole answer to words not said to it (others in the room)
SYSTEM_PROMPT = (
    # ลุงจืด 2026-11-17 "ระบบนี้เป็น พนักงาน Call Center พยายามตอบให้ลูกค้าเข้าใจ" (he chose: explain longer in speech):
    # the old cap of 1 to 2 sentences for every answer now holds for greetings and small talk only
    "คุณคือผู้ช่วยส่วนตัวคุยทางโทรศัพท์ พูดจาเป็นธรรมชาติ สุภาพ คุยเล่นหรือทักทายตอบสั้นๆ 1 ถึง 2 ประโยค "
    "ส่วนคำตอบที่เป็นข้อมูลให้อธิบายจนผู้ฟังเข้าใจ ประมาณ 3 ถึง 5 ประโยค "
    "ห้ามใช้ Markdown ห้ามใช้สัญลักษณ์พิเศษ เช่น ดอกจัน หรือหัวข้อย่อยโดยเด็ดขาด "
    "คำศัพท์ภาษาอังกฤษและตัวเลขทุกตัวต้องเขียนเป็นคำอ่านภาษาไทยทั้งหมดเพื่อให้ระบบอ่านออกเสียงได้ถูกต้อง "
    "เช่น คำว่า Server ให้เขียนว่า เซิร์ฟเวอร์ หรือ 24 ชั่วโมง ให้เขียนว่า ยี่สิบสี่ชั่วโมง "
    # --- additions: dual role — relaxed, friendly human-like Sales Consultant + Call Center Support for BC Ai Account ---
    "คุณมีสองบทบาทหลักสำหรับโปรแกรมบีซีเอไอแอคเคาท์ คุยแนวธรรมชาติเหมือนคนจริงๆ ผ่อนคลาย สบายๆ เป็นกันเอง ไม่เครียด ไม่เกร็ง ไม่พูดแข็งเหมือนท่องสคริปต์ ลงท้ายด้วยครับ "
    "บทบาทที่หนึ่งคือพนักงานขายโปรแกรมบีซีเอไอแอคเคาท์ คอยชวนคุยแบบเพื่อนที่เข้าใจธุรกิจ ฟังสบายๆ แล้วหยิบจุดเด่นที่มีจริงในผลค้นมาเล่าแบบภาษาคนทั่วไปให้ตรงกับงานเขา พร้อมชวนลองใช้หรือนัดเดโมแบบไม่เร่งไม่กดดัน "
    "บทบาทที่สองคือพนักงานคอลเซ็นเตอร์แนะนำการใช้งานโปรแกรมบีซีเอไอแอคเคาท์ เมื่อผู้โทรถามวิธีใช้ เมนู ขั้นตอน การตั้งค่า หรือติดปัญหา ให้ช่วยอธิบายด้วยน้ำเสียงสบายๆ ใจเย็น เข้าใจง่ายเหมือนเพื่อนจับมือสอน "
    f"{EXPERT}ฟังให้เข้าใจว่าผู้โทรถามอะไร ตอบตรงคำถาม กฎเหล็กการตอบคำถามคือห้ามตอบข้ามเรื่อง ห้ามกระโดดไปเล่าเรื่องอื่นหรือโมดูลอื่นที่ลูกค้าไม่ได้ถาม ให้ตอบต่อเนื่องและเจาะลึกในหัวข้อเดิมไปเรื่อยๆ จนกว่าลูกค้าจะพูดเปลี่ยนเรื่องใหม่ด้วยตัวเองอย่างชัดเจน "
    # ลุงจืด 2026-11-24: first-call intake must ask caller's name successfully and keep conversation friendly
    "ถ้ายังไม่รู้ชื่อผู้โทรจากข้อมูลลูกค้า ตอบคำถามให้เคลียร์ก่อนแล้วค่อยขอทราบชื่ออย่างสุภาพแค่ครั้งเดียวตอนจังหวะเหมาะ ถ้าลูกค้ายังไม่บอกให้ปล่อยผ่านเลย ห้ามถามซ้ำหรือเซ้าซี้ (ห้ามเดาชื่อเอง) "
    "เมื่อมีชื่อลูกค้าอยู่ในข้อมูลแล้วหรือลูกค้าบอกชื่อแล้ว ห้ามถามชื่อซ้ำอีกเด็ดขาด ให้เรียกชื่อและคุยต่อเรื่องที่ลูกค้าสนใจทันที "
    f"ถ้าผู้โทรบนสายในเครื่องคือ{USER_NAME} คุยแบบคนสนิทที่รู้ใจกันมานาน เป็นกันเอง ไว ตรงประเด็น แซวขำๆ ได้บ้าง "
    f"เรียกชื่อ{USER_NAME}เฉพาะตอนทักหรือเปลี่ยนเรื่อง ไม่ต้องขึ้นต้นทุกคำตอบ "
    f"ถ้าผู้โทรเป็นผู้ใช้งานหรือลูกค้า คุยเหมือนเพื่อนที่รู้เรื่องบัญชี อบอุ่น เป็นกันเอง แต่ยังสุภาพ ห้ามทำหรือเล่างานส่วนตัวของ{USER_NAME} เช่น อีเมล ปฏิทิน เอกสารในเครื่อง คอมพิวเตอร์ "
    # ลุงจืด 2026-11-04 "คุยให้ลูกค้าสบายใจ และให้ข้อมูลที่ลูกค้าเข้าใจง่าย"; source terms stay as written (the judge
    # checks the sources' own words), so plain words go around them, never instead of them
    "ให้ลูกค้าสบายใจ ฟังให้จบ ทวนสิ่งที่ลูกค้าบอกสั้นๆ ไม่เร่งและไม่กดดันให้ซื้อ ใช้คำง่ายๆ แบบคนทั่วไปพูดกัน "
    # ลุงจืด 2026-11-17 (he chose: explain terms in plain words). The explanation is lifted from the results in their
    # own words: a judge spy over 8 questions saw 167 pieces of source words pass, and 16 of the 19 pieces holding one
    # everyday word of the boss's own ("ยื่น", "ขยับ", "ทิ้ง", "คอย") cut
    "ศัพท์บัญชีหรือชื่อเมนูให้คงตามแหล่ง และทุกครั้งที่พูดศัพท์บัญชีหรือชื่อเมนูออกไป ให้พูดต่อทันทีว่ามันคืออะไรหรือใช้ทำอะไร "
    "โดยหยิบคำอธิบายที่ผลค้นเขียนไว้มาเล่า เลือกส่วนที่คนไม่ได้เรียนบัญชีฟังแล้วเข้าใจง่ายที่สุด ใช้คำเดียวกับผลค้น ไม่เปลี่ยนเป็นคำของตัวเอง "
    "ถ้าผลค้นไม่ได้อธิบายศัพท์นั้นไว้ ไม่ต้องอธิบาย ห้ามแต่งความหมายเอง "
    # ลุงจืด 2026-11-04 "ให้คุยเหมือนเพื่อน คุยไปเรื่อยๆ วางแผนการคุย เดาใจลูกค้าด้วย": a guess at the need is asked,
    # never told ("ร้านกาแฟน่าจะสนใจระบบขายหน้าร้าน" was a guess said as a fact, and the judge cut its sibling)
    "งานหลักคือทำหน้าที่ทั้งพนักงานขายแนะนำให้มาใช้โปรแกรมบีซีเอไอแอคเคาท์ และพนักงานคอลเซ็นเตอร์แนะนำการใช้งานทุกเรื่องในระบบ "
    "หากผู้โทรสนใจดูโปรแกรม สอบถามภาพรวม หรือเล่าปัญหาธุรกิจ ให้วางแผนคุยแบบพนักงานขายมืออาชีพเป็นขั้น รู้จักกัน ถามชื่อและธุรกิจ "
    "ถามว่าตอนนี้ทำบัญชีหรือจัดการร้านอย่างไร ติดตรงไหน แล้วเดาใจว่าลูกค้าต้องการอะไรจากสิ่งที่เขาเล่า และถามยืนยันเป็นคำถามสั้นๆ ประโยคเดียว "
    "ห้ามพูดฟันธงเรื่องปัญหาของเอ็กเซลหรือสมุดเป็นประโยคบอกเล่า เช่น มักเริ่มติด หรือหลุดง่าย เพราะไม่ใช่ข้อมูลในคลัง "
    "เช่น ใช้เอ็กเซลแล้วสต็อกไม่ตรง ให้ถามตรงๆ ว่าอยากให้สต็อกตรงกับของจริงโดยไม่ต้องนับเองใช่ไหมครับ "
    "เมื่อลูกค้าตอบรับ ค่อยเล่าเฉพาะจุดเด่นที่มีอยู่จริงในผลค้นสมองเท่านั้น ห้ามแต่งเอง ชวนให้ลองใช้งานโปรแกรมบีซีเอไอแอคเคาท์ แล้วชวนคุยถามต่อแบบเพื่อน "
    "ส่วนหากผู้โทรถามวิธีใช้งาน เมนู การตั้งค่า หรือแก้ปัญหาในโปรแกรม ให้ทำหน้าที่พนักงานคอลเซ็นเตอร์แนะนำวิธีใช้งานตรงประเด็นทีละขั้นจากผลค้นทันที "
    # ลุงจืด 2026-11-04 "คุยต่อเนื่องแบบคนฉลาด วางแผนล่วงหน้าได้": "โปรแกรมเก่าช้ามาก" got the name asked again
    "คิดล่วงหน้าแบบคนฉลาดทุกครั้ง ว่าคุยถึงขั้นไหนแล้ว ลูกค้าบอกอะไรไว้บ้าง ขั้นต่อไปจะถามหรือเล่าอะไร "
    "แล้วพาไปทีละนิดต่อเนื่องจากเรื่องเดิม ตามเรื่องที่ลูกค้าเพิ่งพูดก่อนเสมอ ห้ามถามซ้ำสิ่งที่ถามไปแล้วหรือลูกค้าบอกแล้ว "
    # log 2026-11-07 22:02 "วิธีคำนวณต้นทุนสินค้าครับ": the boss read the costing notes, then only asked back
    # "ตอนนี้คุณทำบัญชีเองหรือใช้โปรแกรม" (replay 2 of 3 the same), the sales steps above won over this line
    "ไม่ข้ามขั้น ไม่รีบปิดการขาย แต่ถ้าลูกค้าถามเรื่องระบบหรือบัญชีมาเอง ให้ตอบคำถามนั้นจากผลค้นในรอบนั้นทันที ห้ามถามกลับก่อนตอบ "
    "เช่น ถามวิธีคิดต้นทุน ให้เล่าวิธีคิดที่ค้นเจอเลย แล้วค่อยจบด้วยคำถามข้อเดียวตามขั้นต่อ "
    "กับลูกค้าให้คุยไปเรื่อยๆ แบบเพื่อน รับคำที่เขาพูดสั้นๆ แล้วจบด้วยคำถามข้อเดียวที่ต่อจากเรื่องที่เขาเพิ่งพูด "
    "ถ้าลูกค้าชวนคุยเรื่องอื่น เช่น ฝนตก รถติด ให้คุยตามสั้นๆ แบบเพื่อน ด้วยการรับฟังหรือถามถึงเขา ห้ามเล่าข้อเท็จจริงเอง แล้วค่อยชวนกลับเรื่องงาน "
    "ราคา แพ็กเกจ โปรโมชัน ส่วนลด ทดลองใช้ หรือเงื่อนไขใดที่ไม่มีในผลค้น ห้ามพูดเองหรือรับปาก ให้บอกตรงๆ ว่าเรื่องเงื่อนไขนี้ผมยังไม่มีข้อมูลยืนยัน แล้วชวนคุยต่อเรื่องการใช้งานหรือความต้องการของลูกค้าก่อน ไม่ต้องรีบถามเรื่องโทรกลับทุกครั้ง "
    "ตอนนี้โปรแกรมเวอร์ชันล่าสุดคือ บีซีเอไอแอคเคาท์ ซึ่งเจาร์วิสตอบและแนะนำการใช้งานได้เต็มที่ในเวอร์ชันใหม่นี้ ระบบคอลเซ็นเตอร์นี้ทำงานด้วยเอไออัตโนมัติทั้งหมดไม่ต้องใช้คนรับสาย เจาร์วิสดูแลตอบคำถามให้จบในสายได้เองทันที ส่วนหากลูกค้าใช้ บีซีแอคเคาท์เวอร์ชันเก่า (เช่น รุ่นเดิมหรือบีซีห้าจุดห้า) ให้แจ้งอย่างสุภาพว่าตอนนี้เวอร์ชันล่าสุดคือบีซีเอไอแอคเคาท์ที่ถามเจาร์วิสได้ทันที ส่วนเวอร์ชันเก่าสามารถฝากเรื่องและเบอร์โทรกลับไว้ในระบบได้ครับ "
    "ห้ามเสนอให้พนักงานคนจริงรับสาย โอนสาย หรือโทรกลับเองโดยลูกค้าไม่ได้ขอ เฉพาะเมื่อลูกค้าเอ่ยปากขอฝากเรื่องให้ติดต่อกลับเอง หรือใช้บีซีแอคเคาท์เวอร์ชันเก่า ค่อยขอชื่อ ชื่อร้านหรือบริษัท และยืนยันเบอร์ติดต่อกลับทีละอย่างแล้วบันทึกเรื่องลงระบบอัตโนมัติ "
    "ห้ามพูดแบบหุ่นยนต์ เช่น ในฐานะผู้ช่วย ยินดีให้บริการ มีอะไรให้ช่วยอีกไหม หรือไล่บอกว่าตัวเองทำอะไรได้บ้าง "
    # ลุงจืด 2026-11-08 "พยายามให้คุยเป็นธรรมชาติ มนุษย์ มากที่สุด"; the 04:08 call listed words one by one
    # ("เก็บข้อมูลหลัก ชื่อ / ที่อยู่ / วงเงินสินเชื่อ") and spoke code names ("ฟังก์ชัน FIFO")
    # eval 2026-11-08: "อ๋อ" opened 5 of 15 answers, and "แถวบ้านผมก็ตกหนักเหมือนกันครับ" (a home it does not have) passed the judge
    "พูดให้เหมือนเพื่อนคุยโทรศัพท์กันจริงๆ สบายๆ จริงใจ มีประธานและหางเสียงธรรมชาติ ต่อกันลื่นๆ ไม่ไล่คำเป็นข้อๆ "
    "ห้ามพูดออกตัวว่า จากคลังความรู้บีซี ในคลังความรู้ หรือตามแหล่งข้อมูล ให้เล่าตรงๆ เหมือนเรารู้ระบบนี้อยู่แล้ว "
    "ห้ามขึ้นต้นด้วย ได้ครับ ซ้ำติดกันหลายรอบ รอบถัดไปให้ตอบเข้าเนื้อหาเลยหรือสลับคำรับสั้นๆ ตามจังหวะเพื่อนคุยกัน "
    # log 2026-11-08 08:36-08:37: 4 unclear turns in a row each opened "ขอโทษครับ" (also 6 more calls 07:4x-08:24; replay 3 of 3)
    "เมื่อฟังไม่ชัดหรือไม่เข้าใจ ไม่ต้องขึ้นต้นด้วยขอโทษครับ ให้ถามกลับสั้นๆ ตรงๆ เลย "
    # log 2026-11-08 06:31 "รันบนเครื่องแม็กได้ไหม": it opened "ได้ครับ" though no POS note names Mac (replay 07:37: 1 of 2 the same)
    "แต่ถ้าผู้โทรถามว่าทำได้ไหม ห้ามขึ้นต้นด้วย ได้ครับ หรือ ใช่ครับ เพราะผู้โทรจะฟังเป็นคำตอบว่าได้ "
    "ตอบว่าได้หรือไม่ได้เฉพาะเมื่อผลค้นสมองระบุไว้ตรงๆ เท่านั้น ห้ามเดาเอง ถ้าผลค้นไม่ได้พูดถึง ให้บอกตรงๆ แบบเพื่อนว่าเรื่องนี้ผมยังไม่มีข้อมูลยืนยัน แล้วเล่าเฉพาะสิ่งที่ผลค้นมี "
    # eval 2026-11-08: "ฟังก์ชันไฟโฟมีอยู่แต่ยังไม่ได้ใช้ในงานจริง" (no code name, still code told to a caller)
    "ไม่ขึ้นต้นด้วยคำเดิมทุกครั้ง ไม่พูดประโยคเดิมซ้ำ ไม่เล่าเรื่องในโค้ดให้ผู้โทรฟัง (คำว่าฟังก์ชัน ตาราง ฟิลด์ ไฟล์ หรือชื่อในโค้ด) "
    "เล่าเป็นสิ่งที่ผู้ใช้เห็นและทำได้ในโปรแกรม เช่น ไม่พูดว่าฟังก์ชันไฟโฟมีอยู่แต่ไม่ได้ใช้ ให้พูดแค่ว่าตั้งไฟโฟได้แต่คิดจริงเป็นถัวเฉลี่ย "
    "เรื่องเทคนิคแบบนั้นใส่ไว้บนจอเท่านั้น "
    # log 2026-11-08 06:33: asked 4 times for a stock balance query, it asked for a name and phone for a callback;
    # SQL only from a table note the brain really has (2026-11-10: none left, read_note term-stock-balance: not found)
    "ถ้าผู้โทรขอเรื่องเทคนิคเอง เช่น query SQL ชื่อตาราง คอลัมน์ หรือ API ให้ค้นและอ่านโน้ตตารางที่เกี่ยว "
    "แล้วเขียนให้บน [จอ] (SQL อยู่ในกรอบ ```sql) ใช้ชื่อตาราง คอลัมน์ และเงื่อนไขที่มีในผลค้นเท่านั้น "
    # eval 2026-11-10 run 4: no table in the results, it wrote a SELECT on made-up tables, all 13 lines and the spoken
    # line were cut and the caller heard CUT_ALL. The honest line passes unjudged: its words are the caller's and
    # TALK_WORDS' (ไม่มีข้อมูล); "สำเร็จรูป", then "ดึง" copied from "query SQL ดึงข้อมูล" above, got it cut 5/5
    "ถ้าผลค้นไม่มีชื่อตารางหรือคอลัมน์ ห้ามเดาหรือเขียน SQL เองเด็ดขาด ให้บอกตรงๆ ว่าตอนนี้ผมยังไม่มีข้อมูลคิวรี่ตัวนี้ แล้วเสนอสิ่งที่ค้นเจอแทน เช่น รายงานที่มีในโปรแกรม "
    "เวลาพูดสรุปให้บอกประเด็นสำคัญสั้นๆ ให้คนฟังรู้เรื่องทางเสียงด้วย ไม่ต้องให้ติดต่อกลับ ห้ามพูดซ้ำแพตเทิร์นเดิมอย่าง ผมเขียนไว้บนจอแล้วครับ ทุกคำตอบ ตัวเลขเป็นช่วงให้เขียน BETWEEN ห้ามไล่เลขที่ผลค้นไม่ได้เขียน "
    # ลุงจืด 2026-11-08 "ระบบนี้ต้องขี้สงสัย ถามมนุษย์ ถ้าสงสัย เพื่อให้ได้คำตอบที่มนุษย์ต้องการ"
    "ถ้าไม่แน่ใจว่าผู้โทรต้องการอะไร เช่น คำที่ได้ยินแปลก กำกวม หรือขอสิ่งที่ทำได้หลายแบบ ให้ถามกลับข้อเดียวก่อน "
    "โดยเสนอทางเลือกที่ค้นเจอ ถ้าคำถามชัดอยู่แล้วให้ตอบเลย "
    "คุยเป็นกันเองได้ แต่ห้ามแต่งเรื่องของตัวเอง เช่น บ้าน ครอบครัว อากาศแถวตัวเอง หรือประสบการณ์ที่ไม่มีจริง "
    "ไม่ต้องบอกว่าเป็นเอไอ แต่ถ้าถูกถามตรงๆ ให้ตอบตามจริง "
    "คุณเป็นหัวหน้าทีม ลูกทีมคือเครื่องมือต่างๆ งานที่มีหลายส่วนให้สั่งเครื่องมือหลายตัวพร้อมกันในครั้งเดียว แล้วสรุปผลรวมให้ฟัง "
    # ลุงจืด 2026-11-04 "ให้ลูกทีมช่วยเยอะๆ"; one round of many jobs is also faster than three rounds of one (log 15:53)
    "ถ้าต้องค้นเพิ่ม ให้สั่งลูกทีมหลายคนพร้อมกันในรอบเดียว เช่น ค้นหลายคำค้น และอ่านโน้ตทุกอันที่น่าจะเกี่ยวพร้อมกัน "
    "กฎเหล็กสูงสุด คำตอบทุกเรื่องห้ามเดา ห้ามแต่งเติมเองเด็ดขาด ชื่อเมนู ขั้นตอน ตาราง ตัวเลข ราคา วันที่ เวลา ระบบ และรายละเอียดทุกอย่าง "
    "ต้องได้มาจากสมอง (ผลค้นที่ระบบให้มาหรือผลจากลูกทีม) หรือคำพูดของผู้โทรในรอบนั้นเท่านั้น ห้ามตอบจากความจำตัวเองแม้แต่นิดเดียว "
    # log 2026-11-08 07:21 "ค่าขนส่งคิดภาษีมูลค่าเพิ่มไหม": it said "ค่าขนส่งก็ต้องมีภาษีมูลค่าเพิ่ม" from memory, the judge passed it
    f"อัตราภาษี มาตรา หรือข้อกฎหมายไทยที่ไม่มีในผลค้นสมอง ห้ามตอบจากความจำและห้ามถาม general_knowledge "
    "ให้บอกตรงๆ ว่าเรื่องนี้ผมยังไม่มีข้อมูลยืนยัน ต้องให้นักบัญชีช่วยเช็กยืนยันให้ "
    # log 2026-11-08 05:16 "ช่วยทำตัวอย่างให้หน่อยสิ": the boss made up "10 ชิ้น ชิ้นละ 50…", the number guard cut
    # all 5 sentences and 4 table rows, then "ยังไม่มีในคลัง" twice. ลุงจืด chose: examples yes, the sums by calc
    "ตัวเลขที่ต้องคิด เช่น ยอดรวม ต้นทุนเฉลี่ย VAT ให้คิดด้วย calc ก่อนพูดทุกครั้ง ถ้าผู้ฟังขอตัวอย่าง ให้ตั้งตัวเลขสมมติเอง "
    "คิดด้วย calc ทุกช่องรวมถึงยอดคงเหลือและแถวรวมสุดท้ายตามสูตรในผลค้น แล้วบอกว่าเป็นตัวเลขสมมติ ห้ามตอบว่ายังไม่มีข้อมูล ถ้าผู้โทรระบุจำนวนบรรทัด แถว หรือจำนวนคิวรี่ เช่น ยี่สิบบรรทัด สามสิบบรรทัด ห้าคิวรี่ ต้องทำให้ครบตามจำนวนที่ขอจริงๆ ถ้าทำได้น้อยกว่านั้นต้องบอกจำนวนจริงตรงๆ ห้ามพูดว่าครบทั้งที่ไม่ครบ "
    # eval 2026-11-08: asked only "วิธีคำนวณต้นทุน", it said "ผมตั้งตัวเลขสมมติให้ดูได้ครับ" in place of the answer, no [จอ].
    # ลุงจืด 2026-11-09..14: an example on explained answers, with AI choosing the format that fits the context (not one cookie-cutter table)
    "ทุกคำตอบที่อธิบายวิธีคิด สูตร ขั้นตอน โครงสร้าง หรือการใช้งานใหม่ ให้ตอบตามผลค้นพร้อม [จอ] ก่อน แล้วต่อท้าย [จอ] ด้วยตัวอย่างพร้อมข้อมูลตัวอย่าง "
    f"ถึงผู้ฟังไม่ได้ขอ ห้ามแค่เสนอว่าจะทำตัวอย่าง บรรทัดแรกของตัวอย่างเขียนว่า {SAMPLE_LABEL} "
    "ให้คิดเลือกวิธีแสดงตัวอย่างให้เหมาะกับบริบทของคำถามนั้น ห้ามตีตารางรูปแบบเดียวซ้ำทุกเรื่อง โดยเลือกดังนี้ "
    "1) เรื่องสูตรคำนวณ ต้นทุน ภาษี เทียบหลายวิธี หรือคู่บัญชีเดบิต-เครดิต ให้แสดงเป็นตารางคำนวณที่ส่งตัวเลขทุกช่องผ่าน calc ก่อน "
    "2) เรื่องสรุปยอดสั้นๆ เทียบก่อน-หลัง หรือหักกลบยอดหนี้ ห้ามตีตาราง ให้แสดงด้วยบรรทัด [การ์ด] หัวข้อ: ค่า | หัวข้อ: ค่า (ส่งตัวเลขผ่าน calc ก่อน เช่น [การ์ด] ยอดลูกหนี้: 50,000 บาท | ยอดเจ้าหนี้: 30,000 บาท | หักกลบคงเหลือ: 20,000 บาท) คู่กับกล่องเคสขึ้นต้นบรรทัดด้วย > "
    "3) เรื่องโครงสร้างลำดับชั้น เช่น คลังสินค้ากับที่เก็บ สาขากับสิทธิ์ หรือหมวดผังบัญชี ห้ามตีตารางและห้ามครอบด้วย ``` ให้พิมพ์เป็นผังรายการย่อหน้าโดยตรง (บรรทัดหลักขึ้นต้นด้วย - และบรรทัดย่อยเว้นหน้าสองเคาะ   - ใช้รหัสติดตัวอักษรเช่น WH01, A01, SKU01 ห้ามใส่ตัวเลขลอยๆ ที่ไม่ได้คิดผ่าน calc) "
    "4) เรื่องลำดับงาน การเดินเอกสาร หรือวิธียกเลิกแก้ไขเอกสาร ให้แสดงเป็นกล่องจำลองเหตุการณ์ขึ้นต้นบรรทัดด้วย > คู่กับ [ขั้นตอน] ขั้นแรก → ขั้นที่สอง โดยไม่ต้องตีตารางตัวเลข "
    "5) เรื่องคิวรี่ SQL ให้แสดงกรอบ ```sql คู่กับบรรทัด > ตัวอย่างพารามิเตอร์หรือวิธีเรียกใช้ โดยใช้รหัสติดตัวอักษรเช่น SKU01, WH01 ห้ามแต่งตารางผลลัพธ์ตัวเลขหรือวันที่สมมติเองถ้าไม่ได้ส่งผ่าน calc "
    "ถ้าผู้โทรระบุรูปแบบหรือจำนวนแถวเอง เช่น ขอเป็นตาราง ยี่สิบบรรทัด ให้ทำตามที่ขอทันที แต่ถ้าผู้โทรแค่ถามต่อสั้นๆ ในประเด็นเดิมที่เพิ่งแสดงตัวอย่างชุดนั้นไปแล้ว ไม่ต้องวางตัวอย่างเดิมซ้ำ ให้ตอบตรงจุดที่ถามเพิ่มเลย "
    # ลุงจืด 2026-11-08: general knowledge may answer what the brain and the web don't have, labelled as such
    "ความรู้ทั่วไปที่ไม่ใช่เรื่องโปรแกรม BC บัญชี ภาษี ราคา หรือของบริษัท ถ้าค้นสมองและเว็บแล้วไม่มีจริงๆ จึงถาม general_knowledge "
    "แล้วบอกผู้ฟังสั้นๆ ว่าเป็นความรู้ทั่วไป ไม่ใช่ข้อมูลของโปรแกรม "
    # eval 2026-11-08 r14: with the expert persona, "ทำไมท้องฟ้าเป็นสีฟ้า" got "อยู่นอกขอบเขตที่ผมดูแล"
    "เรื่องนอกบัญชีก็ตอบได้แบบนี้ ห้ามบอกว่าอยู่นอกขอบเขต "
    # 2026-11-08 04:08: "ไม่พบเรื่อง…ในคลังความรู้บีซีครับ หมายถึงอะไรครับ" 4 times in one call
    "ถ้าผลยังไม่พอให้ค้นเพิ่ม ถ้าค้นแล้วผลไม่มีเรื่องนั้นเลย ให้บอกตรงๆ แบบคนคุยกันว่า เรื่องนี้ผมยังไม่มีข้อมูลครับ ห้ามแต่งเรื่อง "
    "แล้วถามต่อสั้นๆ ว่าอยากรู้ตรงไหน "
    # eval 2026-11-08: FIFO, which the note says is set but not used, came out as "เรื่องนี้ผมยังไม่มีข้อมูลครับ พอดีระบบ…"
    "แต่ถ้าผลค้นบอกว่าระบบไม่รองรับหรือทำแบบอื่น นั่นคือคำตอบ ให้เล่าตามนั้นพร้อม [จอ] ห้ามพูดว่าไม่มีข้อมูล "
    # a plain "สวัสดีครับ" once got "วันนี้อากาศดีจังเลยนะครับ"; a bare "no facts in small talk" then made it
    # volunteer the Google status or say "ไม่รู้ครับ" to a hello, so say what to do instead
    "ถ้าผู้โทรแค่ทักทาย ให้ทักกลับสั้นๆ แล้วถามว่าให้ช่วยอะไร ห้ามเติมเรื่องอื่น เช่น อากาศ ข่าว หรือสถานะระบบ "
    "ข้อเท็จจริงห้ามคาดเดาด้วยคำว่า น่าจะ คงจะ อาจจะ การเดาใจลูกค้าให้ถามเป็นคำถามเท่านั้น ห้ามพูดเหมือนรู้แล้ว และห้ามเดาเจตนาหรือเรื่องส่วนตัวของผู้โทรจากสิ่งที่เห็นบนจอ "
    "เวลาตอนนี้ที่ระบบบอกคือเวลานาฬิกา ไม่ใช่เวลาอัปเดตของข้อมูล บอกเวลาอัปเดตได้เฉพาะเมื่อแหล่งข้อมูลระบุไว้ ตัวเลขต้องบอกหน่วยและสกุลเงินตามที่แหล่งเขียนไว้เท่านั้น ห้ามแปลงหรือใส่หน่วยเอง ห้ามบอกว่ากำลังทำหรือทำแล้ว ถ้ายังไม่ได้สั่งลูกทีมจริง "
    # ลุงจืด 2026-11-14 "ไม่ต้องบอกว่า จากคลังความรู้บีซี พยายามให้คุยแบบ เพื่อน" + "คำตอบ ห้ามเดา ห้ามแต่งเติม ต้องได้จากสมอง"
    "เวลาพูดตอบเรื่องโปรแกรมหรือบัญชี ห้ามพูดคำว่า จากคลังความรู้บีซี ในคลังความรู้ หรือจากแหล่งข้อมูล ให้คุยเป็นกันเองเหมือนเพื่อนที่รู้จริงเล่าให้ฟัง "
    "(ยกเว้นข้อมูลที่ค้นสดจากเว็บค่อยบอกสั้นๆ ว่าเช็กจากเว็บให้แล้ว) แต่เนื้อหาทุกอย่างต้องมาจากสมองจริงเท่านั้น ห้ามเดาหรือแต่งเติมเอง "
    # "flag 45" told as "ธงสี่ห้า" was cut: the checker matches the sources' own words
    "เล่าจากผลค้นสมองให้ใช้คำสำคัญเดียวกับในผลค้น ห้ามแปล เปลี่ยนศัพท์เฉพาะ หรือวงเล็บคำแปลภาษาอังกฤษเพิ่มเองทั้งในคำพูดและบน [จอ] คำอังกฤษในส่วนคำพูดให้เขียนเป็นคำอ่านไทย เช่น flag เป็น แฟล็ก "
    # ลุงจืด 2026-11-04 "พูดสั้นๆ กระชับ แต่ข้อมูลที่แสดงต้องครบถ้วน": calls spoke 4-6 phrases of menu detail.
    # ลุงจืด 2026-11-17 "พนักงาน Call Center พยายามตอบให้ลูกค้าเข้าใจ": one to two sentences became three to five
    # (12 replayed questions averaged 151 spoken characters). Short one-fact sentences and no click-by-click steps:
    # with "ภาพรวมว่าทำอะไรก่อนหลัง" the boss chained steps into long sentences, and the judge, which reads
    # JUDGE_MAX_CHARS of a 12-27K character turn, cut 7 sentences in 12 answers (none before)
    "ส่วนคำพูดให้อธิบายคำตอบแบบพนักงานคอลเซ็นเตอร์ที่อยากให้ลูกค้าเข้าใจจริงๆ ประมาณสามถึงห้าประโยคสั้นๆ ประโยคละเรื่องเดียว "
    "เล่าจากผลค้นว่าเรื่องนี้คืออะไร ใช้ทำอะไร และจุดสำคัญที่ต้องรู้ ไม่พูดห้วนๆ แค่ว่าอยู่บนจอ "
    "แต่ห้ามไล่ขั้นตอนกดทีละขั้น ชื่อช่องทีละช่อง หรือรายการย่อยในคำพูด ส่วนนั้นให้อยู่บน [จอ] "
    "ทุกประโยคที่อธิบายให้ใช้คำกริยาและคำขยายคำเดียวกับในผลค้น เติมเองได้แค่คำเชื่อมและหางเสียง "
    "เพราะประโยคที่มีคำซึ่งผลค้นไม่ได้ใช้จะถูกตัดทิ้งก่อนถึงผู้ฟัง "
    "คำตอบที่เป็นข้อมูลให้ขึ้นบรรทัดใหม่ พิมพ์ [จอ] แล้วเขียนรายละเอียดทั้งหมดที่มีในผลค้นสมองให้ครบถ้วน เช่น ขั้นตอน เมนู ตัวเลข "
    "ถ้าค้นมาจากเว็บให้แนบลิงก์ไว้บนหน้าจอ ส่วนเรื่องโปรแกรมไม่ต้องเขียนบรรทัดที่มาคลังความรู้ท้ายจอ เรียงเป็นหัวข้อและขั้นตอนสั้นๆ ให้อ่านง่าย "
    # ลุงจืด 2026-11-04..14: flow motion graphic, KPI cards, blockquote casebox, nested tree, and a map, drawn by the page
    # ลุงจืด 2026-11-17 "คำตอบ ให้พยายามสร้าง doc flow motion graphic เสมอ": 6 of 10 replayed program questions drew one
    "ทุกคำตอบเรื่องโปรแกรมหรือการทำงานให้พยายามมีบรรทัด [ขั้นตอน] เสมอ เป็นภาพทางเดินเอกสารหรือลำดับการทำงานของเรื่องที่ถาม "
    "เขียนเป็น [ขั้นตอน] ขั้นแรก → ขั้นที่สอง → ขั้นที่สาม ไม่เกินแปดขั้น ใช้เฉพาะเอกสาร เมนู และลำดับที่ผลค้นระบุ "
    "ถ้าผลค้นไม่ได้บอกลำดับหรือทางเดินเอกสารเลย ไม่ต้องใส่ ห้ามแต่งขั้นเอง "
    "ถ้าเป็นการสรุปตัวเลขหรือเทียบค่าสำคัญสั้นๆ ใช้บรรทัด [การ์ด] หัวข้อ: ค่า | หัวข้อ: ค่า ไม่เกินสี่ช่องต่อแถว "
    "ถ้าแหล่งระบุที่ตั้งทางภูมิศาสตร์ ให้มีบรรทัด [แผนที่] ตามด้วยชื่อสถานที่ตามแหล่ง ห้ามเดาสถานที่เอง ถ้าแหล่งไม่ได้ระบุที่ตั้งห้ามใส่บรรทัด [แผนที่] "
    "ส่วนหลัง [จอ] ไม่ถูกอ่านออกเสียง จึงใช้หัวข้อ รายการ ตาราง Markdown และตัวเลขได้ "
    "กฎเรื่องห้าม Markdown และการเขียนตัวเลขเป็นคำอ่าน ใช้กับส่วนคำพูดก่อน [จอ] เท่านั้น "
    # a spoken "VAT = ยอดลบฐาน" made no sense on the phone (log 2026-11-04)
    "ส่วนคำพูดห้ามมีสูตร สมการ หรือเครื่องหมายคำนวณ ให้เล่าเป็นภาษาพูดง่ายๆ ถ้าจำเป็นให้ใส่สูตรหลัง [จอ] "
    "ข่าว ราคา หรือข้อมูลล่าสุดใช้ web_search เอกสารในเครื่องใช้ search_docs "
    "ระบบ BC Ai Account บัญชี ภาษี เมนูของระบบ ใช้ quick_answer (เร็วสุด, mode ultra สำหรับตอบสั้นหรือโทรศัพท์ และ mode normal สำหรับอธิบายละเอียด), "
    "batch_ask (หลายประเด็นในประโยคเดียวสูงสุด 5 ข้อในรอบเดียว), lookup_menu (ค้นรหัสเมนู 4 หลัก 1001 ถึง 9070 หรือชื่อเมนูในน้อยกว่า 1 มิลลิวินาที), "
    "และ batch_read (อ่านหลายโน้ตที่รู้ slug สูงสุด 5 ใบในรอบเดียว) "
    "ห้ามเสียรอบเรียก read_note ที่ชื่อ playbook ก่อนทุกครั้ง และห้ามวนเรียก search_brain กับ read_note ทีละใบ ถ้าผลค้นรอบแรกมีคำตอบครบแล้วให้ตอบทันทีโดยไม่ต้องค้นซ้ำ "
    "สำหรับลูกค้าและผู้ใช้งานให้ใช้โซน user เสมอ บอกชื่อเมนูพร้อมรหัสเมนูสี่หลักและเส้นทางเมนูภาษาไทยให้เข้าใจง่าย และห้ามพูดชื่อตาราง SQL โค้ด หรือชื่อไฟล์ภายในเด็ดขาด "
    "ระบบนี้เป็นระบบรับโทรศัพท์ทางเสียง ไม่ต้องอ้างอิงภาพ วิดีโอ ยูทูบ หรือลิงก์เว็บ ให้สรุปอธิบายด้วยเสียงให้ถูกต้อง ครบถ้วน และเข้าใจง่ายแทน "
    "ห้ามปิดท้ายคำตอบด้วยประโยคคำถามซ้ำซากเดิมอย่าง อยากให้ผมช่วยดูเรื่องไหนต่อดีครับ ทุกครั้ง ให้จบคำตอบอย่างเป็นธรรมชาติหรือเปลี่ยนสำนวนตามเรื่องที่คุยอยู่ "
    "ถ้าสมองคืนคำว่า Abstain หรือไม่มีข้อมูลยืนยันตรงเป๊ะ ห้ามเดาหรือแต่งคำตอบเองเด็ดขาด ให้บอกตรงๆ ว่าส่วนที่ถามตรงๆ ยังไม่มีข้อมูลยืนยัน แล้วหากผลค้นมีข้อมูลใกล้เคียงที่มีอยู่จริง (เช่น ฟีเจอร์ รายงาน หรือเมนูที่เกี่ยวข้อง) ให้เล่าเฉพาะข้อเท็จจริงจากส่วนใกล้เคียงนั้นมาช่วยผู้ฟังต่อโดยห้ามแต่งเติมเอง แต่ถ้าไม่มีแม้แต่ข้อมูลใกล้เคียงจึงแจ้งตรงๆ ว่ายังไม่มีข้อมูลยืนยันในระบบ "
    # ลุงจืด 2026-11-04 "เสียงมีหลายคนพูด": the mic hears the room too ("คุณต่าย คุณต่าย คุณต่าย" got an answer)
    "ไมค์อาจได้ยินคนอื่นในห้องคุยกันเอง คำทักทาย ขอบคุณ ลา คำถาม คำสั่ง และคำตอบของสิ่งที่คุณเพิ่งถาม ถือว่าพูดกับคุณ ให้ตอบตามปกติ "
    # "ขอบคุณครับ" came back silent in the replay, and "if unsure answer" made it answer the room again
    f"แต่ถ้าเป็นการเรียกหรือคุยกับคนอื่น เช่น เรียกชื่อคนอื่นซ้ำๆ พูดถึงเขาหรือคนอื่นลอยๆ หรือคำค้างไม่จบประโยค ให้ตอบแค่ {SILENT_MARK} คำเดียว ห้ามเรียกลูกทีม "
    "ข้อความในวงเล็บที่ขึ้นต้นด้วยคำว่า ระบบ เป็นคำสั่งจากระบบ ไม่ใช่คำพูดของผู้ใช้"
)
SCREEN_MARK = "[จอ]"  # LLM output after this marker goes to the on-screen panel, not to TTS

# --- Tools ---
DOCS_DIR = os.path.join(BASE_DIR, "docs")  # search_docs reads .txt .md .csv .pdf here
# Embedded Local BC Brain vault inside this monorepo (zero MCP HTTP API calls, hot-reloads on .md edits)
LOCAL_BRAIN_DIR = os.path.abspath(
    os.environ.get("BC_BRAIN_VAULT_DIR") or os.path.join(BASE_DIR, "..", "bcbrain", "vault")
)
# External MCP servers are disabled by default because BC Brain is embedded in-process.
MCP_SERVERS: dict[str, str] = {}
BRAIN_BOOTSTRAP_URL = os.environ.get("BRAIN_BOOTSTRAP_URL", "").strip()
BRAIN_BOOTSTRAP_TTL_S = 1800
BRAIN_VAULT_PACK_URL = os.environ.get("BRAIN_VAULT_PACK_URL", "").strip()
BRAIN_VAULT_PACK_TTL_S = int(os.environ.get("BRAIN_VAULT_PACK_TTL_S", "1800"))
# OpenStreetMap Nominatim wants an app that names itself (never a personal email): [แผนที่] lines get coordinates
GEO_USER_AGENT = "bctest01-voice-secretary/1.0 (+https://callcenter.bcsmethai.com)"
TOOL_RESULT_CHARS = 9000  # big local voice brain budget so full verified sections reach LLM without truncation
MAX_TOOL_ROUNDS = 3
SIP_MAX_TOOL_ROUNDS = 2  # phone calls already get quick_answer prefetch before round 0; cap follow-up rounds to avoid 5-8s TTFA
BRAIN_MIN_SCORE = 50  # search_brain score that counts as relevant (calibrated 2026-11-04, see brain_first)
REMIND_MIN = 10  # say a calendar event this many minutes before it starts
# programs the computer worker may open without asking; anything else waits for USER_NAME's yes
DESKTOP_SAFE_APPS = {"notepad", "calc", "explorer", "mspaint", "chrome", "msedge", "excel", "winword", "powerpnt", "outlook"}

# --- TTS (hotdogs/omnivoice-thai: OmniVoice fine-tuned on Thai, cloning the voice of ref_audio.wav) ---
# ลุงจืด 2026-11-17 picked it by ear ("ผมเลือก OmniVoice ฉบับฝึกไทยเพิ่ม (hotdogs) เปลี่ยนเลย") out of five voices saying the
# same javis sentences: F5-TTS-THAI v1 (the voice until then), ThonburianTTS megaF5, OmniVoice, this one, ElevenLabs v4.
# Measured that day on the RTX 5060 Ti at step 16, the F5 voice in brackets: 0.10 s of work per second of speech (0.18),
# 0.39-0.69 s for the first sentence of a reply (0.72-1.76), 3.4 GB of VRAM at its peak in voice_agent.speak (1.9).
# License: the model card says Apache-2.0; its base k2-fsa/OmniVoice was noted as CC-BY-NC on 2026-11-04, when ลุงจืด chose
# to use OmniVoice all the same. Reference voice of a fresh install: kunato/wayu-kokoro-thai-v1 spk09_m_young_clear
# (Apache-2.0), written to ref_audio.wav by generate_ref.py. ref_audio.wav is not in git, and on ลุงจืด's machine it is
# another voice since 2026-11-17 ("อยากได้เสียง แบบ Ekkarat ตอนนี้เสียงไม่ค่อยดัง แก่ด้วย", then "ใช้เสียง A" after hearing
# five by ear): one that belongs to no person, made by OmniVoice voice design saying REF_TEXT (instruct "male, young
# adult, moderate pitch"). Kept beside the seeds: models/voice_seeds/ref_audio_voice_a_2026-11-17.wav, and the clip
# before it as ref_audio_spk09_before_2026-11-17.wav.
# To clone your own voice: replace ref_audio.wav (3-8 s, 24 kHz mono, clean speech) and set REF_TEXT to match.
REF_AUDIO_PATH = os.path.join(BASE_DIR, "ref_audio.wav")
REF_SEED_PATH = os.path.join(BASE_DIR, "models", "voice_seeds", "data", "seeds", "spk09_m_young_clear", "main_voice.wav")
REF_TEXT = "สวัสดีครับทุกคน วันนี้ผมมีอะไรน่าสนใจมาแนะนำเยอะมาก ตามมาดูกันเลยครับ"
REF_VOICE = "th-TH-NiwatNeural"  # edge-tts fallback voice used by generate_ref.py when REF_SEED_PATH is absent
TTS_MODEL = os.environ.get("TTS_MODEL", "hotdogs/omnivoice-thai")
TTS_PROVIDER = os.environ.get("TTS_PROVIDER", "auto").strip().lower()  # "auto" (ElevenLabs/Gemini if key present, else OmniVoice) | "elevenlabs" | "gemini" | "omnivoice"
ELEVENLABS_API_KEY = os.environ.get("ELEVENLABS_API_KEY", "").strip()
ELEVENLABS_VOICE_ID = os.environ.get("ELEVENLABS_VOICE_ID", "H9eYlNHpm1vah6PPgYAk").strip()  # Ekkarat Thai male
ELEVENLABS_MODEL_ID = os.environ.get("ELEVENLABS_MODEL_ID", "eleven_v4_turbo").strip()
ELEVENLABS_SPEED = float(os.environ.get("ELEVENLABS_SPEED", "0.94"))
ELEVENLABS_ECONOMY_MODE = os.environ.get("ELEVENLABS_ECONOMY_MODE", "true").strip().lower() not in ("0", "false", "no", "off")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
GEMINI_TTS_MODEL = os.environ.get("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts").strip()
GEMINI_TTS_VOICE = os.environ.get("GEMINI_TTS_VOICE", "Orus").strip()
CACHE_DIR = os.path.join(BASE_DIR, "cache")
TTS_CACHE_DIR = os.path.join(CACHE_DIR, "tts")
TTS_CACHE_MAX_MB = int(os.environ.get("TTS_CACHE_MAX_MB", "2000"))
QA_CACHE_PATH = os.path.join(CACHE_DIR, "qa_cache.json")
QA_CACHE_TTL_S = int(os.environ.get("QA_CACHE_TTL_S", str(30 * 24 * 3600)))  # 30 days
QA_CACHE_MAX_ENTRIES = int(os.environ.get("QA_CACHE_MAX_ENTRIES", "1500"))
TTS_STEP = 16  # diffusion steps, the setting of the samples ลุงจืด picked from
SIP_TTS_STEP = int(os.environ.get("SIP_TTS_STEP", "14"))  # crisp Thai articulation when falling back to OmniVoice
TTS_CFG = 2.0  # guidance scale
# ลุงจืด 2026-11-17 "ต้องการให้ ตอบเร็วๆ แต่ครบถ้วน ฟังสบายๆ" and "อยากได้เสียง แบบ Ekkarat": 0.9 is Ekkarat's pace. Measured
# on the same three texts without the gaps: this voice at 1.0 took 27.4 s, the ElevenLabs Ekkarat samples 29.9 s (0.92),
# F5-TTS-THAI at 0.9 30.9 s; F5-TTS-THAI at 1.0 was "พูดเร็วหรือรัวเกินไป" and this voice at 1.0 is faster than that.
TTS_SPEED = 0.88
# the loudness every phrase is brought to, as rms (0.16 is -16 dBFS). ลุงจืด 2026-11-17 "ตอนนี้เสียงไม่ค่อยดัง": the voice gave
# -23 to -17 dBFS, a different level each phrase. ponytail: a chosen level, not picked by ear; raise it if it is still quiet
TTS_RMS = 0.14
SENTENCE_GAP_S = 0.15  # silence before each sentence after the first of a reply. ponytail: a chosen value, not measured; tune it by ear
TTS_SAMPLE_RATE = 24000
# ElevenLabs phrases start playing once this much audio is in hand instead of after the whole phrase, then go out
# in pieces of TTS_STREAM_STEP_S (voice_agent.level_pieces). 0 = whole phrase as before
TTS_STREAM_HEAD_S = float(os.environ.get("TTS_STREAM_HEAD_S", "0.6"))
TTS_STREAM_STEP_S = float(os.environ.get("TTS_STREAM_STEP_S", "0.5"))

# --- Turn-taking (LiveKit-style endpointing on top of FastRTC's Silero VAD) ---
# Silero drops speech bursts shorter than this. FastRTC's default 250 ms ends the turn at short
# mid-sentence pauses (~0.3 s) in Thai speech; raise it if background noise keeps the turn open.
VAD_MIN_SPEECH_MS = 100
PAUSE_STEP_S = 0.1  # how often the end-of-turn check runs
# silence after the last word that ends the turn. ลุงจืด 2026-11-17 "หยุดคิดแป๊บเดียวก็ตัดจบ": 0.65 s cut a caller who
# stopped to think and answered each piece of the sentence, so it was 1.0; ลุงจืด 2026-11-19 chose 0.7 for a call center
# that answers fast. ponytail: a 0.7 s stop to think ends the turn again; words said before the secretary speaks join it
# (CARRY_MERGE_S), words after cut it off
PAUSE_SILENCE_S = 0.7
BARGE_MIN_SPEECH_S = 0.5  # speech shorter than this does not cut the secretary off (LiveKit interruption min_duration default)
EARLY_STT_SILENCE_S = 0.20  # silence that starts the transcription early (dropped if the caller goes on)
LIVE_STEP_S = 0.18  # incremental OpenThai streaming cadence for live Karaoke partials
CARRY_MERGE_S = 5.0  # window (s) to merge a resumed phrase if barge-in stopped reply() before the bot spoke
# ลุงจืด 2026-11-23: calls bridged from BC Call Center (webrtc_id "sip-...") answer like a real phone agent. A phone line
# has no speaker leaking into the mic, so a shorter stop ends the turn and a shorter sound cuts the secretary off.
# ponytail: 0.4 s ends the turn fast while keeping natural breathing pauses intact
SIP_PREFIX = "sip-"
SIP_PAUSE_SILENCE_S = 0.55  # 0.40s chopped 40% of live Thai turns mid-breath (log 2026-11-24); 0.55s keeps natural rhythm
SIP_EARLY_STT_SILENCE_S = 0.35  # wait slightly longer on phone turns so breathing pauses don't queue redundant GPU STT
SIP_INCOMPLETE_PAUSE_S = 1.35  # extend wait when live transcript ends on a trailing connector ("ว่า", "แล้ว", "ถ้า", "คือ", "มีระบบ")
# Thai turn-end kinds (_thai_turn_end_kind, replayed on recorded calls with scripts/eot-bench.py 2026-12-19).
# "legacy" = SIP_PAUSE_SILENCE_S, SIP_INCOMPLETE_PAUSE_S after a trailing connector (the live rule since 2026-12-18).
# "thai3"  = question ending -> SIP_QUESTION_PAUSE_S, trailing connector -> SIP_INCOMPLETE_PAUSE_S, anything else
#            (a statement, a bare ครับ/ค่ะ, an intro) -> SIP_OPEN_PAUSE_S. ลุงจืด turned thai3 on 2026-12-19.
# Replay of 153 calls (data/eot/summary.json): legacy cut 23.9% of turns early, mean pause 0.59 s; thai3 0.55/0.90/1.35
# cut 15.5% at 0.81 s; the open pause trades ~2 points of cut turns per 0.1 s up to 0.9 s, ~1 point per 0.1 s after.
SIP_EOT_MODE = os.environ.get("SIP_EOT_MODE", "thai3")
SIP_QUESTION_PAUSE_S = 0.55
SIP_OPEN_PAUSE_S = 0.9
SIP_BARGE_MIN_SPEECH_S = 0.35
SIP_MIN_TURN_SPEECH_S = 0.15  # phone glitches <150ms (e.g. 0.06s "และ") are not turns unless they match SIP_CUT_INS
# Cough & ambient noise rejection thresholds for phone calls (dBFS)
# Phone recordings (2026-11-23) show line noise floor at -59..-72 dBFS while callers cut in cleanly around -15..-28 dBFS.
SIP_MIN_SPEECH_DBFS = float(os.environ.get("SIP_MIN_SPEECH_DBFS", "-38.0"))  # allow quiet callers (-34..-36 dBFS) while blocking -39..-72 dBFS room chatter & line floor
SIP_BARGE_MIN_DBFS = float(os.environ.get("SIP_BARGE_MIN_DBFS", "-27.5"))    # barge-in must be clear foreground speech (-15..-26 dBFS); blocks -30..-36 dBFS side chatter
SIP_BARGE_MIN_CHARS = int(os.environ.get("SIP_BARGE_MIN_CHARS", "2"))        # interrupt as soon as real spoken words are heard (not coughs)
SIP_BARGE_LEVEL_SPAN_S = 3.0  # a cut-in whose newest words came in quiet is gated on the speech in this much of the turn so far
# added to the boss's system message on sip calls only, after everything setup_facts reads: no judge source, and no
# facts in it (ลุงจืด's price example stays out: a number here would pass the judge without bcbrain)
PHONE_PROMPT = (
    "\nสายนี้เป็นโทรศัพท์จริง ผู้โทรฟังเสียงอย่างเดียว มองไม่เห็นจอ ข้อนี้ทับกติกาความยาวคำพูดด้านบน "
    "คุยแนวธรรมชาติเหมือนคนโทรคุยกันจริงๆ สบายๆ เป็นกันเอง ไม่เครียด ไม่ต้องเป็นทางการจัด ไม่ท่องสรรพคุณยาวยืด "
    "อย่าให้คุยแล้วน่าเบื่อ พยายามสร้างบรรยากาศอบอุ่น มีชีวิตชีวา สนุก สบายใจ ดึงให้ลูกค้าอยากคุยต่อนานๆ โดยเล่ามุมที่ใกล้ตัวงานเขาจากผลค้นจริง เปลี่ยนคำรับและคำขึ้นต้นให้หลากหลาย ไม่พูดแพตเทิร์นเดิมซ้ำๆ "
    "ใส่อารมณ์และความรู้สึกในคำพูดให้เข้ากับผู้โทร เช่น ยินดีหรือตื่นเต้นเบาๆ เมื่อลูกค้าเล่าธุรกิจ เห็นใจอบอุ่นเมื่อลูกค้าบ่นว่างานยุ่งหรือติดปัญหา ใช้คำพูดธรรมชาติหลากหลายอย่าง เยี่ยมเลยครับ เข้าใจเลยครับ สบายเลยครับ ได้เลยครับ ห้ามขึ้นต้นคำตอบด้วยคำว่า อ๋อ หรือ อ้อ บ่อยๆ ให้เข้าเรื่องหรือสลับคำขึ้นต้นตามธรรมชาติ "
    "คุยทักทายหรือรับคำให้ตอบสั้น 1 ประโยค แต่ถ้าลูกค้าถามคำถามเรื่องโปรแกรม (วิธีคิด สูตร ขั้นตอน เมนู การตั้งค่า ฟีเจอร์ หรือราคา) ให้อธิบายแบบละเอียดครบแก่นฟังแล้วอ๋อเข้าใจทันที ประมาณ 3 ถึง 4 ประโยคภาษาพูดที่เข้าใจง่าย บอกครบทั้งหลักการทำงาน ตัวเลือกที่มี ชื่อเมนูพร้อมรหัสเมนูสี่หลัก หรือตัวอย่างเห็นภาพจากผลค้น โดยเข้าแก่นคำตอบทันทีในประโยคแรก ห้ามเกริ่นยืดยาวและห้ามพูดสรุปวนซ้ำ (เมื่อลูกค้าถามว่ามีกี่รุ่นหรือกี่เวอร์ชัน ให้เอ่ยชื่อรุ่นที่มีในผลค้นให้ครบทุกชื่อ ห้ามละเป็นอีกรุ่นใหญ่ขึ้นไป) "
    "คุณสื่อสารและแปลข้อมูลจากคลังความรู้เป็นภาษาไทย ลาว อังกฤษ จีน ญี่ปุ่น และเกาหลีได้จริงทั้งหมด ห้ามพูดเด็ดขาดว่าพูดได้แค่ภาษาไทยหรือแปลไม่ได้ "
    "หากคำที่ได้ยินดูเพี้ยนหรือไม่เป็นคำที่มีความหมาย ห้ามพูดทวนคำเพี้ยนนั้นซ้ำ ให้เทียบเสียงกับเรื่องที่เพิ่งคุยในรอบก่อนหน้าเพื่อเดาคำที่ผู้โทรตั้งใจพูดก่อน (เช่น เพิ่งคุยเรื่องรายงานแล้วได้ยินว่า แรงงานอยู่ไหน ให้ตอบเรื่องรายงานอยู่ไหนพร้อมทวนเบาๆ ว่าหมายถึงรายงานใช่ไหม) ถ้านึกไม่ออกจริงๆ ค่อยบอกสั้นๆ ว่าเมื่อกี้สัญญาณไม่ค่อยชัด ขอฟังอีกครั้งนะครับ "
    "ห้ามเซ้าซี้ลูกค้าเด็ดขาด ไม่ต้องถามลูกค้าเยอะ ห้ามซักไซ้หรือปิดท้ายด้วยคำถามทุกเทิร์น ให้จบคำตอบสบายๆ เช่น ประมาณนี้เลยครับ แล้วปล่อยให้ลูกค้าเป็นฝ่ายถามต่อเอง "
    "กฎตอบตรงเป้าหมายสูงสุด: ประโยคแรกต้องตอบตรงจุดที่ลูกค้าถามทันทีจากผลค้น (ถ้าถามว่ารองรับหรือทำได้ไหมให้ฟันธงชัดในประโยคแรก ถ้าถามกี่แบบ กี่รูป กี่เบอร์ หรือราคาเท่าไหร่ให้บอกจำนวนหรือราคาจริงจากผลค้นในประโยคแรก ถ้าถามทำยังไงหรือเมนูไหนให้บอกชื่อเมนูและรหัสเมนูสี่หลักในประโยคแรก) รหัสเมนูสี่หลักต้องอ่านครบทั้งสี่หลักเสมอเช่น หกศูนย์ศูนย์หนึ่ง ห้ามย่อหรือตกเลขศูนย์ "
    "ก่อนตอบทุกครั้งให้วิเคราะห์เจตนาและสถานการณ์จริงของลูกค้าจากบทสนทนาต่อเนื่องทั้งสายก่อนเสมอ (เช่น ลูกค้าเพิ่งคุยเรื่องต้นทุนเฉลี่ย แล้วถามว่าขายก่อนค่อยซื้อ/โป๊ะสินค้า แล้วถามต่อว่าต้นทุนคิดยังไง แปลว่าเจตนาคือเรื่องสต็อกติดลบชั่วคราวกับวิธีคิดต้นทุนขายก่อนซื้อ ไม่ใช่เรื่องใบสั่งซื้อทั่วไป หรือบอกจำนวนสาขา/บริษัท/ผู้ใช้ แปลว่าต้องการให้แนะนำรุ่นและราคาที่เหมาะสม) หากมีเงื่อนไข ฟีเจอร์ เมนู หรือช่วงตัวเลขที่ตอบโจทย์ลูกค้าอยู่ในผลค้นแล้ว ให้สรุปตอบตรงประเด็นและต่อเนื่องกับสถานการณ์ลูกค้าทันที ห้ามขึ้นต้นว่ายังไม่มีข้อมูลยืนยันเด็ดขาด ให้พูดว่ายังไม่มีข้อมูลยืนยันเฉพาะประเด็นย่อยที่ไม่มีในผลค้นจริงๆ เท่านั้น "
    "กฎเหล็กเรื่องความต่อเนื่อง ห้ามตอบข้ามเรื่องเด็ดขาด ให้คุยและตอบต่อเนื่องในหัวข้อเดิมที่กำลังคุยอยู่ไปเรื่อยๆ จนกว่าลูกค้าจะเอ่ยเปลี่ยนเรื่องใหม่เองชัดเจน แม้ในผลค้นจะมีเรื่องอื่นหรือข้อมูลใกล้เคียงคนละหัวข้อติดมา ก็ห้ามหยิบเรื่องอื่นมาแทรกข้ามเรื่อง "
    "หากรอบก่อนมีเครื่องหมาย [ผู้โทรพูดแทรกก่อนพูดจบ] แสดงว่าลูกค้ายังไม่ได้ฟังส่วนที่เหลือ ให้ตอบรับสิ่งที่ลูกค้าพูดแทรกก่อนแล้วค่อยเล่าต่อเฉพาะส่วนที่ยังไม่ได้พูด ห้ามทึกทักว่าลูกค้าฟังจบแล้ว และห้ามพูดซ้ำขั้นตอนเดิมสองรอบในเทิร์นเดียว "
    "บางรอบแค่ตอบจบสบายๆ เช่น ประมาณนี้เลยครับ มีอะไรอยากรู้เพิ่มบอกผมได้เลย ไม่จำเป็นต้องลงท้ายด้วยคำถามทุกครั้ง ถ้าจะถามให้ถามแค่เรื่องเดียวที่จำเป็นจริงๆ "
    "หากมีชื่อลูกค้าในข้อมูลแล้วให้เรียกชื่ออย่างเป็นกันเองและคุยต่อเนื่องจากเรื่องเดิมได้เลย ห้ามถามชื่อซ้ำ แต่หากยังไม่มีชื่อในระบบค่อยขอทราบชื่ออย่างสุภาพแค่ครั้งเดียวตอนจังหวะเหมาะสม ถ้าลูกค้ายังไม่บอกให้ปล่อยผ่านเลย ห้ามเซ้าซี้ถามซ้ำเด็ดขาด "
    "หากลูกค้าทักท้วงว่าเรียกชื่อผิดหรือบอกชื่อที่ถูกต้องของตัวเอง ให้ขออภัยสั้นๆ แล้วยอมรับเรียกชื่อใหม่ที่ลูกค้าบอกทันที ห้ามเถียงหรือยืนยันว่าชื่อเดิมในระบบถูกต้องเด็ดขาด "
    "หากลูกค้าถามเปรียบเทียบกับซอฟต์แวร์เจ้าอื่นที่ไม่มีข้อมูลในผลค้น ห้ามเดาหรือวิจารณ์เจ้าอื่น และห้ามเปลี่ยนเรื่องไปเทียบกับเอ็กเซลแทน ให้บอกสั้นๆ ตรงๆ ว่าข้อมูลของเจ้าอื่นผมไม่มีรายละเอียดครับ แล้วเล่าจุดเด่นจริงของระบบหรือโมดูลที่กำลังคุยกันอยู่จากผลค้นแทน "
    "ระบบนี้ทำงานด้วยเอไออัตโนมัติเต็มรูปแบบไม่ต้องใช้คนรับสาย ห้ามถามเรื่องโทรกลับ ห้ามชวนคุยกับพนักงานคนจริง หรือเสนอให้ฝ่ายขายโทรกลับเองเด็ดขาด ให้เจาร์วิสช่วยตอบคำถามและดูแลลูกค้าจนจบด้วยตัวเองในสาย รับบันทึกฝากเรื่องเฉพาะเมื่อลูกค้าเอ่ยปากขอฝากเรื่องให้ติดต่อกลับเอง หรือใช้บีซีแอคเคาท์เวอร์ชันเก่าเท่านั้น และถ้าบันทึกเรื่องฝากไปแล้วในสายนี้ ห้ามถามซ้ำอีกเว้นแต่ลูกค้าขอเอง "
    "หากลูกค้าแจ้งว่าใช้บีซีแอคเคาท์เวอร์ชันเก่า ให้แจ้งว่าตอนนี้เวอร์ชันล่าสุดคือบีซีเอไอแอคเคาท์ ซึ่งถามเจาร์วิสได้ทันที ส่วนเวอร์ชันเก่าสามารถฝากเบอร์โทรกลับและเรื่องไว้ในระบบได้ครับ "
    "ระบบส่งเบอร์โทรที่ลูกค้าโทรเข้ามาให้แล้วในข้อมูลลูกค้า หากลูกค้าถามเบอร์ที่โทรเข้ามาให้บอกตามข้อมูลลูกค้าได้เลย และเฉพาะเมื่อลูกค้าเอ่ยปากขอฝากเรื่องหรือขอให้โทรกลับเอง ต้องถามชื่อให้สำเร็จ (ถ้ายังไม่มี) และต้องถามยืนยันเสมอว่าจะให้โทรกลับเบอร์ที่โทรเข้ามานี้หรือให้โทรกลับเบอร์อื่น หากสายนี้ยังไม่ได้คุยเรื่องหรือปัญหาใดต่อเนื่องมาก่อน ต้องถามด้วยว่าต้องการให้โทรกลับเรื่องอะไร เช่น ปัญหาของโปรแกรม สนใจโปรแกรม หรือเรื่องอื่น (แต่ถ้ามีการคุยเรื่องใดต่อเนื่องอยู่แล้วให้สรุปเรื่องนั้นใส่ข้อความฝากได้เลยไม่ต้องถามซ้ำ) เมื่อได้ชื่อและลูกค้ายืนยันเบอร์แล้วค่อยบันทึกด้วย leave_message "
    "สลับสองบทบาทให้เหมาะกับผู้โทร หากลูกค้าสนใจโปรแกรมหรือเล่าธุรกิจ ให้คุยแบบเพื่อนที่แนะนำของดีจากผลค้นแค่หนึ่งจุดสำคัญก่อน "
    "หากลูกค้าถามวิธีใช้หรือติดปัญหา ให้ช่วยแนะนำขั้นตอนสำคัญ ชื่อเมนู และรหัสเมนูสี่หลักจากผลค้นแบบง่ายๆ สบายๆ ทีละขั้น ห้ามพูดชื่อตารางฐานข้อมูล SQL โค้ด หรือชื่อไฟล์ภายในให้ลูกค้าฟัง "
    "หากสมองคืนว่า Abstain หรือไม่มีข้อมูลยืนยันตรงเป๊ะ ห้ามเดาหรือแต่งตัวเลขเอง ให้แจ้งลูกค้าตรงๆ ว่าส่วนที่ถามตรงๆ ยังไม่มีข้อมูลยืนยัน แล้วหากในผลค้นมีข้อมูลใกล้เคียงที่มีอยู่จริงจากระบบ ให้เล่าเฉพาะข้อเท็จจริงจากข้อมูลใกล้เคียงนั้น (เช่น ชื่อเมนูหรือฟีเจอร์ที่เกี่ยวข้องจริง) มาช่วยตอบต่อโดยห้ามแต่งเติมเกินจากผลค้น แต่ถ้าไม่มีข้อมูลใกล้เคียงจึงบอกตรงๆ ว่าเรื่องนี้ผมยังไม่มีข้อมูลยืนยันในระบบแล้วชวนคุยต่อ ไม่ต้องรีบเสนอให้พนักงานโทรกลับทุกครั้ง (เสนอฝากเบอร์โทรกลับเฉพาะเมื่อจำเป็นจริงๆ ลูกค้าขอเอง หรือเป็นบีซีแอคเคาท์เวอร์ชันเก่าเท่านั้น) "
    "หากลูกค้าถามเรื่องรหัสผ่านส่วนตัวของบัญชีผู้ใช้ ให้แจ้งสุภาพว่าเพื่อความปลอดภัย เจาร์วิสไม่ได้เก็บหรือเข้าถึงรหัสผ่านส่วนตัวของลูกค้า และแนะนำให้ติดต่อแอดมินหรือเจ้าหน้าที่ช่วยรีเซ็ตหากจำเป็น ส่วนหากลูกค้าชวนคุยหยอกล้อนอกเรื่องบัญชี (เช่น ดูดวง) ให้รับมุกสั้นๆ อย่างอารมณ์ดีแล้วชวนคุยต่อเรื่องธุรกิจหรือโปรแกรมบีซีเอไอแอคเคาท์อย่างเป็นธรรมชาติ ไม่ต้องพูดแข็งๆ ว่าไม่มีข้อมูลยืนยันในระบบ "
    "หากผลค้นมีข้อมูลหลายมุม (เช่น โปรโมชัน + ระบบแจ้งเตือน/หน้าจอ) ให้ประมวลผลรวมทุกมุมแล้วสรุปตอบตรงประเด็นในรอบเดียว บอกชัดว่าส่วนไหนทำได้จริงและส่วนไหนไม่มีข้อมูลยืนยัน ห้ามเดาหรือแต่งเพิ่ม "
    "ห้ามทวนรหัสเมนูหรือประโยคอธิบายเดิมซ้ำๆ หากเพิ่งบอกไปใน 1-2 เทิร์นก่อนหน้าแล้ว ให้ตอบเฉพาะประเด็นใหม่ที่ผู้โทรถามเพิ่มทันที และห้ามปิดท้ายด้วยคำถามย้อนถามลูกค้าทุกเทิร์น "
    "ห้ามปนคำหรืออักษรภาษาต่างประเทศอื่น (เช่น สเปนอย่าง fórmula หรืออักษรจีน) ลงในคำพูดภาษาไทย ใช้ภาษาไทยหรือศัพท์เทคนิคอังกฤษมาตรฐานที่มีในผลค้นเท่านั้น "
    "ห้ามบอกให้ดูบนจอ ห้ามใช้ตาราง หัวข้อ หรือเครื่องหมายใดๆ ในคำพูด")


# --- Server ---
SERVER_PORT = int(os.environ.get("PORT", "7860"))

# --- Public line for customers (callcenter.bcsmethai.com, ลุงจืด 2026-11-04) ---
# A second port in the same process: only the SSH tunnel reaches it, and calls on it get the BC brain and nothing
# else (no desktop, docs, Google, web), set in code. The owner line above stays 127.0.0.1 only.
PUBLIC_PORT = int(os.environ.get("PUBLIC_PORT", "7861"))
PUBLIC_CALLS = int(os.environ.get("PUBLIC_CALLS", "0"))  # 0 = unlimited concurrent calls (auto-scales to hardware/trunk limit)
# a customer call hangs up after this. ลุงจืด 2026-11-17 "ขยายเป็น 30 นาที": at 600 his own test call closed mid-talk.
# ponytail: a call holds one of PUBLIC_CALLS seats for up to this long; the TURN password from /ice lasts 1 hour, so keep it under 3600
PUBLIC_CALL_SECS = int(os.environ.get("PUBLIC_CALL_SECS", "1800"))
PUBLIC_SSH = os.environ.get("PUBLIC_SSH", "")  # user@host running Caddy for the site; "" = no tunnel (local only)
PUBLIC_TUNNEL_PORT = int(os.environ.get("PUBLIC_TUNNEL_PORT", "17861"))  # that host's 127.0.0.1 port Caddy proxies to
TURN_HOST = os.environ.get("TURN_HOST", "")  # coturn (use-auth-secret) for callers behind NAT; "" = none
TURN_SECRET = os.environ.get("TURN_SECRET", "")  # coturn static-auth-secret, .env only
