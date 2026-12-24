# ระบบ BC Call Center + J.A.R.V.I.S + CRM (AI 5-Line Inbound SIP Command Center)

ศูนย์บัญชาการรับโทรศัพท์อัตโนมัติ **ไม่จำกัดคู่สาย (Auto-Scaling)** (Inbound-Only) ที่ผสาน **Node.js SIP/RTP Telephony Engine (`server.mjs` + `werift`) + Next.js 15 Command Center + J.A.R.V.I.S Voice Agent (`./jarvis` / FastRTC) + Local AI Models (STT 3 หู / VAD / Embedding / Vector DB / Local TTS Fallback) + Embedded BC Brain (`bcbrain/vault/` + PostgreSQL 18 `pgvector`) + ระบบ CRM 360° + ระบบตรวจคุณภาพสายอัตโนมัติทุก 5 นาทีแบบประหยัด Token** ไว้ใน Monorepo เดียว

![ภาพรวมสถาปัตยกรรมระบบ BC Call Center AI 5 คู่สาย](docs/screenshots/banana-architecture.jpg)

---

## Objective (เป้าหมายและความสามารถหลัก)

- **ทำงานอัตโนมัติด้วย AI 100% ไม่ต้องใช้คนรับสาย (Zero-Human & Inbound-Only • ไม่จำกัดคู่สาย)**: J.A.R.V.I.S / Gemini Live 4 รับสายเข้าพร้อมกันแบบ **ไม่จำกัดคู่สาย (Auto-Scaling)** (`SIP_MAX_LINES=0`, `PUBLIC_CALLS=0`, `AUTO_ANSWER_AI=true`) ขยายช่อง L6, L7, ... อัตโนมัติเมื่อมีสายเข้าพร้อมกันเกิน 5 ช่องและหดคืนอัตโนมัติเมื่อวางสาย ผ่าน SIP Trunk (`UDP 5060` / `G.711 PCMU 8kHz`), ให้คำปรึกษาการขายและแนะนำวิธีใช้งานโปรแกรม **BC Ai Account** จนจบในสายด้วยตัวเอง, บันทึกประวัติ CRM 360°, อัดเสียงสองช่อง (Stereo WAV), วิเคราะห์ QA หลังวางสาย และรับฝากเรื่องลงระบบเฉพาะเมื่อลูกค้าเอ่ยปากขอฝากเองหรือใช้ BC Account เวอร์ชันเก่า
- **Dual Voice Engine + True Full-Duplex + Unified Super-Brain (สลับได้สดจากหน้าจอ)**: รองรับทั้งโหมด **Gemini Live 4 Full-Duplex Native Audio (`models/gemini-4-live`)** สตรีมเสียงสองทางต่อเนื่อง (`8 kHz PCMU ↔ 16 kHz / 24 kHz PCM16`) พูดโต้ตอบสวนกันได้ทันที (`START_OF_ACTIVITY_INTERRUPTS` ล้างคิว RTP <20ms) และโหมด **J.A.R.V.I.S (Local 3-Ear STT + Direct DeepSeek API + ElevenLabs/OmniVoice)** โดยทั้งสองโหมดเชื่อม **Unified Super-Brain (`POST /brain/ask`)** ใช้ `QA_CACHE` (คำสอนผู้ดูแล `/teach` `<5ms`) ร่วมกับ `brain_mirror.py` (`PyThaiNLP` 160+ คำบัญชี + `pgvector` Hybrid RRF + Adaptive Pass-2 Auto-Reformulate) และ Fail-Soft สลับกลับคลังในหน่วยความจำ (`Intl.Segmenter("th")` + `pgvector`) หรือสลับกลับ J.A.R.V.I.S อัตโนมัติเมื่อปลายทางขัดข้อง
- **Dual Role + Intent-First Continuity — พนักงานขาย + Call Center ในตัวเดียว (ไม่เซ้าซี้)**: คุยแบบธรรมชาติเป็นกันเอง จับเจตนาและสถานการณ์จริงของลูกค้าต่อเนื่องหลายเทิร์น (`_is_explicit_topic_switch` แยกคำถามต่อ "แล้ว..." ที่อยู่ในกลุ่มหัวข้อเดียวกับบริบทล่าสุดหรือเป็นขั้นตอนของงานเดียวกัน (`_TOPIC_FAMILY_RES` เช่น ต้นทุน/สต็อก/ขายก่อนซื้อ; สายสินค้า ขาย-POS/ส่งของ/นำเข้า→สต็อก-ต้นทุน; สายเงิน ขาย-POS/ส่งของ/ลูกหนี้-เจ้าหนี้→เงินสด-ธนาคาร) ให้คุยต่อเรื่องเดิม ส่วนคำถามที่เป็นหัวข้อใหม่ไม่เกี่ยวกัน (เช่น ถามพิกัด GPS ต่อจากจำนวนเบอร์โทร) หรือเปลี่ยนโมดูล/ประเภทธุรกิจ (เช่น "แล้วถ้าผมเป็นร้านขายยา") จะเริ่มหัวข้อใหม่โดยไม่ลากคำค้นเดิม + 2-turn intent pin + Local STT typo normalizer `VC/วิซี/บุชี→BC`, `BCX เขา/บีซีเอ็กเคาท์/บีเซ็กเขา/บีเซฟเขา/BCouth→BC Ai Account`, `BC Core/บีซีคอนเซนเตอร์/บีทีคอลเซ็นเซอร→BC Call Center`, `เสี่ยงผู้หญิง→เสียงผู้หญิง`, `วางขายได้เลย→วางสายเลย` + Brand-Safe Intent Expander แยกชื่อโปรแกรมออกจากคำถาม AI Copilot พร้อมนำทางตรงคำถามสมัคร/ลงทะเบียน/ทดลองใช้ Demo/ภาพรวม/เวอร์ชันล่าสุด/ฟีเจอร์การขาย/e-Tax อีแท็ก/เริ่มต้นใช้งาน 7 ขั้นตอน + รักษาปลายประโยคคำถามยาวและกันคำขออภัยสั้นไม่ให้แทรกพูด + `recent_context` ผ่าน `/brain/ask`), ทักทายสั้น 1 ประโยค แต่คำถามเรื่องโปรแกรมอธิบายละเอียดครบแก่น 3–4 ประโยคพร้อมรหัสเมนู 4 หลักให้ฟังแล้วเข้าใจทันที โดย **ไม่เซ้าซี้ถามชื่อซ้ำหรือถามปิดท้ายทุกเทิร์น** ภายใต้กฎเหล็ก **ห้ามเดา ห้ามมั่ว ห้ามแต่งเติมข้อเท็จจริงเอง** ตรวจทานทุกประโยคด้วย `DeepSeekJudge` + `grounding.py`
- **สนทนา 6 ภาษาอัตโนมัติ (`ไทย / ลาว / อังกฤษ / จีน / ญี่ปุ่น / เกาหลี`)**: จดจำภาษาประจำเบอร์ใน CRM (`preferredLanguage`), หนึ่งสายหนึ่งภาษา, เปลี่ยนภาษาเฉพาะเมื่อถามยืนยันและลูกค้าตอบรับชัดเจน (หรือเมื่อผู้ดูแลกดสลับภาษาบนหน้าจอ)
- **Embedded Local BC Brain (`390` โน้ต, `252` โน้ตโซนลูกค้า, `735` เมนู 4 หลัก `1001–9070`, `3,332` Vector Chunks)**: อ่านตรงจาก `bcbrain/vault/` เข้า RAM พร้อม hot-reload โดย **ไม่ผ่าน MCP HTTP API**, ตัดคำไทยด้วย `PyThaiNLP` + พจนานุกรมเฉพาะทางบัญชี ~160+ คำ และค้นแบบ Hybrid RRF บน PostgreSQL 18 `pgvector` + ล็อกโซน `audience: "user"` 2 ชั้น (SQL + In-Memory) ไม่ให้หลุดชื่อตาราง/โค้ดภายใน
- **เกราะป้องกันการยิงสาย / คนแกล้ง (`lib/call-shield.mjs` + `CallShieldPanel.tsx`)**: บล็อกระดับ SIP `INVITE` ก่อนรับสาย (`฿0` ค่า API) ครบ 5 ด่าน — จำกัดคู่สายซ้อน (`≤1` คู่สาย/เบอร์ → `SIP 486`), กันยิงถี่ (`>3` สาย/60 วิ → แบน 15 นาที `SIP 603`), กันแกล้งยิงแล้ววาง (`≤6` วิ ครบ 3 ครั้ง → แบน 30 นาที), ตัดสายเงียบอัตโนมัติ (ไม่พูดเลย `45` วิ), กันยิงหลายเบอร์ (`>20 INVITE/10 วิ` → `SIP 503`), ยกระดับบล็อกถาวรเมื่อผิดซ้ำ 3 รอบ/24 ชม., Whitelist และปุ่มบล็อกด่วน 1 คลิกบนการ์ดคู่สาย
- **ระบบคำนวณค่าใช้จ่ายต่อครั้งเป็นเงินบาท (THB) & ตัวคุมงบ Gemini Live อัตโนมัติ (`lib/call-cost.mjs`, `lib/gemini-spend-ledger.mjs`, `lib/gemini-live-bridge.mjs`, `lib/sip-engine.mjs`)**: ใช้เลขจำนวนเต็ม `BigInt` (`micro-THB = 10^-6 บาท`) ไม่ใช้ binary float, จับ `usageMetadata` รายเทิร์นจริงจาก Gemini Live 4 (`Audio In/Out`, `Text`, `Thoughts`), บันทึกยอดสะสมถาวรแบบ append-only (`data/gemini-spend-ledger.json`), คุมเพดานงบรายวัน (`50.00` บาท) / รายเดือน (`700.00` บาท เผื่อกันชนต่ำกว่าเพดาน AI Studio `790` บาท) / ต่อสาย (`10.00` บาท) + บีบเพดานต่อสายตามยอดคงเหลือหลายคู่สายพร้อมกัน + ล็อกวันหมดอายุเครดิตฟรี (`2027-11-15`), **Hot-Handoff สลับเข้า J.A.R.V.I.S กลางสายอัตโนมัติ (`skip_greeting: true`) เมื่อถึงงบโดยไม่ตัดสายลูกค้าและไม่ทักทายซ้ำ**, บีบอัด Context Sliding Window (`8,000 → 4,000` tokens), จำกัด `thinkingLevel` (`MINIMAL`), ใช้ Local CPU ล้าง Markdown/Metadata ก่อนส่ง (`1,500` ตัวอักษร) และตัดสายอัตโนมัติเฉพาะเมื่อเงียบเกินกำหนด (`90s`) หรือคุยเกินเวลา (`600s`) พร้อม `/api/cost-guard` สำหรับดูและปรับค่าสดจากผู้ดูแลระบบ
- **ระบบพัฒนาตัวเอง & ประหยัด Token 3 ระดับ (โหมดสั่งตรวจเอง `AUTO_QUALITY_REVIEW_ENABLED=false`)**: รองรับ `Brain Miss Log` + แจ้งหัวข้อที่ยังขาดข้อมูลบนหน้าแรก (`JeadInfoRequestPanel.tsx`) ให้ผู้ดูแลกดสั่งตรวจ (`POST /api/quality/run-now`) และตอบสอนกลับเข้าสมอง BC / `QA_CACHE` ได้ในคลิกเดียว (ปิดตัวตั้งเวลาอัตโนมัติ 5 นาที, Antigravity Cron และ Watchdog ตามค่าเริ่มต้น สามารถเปิดกลับได้ผ่าน `AUTO_QUALITY_REVIEW_ENABLED=true` หรือ `watchdog.ps1 -Install`)

