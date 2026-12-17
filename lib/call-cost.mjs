// Exact per-call cost calculator in Thai Baht (THB) using BigInt micro-THB (1 THB = 1,000,000 micro-THB).
// Zero binary floating-point arithmetic in money accumulation or reconciliation.
// Official pricing defaults (verified 2026-12):
// - FX USD -> THB: 34.00 THB/USD (configurable via COST_USD_TO_THB)
// - Gemini Live 4 Native Audio: Audio In $3.00/1M tok, Audio Out (incl. thinking) $12.00/1M tok,
//   Text In $0.75/1M tok, Text Out $4.50/1M tok
// - ElevenLabs TTS: 0.00 THB/char by default (flat monthly subscription; override via COST_ELEVENLABS_USD_1M_CHARS)
// - DeepSeek Flash (LLM / QA): Input $0.15/1M tok, Output $0.60/1M tok
// - Local AI (Typhoon Whisper GPU, OpenThai CPU, Faster-Whisper, bge-m3, pgvector, OmniVoice, Cache Hits): 0.00 THB

export const MICRO_PER_THB = 1_000_000n;
const ONE_MILLION = 1_000_000n;
const ONE_THOUSAND = 1_000n;

/**
 * Parse a decimal string (e.g. "34.00", "0.04", "12.5") into scaled BigInt with `decimals` fractional digits.
 * Never passes money through IEEE-754 float.
 */
export function parseDecimalToScaledInt(raw, decimals = 6, fallback = 0n) {
  const s = String(raw ?? "").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return fallback;
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [intPart, fracRaw = ""] = body.split(".");
  const fracPadded = (fracRaw + "0".repeat(decimals)).slice(0, decimals);
  const scale = 10n ** BigInt(decimals);
  const val = BigInt(intPart || "0") * scale + BigInt(fracPadded || "0");
  return neg ? -val : val;
}

/**
 * Half-up integer division for non-negative BigInts: round(num / den).
 */
export function divRoundHalfUp(num, den) {
  if (den <= 0n) return 0n;
  if (num <= 0n) return 0n;
  return (num + den / 2n) / den;
}

/**
 * Format micro-THB (10^-6 THB) into fixed-decimal THB string with half-up rounding.
 */
export function formatMicroThb(microThb, decimals = 2) {
  const val = BigInt(microThb || 0n);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const shift = 6 - decimals;
  let scaled;
  if (shift > 0) {
    scaled = divRoundHalfUp(abs, 10n ** BigInt(shift));
  } else if (shift < 0) {
    scaled = abs * 10n ** BigInt(-shift);
  } else {
    scaled = abs;
  }
  const unit = 10n ** BigInt(decimals);
  const whole = scaled / unit;
  const frac = scaled % unit;
  const fracStr = decimals > 0 ? `.${String(frac).padStart(decimals, "0")}` : "";
  return `${neg ? "-" : ""}${whole}${fracStr}`;
}

export function getCostRates(env = process.env) {
  const fxStr = String(env?.COST_USD_TO_THB || "34.00").trim();
  const fxScaled4 = parseDecimalToScaledInt(fxStr, 4, 340_000n); // 34.0000 -> 340000

  // USD per 1M units scaled to 10^-4 USD (e.g. $3.00 -> 30000, $0.15 -> 1500)
  const usdPerMillion = {
    geminiAudioIn: parseDecimalToScaledInt(env?.COST_GEMINI_AUDIO_IN_USD_1M || "3.00", 4, 30_000n),
    geminiAudioOut: parseDecimalToScaledInt(env?.COST_GEMINI_AUDIO_OUT_USD_1M || "12.00", 4, 120_000n),
    geminiTextIn: parseDecimalToScaledInt(env?.COST_GEMINI_TEXT_IN_USD_1M || "0.75", 4, 7_500n),
    geminiTextOut: parseDecimalToScaledInt(env?.COST_GEMINI_TEXT_OUT_USD_1M || "4.50", 4, 45_000n),
    deepseekIn: parseDecimalToScaledInt(env?.COST_DEEPSEEK_IN_USD_1M || "0.15", 4, 1_500n),
    deepseekOut: parseDecimalToScaledInt(env?.COST_DEEPSEEK_OUT_USD_1M || "0.60", 4, 6_000n),
    // ElevenLabs TTS: default $0.00 (flat subscription); override with COST_ELEVENLABS_USD_1M_CHARS (e.g. "40.00")
    elevenLabsPer1MChars: parseDecimalToScaledInt(env?.COST_ELEVENLABS_USD_1M_CHARS || "0.00", 4, 0n),
  };

  // Optional SIP Trunk inbound rate in THB/min (default 0.00 for inbound-only)
  const sipMicroThbPerMin = parseDecimalToScaledInt(env?.COST_SIP_PER_MIN_THB || "0.00", 6, 0n);

  return {
    fxUsdToThb: formatMicroThb(fxScaled4 * 100n, 2),
    fxScaled4,
    usdPerMillion,
    sipMicroThbPerMin,
  };
}

