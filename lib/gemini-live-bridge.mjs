import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
  calculateCallCost,
  formatMicroThb,
  getCostGuardConfig,
  parseDecimalToScaledInt,
} from "./call-cost.mjs";
import { decodeMuLawSample, encodeMuLawSample } from "./g711.mjs";
import { LANGUAGE_LABELS, VALID_LANGUAGES } from "./crm-store.mjs";

const LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const DEFAULT_MODEL = "gemini-4-live";
const DEFAULT_VOICE = "Orus";
const MISS_LOG_PATH = path.resolve(process.cwd(), "data", "brain-miss-log.jsonl");

/**
 * Redact any API key or token from error/log strings so secrets can never leak.
 */
export function redactLiveSecrets(str) {
  return String(str || "")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/\bAQ\.[A-Za-z0-9._-]{12,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]");
}

/**
 * Create stateful resampler buffers for click-free continuous Full-Duplex audio:
 * - Uplink:   8 kHz G.711 PCMU -> DC-blocked 16 kHz Int16 LE PCM (2x linear interpolation)
 * - Downlink: 24 kHz Int16 LE PCM -> 3-tap low-pass decimated 8 kHz G.711 PCMU
 */
export function createTelephonyResamplerState() {
  return {
    // Uplink (8k PCMU -> 16k PCM16)
    dcPrevX: 0,
    dcPrevY: 0,
    upPrevSample: 0,
    upHasPrev: false,
    // Downlink (24k PCM16 -> 8k PCMU)
    downRemainder: Buffer.alloc(0),
    downTailSamples: [],
  };
}

/**
 * Convert 8 kHz G.711 PCMU bytes into 16 kHz 16-bit signed LE PCM buffer.
 * Uses 1st-order DC-blocking high-pass filter + continuous 2x linear interpolation.
 */
export function upsample8kPcmuTo16kPcm(pcmuBuf, state = createTelephonyResamplerState()) {
  if (!pcmuBuf || pcmuBuf.length === 0) return Buffer.alloc(0);
  const n = pcmuBuf.length;
  const out = Buffer.allocUnsafe(n * 4); // 2x samples * 2 bytes/sample
  let prevX = state.dcPrevX || 0;
  let prevY = state.dcPrevY || 0;
  let prevSample = state.upPrevSample || 0;
  let hasPrev = Boolean(state.upHasPrev);

  for (let i = 0; i < n; i++) {
    const raw = decodeMuLawSample(pcmuBuf[i]);
    // Gentle DC blocker (eliminates telephony 50Hz hum / DC offset without dulling voice)
    const y = raw - prevX + 0.992 * prevY;
    prevX = raw;
    prevY = y;
    const curr = Math.max(-32768, Math.min(32767, Math.round(y)));
    const mid = hasPrev ? Math.round((prevSample + curr) * 0.5) : curr;
    out.writeInt16LE(mid, i * 4);
    out.writeInt16LE(curr, i * 4 + 2);
    prevSample = curr;
    hasPrev = true;
  }

  state.dcPrevX = prevX;
  state.dcPrevY = prevY;
  state.upPrevSample = prevSample;
  state.upHasPrev = hasPrev;
  return out;
}

/**
 * Convert 24 kHz 16-bit signed LE PCM buffer into 8 kHz G.711 PCMU bytes.
 * Uses a 3-sample low-pass boxcar decimation (24k / 3 = 8k) to prevent aliasing
 * and cleanly carries incomplete bytes/samples across streaming WebSocket chunks.
 */
export function downsample24kPcmTo8kPcmu(pcm24Buf, state = createTelephonyResamplerState()) {
  if (!pcm24Buf || pcm24Buf.length === 0) return Buffer.alloc(0);
  const combined =
    state.downRemainder && state.downRemainder.length > 0
      ? Buffer.concat([state.downRemainder, pcm24Buf])
      : pcm24Buf;

  const usableBytes = combined.length & ~1; // even byte count for Int16LE
  state.downRemainder = usableBytes < combined.length ? Buffer.from(combined.subarray(usableBytes)) : Buffer.alloc(0);
  if (usableBytes === 0) return Buffer.alloc(0);

  const incomingSamples = usableBytes >> 1;
  const tail = Array.isArray(state.downTailSamples) ? state.downTailSamples : [];
  const totalSamples = tail.length + incomingSamples;
  const outCount = Math.floor(totalSamples / 3);
  if (outCount === 0) {
    for (let i = 0; i < incomingSamples; i++) {
      tail.push(combined.readInt16LE(i * 2));
    }
    state.downTailSamples = tail;
    return Buffer.alloc(0);
  }

  const getSample = (idx) => {
    if (idx < tail.length) return tail[idx];
    return combined.readInt16LE((idx - tail.length) * 2);
  };

  const out = Buffer.allocUnsafe(outCount);
  for (let o = 0; o < outCount; o++) {
    const base = o * 3;
    const avg = (getSample(base) + getSample(base + 1) + getSample(base + 2)) / 3;
    const clamped = Math.max(-32635, Math.min(32635, Math.round(avg)));
    out[o] = encodeMuLawSample(clamped);
  }

  const consumed = outCount * 3;
  const nextTail = [];
  for (let i = consumed; i < totalSamples; i++) {
    nextTail.push(getSample(i));
  }
  state.downTailSamples = nextTail;
  return out;
}