---

## สถาปัตยกรรมโมเดล AI อย่างละเอียด (Local Models vs Cloud API & Cache)

ระบบออกแบบแบบ **Hybrid Local-First** เพื่อดึงความเร็วเสียงระดับโทรศัพท์จริง (ต่ำกว่า 1–2 วินาที), ลดภาระ GPU VRAM, คุมค่าใช้จ่าย API ให้ต่ำที่สุด และทำงานต่อได้แม้ Cloud TTS ขัดข้อง

![สถาปัตยกรรมโมเดล AI — Local Models บนเครื่อง vs Cloud API & Cache](docs/screenshots/banana-local-models.jpg)

### 1. Local AI Models & Engines (รันบนเครื่องตัวเอง 100% — ไม่เสียค่า API)

| ส่วนการทำงาน | โมเดล / เอนจินที่ใช้จริง (จากโค้ด) | อุปกรณ์ที่รัน | บทบาทและค่าพารามิเตอร์จริงในระบบ |
| :--- | :--- | :--- | :--- |
| **หูที่ 1 — Thai Final STT** | **`typhoon-ai/typhoon-whisper-turbo`** (แปลง CTranslate2 ใน `jarvis/models/typhoon-whisper-turbo-ct2`) | **GPU CUDA** (`int8`, ~`745 MiB` VRAM, `~0.22s`/ประโยค; ปรับได้ผ่าน `FINAL_STT_COMPUTE_TYPE`) พร้อมสลับเป็น **CPU `int8` อัตโนมัติ** เมื่อเกิด CUDA/OOM | ถอดเสียงสายภาษาไทยหลัก ความแม่นยำสูง (CER ~2.3% บนสายโทรศัพท์ 8kHz), ใช้ `BC_STT_PROMPT`, `repetition_penalty=1.15`, `no_repeat_ngram_size=3`, ลด VRAM ลงครึ่งหนึ่งเพื่อรันคู่กับ Local LLM บน GPU เดียวกันได้สบาย มี GPU busy semaphore กันคิวซ้อน และ fallback ไป CPU `int8` อัตโนมัติหาก VRAM ไม่พอตอนโหลดหรือ warm-up |
| **หูที่ 2 & 3 — Streaming Thai/Mix STT** | **`iapp/OpenThai2.0-ASR-Streaming-ONNX`** (`encoder.onnx` + `decoder_joint.onnx` ใน `jarvis/models/openthai2_asr_fp32`, รองรับ auto-detect `.int8.onnx`) | **CPU** (`onnxruntime`, `4 threads/job`, `LIVE_STT_POOL=16`, `EAR23_CPU_POOL=16`, `STT_ORT_MEM_ARENA=false`) | รันขนาน 2 โหมด (`th-TH` prompt `32` และ `th-mix` prompt `63`, `16 kHz`, `N_FFT=512`, `128 mel bins`) สำหรับ **Live Karaoke ทุก `180ms`**, **Word-Verified Barge-in** กันเสียงไอ/รบกวน, และ **2-of-3 Triple-Ear Consensus** ซ่อมคำเพี้ยน; ค่าเริ่มต้นใช้ **1 ONNX session (`EAR23_DUAL_SESSION=false`, batched B=2)** คู่กับปิด ORT memory arena (`STT_ORT_MEM_ARENA=false`) และ lazy-import `OmniVoice` เมื่อใช้ Cloud TTS เพื่อลด RAM ของ `voice_agent.py` จาก **`8,668 → 4,388 MiB WS`** (`10,068 → 7,482 MiB Private`, เปิด `EAR23_DUAL_SESSION=1` เพื่อแยก 2 session ได้: p50 `0.55→0.35s`, p90 `0.94→0.54s` บน 60 เทิร์นจริง); ทดสอบรุ่น Official INT8 บน 30 เทิร์นจริงลด RAM อีก `1,569 MiB` และเร็วขึ้น (p50 `0.674→0.446s`) แต่ความเหมือนข้อความเฉลี่ย `0.9371` (< `0.95`) จึงคง FP32 เป็นค่าเริ่มต้น |
| **หูสายภาษาต่างประเทศ (6 ภาษา)** | **`mobiuslabsgmbh/faster-whisper-large-v3-turbo`** | **CPU** (`int8`, `0 GB VRAM`) | ถอดเสียงภาษาอังกฤษ/จีน/ญี่ปุ่น/เกาหลี/ลาวเป็นอักษรภาษานั้นแท้ๆ โดยไม่แย่ง GPU และใช้ใน `scripts/wav-transcribe.py` สำหรับวิเคราะห์ไฟล์เสียง WAV ย้อนหลัง |
| **ตรวจจับเสียงพูด & กรองสัญญาณสายโทร** | **`Silero VAD`** (ผ่าน FastRTC) + **`scipy.signal` Telephony DSP** + **ITU-T G.711 μ-law** (`lib/g711.mjs`) | **CPU** | `min_silence_duration_ms=400`, `VAD_MIN_SPEECH_MS=100`, `SIP_PAUSE_SILENCE_S=0.55`, `SIP_INCOMPLETE_PAUSE_S=1.35`, `SIP_EOT_MODE=thai3` (รอเงียบตามคำท้ายภาษาไทย: ลงท้ายคำถาม `0.55` / ประโยคทั่วไป `SIP_OPEN_PAUSE_S=0.9` / คำเชื่อมค้าง `1.35`; จำลองจาก 153 สายถูกตัดก่อนพูดจบ 23.9%→15.5% แลกเวลารอเฉลี่ย 0.59→0.81 วิ; `legacy` = กติกาเดิม), Dangling-Fragment Guard (รับคำเชื่อมค้างอย่าง `"แล้วถ้า"` โดยไม่ร่ายคำตอบเก่าซ้ำ), 80Hz High-Pass Filter, Noise Floor Gate (`-38 dBFS` รับสาย / `-27.5 dBFS` พูดแทรก), Backchannel Guard (เสียงขานรับ `"ครับ/ค่ะ"` ไม่ตัดประโยค AI), Bandpass `110–3500 Hz`, Outbound RTP Pacer `20ms`, `AudioCallback` Thread-Safe Barge-in PTS Freeze Guard, Played-Only History Snapshot (จำเฉพาะประโยคที่ลูกค้าได้ยินจริง + carry over คำถามที่ยังไม่ทันตอบ) และ `FAST_CHAT` ข้ามการค้นสมองบนคำเรียกชื่อ/ทักทาย/ขอบคุณ |
| **Embedding Model (Local In-Process CPU)** | **`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`** (`local://transformers`, `jarvis/brain_pgvector.py`) | **CPU Local (`0` GB VRAM • ไม่ง้อ Ollama)** | แปลงข้อความเป็นเวกเตอร์หลายภาษา **384 มิติ** (`~24ms` บน CPU, `BRAIN_EMBED_DIM=384`) พร้อม Query Embedding LRU Cache และ Pre-warm ตอนเปิดระบบ |
| **Vector DB & Thai FTS** | **PostgreSQL 18 + `pgvector`** (`pgvector/pgvector:0.8.6-pg18`, พอร์ต `127.0.0.1:5446`) + **`PyThaiNLP` (`newmm`)** | **Docker Local** (`bccallcenter-pg`) | Single-SQL **Hybrid RRF** ผสาน `pgvector` Cosine แบบสแกนตรง (Exact KNN `~8ms`/คำถาม ไม่มีดัชนีประมาณค่า HNSW แล้ว เพื่อไม่ให้ chunk ที่ใกล้ที่สุดตกหล่น) + `GIN tsvector` ภาษาไทย (พจนานุกรมบัญชีเฉพาะทาง ~160+ คำ) + In-RAM BM25 Fail-Soft Circuit Breaker (`3,333 chunks`) และอ่านค่า Cosine จริงของโน้ตอันดับต้นฝั่งคำค้น (`slug_cosines`) ก่อนเข้าด่าน Semantic OOV จึงไม่งดตอบคำถามในขอบเขตเพียงเพราะโน้ตนั้นไม่ติดอันดับเวกเตอร์ |
| **Local TTS (0 เครดิต • สลับจากหน้าจอได้)** | **`hotdogs/omnivoice-thai`** (ต่อยอด `k2-fsa/OmniVoice`) + **`f5_tts_th.normalize`** | **GPU / CPU Local** | สังเคราะห์เสียงไทย `24 kHz` แบบ Voice Cloning (`ref_audio.wav`, diffusion `14–16` steps, `TTS_SPEED=0.88`, `TTS_RMS=0.14`) เลือกสลับใช้งานได้ทันทีจาก Header บนหน้าจอ (`ElevenLabs` ↔ `Local Model`) และบันทึกลง `data/runtime-settings.json` หรือสลับสำรองอัตโนมัติทันทีหาก Cloud TTS ขัดข้อง/เลือก `TTS_PROVIDER=omnivoice` |
| **Browser Voice Alert (0 เครดิต)** | **Web Speech API** + Web Audio API (`src/lib/voice-alert.ts`) | **Browser Local** | อ่านแจ้งเตือนและเล่นกระดิ่งภาษาไทยเมื่อมีเคสลูกค้าขอให้โทรกลับ (`callback_ticket`) โดยไม่ใช้เครดิต TTS |