/**
 * Convert `count` units (tokens or chars) priced at `usdPer1MScaled4` (USD * 10^4 per 1,000,000 units)
 * into exact micro-THB (10^-6 THB) using pure BigInt arithmetic.
 *
 * Math:
 *   microThb = (count * (usdPer1MScaled4 / 10^4) / 10^6) * (fxScaled4 / 10^4) * 10^6
 *            = (count * usdPer1MScaled4 * fxScaled4) / 10^8
 */
export function unitsToMicroThb(count, usdPer1MScaled4, fxScaled4) {
  const n = BigInt(Math.max(0, Math.trunc(Number(count) || 0)));
  if (n === 0n || usdPer1MScaled4 <= 0n || fxScaled4 <= 0n) return 0n;
  return divRoundHalfUp(n * usdPer1MScaled4 * fxScaled4, 100_000_000n);
}

/**
 * Estimate Thai/mixed token count conservatively from text length when provider usage is absent.
 * Thai averages ~1.8 chars/token on modern BPE tokenizers.
 */
function estimateTextTokens(text) {
  const chars = String(text || "").trim().length;
  if (chars === 0) return 0;
  return Math.max(1, Math.ceil((chars * 10) / 18));
}

function toSafeInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Calculate exact per-call cost breakdown in THB for any call session (Gemini Live 4 or J.A.R.V.I.S).
 */