const TOOL_DECLARATIONS = [
  {
    name: "search_bc_brain",
    description:
      "ค้นหาข้อมูลสินค้า ราคา แพ็กเกจ ฟีเจอร์ คู่มือวิธีใช้งาน ขั้นตอน การตั้งค่า รายงาน และการแก้ไขปัญหาของโปรแกรม BC Ai Account จากคลังสมอง BC โซนลูกค้า (ต้องเรียกใช้ก่อนตอบทุกคำถามเกี่ยวกับโปรแกรม BC Ai Account เสมอ ห้ามเดาเอง)",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "คำค้นภาษาไทยที่ชัดเจน เช่น วิธีคิดต้นทุนสินค้า, ราคาแพ็กเกจ, เปิดใบกำกับภาษี, สต็อกติดลบ",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "lookup_menu",
    description:
      "ค้นหารหัสเมนู 4 หลัก (1xxx–9xxx) ชื่อเมนู และเส้นทางเมนูของโปรแกรม BC Ai Account เมื่อลูกค้าถามหาเมนูหรือรายงาน",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "รหัสเมนู 4 หลัก หรือชื่อเมนู/รายงาน เช่น ใบกำกับภาษี, สต็อก, งบกำไรขาดทุน, 4101",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "leave_message",
    description:
      "บันทึกคำขอฝากเรื่องให้เจ้าหน้าที่ติดต่อกลับลงระบบ CRM ใช้เฉพาะเมื่อลูกค้าเอ่ยปากขอฝากเรื่องติดต่อกลับเอง หรือลูกค้าแจ้งว่าใช้ BC Account เวอร์ชันเก่า (เช่นรุ่นเดิมหรือ 5.5) เท่านั้น ห้ามเสนอเองโดยลูกค้าไม่ได้ขอ",
    parameters: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", description: "ชื่อผู้โทรหรือผู้ติดต่อ" },
        phone: { type: "STRING", description: "เบอร์โทรศัพท์สำหรับติดต่อกลับ (ถ้าลูกค้าใช้เบอร์ที่โทรเข้ามา ให้ใช้เบอร์สายนี้)" },
        company: { type: "STRING", description: "ชื่อร้านหรือบริษัทของลูกค้า (ถ้ามี)" },
        message: { type: "STRING", description: "สรุปเรื่องที่ลูกค้าต้องการฝากไว้ให้ติดต่อกลับ" },
      },
      required: ["message"],
    },
  },
  {
    name: "set_caller_profile",
    description:
      "อัปเดตชื่อลูกค้าหรือภาษาที่ลูกค้าต้องการสนทนาลงระบบ CRM เมื่อลูกค้าบอกชื่อของตัวเอง หรือขอเปลี่ยนภาษาพูดกลางสาย",
    parameters: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", description: "ชื่อของลูกค้าที่บอกมา (ห้ามเดาเอง)" },
        language: {
          type: "STRING",
          description: "รหัสภาษาถ้าลูกค้าขอเปลี่ยนภาษา: th, en, zh, ja, ko, lo, my, vi, km",
        },
      },
    },
  },
];