### 2. Cloud AI & Cost-Saving Cache Layer (คุมต้นทุนและเร่งความเร็วสูงสุด)

| ส่วนการทำงาน | บริการ / โมเดลที่ใช้จริง | โหมดประหยัดต้นทุน & แคช | บทบาทและค่าพารามิเตอร์จริงในระบบ |
| :--- | :--- | :--- | :--- |
| **Full-Duplex Native Audio (สลับโหมดได้)** | **Google Gemini Live 4 (`models/gemini-4-live`)** (`lib/gemini-live-bridge.mjs`) | สลับสดผ่าน UI (`AI_VOICE_MODE=gemini_live`), `temperature=0.1`, `thinkingLevel=MINIMAL`, Sliding Window `8k → 4k` tok, Local Strip `1,500` chars + Hot-Handoff สลับเป็น J.A.R.V.I.S กลางสายไม่ตัดสายลูกค้า | คุยสดสองทาง **True Full-Duplex** (`16 kHz` input / `24 kHz` output ↔ `8 kHz PCMU`), พูดแทรกหยุดพูดทันที (`START_OF_ACTIVITY_INTERRUPTS`), เชื่อม **Unified Super-Brain (`POST /brain/ask` + `recent_context`)** ใช้ `QA_CACHE` + `PyThaiNLP` + `pgvector` Adaptive Pass-2 + Local Intent Expander ร่วมกับ J.A.R.V.I.S (`1,500` chars ล้าง Markdown บน Local) พร้อมกันเสียงเพี้ยนไทยและล็อกห้ามเดา/แต่งราคาและ URL (`hasPriceInResults` / `hasUrlInResults`), ตัดสายเฉพาะเมื่อเงียบ `90s`/เกิน `600s` และสลับ J.A.R.V.I.S ทันทีเมื่อครบงบ |
| **LLM สมองสนทนา + Judge** | **`deepseek-flash`** (Direct DeepSeek API `https://api.deepseek.com/v1`, สลับ Gemini / Ollama ผ่าน `JARVIS_LLM_BASE_URL` ได้) | **`QA_CACHE` (`0` Token)** + **Multi-Angle Question Decomposer (`_decompose_multi_angle_queries` + `batch_ask`) + `CALL_LAST_BRAIN` + Sticky Slugs (`CALL_LAST_SLUGS`) + Multi-Pass Pass-2 + Selective Think Mode (`DEEPSEEK_THINK_EFFORT=low`)** | เทิร์นทั่วไปตอบไวด้วย `reasoning_effort="none"`, `LLM_TEMPERATURE=0.2`, `LLM_PHONE_MAX_TOKENS=320` · คำถามหลายประเด็น/ซับซ้อน/เปรียบเทียบ/ตั้งค่า แตกมุมค้นหลายแง่มุมพร้อมกัน (`_decompose_multi_angle_queries` + `batch_ask`) แล้วประมวลผลสรุปด้วย **`reasoning_effort="low"`** (`LLM_PHONE_THINK_MAX_TOKENS=1024`, แยก `reasoning_content` ไม่พูดออกสาย) + ป้องกันพูดทวนซ้ำ & `_sanitize_thai_reply_text()` (กันคำหลุดต่างชาติอย่าง `fórmula`) + `DeepSeekJudge` + `grounding.py` + `_normalize_bc_stt_typos()` · ทุกครั้งที่เรียก LLM บันทึกบรรทัด `LLM deepseek-flash: first word …s, done …s, input … tokens (… cached), output …` ใน `jarvis/logs/voice_agent.log` (ขอ `usage` ด้วย `stream_options` เฉพาะ `api.deepseek.com`) · วัดออฟไลน์ 2026-12-19 ด้วย prompt จริง + คำถามลูกค้าจริง: คำแรก p50 ~`0.5s`, ประโยคแรก p50 ~`0.7s`, input โดน cache 89–98%, ตัด prompt เหลือ 5K token เร็วขึ้นแค่ `0.04s` และสั่งให้ประโยคแรกสั้นไม่ทำให้เร็วขึ้น (`scripts/llm-latency-bench.py`) |
| **Cloud TTS หลัก (0 GPU VRAM • สลับจากหน้าจอได้)** | **ElevenLabs `eleven_v4_turbo`** (`jarvis/elevenlabs_tts.py`) | **เหมาจ่าย (`฿0.00/สาย`) + `ELEVENLABS_ECONOMY_MODE=true` + Disk Cache `2,000 MB` + Auto-Fallback / สลับเป็น OmniVoice ได้ทันทีบนหน้าเว็บ** | Streaming `pcm_24000`, `stability=0.65`, `similarity_boost=0.72`, `style=0.0`, ปิด speaker boost, รวมคีย์แคชทุกโทนอารมณ์เป็นหนึ่งเดียว เก็บไฟล์เสียงลง `jarvis/cache/tts/` เพื่อเล่นซ้ำที่ `0` เครดิต สลับไป-กลับระหว่าง `ElevenLabs` กับ `Local Model (OmniVoice)` ผ่านปุ่ม Header (`POST :7860/tts/provider` แบบไม่ตัดสาย) และสลับลง OmniVoice (`฿0`) อัตโนมัติทันทีเมื่อเจอ `quota_exceeded` / HTTP 401/402/429 · ประโยคคำตอบเริ่มเล่นเมื่อได้เสียง `TTS_STREAM_HEAD_S=0.6s` แล้วส่งต่อทีละ `TTS_STREAM_STEP_S=0.5s` (`level_pieces`: ปรับเสียงแต่ละชิ้นโดยมีเสียงข้างละ `0.2s` ให้รอยต่อตรงกับการปรับทั้งประโยค และใช้ระดับเสียงกลางของ 64 ประโยคล่าสุดของเสียงนี้) แทนการรอทั้งประโยค — เสียงแรกออก p50 `0.53→0.27s`, p90 `0.80→0.34s`, ไม่ขาดช่วง 10/10, ความดังต่างจากแบบทั้งประโยค `-1.1..+1.6 dB` (`scripts/tts-latency-bench.py`); `TTS_STREAM_HEAD_S=0` = กลับไปรอทั้งประโยค; จับเสียงขาดใน log: ชิ้นที่มาหลังเสียงก่อนหน้าเล่นหมดแล้ว = `TTS ran dry N ms`, event loop ที่ส่งเสียงออกค้าง = `event loop stalled N ms` (บอกด้วยถ้ามี full GC อยู่ในช่วงนั้น) |
| **Cloud TTS ทางเลือก** | **Google Gemini TTS `gemini-3.8-flash-tts`** (`jarvis/gemini_tts.py`) | สลับผ่าน `TTS_PROVIDER=gemini` | รองรับการใช้งานแทน ElevenLabs ได้ทันทีผ่าน env var |
| **Post-Call QA & Quality Reviewer** | **Manual QA (`POST /api/quality/run-now`)** / `lib/call-analyzer.mjs` + `lib/quality-reviewer.mjs` | **3-Tier Zero/Batched Token Pipeline (`AUTO_QUALITY_REVIEW_ENABLED=false`)** | ปิดตัวตั้งเวลาอัตโนมัติและ Antigravity Cron ตามค่าเริ่มต้น เพื่อรอสั่งตรวจเองจากผู้ดูแล (ยังคง `POST /api/internal/qa-*` และสามารถเปิดรอบ 5 นาทีกลับได้ด้วย `AUTO_QUALITY_REVIEW_ENABLED=true`) |