export function calculateCallCost({
  engine = "jarvis",
  durationSec = 0,
  messages = [],
  usage = null,
  qaUsage = null,
  analysisStatus = "idle",
  hasAnalysis = false,
  env = process.env,
} = {}) {
  const rates = getCostRates(env);
  const dur = toSafeInt(durationSec);
  const msgs = Array.isArray(messages) ? messages : [];
  const items = [];
  const cleanEngine = engine === "gemini_live" ? "gemini_live" : "jarvis";

  let accuracy = "estimated";
  const recordedUsage = {
    engine: cleanEngine,
    durationSec: dur,
    audioInputTokens: 0,
    audioOutputTokens: 0,
    textInputTokens: 0,
    textOutputTokens: 0,
    thoughtsTokens: 0,
    ttsChars: 0,
    llmInputTokens: 0,
    llmOutputTokens: 0,
    qaInputTokens: 0,
    qaOutputTokens: 0,
    uplinkAudioSec: toSafeInt(usage?.uplinkAudioSec),
    downlinkAudioSec: toSafeInt(usage?.downlinkAudioSec),
    toolCallsCount: toSafeInt(usage?.toolCallsCount),
  };

  if (cleanEngine === "gemini_live") {
    const measured = Boolean(usage?.measured);
    if (measured) {
      accuracy = "exact";
      recordedUsage.audioInputTokens = toSafeInt(usage.audioInputTokens);
      recordedUsage.audioOutputTokens = toSafeInt(usage.audioOutputTokens);
      recordedUsage.textInputTokens = toSafeInt(usage.textInputTokens);
      recordedUsage.textOutputTokens = toSafeInt(usage.textOutputTokens);
      recordedUsage.thoughtsTokens = toSafeInt(usage.thoughtsTokens);
    } else {
      // Fallback estimation if WebSocket closed before usageMetadata arrived:
      // Google Gemini Live audio token rate ~32 tok/sec input, ~25 tok/sec output
      const upSec = recordedUsage.uplinkAudioSec || dur;
      const downSec = recordedUsage.downlinkAudioSec || Math.ceil(dur * 0.45);
      recordedUsage.audioInputTokens = upSec * 32;
      recordedUsage.audioOutputTokens = downSec * 25;
      recordedUsage.textInputTokens = 450 + recordedUsage.toolCallsCount * 350;
      recordedUsage.textOutputTokens = msgs
        .filter((m) => m.role === "ai")
        .reduce((acc, m) => acc + estimateTextTokens(m.text), 0);
    }

    const audioInMicro = unitsToMicroThb(
      recordedUsage.audioInputTokens,
      rates.usdPerMillion.geminiAudioIn,
      rates.fxScaled4
    );
    const audioOutTotalTok = recordedUsage.audioOutputTokens + recordedUsage.thoughtsTokens;
    const audioOutMicro = unitsToMicroThb(
      audioOutTotalTok,
      rates.usdPerMillion.geminiAudioOut,
      rates.fxScaled4
    );
    const textInMicro = unitsToMicroThb(
      recordedUsage.textInputTokens,
      rates.usdPerMillion.geminiTextIn,
      rates.fxScaled4
    );
    const textOutMicro = unitsToMicroThb(
      recordedUsage.textOutputTokens,
      rates.usdPerMillion.geminiTextOut,
      rates.fxScaled4
    );
    const textCombinedMicro = textInMicro + textOutMicro;

    items.push({
      key: "gemini_audio_in",
      label: "เสียงลูกค้าเข้า (Gemini Live 4)",
      detail: `${recordedUsage.audioInputTokens.toLocaleString("en-US")} tok${recordedUsage.uplinkAudioSec ? ` • ${recordedUsage.uplinkAudioSec} วิ` : ""}`,
      microThb: audioInMicro.toString(),
      thb: formatMicroThb(audioInMicro, 2),
    });
    items.push({
      key: "gemini_audio_out",
      label: "เสียง AI ตอบสด (Gemini Live 4)",
      detail: `${audioOutTotalTok.toLocaleString("en-US")} tok${recordedUsage.thoughtsTokens ? ` (คิด ${recordedUsage.thoughtsTokens.toLocaleString("en-US")})` : ""}${recordedUsage.downlinkAudioSec ? ` • ${recordedUsage.downlinkAudioSec} วิ` : ""}`,
      microThb: audioOutMicro.toString(),
      thb: formatMicroThb(audioOutMicro, 2),
    });
    if (textCombinedMicro > 0n || recordedUsage.textInputTokens > 0) {
      items.push({
        key: "gemini_text_tools",
        label: "บริบทข้อความ & ค้นสมอง BC",
        detail: `${recordedUsage.textInputTokens.toLocaleString("en-US")} in / ${recordedUsage.textOutputTokens.toLocaleString("en-US")} out tok`,
        microThb: textCombinedMicro.toString(),
        thb: formatMicroThb(textCombinedMicro, 2),
      });
    }
  } else {
    // J.A.R.V.I.S Hybrid Pipeline:
    // Local STT (Typhoon GPU + OpenThai CPU + Silero VAD) + Embedded BC Brain = 0 THB
    // Cloud LLM (DeepSeek Flash) + Cloud TTS (ElevenLabs Turbo, minus local/cache hits)
    const aiMsgs = msgs.filter((m) => m.role === "ai");
    const userMsgs = msgs.filter((m) => m.role === "caller");
    const spokenChars =
      toSafeInt(usage?.aiCharsSpoken) ||
      aiMsgs.reduce((acc, m) => acc + String(m.text || "").trim().length, 0);
    const llmTurns = Math.max(userMsgs.length, toSafeInt(usage?.userTurns));

    // Standard greeting is served from disk TTS cache (0 credits) after first run;
    // count remaining spoken chars conservatively (or exact if provided).
    const cachedGreetingChars =
      aiMsgs.length > 0 && /สวัสดีครับ|เจาร์วิส|จาร์วิส/.test(String(aiMsgs[0]?.text || ""))
        ? String(aiMsgs[0]?.text || "").trim().length
        : 0;
    const billableTtsChars =
      usage?.billableTtsChars !== undefined
        ? toSafeInt(usage.billableTtsChars)
        : Math.max(0, spokenChars - cachedGreetingChars);
    recordedUsage.ttsChars = billableTtsChars;

    // LLM tokens: ~1,100 prompt tokens/turn (system + brain snippets + history) + output tokens
    const estOutTok = aiMsgs.reduce((acc, m) => acc + estimateTextTokens(m.text), 0);
    const estInTok = llmTurns > 0 ? llmTurns * 1100 + userMsgs.reduce((acc, m) => acc + estimateTextTokens(m.text), 0) : 0;
    recordedUsage.llmInputTokens = toSafeInt(usage?.llmInputTokens) || estInTok;
    recordedUsage.llmOutputTokens = toSafeInt(usage?.llmOutputTokens) || estOutTok;

    const llmMicro =
      unitsToMicroThb(recordedUsage.llmInputTokens, rates.usdPerMillion.deepseekIn, rates.fxScaled4) +
      unitsToMicroThb(recordedUsage.llmOutputTokens, rates.usdPerMillion.deepseekOut, rates.fxScaled4);
    const isOmniVoice = String(usage?.ttsProvider || "").trim().toLowerCase() === "omnivoice";
    const ttsMicro = isOmniVoice
      ? 0n
      : unitsToMicroThb(
          recordedUsage.ttsChars,
          rates.usdPerMillion.elevenLabsPer1MChars,
          rates.fxScaled4
        );
    recordedUsage.ttsProvider = isOmniVoice ? "omnivoice" : "elevenlabs";

    const isFlatElevenLabs = rates.usdPerMillion.elevenLabsPer1MChars === 0n;
    items.push({
      key: "jarvis_tts",
      label: isOmniVoice
        ? "สังเคราะห์เสียงพูด (Local Model • OmniVoice Thai)"
        : isFlatElevenLabs
          ? "สังเคราะห์เสียงพูด (ElevenLabs TTS • เหมาจ่าย)"
          : "สังเคราะห์เสียงพูด (ElevenLabs TTS)",
      detail: isOmniVoice
        ? `ประมวลผลบน GPU ในเครื่อง (${spokenChars.toLocaleString("en-US")} ตัวอักษร • 0.00 THB)`
        : isFlatElevenLabs
          ? `รวมในแพ็กเกจเหมาจ่ายรายเดือน (${spokenChars.toLocaleString("en-US")} ตัวอักษร)`
          : `${recordedUsage.ttsChars.toLocaleString("en-US")} ตัวอักษร${cachedGreetingChars > 0 ? ` (แคชทักทายฟรี ${cachedGreetingChars} ตัว)` : ""}`,
      microThb: ttsMicro.toString(),
      thb: formatMicroThb(ttsMicro, 2),
    });
    items.push({
      key: "jarvis_llm",
      label: "สมองสนทนา LLM (DeepSeek Flash)",
      detail: `${recordedUsage.llmInputTokens.toLocaleString("en-US")} in / ${recordedUsage.llmOutputTokens.toLocaleString("en-US")} out tok`,
      microThb: llmMicro.toString(),
      thb: formatMicroThb(llmMicro, 2),
    });
  }

  // Post-Call QA Analyzer cost (Antigravity subscription = 0.00 THB; DeepSeek Flash billed per token)
  const isAntigravityQa =
    String(qaUsage?.provider || "").toLowerCase() === "antigravity" ||
    String(qaUsage?.model || "").toLowerCase().includes("antigravity");
  if (isAntigravityQa) {
    items.push({
      key: "qa_analysis",
      label: "วิเคราะห์คุณภาพสาย QA หลังวางสาย (Antigravity)",
      detail: "รวมในแพ็กเกจ Antigravity รายเดือน",
      microThb: "0",
      thb: "0.00",
    });
  } else {
    const qaHasRealTokens = toSafeInt(qaUsage?.inputTokens) > 0 || toSafeInt(qaUsage?.outputTokens) > 0;
    if (qaHasRealTokens) {
      recordedUsage.qaInputTokens = toSafeInt(qaUsage.inputTokens);
      recordedUsage.qaOutputTokens = toSafeInt(qaUsage.outputTokens);
    } else if (hasAnalysis || analysisStatus === "done") {
      const transcriptTok = msgs.reduce((acc, m) => acc + estimateTextTokens(m.text), 0);
      recordedUsage.qaInputTokens = 650 + transcriptTok;
      recordedUsage.qaOutputTokens = 320;
    }

    if (recordedUsage.qaInputTokens > 0 || recordedUsage.qaOutputTokens > 0) {
      const qaMicro =
        unitsToMicroThb(recordedUsage.qaInputTokens, rates.usdPerMillion.deepseekIn, rates.fxScaled4) +
        unitsToMicroThb(recordedUsage.qaOutputTokens, rates.usdPerMillion.deepseekOut, rates.fxScaled4);
      items.push({
        key: "qa_analysis",
        label: "วิเคราะห์คุณภาพสาย QA หลังวางสาย",
        detail: `${recordedUsage.qaInputTokens.toLocaleString("en-US")} in / ${recordedUsage.qaOutputTokens.toLocaleString("en-US")} out tok`,
        microThb: qaMicro.toString(),
        thb: formatMicroThb(qaMicro, 2),
      });
    }
  }

  // Optional SIP trunk per-minute cost (default 0 THB for inbound)
  if (rates.sipMicroThbPerMin > 0n && dur > 0) {
    const billedMins = BigInt(Math.max(1, Math.ceil(dur / 60)));
    const sipMicro = billedMins * rates.sipMicroThbPerMin;
    items.push({
      key: "sip_trunk",
      label: "ค่าคู่สายโทรศัพท์ (SIP Trunk)",
      detail: `${billedMins} นาที`,
      microThb: sipMicro.toString(),
      thb: formatMicroThb(sipMicro, 2),
    });
  }

  // Explicit Local AI = 0.00 THB transparency line
  items.push({
    key: "local_ai",
    label: "ระบบโลคอลในเครื่อง (STT / สมอง BC / pgvector / SIP รับเข้า)",
    detail: "รันบนเครื่องตัวเอง ฟรี",
    microThb: "0",
    thb: "0.00",
  });

  // Exact BigInt reconciliation: sum(items) === totalMicroThb
  let totalMicroThb = 0n;
  for (const item of items) {
    totalMicroThb += BigInt(item.microThb);
  }

  return {
    currency: "THB",
    scale: 6,
    pricingVersion: 2,
    fxUsdToThb: rates.fxUsdToThb,
    engine: cleanEngine,
    accuracy,
    totalMicroThb: totalMicroThb.toString(),
    totalThb: formatMicroThb(totalMicroThb, 2),
    totalThbExact: formatMicroThb(totalMicroThb, 4),
    items,
    usage: recordedUsage,
    calculatedAt: new Date().toISOString(),
  };
}