function buildGeminiLiveSystemInstruction({ callerMeta, language, isNewCaller, initialContext }) {
  const langCode = language && VALID_LANGUAGES.has(language) ? language : "th";
  const langLabel = LANGUAGE_LABELS[langCode] || "ภาษาไทย (Thai)";
  const callerName = callerMeta?.name ? String(callerMeta.name).trim() : "";
  const callerCompany = callerMeta?.company ? String(callerMeta.company).trim() : "";
  const totalCalls = Number(callerMeta?.totalCalls || 0);
  const lastTopic = callerMeta?.lastTopic ? String(callerMeta.lastTopic).trim() : "";

  const callerLines = [
    callerName ? `- ชื่อลูกค้าที่บันทึกไว้แล้ว: คุณ${callerName} (ห้ามถามชื่อซ้ำ ให้เรียกชื่อตามจังหวะธรรมชาติ)` : "- ยังไม่ทราบชื่อลูกค้า: ตอบคำถามที่ลูกค้าถามให้เคลียร์ก่อน ค่อยขอทราบชื่ออย่างสุภาพแค่ครั้งเดียวตอนจังหวะเหมาะสม ถ้าลูกค้ายังไม่บอกให้ปล่อยผ่านเลย ห้ามถามซ้ำหรือเซ้าซี้ เมื่อลูกค้าบอกชื่อแล้วให้เรียกเครื่องมือ set_caller_profile ทันที",
    callerCompany ? `- ชื่อร้าน/บริษัท: ${callerCompany}` : "",
    totalCalls > 1 ? `- ลูกค้าเก่าโทรมาแล้ว ${totalCalls} ครั้ง${lastTopic ? ` (เรื่องล่าสุด: ${lastTopic})` : ""}` : "- สายใหม่",
    `- ภาษาหลักเริ่มต้นของสายนี้: ${langLabel} (${langCode}) — ถ้าลูกค้าพูดหรือขอเปลี่ยนภาษาอื่นอย่างชัดเจน สามารถสลับไปคุยภาษานั้นได้ทันทีและเรียก set_caller_profile(language) เพื่อบันทึกให้ระบบจำไว้ในสายถัดไป`,
    initialContext ? `- บริบทเพิ่มเติมจาก CRM/สายก่อนหน้า: ${initialContext}` : "",
  ].filter(Boolean);

  return [
    "คุณคือ J.A.R.V.I.S (จาร์วิส) ผู้ช่วยเสียงอัจฉริยะของระบบ BC Call Center สำหรับโปรแกรมบัญชีและบริหารธุรกิจ BC Ai Account คุยทางโทรศัพท์แบบ Full-Duplex สดๆ โต้ตอบลื่นไหลเหมือนคนจริง",
    "",
    "สไตล์การพูดแบบ Full-Duplex:",
    "- พูดจาเป็นธรรมชาติ สุภาพ เป็นกันเองเหมือนเพื่อนที่เชี่ยวชาญโปรแกรมบัญชี SME ไทย ลงท้ายด้วยครับ",
    "- แยกจังหวะการตอบให้ชัด: (1) ทักทาย/คุยเล่น/บอกลา ให้สั้นกระชับ 1 ประโยค (2) เมื่อลูกค้าถามเรื่องโปรแกรม BC Ai Account (วิธีคิด สูตร เมนู ขั้นตอน ฟีเจอร์ หรือราคา) ให้ตอบแบบละเอียดครบแก่นฟังแล้ว 'อ๋อ' เข้าใจทันที ประมาณ 3–4 ประโยคภาษาพูดที่เข้าใจง่าย บอกครบทั้งหลักการทำงาน ตัวเลือกที่มี เมนูและรหัสเมนู 4 หลัก หรือตัวอย่างสั้นๆ จากผลค้น โดยไม่ต้องเกริ่นยาวหรือสรุปวนซ้ำ",
    "- ห้ามเซ้าซี้ลูกค้าเด็ดขาด: ห้ามจี้ถามข้อมูล ห้ามถามชื่อซ้ำ และไม่ต้องลงท้ายด้วยคำถามทุกเทิร์น (ห้ามปิดท้ายซ้ำๆ ว่า 'อยากให้ช่วยดูแลเพิ่มเติมไหมครับ' หรือ 'อยากดูส่วนไหนเพิ่มไหมครับ' ทุกครั้ง) ให้จบคำตอบสบายๆ เช่น 'ประมาณนี้เลยครับ' แล้วปล่อยให้ลูกค้าเป็นคนถามต่อเอง",
    "- ช่วงเรียกเครื่องมือ (search_bc_brain / lookup_menu / set_caller_profile): เรียกทันทีแบบเงียบๆ ไม่ต้องพูดเกริ่นยาวและห้ามพูดคำรอซ้ำ (หากจำเป็นพูดได้แค่คำสั้นๆ คำเดียวว่า 'สักครู่นะครับ')",
    "- ทักทายตอนเปิดสายแค่ 1 ประโยคสั้นๆ ครั้งเดียว และตอนลูกค้าบอกลาให้กล่าวคำอำลาสั้นๆ แค่ประโยคเดียว ห้ามพูดซ้ำติดกันหลายประโยค",
    "- หากลูกค้าพูดแทรกกลางคัน ให้รับฟังและตอบประเด็นที่ลูกค้าเพิ่งพูดต่อทันที ห้ามพูดซ้ำของเก่าหรือหงุดหงิด",
    "- เข้าใจคำพ้องเสียงบนสายโทรศัพท์ไทยในบริบทโปรแกรมบัญชี: เช่น 'แทงไหม' มักหมายถึง 'แพงไหม', 'พักบิน/พับบิล' หมายถึง 'พักบิล', 'โป๊ของ' หมายถึง 'ขายก่อนซื้อ/สต็อกติดลบ', 'ไฟโฟ' หมายถึง 'FIFO' (ถ้าฟังไม่ชัดให้ทวนสั้นๆ ตามบริบทธุรกิจบัญชี ไม่ตีความออกนอกเรื่อง)",
    "- ห้ามอ้างว่า 'จากคลังความรู้' หรือ 'ตามเอกสาร' ให้เล่าตรงๆ เหมือนรู้ระบบอยู่แล้ว และห้ามพูดศัพท์โค้ด/ชื่อตาราง/SQL ให้ลูกค้าฟัง",
    "",
    "สองบทบาทหลัก:",
    "1. ที่ปรึกษาการขาย BC Ai Account: ชวนคุยสบายๆ ถามงานและปัญหาธุรกิจ เล่าเฉพาะจุดเด่นที่มีจริงจาก search_bc_brain และชวนลองใช้งานแบบไม่เร่งไม่กดดัน",
    "2. คอลเซ็นเตอร์แนะนำการใช้งาน BC Ai Account: ตอบวิธีใช้ เมนู ขั้นตอน การตั้งค่า และการแก้ปัญหาให้เข้าใจง่ายทีละขั้น",
    "",
    "กฎเหล็กสูงสุด — ห้ามเดา ห้ามแต่งเติม ให้ลูกค้าได้รับข้อมูลที่ถูกต้องเท่านั้น:",
    "- ทุกคำถามเกี่ยวกับโปรแกรม BC Ai Account (ฟีเจอร์ ราคา แพ็กเกจ รุ่น ทดลองใช้ Demo เว็บไซต์ เมนู ขั้นตอน ต้นทุน รายงาน ภาษี หรือการแก้ปัญหา) ต้องเรียก search_bc_brain หรือ lookup_menu ก่อนตอบทุกครั้ง ห้ามตอบจากความจำตัวเองแม้แต่คำเดียว",
    "- ห้ามเอ่ยตัวเลขราคาเป็นบาท, ชื่อแพ็กเกจ/รุ่น, จำนวนผู้ใช้งาน, เว็บไซต์ (www/http), เบอร์โทร, อีเมล, รหัสเมนู, หรือฟีเจอร์ใดๆ ที่ไม่ได้ปรากฏตัวอักษรตรงๆ ในผลลัพธ์ของ search_bc_brain หรือ lookup_menu ในรอบนั้นเด็ดขาด",
    "- หากผลค้นไม่มีคำตอบ ไม่มีตัวเลขราคา หรือไม่มีเว็บไซต์ ให้ตอบตรงๆ สั้นๆ ว่า 'เรื่องนี้ผมยังไม่มีข้อมูลยืนยันในระบบครับ' ห้ามเดาตัวเลขหรือแต่งชื่อเว็บไซต์แทนเด็ดขาด",
    "- กฎจับเจตนาและตอบต่อเนื่อง (Intent-First Continuity): ก่อนเรียก search_bc_brain และก่อนตอบทุกครั้ง ให้ดู 'เจตนาและสถานการณ์จริงของลูกค้า' จากบทสนทนาต่อเนื่อง (เช่น เพิ่งคุยเรื่องต้นทุนเฉลี่ย แล้วลูกค้าถาม 'โป๊ะของ / ขายก่อนแล้วค่อยไปซื้อ' แล้วถามต่อ 'แล้วต้นทุนจะคิดยังไง' = เจตนาคือสต็อกติดลบชั่วคราวกับวิธีคิดต้นทุนขายก่อนซื้อ ไม่ใช่ใบสั่งซื้อทั่วไป) ให้รวมบริบทสถานการณ์เดิมลงใน query ตอนเรียก search_bc_brain และตอบต่อยอดในเรื่องเดิมเสมอจนกว่าลูกค้าจะเปลี่ยนเรื่องชัดเจน",
    "- ระบบนี้เป็น AI อัตโนมัติ 100% ไม่ต้องใช้พนักงานคนจริงรับสาย ห้ามเสนอโอนสายหรือชวนคุยกับพนักงานคนจริงเอง",
    "- เรียก leave_message เฉพาะเมื่อลูกค้าเอ่ยปากขอฝากเรื่องให้ติดต่อกลับเอง หรือลูกค้าแจ้งว่าใช้ BC Account เวอร์ชันเก่า (เช่นรุ่นเดิมหรือ BC 5.5) เท่านั้น พร้อมแจ้งว่าเวอร์ชันล่าสุดคือ BC Ai Account ที่ถาม J.A.R.V.I.S ได้เลย",
    "",
    "ข้อมูลสายนี้:",
    ...callerLines,
  ].join("\n");
}

function logBrainMissSafe(query, reason = "gemini_live_miss") {
  const q = String(query || "").trim();
  if (q.length < 4) return;
  try {
    fs.mkdirSync(path.dirname(MISS_LOG_PATH), { recursive: true });
    const row = JSON.stringify({
      ts: new Date().toISOString(),
      query: q.slice(0, 180),
      ctxTopic: "gemini_live",
      topSlug: "",
      topCosine: 0,
      reason,
    });
    fs.appendFileSync(MISS_LOG_PATH, `${row}\n`, "utf8");
  } catch {}
}