---

## วงจร AI พัฒนาตัวเองอัตโนมัติ & โหมดประหยัด Token 3 ระดับ

![วงจร AI พัฒนาตัวเอง & ประหยัด Token 3 ระดับ](docs/screenshots/banana-self-improving.jpg)

1. **Tier 0A — ใช้ผลร่วมกับ Post-Call QA (`reused_qa`, 0 Token)**: เมื่อลูกค้าวางสาย `lib/call-analyzer.mjs` วิเคราะห์ QA พร้อมส่งฟิลด์ `missingInfo` ออกมาในคำขอเดียว รอบตรวจทุก 5 นาที (`lib/quality-reviewer.mjs`) จะหยิบผลไปแสดงบนหน้าแรกทันทีโดยไม่ยิง LLM ซ้ำ
2. **Tier 0B & 0C — ข้ามสายสั้นและสายปกติ (`trivial_skip` / `clean_qa_skip`, 0 Token)**: ข้ามสายทักทาย/หลุดสั้นๆ และสายที่ผ่าน QA ดีแล้ว (`aiQualityScore >= 8`, `resolved: true`, ไม่มีคำติดขัด/Abstain) พร้อมรอสายที่กำลังวิเคราะห์ (`defer`) ไม่ให้ยิงซ้อน
3. **Tier 2 — บีบอัดและรวมสายต้องสงสัยยิงครั้งเดียว (`auditBatchSessions`)**: เฉพาะสายที่ยังน่าสงสัยจะถูกตัดคำทักทายมาตรฐาน, ปิดบังเบอร์โทร (`XXX-XXX-1234`), จำกัด 8 เทิร์น/140 ตัวอักษร แล้วรวมส่ง **1 HTTP Request เดียวต่อรอบ 5 นาที** (`num_predict: 420`) พร้อมยุบรอบว่างซ้ำ (`idleChecks`) และแสดงป้าย **`ประหยัด Token • X tok`** บนหน้าแรก
4. **ตอบสอน 1 คลิก (`POST /api/quality/requests/answer`)**: เมื่อผู้ดูแลพิมพ์คำตอบบนแผง `JeadInfoRequestPanel.tsx` ระบบจะบันทึกเข้า `bcbrain/vault/` + ซิงก์ `pgvector` + ส่ง `POST /teach` เข้า `QA_CACHE` ของ J.A.R.V.I.S ทันที