/**
 * Sum multiple CallCost records using pure BigInt micro-THB arithmetic (zero float drift).
 */
export const VALID_THINKING_LEVELS = new Set(["MINIMAL", "LOW", "MEDIUM", "HIGH", "OFF"]);

const BANGKOK_OFFSET_MS = 7 * 3600 * 1000;

/**
 * Return Bangkok (UTC+7) calendar date key "YYYY-MM-DD" deterministically.
 */
export function getBangkokDateKey(input = new Date()) {
  const ms = input instanceof Date ? input.getTime() : Date.parse(String(input || ""));
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return new Date(safeMs + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Return Bangkok (UTC+7) calendar month key "YYYY-MM" deterministically.
 */
export function getBangkokMonthKey(input = new Date()) {
  return getBangkokDateKey(input).slice(0, 7);
}

function clampIntOption(raw, fallback, min, max, { allowZero = false } = {}) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (allowZero && i <= 0) return 0;
  return Math.max(min, Math.min(max, i));
}

function parseBudgetMicro(raw, fallbackMicro) {
  if (raw === undefined || raw === null || raw === "") return fallbackMicro;
  const val = parseDecimalToScaledInt(String(raw).trim(), 6, fallbackMicro);
  return val < 0n ? 0n : val;
}

/**
 * Resolve Gemini Live cost-control guardrails from env + runtime overrides.
 * All money values are kept in exact BigInt micro-THB (1 THB = 1,000,000 micro-THB).
 */
export function getCostGuardConfig(env = process.env, overrides = {}) {
  const ov = overrides && typeof overrides === "object" ? overrides : {};
  const dailyBudgetMicroThb = parseBudgetMicro(
    ov.dailyBudgetThb ?? env?.GEMINI_DAILY_BUDGET_THB,
    50_000_000n
  );
  const monthlyBudgetMicroThb = parseBudgetMicro(
    ov.monthlyBudgetThb ?? env?.GEMINI_MONTHLY_BUDGET_THB,
    700_000_000n
  );
  const perCallBudgetMicroThb = parseBudgetMicro(
    ov.perCallBudgetThb ?? env?.GEMINI_PER_CALL_BUDGET_THB,
    10_000_000n
  );

  const rawExpire =
    ov.creditExpiresOn !== undefined
      ? ov.creditExpiresOn
      : env?.GEMINI_FREE_CREDIT_UNTIL !== undefined
        ? env.GEMINI_FREE_CREDIT_UNTIL
        : "2027-11-15";
  const expStr = String(rawExpire === null ? "" : rawExpire).trim();
  const creditExpiresOn =
    expStr === "" || expStr === "0" || expStr.toUpperCase() === "NONE"
      ? null
      : /^\d{4}-\d{2}-\d{2}$/.test(expStr)
        ? expStr
        : "2027-11-15";

  const maxCallDurationSec = clampIntOption(
    ov.maxCallDurationSec ?? env?.GEMINI_LIVE_MAX_CALL_SEC,
    600,
    30,
    7200,
    { allowZero: true }
  );
  const idleTimeoutSec = clampIntOption(
    ov.idleTimeoutSec ?? env?.GEMINI_LIVE_IDLE_TIMEOUT_SEC,
    90,
    15,
    1800,
    { allowZero: true }
  );
  const contextTriggerTokens = clampIntOption(
    ov.contextTriggerTokens ?? env?.GEMINI_LIVE_CONTEXT_TRIGGER_TOKENS,
    16000,
    2000,
    128000
  );
  const maxTarget = Math.max(1000, contextTriggerTokens - 500);
  const rawTarget = clampIntOption(
    ov.contextTargetTokens ?? env?.GEMINI_LIVE_CONTEXT_TARGET_TOKENS,
    8000,
    1000,
    maxTarget
  );
  const contextTargetTokens = Math.min(rawTarget, maxTarget);

  const rawThinking = String(
    ov.thinkingLevel ?? env?.GEMINI_LIVE_THINKING_LEVEL ?? "MINIMAL"
  )
    .trim()
    .toUpperCase();
  const thinkingLevel = VALID_THINKING_LEVELS.has(rawThinking) ? rawThinking : "MINIMAL";

  const brainCharBudget = clampIntOption(
    ov.brainCharBudget ?? env?.GEMINI_LIVE_BRAIN_CHAR_BUDGET,
    1400,
    400,
    4000
  );

  return {
    dailyBudgetMicroThb,
    dailyBudgetThb: formatMicroThb(dailyBudgetMicroThb, 2),
    monthlyBudgetMicroThb,
    monthlyBudgetThb: formatMicroThb(monthlyBudgetMicroThb, 2),
    perCallBudgetMicroThb,
    perCallBudgetThb: formatMicroThb(perCallBudgetMicroThb, 2),
    maxCallDurationSec,
    idleTimeoutSec,
    contextTriggerTokens,
    contextTargetTokens,
    thinkingLevel,
    brainCharBudget,
    creditExpiresOn,
    fallbackMode: "jarvis",
  };
}

/**
 * Evaluate cumulative Gemini Live spending against daily/monthly THB caps (Bangkok UTC+7 calendar).
 * Merges persistent append-only ledger entries with active/in-memory call logs without double-counting.
 */
export function evaluateGeminiBudget(
  logs = [],
  { env = process.env, config = null, now = new Date(), inFlightMicroThb = 0n, ledgerEntries = [] } = {}
) {
  const cfg = config || getCostGuardConfig(env);
  const todayKey = getBangkokDateKey(now);
  const monthKey = getBangkokMonthKey(now);

  let todayMicro = 0n;
  let monthMicro = 0n;
  let todayCalls = 0;
  let monthCalls = 0;
  const seenIds = new Set();

  if (Array.isArray(ledgerEntries)) {
    for (const rec of ledgerEntries) {
      if (!rec || rec.engine !== "gemini_live") continue;
      const sid = String(rec.sessionId || "").trim();
      if (sid) {
        if (seenIds.has(sid)) continue;
        seenIds.add(sid);
      }
      let micro;
      try {
        micro = BigInt(rec.microThb || 0n);
      } catch {
        continue;
      }
      if (micro <= 0n) continue;
      const entryDateKey = rec.dateKey || getBangkokDateKey(rec.startedAt);
      const entryMonthKey = rec.monthKey || entryDateKey.slice(0, 7);
      if (entryMonthKey === monthKey) {
        monthMicro += micro;
        monthCalls++;
      }
      if (entryDateKey === todayKey) {
        todayMicro += micro;
        todayCalls++;
      }
    }
  }

  for (const entry of logs) {
    const sid = String(entry?.sessionId || entry?.id || "").trim();
    if (sid && seenIds.has(sid)) continue;
    const c = entry?.cost;
    if (!c || !c.totalMicroThb) continue;
    const eng = c.engine || entry?.aiEngine;
    if (eng !== "gemini_live") continue;
    let micro;
    try {
      micro = BigInt(c.totalMicroThb);
    } catch {
      continue;
    }
    if (micro < 0n) continue;
    if (sid) seenIds.add(sid);

    const entryDateKey = getBangkokDateKey(entry.startedAt);
    const entryMonthKey = entryDateKey.slice(0, 7);
    if (entryMonthKey === monthKey) {
      monthMicro += micro;
      monthCalls++;
    }
    if (entryDateKey === todayKey) {
      todayMicro += micro;
      todayCalls++;
    }
  }

  let inFlight = 0n;
  try {
    inFlight = BigInt(inFlightMicroThb || 0n);
  } catch {
    inFlight = 0n;
  }
  if (inFlight < 0n) inFlight = 0n;

  todayMicro += inFlight;
  monthMicro += inFlight;

  const creditExpired = Boolean(cfg.creditExpiresOn && todayKey > cfg.creditExpiresOn);
  const dailyExceeded = cfg.dailyBudgetMicroThb > 0n && todayMicro >= cfg.dailyBudgetMicroThb;
  const monthlyExceeded = cfg.monthlyBudgetMicroThb > 0n && monthMicro >= cfg.monthlyBudgetMicroThb;
  const allowed = !creditExpired && !dailyExceeded && !monthlyExceeded;
  const reason = creditExpired
    ? "credit_expired"
    : monthlyExceeded
      ? "monthly_budget_exceeded"
      : dailyExceeded
        ? "daily_budget_exceeded"
        : null;

  const dailyPct =
    cfg.dailyBudgetMicroThb > 0n
      ? Number(divRoundHalfUp(todayMicro * 100n, cfg.dailyBudgetMicroThb))
      : 0;
  const monthlyPct =
    cfg.monthlyBudgetMicroThb > 0n
      ? Number(divRoundHalfUp(monthMicro * 100n, cfg.monthlyBudgetMicroThb))
      : 0;
  const dailyRemainingMicro =
    cfg.dailyBudgetMicroThb > 0n
      ? cfg.dailyBudgetMicroThb > todayMicro
        ? cfg.dailyBudgetMicroThb - todayMicro
        : 0n
      : 0n;
  const monthlyRemainingMicro =
    cfg.monthlyBudgetMicroThb > 0n
      ? cfg.monthlyBudgetMicroThb > monthMicro
        ? cfg.monthlyBudgetMicroThb - monthMicro
        : 0n
      : 0n;

  return {
    allowed,
    reason,
    creditExpiresOn: cfg.creditExpiresOn,
    creditExpired,
    dateKey: todayKey,
    monthKey,
    todayCalls,
    monthCalls,
    todayMicroThb: todayMicro.toString(),
    todayThb: formatMicroThb(todayMicro, 2),
    monthMicroThb: monthMicro.toString(),
    monthThb: formatMicroThb(monthMicro, 2),
    inFlightMicroThb: inFlight.toString(),
    dailyBudgetMicroThb: cfg.dailyBudgetMicroThb.toString(),
    dailyBudgetThb: cfg.dailyBudgetThb,
    monthlyBudgetMicroThb: cfg.monthlyBudgetMicroThb.toString(),
    monthlyBudgetThb: cfg.monthlyBudgetThb,
    perCallBudgetMicroThb: cfg.perCallBudgetMicroThb.toString(),
    perCallBudgetThb: cfg.perCallBudgetThb,
    dailyRemainingMicroThb: dailyRemainingMicro.toString(),
    monthlyRemainingMicroThb: monthlyRemainingMicro.toString(),
    dailyRemainingThb: formatMicroThb(dailyRemainingMicro, 2),
    monthlyRemainingThb: formatMicroThb(monthlyRemainingMicro, 2),
    dailyPct,
    monthlyPct,
    maxCallDurationSec: cfg.maxCallDurationSec,
    idleTimeoutSec: cfg.idleTimeoutSec,
    contextTriggerTokens: cfg.contextTriggerTokens,
    contextTargetTokens: cfg.contextTargetTokens,
    thinkingLevel: cfg.thinkingLevel,
    brainCharBudget: cfg.brainCharBudget,
    fallbackMode: cfg.fallbackMode,
  };
}

export function summarizeCallCosts(
  costs = [],
  ttsCharsSaved = 0,
  env = process.env,
  costGuardOverrides = {},
  ledgerEntries = []
) {
  const rates = getCostRates(env);
  let totalMicro = 0n;
  let todayMicro = 0n;
  let monthMicro = 0n;
  let count = 0;
  let todayCount = 0;
  let monthCount = 0;
  let exactCount = 0;
  const todayPrefix = getBangkokDateKey();
  const monthPrefix = todayPrefix.slice(0, 7);

  for (const entry of costs) {
    const c = entry?.cost;
    if (!c || !c.totalMicroThb) continue;
    const micro = BigInt(c.totalMicroThb);
    totalMicro += micro;
    count++;
    if (c.accuracy === "exact") exactCount++;
    const entryDay = getBangkokDateKey(entry.startedAt);
    if (entryDay.slice(0, 7) === monthPrefix) {
      monthMicro += micro;
      monthCount++;
    }
    if (entryDay === todayPrefix) {
      todayMicro += micro;
      todayCount++;
    }
  }

  const avgMicro = count > 0 ? divRoundHalfUp(totalMicro, BigInt(count)) : 0n;
  const savedByCacheMicro = unitsToMicroThb(
    toSafeInt(ttsCharsSaved),
    rates.usdPerMillion.elevenLabsPer1MChars,
    rates.fxScaled4
  );
  const guardCfg = getCostGuardConfig(env, costGuardOverrides);

  return {
    currency: "THB",
    fxUsdToThb: rates.fxUsdToThb,
    callCount: count,
    exactCount,
    todayCount,
    monthCount,
    totalMicroThb: totalMicro.toString(),
    totalThb: formatMicroThb(totalMicro, 2),
    todayMicroThb: todayMicro.toString(),
    todayThb: formatMicroThb(todayMicro, 2),
    monthMicroThb: monthMicro.toString(),
    monthThb: formatMicroThb(monthMicro, 2),
    avgPerCallMicroThb: avgMicro.toString(),
    avgPerCallThb: formatMicroThb(avgMicro, 2),
    savedByCacheMicroThb: savedByCacheMicro.toString(),
    savedByCacheThb: formatMicroThb(savedByCacheMicro, 2),
    geminiBudget: evaluateGeminiBudget(costs, { env, config: guardCfg, ledgerEntries }),
  };
}