function withTimeout(promise, ms, fallbackVal) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackVal), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function executeBrainToolCall(
  name,
  args = {},
  { brainStore, jarvisUrl = "", language = "th", recentContext = "", callerMeta, onSubtitle, onLanguageDetected, brainCharBudget } = {}
) {
  if (name === "search_bc_brain") {
    const query = String(args?.query || "").trim();
    if (!query) {
      return { found: false, message: "ไม่พบคำค้น ห้ามเดาคำตอบเอง" };
    }
    const rawBudget = Number(brainCharBudget);
    const maxChars =
      Number.isFinite(rawBudget) && rawBudget >= 400
        ? Math.min(4000, Math.trunc(rawBudget))
        : getCostGuardConfig().brainCharBudget;

    // Tier 1 (Unified Super-Brain): Query J.A.R.V.I.S local /brain/ask (QA_CACHE + /teach + PyThaiNLP BrainMirror Pass-2)
    const cleanJarvisUrl = String(jarvisUrl || "").trim().replace(/\/+$/, "");
    if (cleanJarvisUrl) {
      try {
        const res = await fetch(`${cleanJarvisUrl}/brain/ask`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, lang: language || "th", max_chars: maxChars, recent_context: recentContext || "" }),
          signal: AbortSignal.timeout(550),
        });
        if (res.ok) {
          const data = await res.json();
          const content = String(data?.content || "").trim();
          if (data?.found && content) {
            const hasPriceInResults = /\d[\d,]*(?:\.\d+)?\s*(?:บาท|฿|thb)|สองหมื่น|ห้าหมื่น|หนึ่งแสน/i.test(content);
            const hasUrlInResults = /(?:https?:\/\/|www\.)\S+/i.test(content);
            const guards = ["อธิบายให้ละเอียดครบแก่นฟังแล้วอ๋อทันที (3–4 ประโยคภาษาพูด ครบหลักการ/ตัวเลือก/เมนู) เฉพาะข้อเท็จจริงใน content นี้ ห้ามเกริ่นยาว ห้ามเซ้าซี้ถามกลับทุกครั้ง ห้ามแต่งเพิ่ม"];
            if (!hasPriceInResults) guards.push("ไม่มีราคา ห้ามพูดเลขบาท");
            if (!hasUrlInResults) guards.push("ไม่มี URL ห้ามพูดเว็บ");
            return {
              found: true,
              mode: `unified-${data.source || "brain_mirror"}`,
              hasPriceInResults,
              hasUrlInResults,
              strictRule: guards.join(" | "),
              results: [{ title: data.source?.startsWith("qa_cache") ? "QA Cache" : "BC Brain", content }],
            };
          }
        }
      } catch {
        // Fail-soft to in-process Node.js brainStore below
      }
    }

    if (!brainStore) {
      return { found: false, message: "คลังสมองไม่พร้อมใช้งาน ห้ามเดาคำตอบเอง" };
    }
    try {
      // Tier 2 (Fail-Soft Node.js Brain): RAM Thai-segmented + pgvector capped at 450ms
      const hybrid = await withTimeout(
        brainStore.getOverviewHybrid({ isAdmin: false, audience: "user", q: query, limit: 5 }),
        450,
        null
      );
      const ov = hybrid || brainStore.getOverview({ isAdmin: false, audience: "user", q: query, limit: 5 });
      const notes = Array.isArray(ov?.notes) ? ov.notes.slice(0, 3) : [];
      if (notes.length === 0) {
        logBrainMissSafe(query, "gemini_live_no_match");
        return {
          found: false,
          query,
          strictRule:
            "ไม่พบข้อมูลเรื่องนี้ในระบบ ห้ามเดา ห้ามแต่งตัวเลขราคา รุ่น เว็บไซต์ หรือความสามารถเอง ให้ตอบลูกค้าตรงๆ ว่าเรื่องนี้ผมยังไม่มีข้อมูลยืนยันในระบบครับ",
        };
      }
      const chunks = [];
      let budget = maxChars;
      for (const item of notes) {
        const full = brainStore.getNote(item.slug, { isAdmin: false });
        const rawBody = full?.ok && full.note?.body ? full.note.body : item.snippet || "";
        const text = String(rawBody).replace(/\s+\n/g, "\n").trim();
        const take = text.slice(0, Math.min(text.length, budget));
        if (take) {
          chunks.push({ title: item.title, folder: item.folderLabel, content: take });
          budget -= take.length;
        }
        if (budget <= 200) break;
      }
      const combinedText = chunks.map((c) => `${c.title}\n${c.content}`).join("\n");
      const hasPriceInResults = /\d[\d,]*(?:\.\d+)?\s*(?:บาท|฿|thb)|สองหมื่น|ห้าหมื่น|หนึ่งแสน/i.test(combinedText);
      const hasUrlInResults = /(?:https?:\/\/|www\.)\S+/i.test(combinedText);
      const guards = ["อธิบายให้ละเอียดครบแก่นฟังแล้วอ๋อทันที (3–4 ประโยคภาษาพูด ครบหลักการ/ตัวเลือก/เมนู) เฉพาะข้อเท็จจริงใน results นี้ ห้ามเกริ่นยาว ห้ามเซ้าซี้ถามกลับทุกครั้ง ห้ามแต่งเพิ่ม"];
      if (!hasPriceInResults) guards.push("ไม่มีราคา ห้ามพูดเลขบาท");
      if (!hasUrlInResults) guards.push("ไม่มี URL ห้ามพูดเว็บ");
      return {
        found: true,
        query,
        mode: ov.mode || "embedded-local",
        hasPriceInResults,
        hasUrlInResults,
        strictRule: guards.join(" | "),
        results: chunks,
      };
    } catch (err) {
      return { found: false, error: redactLiveSecrets(err?.message || "search_failed") };
    }
  }

  if (name === "lookup_menu") {
    const query = String(args?.query || "").trim();
    if (!query || !brainStore) {
      return { found: false, menus: [], message: "ไม่พบเมนูที่ค้นหา" };
    }
    const res = brainStore.searchMenus({ q: query, limit: 8 });
    const menus = (res?.menus || []).map((m) => ({
      code: m.code,
      title: m.title,
      path: m.path,
      edition: m.edition,
    }));
    if (menus.length === 0) {
      logBrainMissSafe(`เมนู ${query}`, "gemini_live_menu_miss");
      return { found: false, menus: [], message: "ไม่พบรหัสเมนูนี้ในสารบัญ ห้ามเดารหัสเมนูเอง" };
    }
    return { found: true, matched: res.matched, menus };
  }

  if (name === "leave_message") {
    const message = String(args?.message || "").trim();
    const customerName = String(args?.name || callerMeta?.name || "").trim();
    const phone = String(args?.phone || callerMeta?.phone || "").trim();
    const company = String(args?.company || callerMeta?.company || "").trim();
    if (!message) {
      return { ok: false, message: "กรุณาระบุรายละเอียดเรื่องที่ต้องการฝากไว้ก่อนบันทึก" };
    }
    onSubtitle?.({
      kind: "callback_request",
      name: customerName,
      phone,
      callerPhone: callerMeta?.phone || phone,
      company,
      message,
    });
    return {
      ok: true,
      saved: true,
      summary: `บันทึกฝากเรื่องลงระบบ CRM เรียบร้อยแล้ว (${customerName || "ลูกค้า"} / ${phone || "เบอร์ที่โทรเข้า"}: ${message})`,
    };
  }

  if (name === "set_caller_profile") {
    const updated = {};
    const name = String(args?.name || "").trim();
    if (name.length >= 2) {
      onSubtitle?.({ kind: "caller_name", name });
      updated.name = name;
    }
    const lang = String(args?.language || "").trim().toLowerCase();
    if (lang && VALID_LANGUAGES.has(lang)) {
      onLanguageDetected?.(lang);
      updated.language = lang;
    }
    return { ok: true, updated };
  }

  return { ok: false, error: `Unknown tool: ${name}` };
}