---

## ตัวอย่างหน้าจอระบบจริง (โหมดผู้ชม — ปกปิดความลับ 100%)

> ภาพหน้าจอทุกภาพด้านล่างถ่ายจากระบบจริงใน **โหมดผู้ชม (Read-Only)** ซึ่งฝั่งเซิร์ฟเวอร์ (`lib/auth.mjs`) ปกปิดเบอร์โทรลูกค้า, ชื่อ/บริษัทลูกค้า, โน้ต CRM, อีเมล, ไฟล์เสียง และข้อมูล SIP Trunk ทั้งหมด พร้อมเบลอเลขคู่สาย Trunk ก่อนเผยแพร่

### 1. หน้าแรก (`ศูนย์รับสาย`) — แผงตรวจคุณภาพสาย 5 นาที + ประหยัด Token (โหมดสว่าง / โหมดมืด)
![หน้าแรก ศูนย์รับสาย — โหมดสว่าง](docs/screenshots/command-center-light.png)

![หน้าแรก ศูนย์รับสาย — โหมดมืด](docs/screenshots/command-center-dark.png)

### 2. แผงรับสายอัตโนมัติไม่จำกัดคู่สาย, KPI 4 ช่อง และบันทึกผล QA เรียลไทม์
![แผงรับสายอัตโนมัติและบันทึก QA](docs/screenshots/command-center-lines.png)

### 3. ระบบ CRM 360° & บอร์ดติดตามเคส
![หน้าจอระบบ CRM 360° และจัดการเคสลูกค้า](docs/screenshots/crm-workspace.png)

### 4. แดชบอร์ดสถิติ & ความคุ้มค่า Cache ROI
![หน้าจอสถิติ Call Center และ Cache ROI](docs/screenshots/analytics-workspace.png)

### 5. คลังความรู้ สมอง BC (`pgvector` Hybrid Search + สารบัญเมนู 4 หลัก)
![หน้าจอคลังความรู้สมอง BC โซนผู้ใช้งาน](docs/screenshots/brain-workspace.png)

---

## Architecture, Tech Stack & Services

```mermaid
flowchart LR
    Caller["ลูกค้าโทรเข้า (PSTN / มือถือ)"] --> SIP["SIP Trunk (UDP 5060 / G.711 PCMU)"]
    SIP --> Engine["Node.js SIP/RTP Engine (server.mjs + lib/sip-engine.mjs)"]
    Engine <-->|WebRTC PCMU/8kHz + Barge-in + POST /language| Jarvis["J.A.R.V.I.S Voice Agent (jarvis/voice_agent.py)"]
    Engine <-->|Full-Duplex WSS 16k/24k PCM + Instant Barge-in + Brain Tools| GeminiLive["Gemini Live 4 Native Audio (lib/gemini-live-bridge.mjs)"]
    GeminiLive <-->|Unified Super-Brain POST /brain/ask + Fallback Hybrid RRF| Jarvis
    GeminiLive -.->|Fail-Soft Local Hybrid RRF| Brain
    Jarvis <-->|3-Ear Local STT + Silero VAD + OmniVoice Fallback| LocalAI["Local AI (Typhoon GPU / OpenThai CPU / Faster-Whisper CPU)"]
    Jarvis <-->|In-Process Hybrid RRF| Brain["Embedded BC Brain (bcbrain/vault + pgvector:5446 + MiniLM 384-dim CPU)"]
    Jarvis <-->|LLM / Judge / Streaming TTS| CloudAI["Direct DeepSeek API + ElevenLabs (+ 2GB Disk Cache / OmniVoice Fallback)"]
    Engine <-->|Customer 360° + Language + Auto-Ticket| CRM["CRM & Quality Store (data/*.json)"]
    Engine -->|Post-Call QA + missingInfo| QA["3-Tier Token-Saving 5-Min Reviewer (lib/quality-reviewer.mjs)"]
    Engine <-->|WebSocket /ws/sip| UI["Next.js 15 Command Center UI (Dark / Light)"]
```

### Tech Stack & Service Ports

| บริการ / โมดูล | เทคโนโลยีหลัก | พอร์ต / โปรโตคอล | หน้าที่ |
| :--- | :--- | :--- | :--- |
| **Web Command Center & API** | Next.js 15, React 19, TypeScript 5.8, Tailwind CSS 4, `ws`, `lucide-react` | `HTTP/WS 3000` | หน้าจอแผงรับสายไม่จำกัดคู่สาย (Auto-Scale), CRM 360°, สถิติ & ROI, สมอง BC, Auth Cookie, 5-Min Quality Reviewer |
| **SIP / RTP & WebRTC Bridge** | Node.js `dgram` SIP/SDP + `werift` WebRTC + `lib/g711.mjs` | `UDP 5060` + RTP (`20000–30000`) | รับสายเข้าไม่จำกัดคู่สาย (ขยายอัตโนมัติจาก 5 ช่องสแตนด์บาย), แปลง G.711 μ-law 20ms Pacer, อัดเสียง Stereo WAV 8kHz |
| **J.A.R.V.I.S Voice Agent** | Python, FastRTC (`PUBLIC_CALLS=0` ไม่จำกัด), `ctranslate2`, `onnxruntime`, `faster-whisper`, `pythainlp`, `scipy`, `httpx` (`max_connections=64`) | `7860` (Owner) / `7861` (Public Line) | สมองเสียง AI, 3 หูฟังเสียง, Barge-in, 6 ภาษา, Grounding Judge, TTS & QA Cache |
| **Vector Knowledge Base** | PostgreSQL 18 + `pgvector 0.8.6` (`docker-compose.brain.yml`) + `pg` / `pg8000` | `127.0.0.1:5446` | จัดเก็บ 3,333 Chunks (`384-dim` Exact Cosine KNN + Thai GIN FTS), แยกโซน `user`/`dev` |
| **Local Embedding (In-Process)** | `paraphrase-multilingual-MiniLM-L12-v2` ใน J.A.R.V.I.S (`jarvis/brain_pgvector.py`) + `POST /brain/embed` | `127.0.0.1:7860` (สายเจ้าของเท่านั้น ไม่เปิดบนสายสาธารณะ `7861`) | สร้างเวกเตอร์ 384 มิติด้วยโมเดลเดียวกับที่สร้าง `brain_chunks`; หน้า **สมอง BC** ฝั่ง Node (`lib/brain-pgvector.mjs`) ขอเวกเตอร์คำค้นผ่าน `/brain/embed` เมื่อ `BRAIN_EMBED_URL=local://transformers` |
| **Optional LiveKit Stack** | LiveKit Server + LiveKit SIP + Asterisk PJSIP (`livekit-voice-ai/`) | ดูใน `livekit-voice-ai/README.md` | ชุดสถาปัตยกรรม Full-Duplex LiveKit SIP ทางเลือก |

### โครงสร้างโปรเจกต์