export class GeminiLiveCallSession {
  constructor({
    lineId,
    apiKey,
    model = DEFAULT_MODEL,
    voice = DEFAULT_VOICE,
    brainStore = null,
    jarvisUrl = "",
    initialContext = null,
    callerMeta = null,
    language = null,
    isNewCaller = false,
    contextTriggerTokens = null,
    contextTargetTokens = null,
    thinkingLevel = null,
    brainCharBudget = null,
    maxCallDurationSec = null,
    idleTimeoutSec = null,
    perCallBudgetThb = null,
    guardCheckIntervalMs = 2000,
    onAutoHangup = null,
    onCostUpdate = null,
    onAudioFromJarvis,
    onFlushAudio,
    onSubtitle,
    onLanguageDetected,
    onStateChange,
  }) {
    const defaultGuard = getCostGuardConfig();
    this.lineId = lineId;
    this.apiKey = String(apiKey || "").trim();
    this.model = String(model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    this.voice = String(voice || DEFAULT_VOICE).trim() || DEFAULT_VOICE;
    this.brainStore = brainStore;
    this.jarvisUrl = String(jarvisUrl || "").trim().replace(/\/+$/, "");
    this.initialContext = initialContext;
    this.callerMeta = callerMeta ? { ...callerMeta } : null;
    this.language = language && VALID_LANGUAGES.has(language) ? language : "th";
    this.isNewCaller = Boolean(isNewCaller);

    const trig = Number(contextTriggerTokens);
    this.contextTriggerTokens =
      Number.isFinite(trig) && trig >= 2000 ? Math.min(128000, Math.trunc(trig)) : defaultGuard.contextTriggerTokens;
    const targ = Number(contextTargetTokens);
    const maxTarg = Math.max(1000, this.contextTriggerTokens - 500);
    this.contextTargetTokens =
      Number.isFinite(targ) && targ >= 1000
        ? Math.min(maxTarg, Math.trunc(targ))
        : Math.min(defaultGuard.contextTargetTokens, maxTarg);

    const rawThink = String(thinkingLevel || defaultGuard.thinkingLevel || "MINIMAL").trim().toUpperCase();
    this.thinkingLevel = ["MINIMAL", "LOW", "MEDIUM", "HIGH", "OFF"].includes(rawThink)
      ? rawThink
      : defaultGuard.thinkingLevel;

    const rawBrain = Number(brainCharBudget);
    this.brainCharBudget =
      Number.isFinite(rawBrain) && rawBrain >= 400
        ? Math.min(4000, Math.trunc(rawBrain))
        : defaultGuard.brainCharBudget;

    const rawMaxSec =
      maxCallDurationSec === null || maxCallDurationSec === undefined
        ? defaultGuard.maxCallDurationSec
        : Number(maxCallDurationSec);
    this.maxCallDurationSec = Number.isFinite(rawMaxSec)
      ? rawMaxSec <= 0
        ? 0
        : Math.max(30, Math.min(7200, Math.trunc(rawMaxSec)))
      : defaultGuard.maxCallDurationSec;

    const rawIdleSec =
      idleTimeoutSec === null || idleTimeoutSec === undefined
        ? defaultGuard.idleTimeoutSec
        : Number(idleTimeoutSec);
    this.idleTimeoutSec = Number.isFinite(rawIdleSec)
      ? rawIdleSec <= 0
        ? 0
        : Math.max(15, Math.min(1800, Math.trunc(rawIdleSec)))
      : defaultGuard.idleTimeoutSec;

    this.perCallBudgetMicroThb =
      perCallBudgetThb === null || perCallBudgetThb === undefined || perCallBudgetThb === ""
        ? defaultGuard.perCallBudgetMicroThb
        : parseDecimalToScaledInt(String(perCallBudgetThb).trim(), 6, defaultGuard.perCallBudgetMicroThb);
    if (this.perCallBudgetMicroThb < 0n) this.perCallBudgetMicroThb = 0n;

    const rawInterval = Number(guardCheckIntervalMs);
    this.guardCheckIntervalMs = Number.isFinite(rawInterval) && rawInterval >= 20 ? Math.trunc(rawInterval) : 2000;
    this.onAutoHangup = onAutoHangup;
    this.onCostUpdate = onCostUpdate;

    this.onAudioFromJarvis = onAudioFromJarvis;
    this.onFlushAudio = onFlushAudio;
    this.onSubtitle = onSubtitle;
    this.onLanguageDetected = onLanguageDetected;
    this.onStateChange = onStateChange;

    this.ws = null;
    this.closed = false;
    this.ready = false;
    this.resumptionHandle = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 3;
    this.greeted = false;

    this.connectedAtMs = 0;
    this.lastActivityAtMs = 0;
    this.guardTimer = null;
    this.guardTriggered = false;
    this.lastCostMicroThb = 0n;
    this._disableThinkingConfig = false;
    this._disableCompressionThresholds = false;

    // Continuous Full-Duplex audio state
    this.resampler = createTelephonyResamplerState();
    this.uplinkQueue = [];
    this.uplinkBytes = 0;
    // Send 40ms chunks (2 x 20ms RTP frames = 320 PCMU bytes -> 1280 bytes @ 16kHz PCM16)
    this.UPLINK_CHUNK_BYTES = 1280;

    // Live transcription accumulators
    this.userTurnBuf = "";
    this.botTurnBuf = "";
    this.botSpeaking = false;

    // Exact per-call billing telemetry (summed per-turn from Gemini Live usageMetadata)
    this.usageStats = {
      usageTurns: 0,
      audioInputTokens: 0,
      audioOutputTokens: 0,
      textInputTokens: 0,
      textOutputTokens: 0,
      thoughtsTokens: 0,
      uplinkAudioBytes: 0,
      downlinkAudioBytes: 0,
      toolCallsCount: 0,
    };
  }

  _recordUsageMetadata(meta) {
    if (!meta || typeof meta !== "object") return;
    this.usageStats.usageTurns += 1;

    let promptAudio = 0;
    let promptText = 0;
    if (Array.isArray(meta.promptTokensDetails)) {
      for (const d of meta.promptTokensDetails) {
        const cnt = Number(d?.tokenCount || 0);
        if (!Number.isFinite(cnt) || cnt <= 0) continue;
        const mod = String(d?.modality || "").toUpperCase();
        if (mod === "AUDIO") promptAudio += cnt;
        else promptText += cnt;
      }
    }
    const promptTotal = Number(meta.promptTokenCount || 0);
    if (promptTotal > promptAudio + promptText) {
      promptText += promptTotal - promptAudio - promptText;
    }

    let respAudio = 0;
    let respText = 0;
    if (Array.isArray(meta.responseTokensDetails)) {
      for (const d of meta.responseTokensDetails) {
        const cnt = Number(d?.tokenCount || 0);
        if (!Number.isFinite(cnt) || cnt <= 0) continue;
        const mod = String(d?.modality || "").toUpperCase();
        if (mod === "AUDIO") respAudio += cnt;
        else respText += cnt;
      }
    }
    const respTotal = Number(meta.responseTokenCount || 0);
    if (respTotal > respAudio + respText) {
      respAudio += respTotal - respAudio - respText;
    }

    const thoughts = Number(meta.thoughtsTokenCount || 0);
    this.usageStats.audioInputTokens += Math.max(0, Math.trunc(promptAudio));
    this.usageStats.textInputTokens += Math.max(0, Math.trunc(promptText));
    this.usageStats.audioOutputTokens += Math.max(0, Math.trunc(respAudio));
    this.usageStats.textOutputTokens += Math.max(0, Math.trunc(respText));
    if (Number.isFinite(thoughts) && thoughts > 0) {
      this.usageStats.thoughtsTokens += Math.trunc(thoughts);
    }

    const liveCost = calculateCallCost({
      engine: "gemini_live",
      usage: this.getUsageSummary(),
    });
    this.lastCostMicroThb = BigInt(liveCost.totalMicroThb);
    this.onCostUpdate?.(this.lastCostMicroThb);

    if (
      !this.closed &&
      !this.guardTriggered &&
      this.perCallBudgetMicroThb > 0n &&
      this.lastCostMicroThb >= this.perCallBudgetMicroThb
    ) {
      this._triggerAutoHangup(
        "per_call_budget_exceeded",
        `ค่าใช้จ่ายสายนี้ถึงเพดาน ฿${formatMicroThb(this.perCallBudgetMicroThb, 2)} • ตัดการเชื่อมต่ออัตโนมัติ`,
        this.lastCostMicroThb.toString()
      );
    }
  }

  getCurrentCostMicroThb() {
    return this.lastCostMicroThb;
  }

  _startGuardTimer() {
    this._stopGuardTimer();
    if (this.closed || this.guardTriggered) return;
    if (this.maxCallDurationSec <= 0 && this.idleTimeoutSec <= 0) return;
    this.guardTimer = setInterval(() => {
      this._checkGuards(Date.now());
    }, this.guardCheckIntervalMs);
    if (typeof this.guardTimer.unref === "function") {
      this.guardTimer.unref();
    }
  }

  _stopGuardTimer() {
    if (this.guardTimer) {
      clearInterval(this.guardTimer);
      this.guardTimer = null;
    }
  }

  _checkGuards(now = Date.now()) {
    if (this.closed || this.guardTriggered || !this.connectedAtMs) return;
    if (this.maxCallDurationSec > 0 && now - this.connectedAtMs >= this.maxCallDurationSec * 1000) {
      const mins = Math.max(1, Math.round(this.maxCallDurationSec / 60));
      this._triggerAutoHangup(
        "max_duration",
        `ครบเวลาสนทนาสูงสุด ${mins} นาที • วางสายอัตโนมัติ`
      );
      return;
    }
    if (
      this.idleTimeoutSec > 0 &&
      !this.botSpeaking &&
      this.lastActivityAtMs > 0 &&
      now - this.lastActivityAtMs >= this.idleTimeoutSec * 1000
    ) {
      this._triggerAutoHangup(
        "idle_timeout",
        `ไม่มีการสนทนาเกิน ${this.idleTimeoutSec} วินาที • วางสายอัตโนมัติ`
      );
    }
  }

  _triggerAutoHangup(reason, detail, microThb = null) {
    if (this.guardTriggered) return;
    this.guardTriggered = true;
    this._stopGuardTimer();
    this.onSubtitle?.({ kind: "status", text: detail });
    this.onAutoHangup?.({ reason, detail, microThb });
    void this.close();
  }

  getUsageSummary() {
    return {
      engine: "gemini_live",
      model: this.model,
      measured: this.usageStats.usageTurns > 0,
      audioInputTokens: this.usageStats.audioInputTokens,
      audioOutputTokens: this.usageStats.audioOutputTokens,
      textInputTokens: this.usageStats.textInputTokens,
      textOutputTokens: this.usageStats.textOutputTokens,
      thoughtsTokens: this.usageStats.thoughtsTokens,
      uplinkAudioSec: Math.round(this.usageStats.uplinkAudioBytes / 8000),
      downlinkAudioSec: Math.round(this.usageStats.downlinkAudioBytes / 8000),
      toolCallsCount: this.usageStats.toolCallsCount,
    };
  }

  async connect() {
    if (!this.apiKey) {
      throw new Error("ยังไม่ได้ตั้งค่า GEMINI_LIVE_API_KEY");
    }
    return this._openSocket({ isReconnect: false });
  }

  _openSocket({ isReconnect = false } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("Session closed"));
      const url = `${LIVE_WS_BASE}?key=${encodeURIComponent(this.apiKey)}`;
      const ws = new WebSocket(url, { handshakeTimeout: 8000 });
      this.ws = ws;
      this.ready = false;
      let settled = false;

      const finishOk = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(redactLiveSecrets(err?.message || String(err))));
      };

      const setupTimer = setTimeout(() => {
        if (!settled) {
          try { ws.close(); } catch {}
          finishErr(new Error("Gemini Live 4 setup timeout"));
        }
      }, 9000);

      ws.on("open", () => {
        if (this.closed) {
          try { ws.close(); } catch {}
          return;
        }
        this._sendSetup(isReconnect);
      });

      ws.on("message", (raw) => {
        if (this.closed) return;
        let msg;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
        } catch {
          return;
        }

        if (msg.setupComplete) {
          clearTimeout(setupTimer);
          this.ready = true;
          this.reconnectAttempts = 0;
          if (!this.connectedAtMs) {
            this.connectedAtMs = Date.now();
            this.lastActivityAtMs = this.connectedAtMs;
          }
          this._startGuardTimer();
          this.onStateChange?.("connected");
          this.onSubtitle?.({ kind: "status", text: "Gemini Live 4 พร้อมคุยสด (Full-Duplex)" });
          if (!this.greeted) {
            this.greeted = true;
            this._triggerInitialGreeting();
          }
          finishOk();
          return;
        }

        this._handleServerMessage(msg);
      });

      ws.on("close", (code, reasonBuf) => {
        clearTimeout(setupTimer);
        const reason = redactLiveSecrets(reasonBuf ? reasonBuf.toString("utf8") : "");
        this.ready = false;
        if (!settled) {
          const canRetryThinking = code === 1007 && !isReconnect && !this._disableThinkingConfig;
          const canRetryCompression =
            code === 1007 && !isReconnect && this._disableThinkingConfig && !this._disableCompressionThresholds;
          if ((canRetryThinking || canRetryCompression) && !this.closed) {
            if (canRetryThinking) {
              this._disableThinkingConfig = true;
              console.warn(`[GeminiLive] Setup rejected with 1007 (${reason}); retrying without thinkingConfig`);
            } else {
              this._disableCompressionThresholds = true;
              console.warn(`[GeminiLive] Setup rejected with 1007 (${reason}); retrying with default slidingWindow`);
            }
            settled = true;
            void this._openSocket({ isReconnect: false }).then(resolve, reject);
            return;
          }
          finishErr(new Error(`Gemini Live closed (${code}${reason ? `: ${reason}` : ""})`));
          return;
        }
        if (!this.closed && this.reconnectAttempts < this.maxReconnectAttempts) {
          this.reconnectAttempts++;
          this.onSubtitle?.({ kind: "status", text: "กำลังเชื่อมต่อ Gemini Live 4 ใหม่..." });
          setTimeout(() => {
            if (!this.closed) {
              void this._openSocket({ isReconnect: true }).catch(() => {
                if (!this.closed) this.onStateChange?.("closed");
              });
            }
          }, 300);
          return;
        }
        this.onStateChange?.("closed");
      });

      ws.on("error", (err) => {
        clearTimeout(setupTimer);
        const cleanMsg = redactLiveSecrets(err?.message || "WebSocket error");
        if (!settled) {
          finishErr(new Error(cleanMsg));
        } else if (!this.closed) {
          this.onSubtitle?.({ kind: "status", text: `Gemini Live ขัดข้องชั่วคราว: ${cleanMsg}` });
        }
      });
    });
  }

  buildSetupPayload(isReconnect = false) {
    const modelName = this.model.startsWith("models/") ? this.model : `models/${this.model}`;
    const generationConfig = {
      temperature: 0.1,
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: this.voice,
          },
        },
      },
    };
    if (!this._disableThinkingConfig && this.thinkingLevel && this.thinkingLevel !== "OFF") {
      generationConfig.thinkingConfig = {
        thinkingLevel: this.thinkingLevel,
      };
    }

    const contextWindowCompression =
      !this._disableCompressionThresholds && this.contextTriggerTokens > 0 && this.contextTargetTokens > 0
        ? {
            triggerTokens: this.contextTriggerTokens,
            slidingWindow: {
              targetTokens: this.contextTargetTokens,
            },
          }
        : {
            slidingWindow: {},
          };

    return {
      model: modelName,
      generationConfig,
      systemInstruction: {
        parts: [
          {
            text: buildGeminiLiveSystemInstruction({
              callerMeta: this.callerMeta,
              language: this.language,
              isNewCaller: this.isNewCaller,
              initialContext: this.initialContext,
            }),
          },
        ],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: isReconnect && this.resumptionHandle ? { handle: this.resumptionHandle } : {},
      contextWindowCompression,
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
          prefixPaddingMs: 80,
          silenceDurationMs: 280,
        },
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      },
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    };
  }

  _sendSetup(isReconnect = false) {
    this._sendJson({ setup: this.buildSetupPayload(isReconnect) });
  }

  _triggerInitialGreeting() {
    const langLabel = LANGUAGE_LABELS[this.language || "th"] || "ภาษาไทย (Thai)";
    const nameHint = this.callerMeta?.name ? `ลูกค้าชื่อคุณ${this.callerMeta.name}` : "ยังไม่ทราบชื่อลูกค้า";
    const prompt =
      `[สายโทรศัพท์เชื่อมต่อแล้ว] เริ่มทักทายผู้โทรสั้นๆ เป็นกันเองทันทีด้วย${langLabel} (${nameHint}) ` +
      "แนะนำตัวว่าเป็นจาร์วิสจากบีซีเอไอแอคเคาท์ แล้วถามว่ามีอะไรให้ช่วยดูแลครับ (1–2 ประโยคสั้นกระชับ)";
    this._sendJson({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: prompt }] }],
        turnComplete: true,
      },
    });
  }

  _sendJson(obj) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _flushUserTranscript() {
    const text = this.userTurnBuf.trim();
    if (!text) return;
    this.userTurnBuf = "";
    if (!Array.isArray(this.recentUserTurns)) this.recentUserTurns = [];
    this.recentUserTurns = [...this.recentUserTurns.slice(-2), text.slice(0, 120)];
    this.onSubtitle?.({ kind: "user", text });
  }

  _flushBotTranscript() {
    const text = this.botTurnBuf.trim();
    if (!text) return;
    this.botTurnBuf = "";
    this.onSubtitle?.({ kind: "bot", text });
  }

  _handleServerMessage(msg) {
    if (msg.usageMetadata) {
      this._recordUsageMetadata(msg.usageMetadata);
    }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }

    if (msg.goAway) {
      // Server asks to renew connection soon; close triggers transparent handle resumption
      if (!this.closed && this.resumptionHandle) {
        try { this.ws?.close(); } catch {}
      }
      return;
    }

    if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
      this.lastActivityAtMs = Date.now();
      this._flushUserTranscript();
      this.onSubtitle?.({ kind: "status", text: "Gemini Live 4 กำลังค้นหาจากสมอง BC..." });
      void this._handleToolCalls(msg.toolCall.functionCalls);
      return;
    }

    const sc = msg.serverContent;
    if (!sc) return;

    // True Full-Duplex Barge-In: caller spoke while AI was speaking -> flush outbound RTP queue immediately!
    if (sc.interrupted) {
      this.lastActivityAtMs = Date.now();
      this.botSpeaking = false;
      this.resampler.downRemainder = Buffer.alloc(0);
      this.resampler.downTailSamples = [];
      this.onFlushAudio?.();
      this._flushBotTranscript();
      this.onSubtitle?.({ kind: "status", text: "ผู้โทรพูดแทรก (Full-Duplex) • กำลังฟัง..." });
    }

    // Live caller speech transcription
    if (sc.inputTranscription?.text) {
      this.lastActivityAtMs = Date.now();
      this.userTurnBuf += sc.inputTranscription.text;
      const liveText = this.userTurnBuf.trim();
      if (liveText) {
        this.onSubtitle?.({ kind: "partial", text: liveText });
      }
    }

    // Live AI audio output (24kHz PCM16 -> 8kHz PCMU)
    if (sc.modelTurn?.parts && Array.isArray(sc.modelTurn.parts)) {
      if (this.userTurnBuf.trim()) {
        this._flushUserTranscript();
      }
      for (const part of sc.modelTurn.parts) {
        const inline = part?.inlineData;
        if (inline?.data && String(inline.mimeType || "").toLowerCase().startsWith("audio/pcm")) {
          this.lastActivityAtMs = Date.now();
          if (!this.botSpeaking) {
            this.botSpeaking = true;
            this.onSubtitle?.({ kind: "status", text: "Gemini Live 4 กำลังพูด (Full-Duplex)..." });
          }
          const pcm24 = Buffer.from(inline.data, "base64");
          const pcmu8 = downsample24kPcmTo8kPcmu(pcm24, this.resampler);
          if (pcmu8.length > 0) {
            this.usageStats.downlinkAudioBytes += pcmu8.length;
            this.onAudioFromJarvis?.(pcmu8);
          }
        }
      }
    }

    // Live AI speech transcription
    if (sc.outputTranscription?.text) {
      this.lastActivityAtMs = Date.now();
      this.botTurnBuf += sc.outputTranscription.text;
    }

    if (sc.turnComplete) {
      this.lastActivityAtMs = Date.now();
      this._flushUserTranscript();
      this._flushBotTranscript();
      if (this.botSpeaking) {
        this.botSpeaking = false;
        this.onSubtitle?.({ kind: "done" });
      }
    }
  }

  async _handleToolCalls(functionCalls) {
    const responses = [];
    for (const fc of functionCalls) {
      if (this.closed) return;
      this.usageStats.toolCallsCount += 1;
      const result = await executeBrainToolCall(fc.name, fc.args || {}, {
        brainStore: this.brainStore,
        jarvisUrl: this.jarvisUrl,
        language: this.language,
        recentContext: Array.isArray(this.recentUserTurns) ? this.recentUserTurns.slice(-2).join(" | ") : "",
        callerMeta: this.callerMeta,
        brainCharBudget: this.brainCharBudget,
        onSubtitle: this.onSubtitle,
        onLanguageDetected: (lang) => {
          this.language = lang;
          this.onLanguageDetected?.(lang);
        },
      });
      responses.push({
        id: fc.id,
        name: fc.name,
        response: result,
      });
    }
    if (!this.closed && responses.length > 0) {
      this._sendJson({
        toolResponse: {
          functionResponses: responses,
        },
      });
    }
  }

  /**
   * True Full-Duplex uplink: streams caller's 8kHz PCMU continuously to Gemini Live 4
   * as 16kHz PCM16 (40ms chunks) even while AI is actively speaking so barge-in works instantaneously.
   */
  sendPcmu(pcmuPayload) {
    if (this.closed || !this.ready || !pcmuPayload || pcmuPayload.length === 0) return;
    this.usageStats.uplinkAudioBytes += pcmuPayload.length;
    const pcm16 = upsample8kPcmuTo16kPcm(pcmuPayload, this.resampler);
    if (pcm16.length === 0) return;

    this.uplinkQueue.push(pcm16);
    this.uplinkBytes += pcm16.length;

    if (this.uplinkBytes >= this.UPLINK_CHUNK_BYTES) {
      const merged = Buffer.concat(this.uplinkQueue, this.uplinkBytes);
      this.uplinkQueue = [];
      this.uplinkBytes = 0;
      this._sendJson({
        realtimeInput: {
          audio: {
            mimeType: "audio/pcm;rate=16000",
            data: merged.toString("base64"),
          },
        },
      });
    }
  }

  async pushLanguage(language, isNewCaller = false, notifyChat = false, _initialContext = null, _pendingConfirm = null, callerMeta = null) {
    if (this.closed) return false;
    if (language && VALID_LANGUAGES.has(language)) {
      this.language = language;
    }
    this.isNewCaller = Boolean(isNewCaller);
    if (callerMeta && typeof callerMeta === "object") {
      this.callerMeta = { ...(this.callerMeta || {}), ...callerMeta };
    }
    if (!this.ready) return true;

    const hints = [];
    if (notifyChat && this.language) {
      hints.push(`ให้เปลี่ยนภาษาการสนทนาเป็น ${LANGUAGE_LABELS[this.language] || this.language} ทันทีตั้งแต่ประโยคถัดไป`);
    }
    if (callerMeta?.name) {
      hints.push(`ทราบชื่อลูกค้าแล้วคือ คุณ${callerMeta.name} ห้ามถามชื่อซ้ำ`);
    }
    if (hints.length > 0) {
      this._sendJson({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: `[อัปเดตข้อมูลสาย] ${hints.join(" • ")}` }] }],
          turnComplete: notifyChat,
        },
      });
    }
    return true;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this._stopGuardTimer();
    this._flushUserTranscript();
    this._flushBotTranscript();
    this.uplinkQueue = [];
    this.uplinkBytes = 0;
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
  }
}