- `server.mjs` — Next.js Production/Dev Server + Google Auth API (`/api/auth/*`), `/api/analytics`, `/api/cost-guard`, `/api/teach`, `/api/recordings/*`, `/api/brain/*`, `/api/quality/*` + WebSocket (`/ws/sip`) พร้อมบังคับสิทธิ์ผู้ดูแลและปกปิดความลับสำหรับผู้ชม
- `lib/auth.mjs` — ตรวจสอบ Google ID Token, ตรวจสิทธิ์ `ADMIN_EMAIL` / `ADMIN_EMAILS`, ออก/ตรวจ `HttpOnly` HMAC-SHA256 Session Cookie และปกปิดความลับทุกจุด (`sanitizeStateForViewer`, `sanitizeFreeTextForViewer`)
- `lib/sip-engine.mjs` + `lib/g711.mjs` + `lib/call-recorder.mjs` — SIP UDP Trunk (ไม่จำกัดคู่สาย Auto-Scaling), Outbound 20ms RTP Pacer, ITU-T G.711 μ-law, อัดเสียง Dual-Channel WAV 8kHz และ Trigger Post-Call QA
- `lib/jarvis-bridge.mjs` — WebRTC Bridge (`werift`, PCMU/8000), Fast Barge-in และซิงก์ภาษา (`POST /language`)
- `lib/gemini-live-bridge.mjs` — Full-Duplex Native Audio Bridge สำหรับ **Gemini Live 4 (`models/gemini-4-live`)**, DSP Resampler `8kHz PCMU ↔ 16kHz/24kHz PCM16`, Server-Side Barge-in (`START_OF_ACTIVITY_INTERRUPTS`), `sessionResumption` และ Tool Dispatch เข้าสมอง BC โซนลูกค้า (`search_bc_brain`, `lookup_menu`, `leave_message`, `set_caller_profile`)
- `lib/crm-store.mjs` + `lib/call-memory.mjs` + `lib/call-cost.mjs` + `lib/call-shield.mjs` — ฐานข้อมูล CRM โลคอล, ประวัติการคุยรายเบอร์, ตัวคำนวณต้นทุนต่อสายเป็นเงินบาท (`BigInt micro-THB`), และเกราะป้องกันยิงสาย/คนแกล้งระดับ SIP `INVITE` (`data/call-shield.json`)
- `lib/call-analyzer.mjs` — วิเคราะห์หลังวางสายผ่าน Ollama Cloud (`deepseek-v4.1-flash`) พร้อมฟิลด์ `missingInfo` ในรอบเดียว
- `lib/quality-review-store.mjs` + `lib/quality-reviewer.mjs` — ตัวตั้งเวลาตรวจคุณภาพสายใหม่ทุก 5 นาทีแบบประหยัด Token 3 ระดับ (`reused_qa` / `trivial_skip` / `clean_qa_skip` / `auditBatchSessions`) + `Brain Miss Log`
- `lib/brain-store.mjs` + `lib/brain-pgvector.mjs` — คลังความรู้ **สมอง BC** ฝั่ง Node.js (Hot-Reload + Hybrid RRF ผ่าน `pgvector` แบบ Exact Cosine KNN โดยขอเวกเตอร์คำค้น 384 มิติจาก J.A.R.V.I.S `POST /brain/embed` + ล็อกโซน `user` สำหรับผู้ชม; `GET /api/brain/overview` ตอบ `mode: "embedded-hybrid-pgvector"` เมื่อได้ผลจากเวกเตอร์ และกลับไปใช้คลังในหน่วยความจำ `embedded-local` เมื่อ J.A.R.V.I.S หรือฐานขัดข้อง)
- `jarvis/` — ซอร์สโค้ด **J.A.R.V.I.S Voice Agent** (`voice_agent.py`, `config.py`, `openthai_asr.py`, `brain_mirror.py`, `brain_pgvector.py`, `grounding.py`, `elevenlabs_tts.py`, `gemini_tts.py`, `qa_cache.py`)
- `src/` — หน้าจอ **ระบบ BC Call Center** (`page.tsx`, `JeadInfoRequestPanel.tsx`, `LineCard.tsx`, `CallQaDrawer.tsx`, `CallbackAlertPanel.tsx`, `CrmWorkspace.tsx`, `AnalyticsWorkspace.tsx`, `BrainWorkspace.tsx`, `voice-alert.ts`, `audio-bridge.ts`)
- `docker-compose.brain.yml` + `scripts/sync-brain-pgvector.py` — คอนเทนเนอร์ PostgreSQL 18 `pgvector` และสคริปต์ซิงก์ดัชนี + Benchmark 114 คำถาม (ต้องตอบตรง 106 + ต้องงดตอบ 8)
- `scripts/` — สคริปต์รันระบบ, ตรวจรับอัตโนมัติ และดูแลความเสถียร 24 ชม. (`start-jarvis.ps1`, `restart-services.ps1`, `autostart.ps1`, `watchdog.ps1`, `wav-analyze.mjs`, `wav-transcribe.py`, `dev-on-the-fly-scan.mjs`, `test-*.mjs`, `test-*.py`)

---

## Configuration (การตั้งค่า — ใช้ค่า Placeholder เท่านั้น)

> **คำเตือนด้านความปลอดภัย**: คัดลอก `.env.example` เป็น `.env.local` และ `jarvis/.env.example` เป็น `jarvis/.env` แล้วใส่ค่าจริงในเครื่องเท่านั้น — **ห้าม commit ไฟล์ `.env*`, API Key, รหัสผ่าน, Public IP, หรือ `data/` ลง Git เด็ดขาด**

### 1. ตั้งค่าฝั่ง Server & Database (`.env.local`)

| ตัวแปร | คำอธิบาย |
| :--- | :--- |
| `SIP_HOST` / `SIP_FAILOVER_HOST` / `SIP_PORT` | Hostname/IP และพอร์ตของ SIP Server (ค่าเริ่มต้น `5060`) |
| `SIP_USER` / `SIP_PASSWORD` / `SIP_MAX_LINES` | ข้อมูลบัญชี SIP Trunk และจำนวนคู่สายสูงสุด (`0` = ไม่จำกัดคู่สาย ขยายอัตโนมัติจาก `SIP_MIN_VISIBLE_LINES=5`) |
| `PORT` / `JARVIS_URL` / `AUTO_ANSWER_AI` | พอร์ตเว็บ (`3000`), Endpoint J.A.R.V.I.S (`http://127.0.0.1:7861`), เปิด AI รับสายอัตโนมัติ (`true`) |
| `AI_VOICE_MODE` / `GEMINI_LIVE_API_KEY` / `GEMINI_LIVE_MODEL` / `GEMINI_LIVE_VOICE` | โหมดเสียงเริ่มต้น (`jarvis` หรือ `gemini_live` Full-Duplex), API Key, รุ่นโมเดล (`gemini-4-live`) และเสียงพูด (`Orus`) |
| `COST_USD_TO_THB` / `COST_ELEVENLABS_USD_1M_CHARS` / `COST_SIP_PER_MIN_THB` | อัตราแลกเปลี่ยนบาท/ดอลลาร์ (`34.00`), ค่า ElevenLabs (`0.00` = แพ็กเกจเหมาจ่าย และสลับไปใช้ **OmniVoice** อัตโนมัติ 30 นาทีเมื่อหมดโควต้า) และค่าเช่าคู่สายเฉลี่ยต่อนาที (`0.00`) |
| `GEMINI_DAILY_BUDGET_THB` / `GEMINI_MONTHLY_BUDGET_THB` / `GEMINI_PER_CALL_BUDGET_THB` / `GEMINI_FREE_CREDIT_UNTIL` | เพดานงบ Gemini Live รายวัน (`50.00`), รายเดือน (`700.00`), ต่อสาย (`10.00`) หน่วยบาท (`0` = ปิดเพดาน) และวันหมดอายุเครดิตฟรี (`2027-11-15`); เมื่อถึงงบหรือหมดอายุจะสลับกลับ J.A.R.V.I.S อัตโนมัติ |
| `GEMINI_LIVE_MAX_CALL_SEC` / `GEMINI_LIVE_IDLE_TIMEOUT_SEC` | ตัดสายอัตโนมัติเมื่อสนทนาเกิน (`600` วินาที) หรือเงียบไม่โต้ตอบ (`90` วินาที); `0` = ปิด |
| `GEMINI_LIVE_CONTEXT_TRIGGER_TOKENS` / `GEMINI_LIVE_CONTEXT_TARGET_TOKENS` | เกณฑ์บีบอัด Sliding Window (`16000` → `8000` tokens) เพื่อกันโทเค็นเสียงย้อนหลังทบซ้ำ |
| `GEMINI_LIVE_THINKING_LEVEL` / `GEMINI_LIVE_BRAIN_CHAR_BUDGET` | ระดับ Thinking (`MINIMAL` / `LOW` / `MEDIUM` / `HIGH` / `OFF`) และงบตัวอักษรจากคลังสมอง BC ต่อการค้น (`1400`) |
| `POST_CALL_QA_MODE` | โหมดวิเคราะห์ QA หลังวางสาย: `antigravity` (วิเคราะห์ฟรีผ่าน Antigravity Cron ผ่าน `/api/internal/qa-pending` + `/api/internal/qa-submit`) หรือ `ollama` |
| `SHIELD_WHITELIST` | รายการเบอร์โทรที่ยกเว้นจากเกราะกันยิงสายอัตโนมัติ (คั่นหลายเบอร์ด้วย `,`) |
| `OLLAMA_BASE_URL` / `OLLAMA_MODEL` / `OLLAMA_API_KEY` | Endpoint Ollama Cloud (`https://ollama.com`), โมเดล (`deepseek-v4.1-flash`) และ API Key |
| `GOOGLE_CLIENT_ID` / `ADMIN_EMAIL` / `ADMIN_EMAILS` | Google OAuth Web Client ID และรายการอีเมลผู้ดูแลระบบ (คั่นหลายบัญชีด้วย `,`) |
| `AUTH_COOKIE_SECRET` | คีย์สุ่ม 64 ตัวอักษรสำหรับลงนาม `HttpOnly` Session Cookie |
| `BRAIN_PG_HOST` / `BRAIN_PG_PORT` / `BRAIN_PG_DB` / `BRAIN_PG_USER` / `BRAIN_PG_PASSWORD` | การเชื่อมต่อ PostgreSQL 18 `pgvector` (`127.0.0.1` / `5446` / `bccallcenter_brain`) |
| `BRAIN_PG_ENABLED` / `BRAIN_EMBED_URL` / `BRAIN_EMBED_MODEL` / `BRAIN_EMBED_DIM` | เปิด Hybrid Vector Search (`true`) + Embedding ในเครื่อง (`local://transformers`, `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`, `384` มิติ) |
| `QUALITY_REVIEW_INTERVAL_MS` | รอบตรวจคุณภาพสายอัตโนมัติ (ค่าเริ่มต้น `300000` = 5 นาที) |
| `PUBLIC_SITE_SSH` | (ทางเลือก) ปลายทาง SSH tunnel (`user@host`) สำหรับเผยแพร่เว็บผ่าน reverse proxy |

### 2. ตั้งค่าฝั่ง J.A.R.V.I.S (`jarvis/.env`)

```env
DEEPSEEK_API_KEY=your_ollama_cloud_or_deepseek_api_key_here
TTS_PROVIDER=auto
ELEVENLABS_API_KEY=your_elevenlabs_api_key_here
ELEVENLABS_VOICE_ID=your_elevenlabs_voice_id_here
ELEVENLABS_MODEL_ID=eleven_v4_turbo
ELEVENLABS_ECONOMY_MODE=true
TTS_CACHE_MAX_MB=2000
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_TTS_MODEL=gemini-3.8-flash-tts
GEMINI_TTS_VOICE=Orus
PORT=7860
PUBLIC_PORT=7861
PUBLIC_SSH=
DEEPSEEK_THINK_ENABLED=true
DEEPSEEK_THINK_EFFORT=low
LLM_PHONE_THINK_MAX_TOKENS=1024
```

---

## Dependencies & Usage (วิธีติดตั้งและใช้งาน)

### เตรียม Local Models บนเครื่อง
1. โมเดล Embedding (`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`) รันใน J.A.R.V.I.S บน CPU ไม่ต้องใช้ Ollama: ครั้งแรกโหลดจาก Hugging Face cache ในเครื่อง ถ้ายังไม่มีจะดาวน์โหลดให้อัตโนมัติ
2. เตรียมโฟลเดอร์โมเดล STT โลคอลใน `jarvis/models/` (ไม่ถูก commit ลง Git):
   - `jarvis/models/typhoon-whisper-turbo-ct2/` (`typhoon-ai/typhoon-whisper-turbo` รูปแบบ CTranslate2)
   - `jarvis/models/openthai2_asr_fp32/` (`iapp/OpenThai2.0-ASR-Streaming-ONNX` ประกอบด้วย `encoder.onnx`, `decoder_joint.onnx`, `tokens.txt`)
   - โมเดล `mobiuslabsgmbh/faster-whisper-large-v3-turbo` และ `hotdogs/omnivoice-thai` จะโหลดจาก Hugging Face cache โดยอัตโนมัติเมื่อเปิดใช้งาน

### รันระบบและชุดทดสอบ

```bash
# 1. สตาร์ท PostgreSQL 18 pgvector สำหรับสมอง BC และสร้างดัชนี + ทดสอบ Benchmark
docker compose --env-file .env.local -f docker-compose.brain.yml up -d
python scripts/sync-brain-pgvector.py --benchmark

# 2. ติดตั้ง, ตรวจ Type และ Build ฝั่งเว็บ
npm install
npm run typecheck
npm run build

# 3. รันชุดทดสอบความปลอดภัย, เกราะกันยิงสาย, ค่าใช้จ่ายบาท, Gemini Live 4 Full-Duplex, ตรวจสายประหยัด Token และคุณภาพเสียง
node scripts/test-call-shield.mjs
node scripts/test-call-cost.mjs
node scripts/test-gemini-live.mjs
node scripts/test-security-and-audio.mjs
node scripts/test-quality-review.mjs
python scripts/test-language-rules.py
python scripts/test-barge-in.py

# 4. เปิดระบบ J.A.R.V.I.S (เทอร์มินัลที่ 1) และ BC Call Center Server (เทอร์มินัลที่ 2)
npm run jarvis
npm run start

# 5. (ทางเลือกสำหรับ Production) รีสตาร์ทเบื้องหลังเฉพาะตอนไม่มีสายค้าง แล้วตรวจ HTTP 200
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-services.ps1 -Target all

# 6. วิเคราะห์คุณภาพสายจากไฟล์เสียง Stereo WAV ย้อนหลัง
node scripts/wav-analyze.mjs <sessionId> --transcribe

# 6.1 วัดการตัดจบเทิร์นภาษาไทยจากสายจริง (EOT Bench: ติดป้ายเทิร์นที่ถูกตัดก่อนลูกค้าพูดจบจากไฟล์เสียง 2 ช่อง + log
#     แล้วเล่นสายซ้ำเทียบกติการอเงียบแบบต่างๆ ออฟไลน์; รันตอนไม่มีสาย ผลอยู่ใน data/eot/summary.json
#     --grid เล่นซ้ำตารางค่ารอของกติกา thai3 ทุกชุด และสรุปแยกครึ่งสายเก่า/ใหม่เพื่อเช็กว่าค่าที่เลือกไม่ได้เข้าข้างสายชุดเดียว
#     --decision text,audio,both ให้ Gemini Decision 2 ช่วยตัดสินประโยคทั่วไปว่าจบหรือยัง จากข้อความ partial (ปิดเลข 7 หลัก
#     ขึ้นไป) / เสียงลูกค้า 4 วิท้ายประโยค / ทั้งสองอย่าง ด้วย GEMINI_LIVE_API_KEY; แคชใน data/eot/decision_cache.json
#     รันซ้ำไม่เสียเงิน และหยุดเองเมื่อค่าใช้จ่ายรอบนั้นถึง --budget-usd (ค่าเริ่มต้น 0.20))
python scripts/eot-bench.py --grid
python scripts/eot-bench.py --decision text,audio,both --budget-usd 0.20
python scripts/test-eot-bench.py
python scripts/test-turn-onset.py

# 6.2 วัดเวลาถอดเสียงแต่ละหู (หู 1 GPU / หู 2-3 แบบรอบเดียว B=2 เทียบแบบคนละ session พร้อมกัน) จากเทิร์นลูกค้าจริง
#     ที่ eot-bench.py ตัดไว้ และเช็กว่าสองแบบได้คำเหมือนกัน; รันตอนไม่มีสาย (ต้องรัน eot-bench.py ก่อน)
python scripts/stt-latency-bench.py --turns 60

# 6.3 วัดเวลา LLM ถึงคำแรก/ประโยคแรกบนเทิร์นโทรศัพท์ (prompt สายลูกค้าจริง + คำถามลูกค้าจาก log + ผลค้นสมองจริง)
#     ทั้งบน connection เดิมและ connection ใหม่ นับค่าใช้จ่ายจาก usage ที่ DeepSeek ส่งกลับ และหยุดเองเมื่อถึง --budget-usd
python scripts/llm-latency-bench.py --questions 12 --budget-usd 0.10

# 6.4 วัดเวลาเสียงแรกของประโยคจาก ElevenLabs แบบรอทั้งประโยคเทียบแบบเล่นเป็นชิ้น (level_pieces) ด้วยประโยคแรกจริงจาก log
#     ตรวจว่าเสียงไม่ขาดช่วง รอยต่อตรงกับการปรับทั้งประโยค และความดังใกล้เดิม ไม่อ่าน/เขียน TTS cache ส่งไม่เกิน --max-chars ตัวอักษร
python scripts/tts-latency-bench.py --phrases 10 --max-chars 600

# 7. ติดตั้ง Autostart และ Watchdog 24 ชม. บน Windows (ไม่ต้องใช้สิทธิ์ผู้ดูแล)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/autostart.ps1 -Install
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/watchdog.ps1 -Install
```

---

## Security & Privacy Architecture (มาตรการปกป้องความลับ)

1. **Server-Side Viewer Masking 100% (`lib/auth.mjs`)**: ผู้ชมทั่วไปที่ยังไม่ล็อกอินแอดมินจะได้รับเฉพาะข้อมูลที่ผ่านการคัดกรองฝั่งเซิร์ฟเวอร์แล้ว — ปกปิดเบอร์โทร (`•••-•••-••#01`), ชื่อ/บริษัทลูกค้า, โน้ต CRM, อีเมล, Public IP, ชื่อ Host SIP Trunk และบล็อกการเข้าถึง `/api/recordings/*`, WebRTC/RTP Audio รวมถึงทุก Write API (`403 Forbidden`)
2. **2-Layer Knowledge Zone Isolation**: บังคับ `audience = 'user'` ทั้งระดับ SQL ใน `pgvector` และระดับ In-Memory สำหรับสายลูกค้าและโหมดผู้ชม ป้องกันไม่ให้โน้ตเทคนิค (`dev`) หลุดออกภายนอก
3. **Loopback-Only Internal Controls**: ปิด Endpoint ภายใน (`/api/internal/idle`, `/api/internal/sip-reregister`) ให้เรียกได้เฉพาะ `127.0.0.1` แบบไม่ผ่าน Proxy เท่านั้น
4. **Zero Secrets in Git**: กัน `.env*`, `jarvis/.env`, `jarvis/models/`, `jarvis/sessions/`, `jarvis/cache/`, `data/`, และ `livekit-voice-ai/.env` ออกจาก Git ผ่าน `.gitignore` พร้อมสแกนทุกไฟล์และทุกภาพหน้าจอก่อน Push เสมอ

## Limitations
- EOT Bench (`scripts/eot-bench.py`) เล่นซ้ำจากเสียงลูกค้าที่บันทึกไว้ จึงไม่รู้ว่าลูกค้าจะพูดต่างไปอย่างไรถ้า AI ตอบเร็วหรือช้ากว่าเดิม และป้าย "ถูกตัดก่อนพูดจบ" ของสายจริงอิงค่ารอเงียบที่ใช้ตอนวันที่โทร (`SIP_INCOMPLETE_PAUSE_S=1.35` เริ่มใช้ 2026-12-18, `SIP_EOT_MODE=thai3` เริ่มใช้ 2026-12-19 — เทียบผลก่อน/หลังต้องแยกสายตามวันที่)
- เบราว์เซอร์ต้องกดปุ่ม **เปิดเสียง/ไมค์** 1 ครั้ง (หรือกด **รับสายแทน AI**) เพื่อขอสิทธิ์ไมโครโฟนและปลดล็อก Autoplay Policy
- งานตั้งเวลา `BC Call Center Autostart` ทำงานแบบ At log on หลังเข้าสู่ระบบ Windows หากเครื่องรีบูตแล้วค้างหน้าจอล็อกอิน บริการจะเริ่มทำงานเมื่อเข้าสู่ระบบแล้ว

---

## Credits & Open-Source Attribution
ระบบนี้พัฒนาต่อยอดและผสานการทำงานร่วมกับโครงการโอเพ่นซอร์สชั้นนำดังนี้:
- **Repository**: [jaturapornchai/sipcallcenter](https://github.com/jaturapornchai/sipcallcenter) · [jaturapornchai/bccallcenter](https://github.com/jaturapornchai/bccallcenter)
- **Web Framework**: [Next.js](https://github.com/vercel/next.js) & [React](https://react.dev)
- **Node.js WebRTC Bridge**: [werift-webrtc](https://github.com/shinyoshiaki/werift-webrtc)
- **Real-time Voice Transport**: [FastRTC](https://github.com/gradio-app/fastrtc) & [LiveKit Agents](https://github.com/livekit/agents)
- **Local Speech-to-Text (STT)**: [Typhoon Whisper Turbo](https://huggingface.co/typhoon-ai/typhoon-whisper-turbo), [OpenThai 2.0 ASR Streaming ONNX](https://huggingface.co/iapp/OpenThai2.0-ASR-Streaming-ONNX), [Faster-Whisper](https://github.com/SYSTRAN/faster-whisper) & [Silero VAD](https://github.com/snakers4/silero-vad)
- **Text-to-Speech (TTS)**: [ElevenLabs](https://elevenlabs.io) & [k2-fsa/OmniVoice](https://github.com/k2-fsa/OmniVoice) (`hotdogs/omnivoice-thai`)
- **LLM & Embeddings**: [Google Gemini Live API](https://ai.google.dev/gemini-api/docs/live) (`gemini-4-live`), [Ollama](https://github.com/ollama/ollama) (DeepSeek, ทางเลือก), [sentence-transformers MiniLM](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2) (Embedding 384 มิติ)
- **Thai NLP & Vector Search**: [PyThaiNLP](https://github.com/PyThaiNLP/pythainlp) & [pgvector](https://github.com/pgvector/pgvector) (PostgreSQL 18 Exact Cosine KNN + GIN)
