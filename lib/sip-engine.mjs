import crypto from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeCallTranscript } from "./call-analyzer.mjs";
import {
  calculateCallCost,
  evaluateGeminiBudget,
  formatMicroThb,
  getCostGuardConfig,
  parseDecimalToScaledInt,
  VALID_THINKING_LEVELS,
} from "./call-cost.mjs";
import { CallMemoryStore, normalizePhone } from "./call-memory.mjs";
import { CallRecorder } from "./call-recorder.mjs";
import { CallShield } from "./call-shield.mjs";
import { cleanCustomerName, CrmStore, isPlausibleCustomerName, LANGUAGE_LABELS, VALID_LANGUAGES } from "./crm-store.mjs";
import { decodeMuLawSample } from "./g711.mjs";
import { GeminiLiveCallSession } from "./gemini-live-bridge.mjs";
import { GeminiSpendLedger } from "./gemini-spend-ledger.mjs";
import { JarvisCallSession } from "./jarvis-bridge.mjs";

const VALID_AI_VOICE_MODES = new Set(["jarvis", "gemini_live"]);
const VALID_TTS_PROVIDERS = new Set(["elevenlabs", "omnivoice"]);

function calcPcmuLevel(buf) {
  if (!buf || buf.length === 0) return 0;
  let sumSq = 0;
  const step = buf.length >= 80 ? 2 : 1;
  let count = 0;
  for (let i = 0; i < buf.length; i += step) {
    const s = decodeMuLawSample(buf[i]) / 32768;
    sumSq += s * s;
    count++;
  }
  const rms = Math.sqrt(sumSq / Math.max(count, 1));
  return Math.min(100, Math.round(rms * 320));
}

export function extractCallerNameFromText(text, prevBotText = "") {
  const s = String(text || "").trim();
  if (!s) return null;
  // Explicit Thai patterns: "ผมชื่อสมชายครับ", "เรียกผมว่าเบิร์ดก็ได้", "ชื่อว่าลุงจืด"
  // Lookbehind (?<![ก-๙]) prevents matching inside Thai words like "เชื่อม..." ("เ-ชื่อ-ม") or "เชื่อว่า..." ("เ-ชื่อว่า").
  const thMatch = s.match(
    /(?:ผมชื่อว่า|ดิฉันชื่อว่า|หนูชื่อว่า|ฉันชื่อว่า|พี่ชื่อว่า|ผมชื่อ|ดิฉันชื่อ|หนูชื่อ|ฉันชื่อ|พี่ชื่อ|เรียกผมว่า|เรียกพี่ว่า|เรียกหนูว่า|เรียกฉันว่า|(?<![ก-๙])(?:ชื่อว่า|เรียกว่า|ชื่อเล่นว่า|ชื่อเล่น|ชื่อ))\s*([ก-๙a-zA-Z]{2,20})/
  );
  if (thMatch && thMatch[1]) {
    const cand = cleanCustomerName(thMatch[1]);
    if (isPlausibleCustomerName(cand, { explicit: true })) {
      const isSelfIntro = /^(?:ผม|ดิฉัน|หนู|ฉัน|พี่|เรียก(?:ผม|พี่|หนู|ฉัน))/.test(thMatch[0]);
      return { name: cand, explicit: isSelfIntro };
    }
  }
  const enMatch = s.match(/(?:my name is|i am|i'm|call me)\s+([A-Za-z]{2,20})/i);
  if (enMatch && enMatch[1]) {
    const cand = enMatch[1].trim();
    if (isPlausibleCustomerName(cand, { explicit: true })) return { name: cand, explicit: true };
  }
  // Short direct answer right after AI asked for the caller's name (e.g. "ลุงจืดครับ", "สมชาย")
  if (prevBotText && /(?:ขอเรียกคุณชื่อ|ขอเรียกชื่อ|ขอทราบชื่อ|ชื่อเล่นว่าอะไร|ชื่ออะไรดี|ชื่ออะไรครับ|เรียกคุณว่าอะไร|may i have your name|what(?:'s| is) your name)/i.test(prevBotText)) {
    const shortMatch = s.match(/^(?:ผม|ดิฉัน|หนู|ฉัน|พี่|คุณ)?\s*([ก-๙a-zA-Z]{2,18})(?:\s*(?:ครับผม|นะครับ|นะคะ|ครับ|ค่ะ|คะ|คับ|ก็ได้))?$/);
    if (shortMatch && shortMatch[1]) {
      const cand = cleanCustomerName(shortMatch[1]);
      if (isPlausibleCustomerName(cand, { explicit: false }) && !/^(?:ไม่|ขอ|อยาก|มี|ทำ|ราคา|เบอร์|และ|แล้ว|แต่|หรือ|ถ้า|คือ|เอ่อ|อัน|มัน|นี่|นั่น|คุณ|เจ๊)/.test(cand)) {
        return { name: cand, explicit: false };
      }
    }
  }
  return null;
}

function detectLiveCallSignal(messages) {
  const callerTexts = (messages || []).filter((m) => m.role === "caller").map((m) => String(m.text || ""));
  if (callerTexts.length === 0) return null;
  const full = callerTexts.join(" ");
  const recent = callerTexts.slice(-2).join(" ");

  const frustratedRe = /(?:หงุดหงิด|ช้ามาก|รอนาน|ไม่เข้าใจ|งง|ไม่ได้เรื่อง|พัง|แย่|รำคาญ|คุยไม่รู้เรื่อง|โกรธ|โมโห|เสียเวลา)/i;
  const positiveRe = /(?:ดีเลย|เยี่ยม|ขอบคุณ|สุดยอด|เข้าท่า|โอเคเลย|สบายใจ|ดีครับ|ดีมาก|น่ารัก|ชอบเลย|เข้าใจแล้ว)/i;
  const highBuyRe = /(?:ราคาเท่าไหร่|ราคา|แพ็กเกจ|ทดลองใช้|เดโม|demo|ซื้อ|สมัคร|ติดตั้ง|เสนอราคา|โทรกลับ|ติดต่อกลับ|กี่บาท|ใช้ได้ไหม|ร้านผม|บริษัทผม|หลายสาขา)/i;
  const medBuyRe = /(?:ทำอะไรได้|มีระบบ|รองรับ|สต็อก|บัญชี|ภาษี|คอมมิชชั่น|สาขา|ออนไลน์|คลาวด์)/i;

  const isFrustrated = frustratedRe.test(recent) || frustratedRe.test(full);
  const isPositive = positiveRe.test(recent);
  const highBuy = highBuyRe.test(full);
  const medBuy = medBuyRe.test(full);

  const sentiment = isFrustrated ? "frustrated" : isPositive ? "positive" : "neutral";
  const buyingIntent = highBuy ? "high" : medBuy ? "medium" : "none";

  let label = "กำลังสนทนา";
  let tone = "idle";
  if (isFrustrated) {
    label = "เริ่มกังวล/หงุดหงิด";
    tone = "danger";
  } else if (highBuy) {
    label = "สนใจซื้อสูง";
    tone = "in";
  } else if (medBuy) {
    label = "กำลังพิจารณา";
    tone = "held";
  } else if (isPositive) {
    label = "คุยสบายใจ";
    tone = "in";
  }

  return {
    sentiment,
    buyingIntent,
    label,
    tone,
    updatedAt: new Date().toISOString(),
  };
}

function randId(len = 12) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString("hex").slice(0, len);
}

function md5(str) {
  return crypto.createHash("md5").update(str).digest("hex");
}

function getLocalIpFallback() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) {
        return net.address;
      }
    }
  }
  return "127.0.0.1";
}

function parseSipMessage(raw) {
  const sepIdx = raw.indexOf("\r\n\r\n");
  const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  const body = sepIdx >= 0 ? raw.slice(sepIdx + 4) : "";
  const lines = head.split(/\r?\n/);
  const startLine = lines[0] || "";
  const headers = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers.push({
        name: line.slice(0, colon).trim(),
        lower: line.slice(0, colon).trim().toLowerCase(),
        value: line.slice(colon + 1).trim(),
      });
    }
  }
  return { startLine, headers, body };
}

function getHeader(msg, name) {
  const low = name.toLowerCase();
  const h = msg.headers.find((x) => x.lower === low);
  return h ? h.value : "";
}

function getHeaders(msg, name) {
  const low = name.toLowerCase();
  return msg.headers.filter((x) => x.lower === low).map((x) => x.value);
}

function parseAuthParams(val) {
  const params = {};
  const re = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g;
  let m;
  while ((m = re.exec(val)) !== null) {
    params[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return params;
}

function buildDigestHeader({ method, uri, username, password, challenge }) {
  const realm = challenge.realm || "";
  const nonce = challenge.nonce || "";
  const algorithm = (challenge.algorithm || "MD5").toUpperCase();
  const qop = challenge.qop || "";
  const opaque = challenge.opaque || "";

  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const cnonce = randId(8);
  const nc = "00000001";
  const qopList = qop.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

  let response;
  let qopPart = "";
  if (qopList.includes("auth")) {
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    qopPart = `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }
  const opaquePart = opaque ? `, opaque="${opaque}"` : "";
  return `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}", algorithm=${algorithm}${qopPart}${opaquePart}`;
}

function parseCallerInfo(headerVal) {
  const nameMatch = headerVal.match(/^\s*"?([^"<]+?)"?\s*</);
  const uriMatch = headerVal.match(/<([^>]+)>/);
  const uri = uriMatch ? uriMatch[1] : headerVal.split(";")[0].trim();
  const userMatch = uri.match(/sip:([^@;>]+)/i);
  const number = userMatch ? userMatch[1] : uri;
  const displayName = nameMatch ? nameMatch[1].trim() : "";
  return { number, displayName, uri };
}

function parseSdpRtp(sdp) {
  if (!sdp) return { ip: null, port: null };
  const ipMatch = sdp.match(/^c=IN IP4 (\S+)/m);
  const portMatch = sdp.match(/^m=audio (\d+) /m);
  return {
    ip: ipMatch ? ipMatch[1] : null,
    port: portMatch ? Number(portMatch[1]) : null,
  };
}

function buildSdp(localIp, rtpPort, direction = "sendrecv") {
  const sid = Math.floor(Date.now() / 1000);
  return [
    "v=0",
    `o=- ${sid} ${sid} IN IP4 ${localIp}`,
    "s=YalecomConsole",
    `c=IN IP4 ${localIp}`,
    "t=0 0",
    `m=audio ${rtpPort} RTP/AVP 0 8 101`,
    "a=rtpmap:0 PCMU/8000",
    "a=rtpmap:8 PCMA/8000",
    "a=rtpmap:101 telephone-event/8000",
    "a=fmtp:101 0-16",
    `a=${direction}`,
  ].join("\r\n") + "\r\n";
}

function extractUri(headerVal) {
  const m = headerVal.match(/<([^>]+)>/);
  return m ? m[1] : headerVal.split(";")[0].trim();
}

function ensureToTag(toHdr, tag) {
  if (/;tag=/i.test(toHdr)) return toHdr;
  return `${toHdr};tag=${tag}`;
}

export class SipEngine extends EventEmitter {
  constructor(config) {
    super();
    this.host = config.host;
    this.failoverHost = config.failoverHost || "";
    this.port = Number(config.port || 5060);
    this.user = config.user;
    this.password = config.password;
    const rawMaxLines = Number(config.maxLines ?? 0);
    this.unlimitedLines = !(Number.isFinite(rawMaxLines) && rawMaxLines > 0);
    this.minVisibleLines = Math.max(1, Number(config.minVisibleLines || 5));
    this.maxLines = this.unlimitedLines ? 0 : Math.floor(rawMaxLines);
    this.jarvisUrl = config.jarvisUrl || "http://127.0.0.1:7861";
    this.jarvisAdminUrl =
      config.jarvisAdminUrl ||
      String(this.jarvisUrl).replace(/^(https?:\/\/(?:127\.0\.0\.1|localhost)):7861(\/.*)?$/i, "$1:7860");
    this.autoAnswerAi = config.autoAnswerAi !== false;
    this.brainStore = config.brainStore || null;
    this.geminiLiveApiKey = String(config.geminiLiveApiKey || "").trim();
    this.geminiLiveModel = String(config.geminiLiveModel || "gemini-4-live").trim() || "gemini-4-live";
    this.geminiLiveVoice = String(config.geminiLiveVoice || "Orus").trim() || "Orus";
    this.settingsPath = config.settingsPath || path.resolve(process.cwd(), "data", "runtime-settings.json");
    const envMode = String(config.aiVoiceMode || "jarvis").trim().toLowerCase();
    const persisted = this._loadRuntimeSettings();
    const persistedMode = persisted.aiVoiceMode;
    const initialMode = VALID_AI_VOICE_MODES.has(persistedMode)
      ? persistedMode
      : VALID_AI_VOICE_MODES.has(envMode)
        ? envMode
        : "jarvis";
    this.aiVoiceMode = initialMode === "gemini_live" && !this.geminiLiveApiKey ? "jarvis" : initialMode;
    const rawPersistedTts = String(persisted.ttsProvider || "").trim().toLowerCase();
    const envTts = String(config.ttsProvider || "").trim().toLowerCase();
    this._hasPersistedTtsProvider = VALID_TTS_PROVIDERS.has(rawPersistedTts);
    this.ttsProvider = this._hasPersistedTtsProvider
      ? rawPersistedTts
      : VALID_TTS_PROVIDERS.has(envTts)
        ? envTts
        : "elevenlabs";
    this.ttsSwitching = false;
    this.ttsTargetProvider = null;
    this.ttsAvailable = {
      elevenlabs: true,
      omnivoice: true,
      omnivoiceLoaded: false,
      quotaFallbackActive: false,
    };
    this._ttsSyncedOnce = false;
    this._ttsSyncTimer = null;
    this.costGuardEnv = config.env || process.env;
    this.costGuardOverrides = {
      ...(persisted.costGuard && typeof persisted.costGuard === "object" ? persisted.costGuard : {}),
      ...(config.costGuard && typeof config.costGuard === "object" ? config.costGuard : {}),
    };
    this.costGuard = getCostGuardConfig(this.costGuardEnv, this.costGuardOverrides);
    this.postCallQaMode = String(config.postCallQaMode || "ollama").trim().toLowerCase();
    this.ollamaBaseUrl = config.ollamaBaseUrl || "https://ollama.com";
    this.ollamaModel = config.ollamaModel || "deepseek-v4.1-flash";
    this.ollamaApiKey = config.ollamaApiKey || "";

    this.resolvedIp = null;
    this.localIp = getLocalIpFallback();
    this.localPort = this.port;
    this.sock = null;
    this.started = false;

    this.trunk = {
      status: "connecting", // connecting | registered | error
      host: this.host,
      ip: null,
      port: this.port,
      user: this.user,
      lastRegisterAt: null,
      expires: 120,
      error: null,
    };

    this.regCallId = `${randId(16)}@yalecom`;
    this.regTag = randId(8);
    this.regCseq = 1;
    this.regTimer = null;
    this.keepAliveTimer = null;
    this.nextRtpPort = 20000;

    const initialCount = this.unlimitedLines ? this.minVisibleLines : this.maxLines;
    this.lines = Array.from({ length: initialCount }, (_, i) => this.createEmptyLine(i + 1));
    this.history = [];
    this.memory = new CallMemoryStore();
    this.spendLedger = new GeminiSpendLedger(config.spendLedgerPath);
    this.spendLedger.backfillFromLogs(this.memory.listCallLogs(10000));
    this.crm = new CrmStore();
    this.shield = new CallShield({
      storePath: config.shieldStorePath,
      envWhitelist: config.shieldWhitelist || "",
    });
    for (const caller of this.memory.listRecentCallers(50)) {
      if (caller.phone && !this.crm.getCustomer(caller.phone)) {
        this.crm.upsertCustomer({ phone: caller.phone, tier: caller.totalCalls >= 3 ? "regular" : "new" });
      }
    }
    this.activeAudioLine = null;
  }

  acquireFreeLine(requestedLineId = null) {
    if (requestedLineId) {
      const target = this.lines[requestedLineId - 1];
      return target && target.state === "idle" ? target : null;
    }
    const existing = this.lines.find((l) => l.state === "idle");
    if (existing) return existing;
    if (!this.unlimitedLines && this.lines.length >= this.maxLines) {
      return null;
    }
    const nextId = this.lines.length + 1;
    const created = this.createEmptyLine(nextId);
    this.lines.push(created);
    return created;
  }

  trimTrailingIdleLines() {
    const floor = this.unlimitedLines ? this.minVisibleLines : this.maxLines;
    while (this.lines.length > floor && this.lines[this.lines.length - 1]?.state === "idle") {
      this.lines.pop();
    }
  }

  createEmptyLine(lineId) {
    return {
      lineId,
      state: "idle", // idle | ringing_in | dialing | ringing_out | connected | held
      direction: null, // inbound | outbound
      remoteNumber: "",
      remoteName: "",
      startedAt: null,
      connectedAt: null,
      muted: false,
      held: false,
      aiActive: false,
      aiEngine: null, // jarvis | gemini_live | null
      aiTranscript: "",
      aiPartial: "",
      aiStatus: "",
      liveMessages: [],
      liveSignal: null,
      callerTotalCalls: 0,
      callerHasHistory: false,
      sessionId: null,
      crmName: "",
      crmCompany: "",
      crmTier: null,
      crmOpenTickets: 0,
      language: null,
      pendingLanguageConfirm: null,
      isNewCaller: false,
      // internal SIP dialog state (stripped before sending to client)
      _dialog: null,
    };
  }

  _loadRuntimeSettings() {
    try {
      if (this.settingsPath && fs.existsSync(this.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsPath, "utf8"));
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch {}
    return {};
  }

  _saveRuntimeSettings() {
    if (!this.settingsPath) return;
    try {
      fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
      fs.writeFileSync(
        this.settingsPath,
        JSON.stringify(
          {
            aiVoiceMode: this.aiVoiceMode,
            ttsProvider: this.ttsProvider,
            costGuard: this.costGuardOverrides,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
    } catch {}
  }

  getInFlightGeminiMicroThb() {
    let total = 0n;
    for (const line of this.lines) {
      if (line.state === "idle" || line.aiEngine !== "gemini_live") continue;
      const fn = line._dialog?._jarvis?.getCurrentCostMicroThb;
      if (typeof fn === "function") {
        try {
          const val = BigInt(fn.call(line._dialog._jarvis) || 0n);
          if (val > 0n) total += val;
        } catch {}
      }
    }
    return total;
  }

  getGeminiBudgetStatus(now = new Date()) {
    const logs = this.memory.listCallLogs(10000);
    return evaluateGeminiBudget(logs, {
      env: this.costGuardEnv,
      config: this.costGuard,
      now,
      inFlightMicroThb: this.getInFlightGeminiMicroThb(),
      ledgerEntries: this.spendLedger.getEntries(),
    });
  }

  _computeEffectivePerCallBudgetMicro(budgetStatus) {
    let cap = this.costGuard.perCallBudgetMicroThb;
    if (this.costGuard.dailyBudgetMicroThb > 0n) {
      const rem = BigInt(budgetStatus?.dailyRemainingMicroThb || "0");
      cap = cap > 0n ? (rem < cap ? rem : cap) : rem;
    }
    if (this.costGuard.monthlyBudgetMicroThb > 0n) {
      const rem = BigInt(budgetStatus?.monthlyRemainingMicroThb || "0");
      cap = cap > 0n ? (rem < cap ? rem : cap) : rem;
    }
    return cap > 0n ? cap : 1n;
  }

  setCostGuard(patch = {}) {
    if (!patch || typeof patch !== "object") {
      return { ok: false, error: "ข้อมูลตั้งค่าคุมงบไม่ถูกต้อง" };
    }
    const nextOverrides = { ...this.costGuardOverrides };

    for (const field of ["dailyBudgetThb", "monthlyBudgetThb", "perCallBudgetThb"]) {
      if (patch[field] === undefined) continue;
      const raw = String(patch[field]).trim();
      if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
        return { ok: false, error: `ยอดงบ ${field} ต้องเป็นตัวเลขไม่ติดลบ เช่น 100.00 หรือ 0` };
      }
      const parsed = parseDecimalToScaledInt(raw, 6, -1n);
      if (parsed < 0n) {
        return { ok: false, error: `ยอดงบ ${field} ต้องไม่ติดลบ` };
      }
      nextOverrides[field] = raw;
    }

    const intSpecs = [
      { key: "maxCallDurationSec", min: 30, max: 7200, allowZero: true, label: "เวลาสนทนาสูงสุด (วินาที)" },
      { key: "idleTimeoutSec", min: 15, max: 1800, allowZero: true, label: "เวลาเงียบตัดสาย (วินาที)" },
      { key: "contextTriggerTokens", min: 2000, max: 128000, allowZero: false, label: "Trigger Tokens บีบอัดบริบท" },
      { key: "contextTargetTokens", min: 1000, max: 127500, allowZero: false, label: "Target Tokens หลังบีบอัด" },
      { key: "brainCharBudget", min: 400, max: 4000, allowZero: false, label: "งบตัวอักษรคลังสมอง" },
    ];
    for (const spec of intSpecs) {
      if (patch[spec.key] === undefined) continue;
      const n = Number(patch[spec.key]);
      if (!Number.isFinite(n) || !Number.isInteger(n)) {
        return { ok: false, error: `${spec.label} ต้องเป็นจำนวนเต็ม` };
      }
      if (spec.allowZero && n === 0) {
        nextOverrides[spec.key] = 0;
        continue;
      }
      if (n < spec.min || n > spec.max) {
        return { ok: false, error: `${spec.label} ต้องอยู่ระหว่าง ${spec.min} ถึง ${spec.max}${spec.allowZero ? " (หรือ 0 เพื่อปิด)" : ""}` };
      }
      nextOverrides[spec.key] = n;
    }

    if (patch.thinkingLevel !== undefined) {
      const lvl = String(patch.thinkingLevel || "").trim().toUpperCase();
      if (!VALID_THINKING_LEVELS.has(lvl)) {
        return { ok: false, error: "ระดับ Thinking ไม่ถูกต้อง (รองรับ MINIMAL, LOW, MEDIUM, HIGH, OFF)" };
      }
      nextOverrides.thinkingLevel = lvl;
    }

    if (patch.creditExpiresOn !== undefined) {
      const exp = String(patch.creditExpiresOn === null ? "" : patch.creditExpiresOn).trim();
      if (exp === "" || exp === "0" || exp.toUpperCase() === "NONE") {
        nextOverrides.creditExpiresOn = "";
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
        nextOverrides.creditExpiresOn = exp;
      } else {
        return { ok: false, error: "วันหมดอายุเครดิตต้องอยู่ในรูปแบบ YYYY-MM-DD (หรือ 0 เพื่อปิด)" };
      }
    }

    const candidate = getCostGuardConfig(this.costGuardEnv, nextOverrides);
    if (candidate.contextTargetTokens >= candidate.contextTriggerTokens) {
      return { ok: false, error: "Target Tokens ต้องน้อยกว่า Trigger Tokens" };
    }

    this.costGuardOverrides = nextOverrides;
    this.costGuard = candidate;
    this._saveRuntimeSettings();
    this.emitState();
    return { ok: true, geminiBudget: this.getGeminiBudgetStatus() };
  }

  publicState() {
    return {
      trunk: this.trunk,
      autoAnswerAi: this.autoAnswerAi,
      aiVoiceMode: this.aiVoiceMode,
      ttsProvider: this.ttsProvider,
      ttsSwitching: Boolean(this.ttsSwitching),
      ttsTargetProvider: this.ttsTargetProvider || null,
      ttsAvailable: this.ttsAvailable,
      geminiLiveAvailable: Boolean(this.geminiLiveApiKey),
      geminiLiveModel: this.geminiLiveModel,
      geminiBudget: this.getGeminiBudgetStatus(),
      jarvisUrl: this.jarvisUrl,
      activeAudioLine: this.activeAudioLine,
      unlimitedLines: this.unlimitedLines,
      maxLines: this.maxLines,
      lines: this.lines.map(({ _dialog, ...rest }) => rest),
      history: this.history.slice(0, 30),
      callers: this.memory.listRecentCallers(25),
      callLogs: this.memory.listCallLogs(40),
      crm: this.crm.publicState(),
      shield: this.shield.publicState(),
    };
  }

  emitState() {
    this.emit("state", this.publicState());
  }

  addHistory(entry) {
    this.history.unshift({
      id: randId(10),
      at: new Date().toISOString(),
      ...entry,
    });
    if (this.history.length > 50) this.history.length = 50;
  }

  async start() {
    if (this.started) return;
    this.started = true;

    try {
      const res = await dns.lookup(this.host);
      this.resolvedIp = res.address;
      this.trunk.ip = res.address;
    } catch (err) {
      this.trunk.status = "error";
      this.trunk.error = `DNS error: ${err.message}`;
      this.emitState();
      return;
    }

    this.sock = dgram.createSocket("udp4");
    this.sock.on("message", (buf, rinfo) => {
      this.handleSipMessage(buf.toString("utf8"), rinfo);
    });

    // Real-time audio level telemetry (150ms) + silent-prank auto-hangup check every ~3s
    if (!this.meterTimer) {
      let lastHadActive = false;
      let tickCount = 0;
      this.meterTimer = setInterval(() => {
        tickCount++;
        const levels = {};
        let hasActive = false;
        const nowMs = Date.now();
        const checkSilentPrank = tickCount % 20 === 0 && this.shield?.config?.enabled && this.shield.config.silentPrankSec > 0;
        for (const line of this.lines) {
          if (line.state === "connected" && line._dialog) {
            hasActive = true;
            const inLvl = line._dialog._inLevel || 0;
            const outLvl = line._dialog._outLevel || 0;
            levels[line.lineId] = { in: inLvl, out: outLvl };
            // Smooth decay toward 0 between RTP bursts
            line._dialog._inLevel = Math.floor(inLvl * 0.45);
            line._dialog._outLevel = Math.floor(outLvl * 0.45);

            if (
              checkSilentPrank &&
              line.aiActive &&
              line.direction === "inbound" &&
              line.connectedAt &&
              !line._dialog._silentPrankCut &&
              (nowMs - line.connectedAt) / 1000 >= this.shield.config.silentPrankSec
            ) {
              const hasCallerSpeech =
                Boolean(line.aiPartial) ||
                (line.liveMessages || []).some((m) => m.role === "caller" && String(m.text || "").trim().length > 0);
              const normPhone = normalizePhone(line.remoteNumber);
              const isWhitelisted = normPhone && this.shield.whitelist.has(normPhone);
              if (!hasCallerSpeech && !isWhitelisted) {
                line._dialog._silentPrankCut = true;
                console.warn(`[CallShield] Line ${line.lineId} silent prank (${this.shield.config.silentPrankSec}s, 0 caller speech) -> auto hangup`);
                this.hangup(line.lineId, { silentPrank: true });
              }
            }
          }
        }
        if (hasActive || lastHadActive) {
          lastHadActive = hasActive;
          this.emit("meter", levels);
        }
      }, 150);
      this.meterTimer.unref?.();
    }
    this.sock.on("error", (err) => {
      this.trunk.status = "error";
      this.trunk.error = err.message;
      this.emitState();
    });

    await new Promise((resolve) => {
      this.sock.once("error", () => {
        // Fallback if port 5060 is already in use
        this.sock.bind(0, "0.0.0.0", resolve);
      });
      this.sock.bind(this.port, "0.0.0.0", resolve);
    });

    this.localPort = this.sock.address().port;
    this.localIp = await this.detectOutboundIp(this.resolvedIp, this.port);
    console.log(`[SIP] Listening UDP ${this.localIp}:${this.localPort} -> ${this.host} (${this.resolvedIp}:${this.port})`);

    this.sendRegister();
    this.regTimer = setInterval(() => this.sendRegister(), 110_000);
    this.keepAliveTimer = setInterval(() => this.sendOptions(), 30_000);
    void this.syncTtsWithJarvis();
    let ttsSyncAttempts = 0;
    this._ttsSyncTimer = setInterval(() => {
      ttsSyncAttempts += 1;
      if (this._ttsSyncedOnce || ttsSyncAttempts >= 6) {
        clearInterval(this._ttsSyncTimer);
        this._ttsSyncTimer = null;
        return;
      }
      void this.syncTtsWithJarvis();
    }, 5_000);
    this._ttsSyncTimer.unref?.();
  }

  async detectOutboundIp(targetIp, targetPort) {
    return new Promise((resolve) => {
      const s = dgram.createSocket("udp4");
      s.connect(targetPort, targetIp, () => {
        const addr = s.address();
        s.close();
        resolve(addr.address || getLocalIpFallback());
      });
      s.on("error", () => {
        s.close();
        resolve(getLocalIpFallback());
      });
    });
  }

  stop() {
    if (this.regTimer) clearInterval(this.regTimer);
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    if (this._ttsSyncTimer) {
      clearInterval(this._ttsSyncTimer);
      this._ttsSyncTimer = null;
    }
    for (const line of this.lines) {
      this.cleanupRtp(line);
    }
    if (this.sock) {
      try { this.sock.close(); } catch {}
    }
    this.started = false;
  }

  sendRaw(msg) {
    if (!this.sock || !this.resolvedIp) return;
    this.sock.send(Buffer.from(msg, "utf8"), this.port, this.resolvedIp);
  }

  sendOptions() {
    const branch = `z9hG4bK${randId(10)}`;
    const msg = [
      `OPTIONS sip:${this.host} SIP/2.0`,
      `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=${branch};rport`,
      "Max-Forwards: 70",
      `From: <sip:${this.user}@${this.host}>;tag=${randId(8)}`,
      `To: <sip:${this.host}>`,
      `Call-ID: ${randId(14)}@${this.localIp}`,
      "CSeq: 1 OPTIONS",
      `Contact: <sip:${this.user}@${this.localIp}:${this.localPort}>`,
      "User-Agent: YalecomConsole/1.0",
      "Content-Length: 0",
    ].join("\r\n") + "\r\n\r\n";
    this.sendRaw(msg);
  }

  sendRegister(authHeader = null, authHeaderName = "Authorization") {
    const branch = `z9hG4bK${randId(10)}`;
    const cseq = this.regCseq++;
    const lines = [
      `REGISTER sip:${this.host} SIP/2.0`,
      `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=${branch};rport`,
      "Max-Forwards: 70",
      `From: <sip:${this.user}@${this.host}>;tag=${this.regTag}`,
      `To: <sip:${this.user}@${this.host}>`,
      `Call-ID: ${this.regCallId}`,
      `CSeq: ${cseq} REGISTER`,
      `Contact: <sip:${this.user}@${this.localIp}:${this.localPort};transport=udp>`,
      "Expires: 180",
      "User-Agent: YalecomConsole/1.0",
      "Allow: INVITE, ACK, CANCEL, OPTIONS, BYE, REFER, NOTIFY, INFO, UPDATE",
    ];
    if (authHeader) lines.push(`${authHeaderName}: ${authHeader}`);
    lines.push("Content-Length: 0");
    this.sendRaw(lines.join("\r\n") + "\r\n\r\n");
  }

  async reregister() {
    if (!this.sock || !this.resolvedIp) {
      this.started = false;
      await this.start();
      return;
    }
    this.trunk.status = "connecting";
    this.trunk.error = null;
    this.emitState();
    this.sendRegister();
  }

  async openRtpSocket(line) {
    this.cleanupRtp(line);
    const rtpSock = dgram.createSocket("udp4");
    let bound = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const port = this.nextRtpPort;
      this.nextRtpPort = this.nextRtpPort >= 30000 ? 20000 : this.nextRtpPort + 2;
      try {
        await new Promise((resolve, reject) => {
          const onErr = (e) => reject(e);
          rtpSock.once("error", onErr);
          rtpSock.bind(port, "0.0.0.0", () => {
            rtpSock.removeListener("error", onErr);
            resolve();
          });
        });
        bound = true;
        break;
      } catch {
        // try next even port
      }
    }
    if (!bound) {
      await new Promise((resolve) => rtpSock.bind(0, "0.0.0.0", resolve));
    }

    const rtpPort = rtpSock.address().port;
    const dlg = line._dialog;
    dlg.rtpSocket = rtpSock;
    dlg.rtpPort = rtpPort;
    dlg.rtpSeq = Math.floor(Math.random() * 65535);
    dlg.rtpTs = Math.floor(Math.random() * 0xffffffff);
    dlg.rtpSsrc = crypto.randomBytes(4).readUInt32BE(0);
    // Outbound 20ms RTP jitter/pacing buffer (eliminates burst/gap stuttering on phone lines)
    dlg.rtpQueue = [];
    dlg.rtpQueuedBytes = 0;
    dlg.rtpSpeaking = false;
    dlg.rtpFirstQueuedAt = 0;
    dlg.rtpEmptyTicks = 0;
    dlg.rtpPacerTimer = null;
    dlg._recorder = line.sessionId ? new CallRecorder(line.sessionId) : null;
    this.startRtpPacer(line);

    rtpSock.on("message", (pkt) => {
      if (pkt.length <= 12) return;
      if (line.held) return;
      const v = (pkt[0] >> 6) & 0x03;
      if (v !== 2) return;
      const pt = pkt[1] & 0x7f;
      if (pt !== 0 && pt !== 8) return; // PCMU (0) or PCMA (8)
      const cc = pkt[0] & 0x0f;
      const hasExt = (pkt[0] & 0x10) !== 0;
      let offset = 12 + cc * 4;
      if (hasExt && pkt.length >= offset + 4) {
        const extLen = pkt.readUInt16BE(offset + 2) * 4;
        offset += 4 + extLen;
      }
      if (offset >= pkt.length) return;
      const payload = pkt.subarray(offset);
      if (dlg._recorder) dlg._recorder.writeCallerPcmu(payload);
      const lvl = calcPcmuLevel(payload);
      if (lvl > (dlg._inLevel || 0)) dlg._inLevel = lvl;
      if (line.aiActive && dlg._jarvis) {
        dlg._jarvis.sendPcmu(payload);
      }
      this.emit("rtp", { lineId: line.lineId, pt, payload });
    });

    return rtpPort;
  }

  cleanupRtp(line) {
    this.stopRtpPacer(line);
    if (line._dialog?._jarvis) {
      void line._dialog._jarvis.close();
      line._dialog._jarvis = null;
    }
    if (line._dialog?.rtpSocket) {
      try { line._dialog.rtpSocket.close(); } catch {}
      line._dialog.rtpSocket = null;
    }
  }

  startRtpPacer(line) {
    const dlg = line._dialog;
    if (!dlg || dlg.rtpPacerTimer) return;
    const FRAME_BYTES = 160; // 20ms @ 8kHz G.711 PCMU
    const getPrebufferBytes = () =>
      line.aiEngine === "gemini_live" ? FRAME_BYTES * 2 : FRAME_BYTES * 5; // 40ms Full-Duplex / 100ms J.A.R.V.I.S
    const SILENCE_FRAME = Buffer.alloc(FRAME_BYTES, 0xff);
    const INTERVAL_NS = 20_000_000n;
    let nextTickNs = process.hrtime.bigint() + INTERVAL_NS;
    let closed = false;

    const sendRawFrame = (payload, marker = false) => {
      if (!dlg.rtpSocket || !dlg.remoteRtpIp || !dlg.remoteRtpPort) return;
      const pkt = Buffer.allocUnsafe(12 + payload.length);
      pkt[0] = 0x80; // V=2, P=0, X=0, CC=0
      pkt[1] = marker ? 0x80 : 0x00; // M bit + PT=0 (PCMU)
      dlg.rtpSeq = (dlg.rtpSeq + 1) & 0xffff;
      pkt.writeUInt16BE(dlg.rtpSeq, 2);
      dlg.rtpTs = (dlg.rtpTs + payload.length) >>> 0;
      pkt.writeUInt32BE(dlg.rtpTs, 4);
      pkt.writeUInt32BE(dlg.rtpSsrc, 8);
      payload.copy(pkt, 12);
      dlg.rtpSocket.send(pkt, dlg.remoteRtpPort, dlg.remoteRtpIp);
    };

    const popFrame = () => {
      const out = Buffer.alloc(FRAME_BYTES, 0xff); // pre-filled with PCMU silence for clean tail padding
      let filled = 0;
      while (filled < FRAME_BYTES && dlg.rtpQueue.length > 0) {
        const head = dlg.rtpQueue[0];
        const take = Math.min(head.length, FRAME_BYTES - filled);
        head.copy(out, filled, 0, take);
        filled += take;
        if (take === head.length) {
          dlg.rtpQueue.shift();
        } else {
          dlg.rtpQueue[0] = head.subarray(take);
        }
        dlg.rtpQueuedBytes = Math.max(0, dlg.rtpQueuedBytes - take);
      }
      return out;
    };

    const tick = () => {
      if (closed || !dlg.rtpSocket) return;
      const nowNs = process.hrtime.bigint();
      if (line.state === "connected" && dlg.remoteRtpIp && dlg.remoteRtpPort) {
        if (line.muted || line.held) {
          sendRawFrame(SILENCE_FRAME, false);
        } else {
          let marker = false;
          if (!dlg.rtpSpeaking) {
            const waitedMs = dlg.rtpFirstQueuedAt ? Date.now() - dlg.rtpFirstQueuedAt : 0;
            const prebufferBytes = getPrebufferBytes();
            if (dlg.rtpQueuedBytes >= prebufferBytes || (dlg.rtpQueuedBytes >= FRAME_BYTES && waitedMs >= 80)) {
              dlg.rtpSpeaking = true;
              marker = true;
            }
          }
          if (dlg.rtpSpeaking && dlg.rtpQueuedBytes > 0) {
            dlg.rtpEmptyTicks = 0;
            const frame = popFrame();
            const outLvl = calcPcmuLevel(frame);
            if (outLvl > (dlg._outLevel || 0)) dlg._outLevel = outLvl;
            if (dlg._recorder) dlg._recorder.writeAgentPcmu(frame);
            sendRawFrame(frame, marker);
            this.emit("rtp", { lineId: line.lineId, pt: 0, payload: frame });
          } else if (dlg.rtpSpeaking) {
            dlg.rtpEmptyTicks = (dlg.rtpEmptyTicks || 0) + 1;
            sendRawFrame(SILENCE_FRAME, false);
            if (dlg.rtpEmptyTicks >= 10) {
              dlg.rtpSpeaking = false;
              dlg.rtpFirstQueuedAt = 0;
              dlg.rtpEmptyTicks = 0;
            }
          } else {
            dlg.rtpEmptyTicks = 0;
            sendRawFrame(SILENCE_FRAME, false);
          }
        }
      }
      nextTickNs += INTERVAL_NS;
      // Re-sync if OS event loop paused > 100ms to prevent catch-up bursts
      if (nextTickNs < nowNs - 100_000_000n) {
        nextTickNs = nowNs + INTERVAL_NS;
      }
      const delayMs = Math.max(1, Number((nextTickNs - process.hrtime.bigint()) / 1_000_000n));
      dlg.rtpPacerTimer = setTimeout(tick, delayMs);
    };

    dlg._stopRtpPacer = () => {
      closed = true;
      if (dlg.rtpPacerTimer) {
        clearTimeout(dlg.rtpPacerTimer);
        dlg.rtpPacerTimer = null;
      }
    };
    dlg.rtpPacerTimer = setTimeout(tick, 20);
  }

  stopRtpPacer(line) {
    const dlg = line?._dialog;
    if (!dlg) return;
    if (typeof dlg._stopRtpPacer === "function") {
      dlg._stopRtpPacer();
      dlg._stopRtpPacer = null;
    } else if (dlg.rtpPacerTimer) {
      clearTimeout(dlg.rtpPacerTimer);
      dlg.rtpPacerTimer = null;
    }
    dlg.rtpQueue = [];
    dlg.rtpQueuedBytes = 0;
    dlg.rtpSpeaking = false;
    dlg.rtpFirstQueuedAt = 0;
    dlg.rtpEmptyTicks = 0;
  }

  clearRtpQueue(lineId) {
    const line = this.lines[lineId - 1];
    const dlg = line?._dialog;
    if (!dlg) return;
    dlg.rtpQueue = [];
    dlg.rtpQueuedBytes = 0;
    dlg.rtpSpeaking = false;
    dlg.rtpFirstQueuedAt = 0;
    dlg.rtpEmptyTicks = 0;
  }

  sendRtpAudio(lineId, pcmuPayload) {
    const line = this.lines[lineId - 1];
    if (!line || line.muted || line.held) return;
    if (line.state !== "connected") return;
    const dlg = line._dialog;
    if (!dlg?.rtpSocket || !dlg.remoteRtpIp || !dlg.remoteRtpPort) return;
    if (!pcmuPayload || pcmuPayload.length === 0) return;

    if (!dlg.rtpQueue) dlg.rtpQueue = [];
    const buf = Buffer.from(pcmuPayload);
    if (dlg.rtpQueuedBytes === 0) {
      dlg.rtpFirstQueuedAt = Date.now();
    }
    dlg.rtpQueue.push(buf);
    dlg.rtpQueuedBytes = (dlg.rtpQueuedBytes || 0) + buf.length;

    // Cap buffer at 12 seconds (96,000 bytes @ 8kHz) to prevent runaway lag
    const MAX_QUEUE_BYTES = 96_000;
    while (dlg.rtpQueuedBytes > MAX_QUEUE_BYTES && dlg.rtpQueue.length > 1) {
      const dropped = dlg.rtpQueue.shift();
      dlg.rtpQueuedBytes -= dropped.length;
    }
  }

  resetLine(line, endStatus = "answered", { cancelled = false, silentPrank = false } = {}) {
    const phone = line.remoteNumber;
    const direction = line.direction;
    const sessionId = line.sessionId;
    const dur = line.connectedAt ? Math.round((Date.now() - line.connectedAt) / 1000) : 0;
    const recInfo = line._dialog?._recorder ? line._dialog._recorder.finish() : null;
    if (line._dialog) line._dialog._recorder = null;
    const usageSummary =
      typeof line._dialog?._jarvis?.getUsageSummary === "function"
        ? line._dialog._jarvis.getUsageSummary()
        : null;
    const usedEngine = line.aiEngine || usageSummary?.engine || "jarvis";
    const usedTtsProvider = usedEngine === "jarvis" ? line._dialog?._ttsProvider || this.ttsProvider : null;
    const costUsage =
      usedEngine === "jarvis"
        ? { ...(usageSummary || {}), ttsProvider: usedTtsProvider }
        : usageSummary;
    let endedSession = null;
    if (phone && sessionId) {
      const existingSess = this.memory.getSession(phone, sessionId);
      const handedOffGemini = line._dialog?._handedOffGemini || null;
      let callCost = calculateCallCost({
        engine: usedEngine,
        durationSec: dur,
        messages: existingSess?.messages || line.liveMessages || [],
        usage: costUsage,
      });
      if (handedOffGemini?.cost && usedEngine !== "gemini_live") {
        const gMicro = BigInt(handedOffGemini.cost.totalMicroThb || "0");
        const jMicro = BigInt(callCost.totalMicroThb || "0");
        const combinedMicro = gMicro + jMicro;
        callCost = {
          ...callCost,
          engine: "gemini_live+jarvis",
          totalMicroThb: combinedMicro.toString(),
          totalThb: formatMicroThb(combinedMicro, 2),
          totalThbExact: formatMicroThb(combinedMicro, 4),
          items: [
            ...(handedOffGemini.cost.items || []).filter((i) => i.key !== "local_ai"),
            ...(callCost.items || []),
          ],
        };
      }
      endedSession = this.memory.endSession(phone, sessionId, dur, endStatus, recInfo, {
        aiEngine: handedOffGemini ? "gemini_live" : usedEngine,
        usage: handedOffGemini?.usage || usageSummary,
        cost: callCost,
      });
      if (usedEngine === "gemini_live" && !handedOffGemini) {
        this.spendLedger.record({
          sessionId,
          startedAt: existingSess?.startedAt || line.startedAt || new Date().toISOString(),
          microThb: callCost.totalMicroThb,
          engine: "gemini_live",
        });
      }
    }
    if (direction === "inbound" && phone) {
      this.shield.recordCallEnded(phone, { durationSec: dur, cancelled, silentPrank });
    }
    this.cleanupRtp(line);
    const idx = line.lineId - 1;
    this.lines[idx] = this.createEmptyLine(line.lineId);
    this.trimTrailingIdleLines();
    if (this.activeAudioLine === line.lineId) {
      this.activeAudioLine = null;
    }
    this.emitState();

    if (endedSession && endedSession.messages?.length > 0) {
      void this.runPostCallAnalysis(phone, sessionId, dur);
    }
  }

  async runPostCallAnalysis(phone, sessionId, durationSec) {
    const session = this.memory.getSession(phone, sessionId);
    if (!session || !session.messages?.length) {
      return { ok: false, error: "สายนี้ยังไม่มีข้อความถอดเสียงสำหรับวิเคราะห์" };
    }
    if (this.postCallQaMode === "antigravity") {
      // Queue for Antigravity local subscription cron (฿0 extra API cost; avoids Ollama Cloud HTTP 403)
      this.memory.setSessionAnalysis(phone, sessionId, "idle", null);
      this.emitState();
      return { ok: true, queued: "antigravity" };
    }
    if (!this.ollamaApiKey) {
      return { ok: false, error: "ยังไม่ได้ตั้งค่า OLLAMA_API_KEY สำหรับวิเคราะห์ QA" };
    }

    this.memory.setSessionAnalysis(phone, sessionId, "analyzing", null);
    this.emitState();

    const result = await analyzeCallTranscript({
      phone,
      messages: session.messages,
      durationSec: durationSec ?? session.durationSec ?? 0,
      baseUrl: this.ollamaBaseUrl,
      model: this.ollamaModel,
      apiKey: this.ollamaApiKey,
    });

    if (result && !result.error) {
      this.memory.setSessionAnalysis(phone, sessionId, "done", result);
      this.crm.applyPostCallAnalysis(phone, sessionId, result);
      this._refreshLineOpenTicketCounts();
      this.emitState();
      return { ok: true };
    }
    this.memory.setSessionAnalysis(phone, sessionId, "error", result);
    this.emitState();
    return { ok: false, error: result?.error || "วิเคราะห์ผล QA ไม่สำเร็จ" };
  }

  applyExternalQaAnalysis(phone, sessionId, rawAnalysis = {}) {
    const session = this.memory.getSession(phone, sessionId);
    if (!session) {
      return { ok: false, status: 404, error: "ไม่พบ sessionId ที่ระบุ" };
    }
    const clamp = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(1, Math.min(10, Math.round(n))) : 5;
    };
    const rawMi = rawAnalysis.missingInfo && typeof rawAnalysis.missingInfo === "object" ? rawAnalysis.missingInfo : null;
    const missingInfo =
      rawMi && (String(rawMi.title || "").trim() || String(rawMi.question || "").trim())
        ? {
            title: String(rawMi.title || rawMi.question || "").trim().slice(0, 140),
            question: String(rawMi.question || rawMi.title || "").trim().slice(0, 320),
            reason: String(rawMi.reason || "").trim().slice(0, 320),
            neededInfo: String(rawMi.neededInfo || "").trim().slice(0, 400),
            category: String(rawMi.category || "ข้อมูลจากสายลูกค้า").trim().slice(0, 60),
            priority: ["high", "medium", "low"].includes(rawMi.priority) ? rawMi.priority : "medium",
          }
        : null;

    const result = {
      analyzedAt: new Date().toISOString(),
      model: String(rawAnalysis.model || "antigravity").trim().slice(0, 60),
      csatScore: clamp(rawAnalysis.csatScore),
      aiQualityScore: clamp(rawAnalysis.aiQualityScore),
      sentiment: ["positive", "neutral", "negative", "urgent"].includes(rawAnalysis.sentiment)
        ? rawAnalysis.sentiment
        : "neutral",
      emotionLabel: String(rawAnalysis.emotionLabel || "ปกติ").slice(0, 60),
      emotionTrend: String(rawAnalysis.emotionTrend || "-").slice(0, 120),
      topic: String(rawAnalysis.topic || "สอบถามทั่วไป").slice(0, 140),
      callerName: String(rawAnalysis.callerName || "").trim().slice(0, 80),
      callerCompany: String(rawAnalysis.callerCompany || "").trim().slice(0, 120),
      summary: String(rawAnalysis.summary || "").slice(0, 800),
      resolved: Boolean(rawAnalysis.resolved),
      resolutionSteps: String(rawAnalysis.resolutionSteps || "").slice(0, 800),
      needsHumanFollowUp: Boolean(rawAnalysis.needsHumanFollowUp),
      urgency: ["low", "medium", "high"].includes(rawAnalysis.urgency) ? rawAnalysis.urgency : "low",
      buyingIntent: ["high", "medium", "low"].includes(rawAnalysis.buyingIntent) ? rawAnalysis.buyingIntent : "low",
      interestedModules: Array.isArray(rawAnalysis.interestedModules)
        ? rawAnalysis.interestedModules.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 6)
        : [],
      followUpAction: String(rawAnalysis.followUpAction || "").slice(0, 600),
      callbackAdvice: String(rawAnalysis.callbackAdvice || "").trim().slice(0, 1000),
      followUpMessage: String(rawAnalysis.followUpMessage || "").trim().slice(0, 1200),
      aiCoachingTip: String(rawAnalysis.aiCoachingTip || "").slice(0, 600),
      missingInfo,
      usage: { provider: "antigravity", model: "antigravity", inputTokens: 0, outputTokens: 0 },
    };

    this.memory.setSessionAnalysis(phone, sessionId, "done", result);
    this.crm.applyPostCallAnalysis(phone, sessionId, result);
    this._refreshLineOpenTicketCounts();
    this.emitState();
    return { ok: true, analysis: result };
  }

  _refreshLineOpenTicketCounts() {
    for (const l of this.lines) {
      l.crmOpenTickets = l.state !== "idle" && l.remoteNumber
        ? this.crm.getOpenTicketCount(l.remoteNumber)
        : 0;
    }
  }

  handleCallbackRequest(line, evt) {
    const { ticket, created, updated } = this.crm.createCallbackTicket({
      phone: evt.phone || line.remoteNumber,
      callbackPhone: evt.phone || line.remoteNumber,
      callerPhone: evt.callerPhone || line.remoteNumber,
      customerName: evt.name || line.crmName,
      company: evt.company || line.crmCompany,
      message: evt.message || "",
      sessionId: line.sessionId || null,
      lineId: line.lineId,
    });
    if (ticket.customerName && ticket.customerName !== line.crmName) {
      line.crmName = ticket.customerName;
    }
    if (ticket.company && !line.crmCompany) {
      line.crmCompany = ticket.company;
    }
    this._refreshLineOpenTicketCounts();
    if (created || updated) {
      this.emit("callback_ticket", ticket);
    }
    this.emitState();
    return ticket;
  }

  crmUpsertCustomer(input) {
    const cust = this.crm.upsertCustomer(input);
    this.emitState();
    return cust;
  }

  crmCreateTicket(input) {
    const ticket = this.crm.createTicket(input);
    this._refreshLineOpenTicketCounts();
    this.emitState();
    return ticket;
  }

  crmUpdateTicket(id, patch, actor = "") {
    const ticket = this.crm.updateTicket(id, patch, actor);
    this._refreshLineOpenTicketCounts();
    this.emitState();
    return ticket;
  }

  crmAcknowledgeTicket(id, actor = "พนักงาน") {
    const ticket = this.crm.acknowledgeTicket(id, actor);
    this._refreshLineOpenTicketCounts();
    this.emitState();
    return ticket;
  }

  crmCloseTicket(id, actor = "พนักงาน", note = "") {
    const ticket = this.crm.closeTicket(id, actor, note);
    this._refreshLineOpenTicketCounts();
    this.emitState();
    return ticket;
  }

  crmDeleteTicket(id) {
    this.crm.deleteTicket(id);
    this._refreshLineOpenTicketCounts();
    this.emitState();
  }

  shieldSetEnabled(enabled) {
    const res = this.shield.setEnabled(enabled);
    this.emitState();
    return res;
  }

  shieldBlockNumber(phone, reason = "บล็อกโดยผู้ดูแลระบบ", durationMin = 0) {
    const res = this.shield.blockNumber(phone, reason, durationMin);
    if (res.ok) {
      const norm = normalizePhone(phone);
      for (const l of this.lines) {
        if (l.state !== "idle" && normalizePhone(l.remoteNumber) === norm) {
          this.hangup(l.lineId);
        }
      }
      this.emitState();
    }
    return res;
  }

  shieldUnblockNumber(phone) {
    const res = this.shield.unblockNumber(phone);
    this.emitState();
    return res;
  }

  shieldAddWhitelist(phone, note = "") {
    const res = this.shield.addWhitelist(phone, note);
    this.emitState();
    return res;
  }

  shieldRemoveWhitelist(phone) {
    const res = this.shield.removeWhitelist(phone);
    this.emitState();
    return res;
  }

  shieldUpdateConfig(patch) {
    const res = this.shield.updateConfig(patch);
    this.emitState();
    return res;
  }

  async setLineLanguage(lineId, language) {
    const line = this.lines[lineId - 1];
    if (!line || line.state === "idle") return;
    const lang = language && VALID_LANGUAGES.has(language) ? language : null;
    line.language = lang;
    line.isNewCaller = !lang;
    if (line.remoteNumber) {
      this.crm.setCustomerLanguage(line.remoteNumber, lang);
    }
    if (line._dialog?._jarvis) {
      await line._dialog._jarvis.pushLanguage(lang, !lang, true);
    }
    this.emitState();
  }

  findLineByCallId(callId) {
    return this.lines.find((l) => l._dialog?.callId === callId);
  }

  handleSipMessage(raw, rinfo) {
    const msg = parseSipMessage(raw);
    if (!msg.startLine) return;

    if (msg.startLine.startsWith("SIP/2.0 ")) {
      this.handleSipResponse(msg);
    } else {
      this.handleSipRequest(msg, rinfo);
    }
  }

  handleSipResponse(msg) {
    const m = msg.startLine.match(/^SIP\/2\.0\s+(\d{3})\s*(.*)$/);
    if (!m) return;
    const code = Number(m[1]);
    const reason = m[2] || "";
    const cseqHdr = getHeader(msg, "CSeq");
    const cseqParts = cseqHdr.split(/\s+/);
    const cseqNum = Number(cseqParts[0] || 0);
    const method = (cseqParts[1] || "").toUpperCase();
    const callId = getHeader(msg, "Call-ID");

    if (method === "REGISTER") {
      if (code === 200) {
        this.trunk.status = "registered";
        this.trunk.lastRegisterAt = new Date().toISOString();
        this.trunk.error = null;
        this.emitState();
      } else if (code === 401 || code === 407) {
        const hdrIn = code === 401 ? "WWW-Authenticate" : "Proxy-Authenticate";
        const hdrOut = code === 401 ? "Authorization" : "Proxy-Authorization";
        const challenge = parseAuthParams(getHeader(msg, hdrIn));
        if (challenge.nonce) {
          const authVal = buildDigestHeader({
            method: "REGISTER",
            uri: `sip:${this.host}`,
            username: this.user,
            password: this.password,
            challenge,
          });
          this.sendRegister(authVal, hdrOut);
        }
      } else if (code >= 400) {
        this.trunk.status = "error";
        this.trunk.error = `REGISTER ${code} ${reason}`;
        this.emitState();
      }
      return;
    }

    if (method === "OPTIONS") return;

    const line = this.findLineByCallId(callId);
    if (!line || !line._dialog) return;
    const dlg = line._dialog;

    if (method === "INVITE") {
      const toHdr = getHeader(msg, "To") || dlg.toHdr;
      if (code === 100) return;
      if (code === 180 || code === 183) {
        line.state = "ringing_out";
        const rtp = parseSdpRtp(msg.body);
        if (rtp.ip && rtp.port) {
          dlg.remoteRtpIp = rtp.ip;
          dlg.remoteRtpPort = rtp.port;
        }
        this.emitState();
        return;
      }

      if (code === 401 || code === 407) {
        this.sendAck(dlg.reqUri, dlg.fromHdr, toHdr, callId, cseqNum, dlg.activeBranch);
        if (dlg.authAttempts >= 2) {
          this.addHistory({
            direction: line.direction,
            number: line.remoteNumber,
            status: "failed",
            durationSec: 0,
          });
          this.resetLine(line);
          return;
        }
        dlg.authAttempts++;
        const hdrIn = code === 401 ? "WWW-Authenticate" : "Proxy-Authenticate";
        const hdrOut = code === 401 ? "Authorization" : "Proxy-Authorization";
        const challenge = parseAuthParams(getHeader(msg, hdrIn));
        const authVal = buildDigestHeader({
          method: "INVITE",
          uri: dlg.reqUri,
          username: this.user,
          password: this.password,
          challenge,
        });
        dlg.cseq++;
        dlg.activeBranch = `z9hG4bK${randId(10)}`;
        dlg.authHeader = authVal;
        dlg.authHeaderName = hdrOut;
        this.sendInviteMsg(line);
        return;
      }

      if (code === 200) {
        const contact = getHeader(msg, "Contact");
        const targetUri = contact ? extractUri(contact) : dlg.reqUri;
        const recordRoutes = getHeaders(msg, "Record-Route").reverse();
        dlg.targetUri = targetUri;
        dlg.toHdr = toHdr;
        dlg.routes = recordRoutes;
        const rtp = parseSdpRtp(msg.body);
        if (rtp.ip && rtp.port) {
          dlg.remoteRtpIp = rtp.ip;
          dlg.remoteRtpPort = rtp.port;
        }
        this.sendAck(targetUri, dlg.fromHdr, toHdr, callId, cseqNum, `z9hG4bK${randId(10)}`, recordRoutes, dlg.authHeader, dlg.authHeaderName);

        if (line.state !== "connected" && line.state !== "held") {
          line.state = "connected";
          line.connectedAt = Date.now();
          this.activeAudioLine = line.lineId;
          this.emitState();
        }
        return;
      }

      if (code >= 400) {
        this.sendAck(dlg.reqUri, dlg.fromHdr, toHdr, callId, cseqNum, dlg.activeBranch);
        this.addHistory({
          direction: line.direction,
          number: line.remoteNumber,
          status: code === 486 ? "busy" : "failed",
          durationSec: 0,
        });
        this.resetLine(line);
      }
    }
  }

  handleSipRequest(msg, rinfo) {
    const m = msg.startLine.match(/^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/);
    if (!m) return;
    const method = m[1];
    const reqUri = m[2];
    const callId = getHeader(msg, "Call-ID");
    const fromHdr = getHeader(msg, "From");
    const toHdr = getHeader(msg, "To");
    const cseqHdr = getHeader(msg, "CSeq");
    const vias = getHeaders(msg, "Via");
    const recordRoutes = getHeaders(msg, "Record-Route");

    if (method === "OPTIONS") {
      this.sendSipReply(200, "OK", vias, fromHdr, ensureToTag(toHdr, randId(8)), callId, cseqHdr);
      return;
    }

    if (method === "INVITE") {
      const existing = this.findLineByCallId(callId);
      if (existing) {
        // Re-INVITE (e.g. session refresh or hold)
        const rtp = parseSdpRtp(msg.body);
        if (rtp.ip && rtp.port) {
          existing._dialog.remoteRtpIp = rtp.ip;
          existing._dialog.remoteRtpPort = rtp.port;
        }
        const sdp = buildSdp(this.localIp, existing._dialog.rtpPort, existing.held ? "sendonly" : "sendrecv");
        this.sendSipReply(200, "OK", vias, fromHdr, existing._dialog.toHdr, callId, cseqHdr, sdp, recordRoutes);
        return;
      }

      const caller = parseCallerInfo(getHeader(msg, "P-Asserted-Identity") || fromHdr);
      const normCaller = normalizePhone(caller.number);
      const activeCallsFromSamePhone = this.lines.filter(
        (l) => l.state !== "idle" && normalizePhone(l.remoteNumber) === normCaller
      ).length;
      const shieldCheck = this.shield.checkInboundInvite(caller.number, { activeCallsFromSamePhone });
      if (!shieldCheck.allowed) {
        console.warn(`[CallShield] Blocked inbound INVITE (${shieldCheck.rule} -> SIP ${shieldCheck.sipCode}): ${shieldCheck.reason}`);
        this.sendSipReply(
          shieldCheck.sipCode || 603,
          shieldCheck.sipReason || "Decline",
          vias,
          fromHdr,
          ensureToTag(toHdr, randId(8)),
          callId,
          cseqHdr
        );
        this.addHistory({
          direction: "inbound",
          number: caller.number,
          status: "blocked",
          durationSec: 0,
        });
        this.emitState();
        return;
      }

      const freeLine = this.acquireFreeLine();
      if (!freeLine) {
        this.sendSipReply(486, "Busy Here", vias, fromHdr, ensureToTag(toHdr, randId(8)), callId, cseqHdr);
        return;
      }

      const localTag = randId(8);
      const taggedTo = ensureToTag(toHdr, localTag);
      const rtp = parseSdpRtp(msg.body);
      const contact = getHeader(msg, "Contact");

      freeLine.state = "ringing_in";
      freeLine.direction = "inbound";
      freeLine.remoteNumber = caller.number;
      freeLine.remoteName = caller.displayName;
      freeLine.startedAt = Date.now();
      freeLine.connectedAt = null;
      freeLine.muted = false;
      freeLine.held = false;
      const existingBeforeCall = this.crm.getCustomer(caller.number);
      const startedMem = this.memory.startSession(caller.number, "inbound");
      const crmCust = this.crm.ensureCustomerOnCall(caller.number);
      freeLine.sessionId = startedMem?.sessionId || null;
      freeLine.callerTotalCalls = startedMem?.caller?.totalCalls || 1;
      freeLine.callerHasHistory = Boolean(
        this.memory.buildAiContextPrompt(caller.number, freeLine.sessionId)
      );
      freeLine.crmName = crmCust?.name || "";
      freeLine.crmCompany = crmCust?.company || "";
      freeLine.crmTier = crmCust?.tier || null;
      freeLine.crmOpenTickets = this.crm.getOpenTicketCount(caller.number);
      freeLine.language = crmCust?.preferredLanguage || "th";
      freeLine.isNewCaller = !existingBeforeCall || !crmCust?.preferredLanguage;
      freeLine._dialog = {
        callId,
        fromHdr,
        toHdr: taggedTo,
        vias,
        cseqHdr,
        reqUri,
        targetUri: contact ? extractUri(contact) : caller.uri,
        routes: recordRoutes,
        remoteRtpIp: rtp.ip,
        remoteRtpPort: rtp.port,
        rtpPort: null,
        rtpSocket: null,
        cseq: 1,
      };

      this.sendSipReply(100, "Trying", vias, fromHdr, taggedTo, callId, cseqHdr);
      this.sendSipReply(180, "Ringing", vias, fromHdr, taggedTo, callId, cseqHdr, "", recordRoutes);
      this.emitState();

      if (this.autoAnswerAi) {
        const lineIdToAnswer = freeLine.lineId;
        setTimeout(() => {
          void this.answerWithAi(lineIdToAnswer);
        }, 80);
      }
      return;
    }

    if (method === "ACK") {
      return;
    }

    if (method === "CANCEL") {
      const line = this.findLineByCallId(callId);
      this.sendSipReply(200, "OK", vias, fromHdr, toHdr, callId, cseqHdr);
      if (line && line.state === "ringing_in") {
        this.sendSipReply(487, "Request Terminated", line._dialog.vias, line._dialog.fromHdr, line._dialog.toHdr, callId, line._dialog.cseqHdr);
        this.addHistory({
          direction: "inbound",
          number: line.remoteNumber,
          status: "missed",
          durationSec: 0,
        });
        this.resetLine(line, "missed", { cancelled: true });
      }
      return;
    }

    if (method === "BYE") {
      const line = this.findLineByCallId(callId);
      this.sendSipReply(200, "OK", vias, fromHdr, toHdr, callId, cseqHdr);
      if (line) {
        const dur = line.connectedAt ? Math.round((Date.now() - line.connectedAt) / 1000) : 0;
        this.addHistory({
          direction: line.direction || "inbound",
          number: line.remoteNumber,
          status: "answered",
          durationSec: dur,
        });
        this.resetLine(line);
      }
    }
  }

  sendSipReply(code, reason, vias, fromHdr, toHdr, callId, cseqHdr, sdp = "", recordRoutes = []) {
    const lines = [`SIP/2.0 ${code} ${reason}`];
    for (const v of vias) lines.push(`Via: ${v}`);
    for (const rr of recordRoutes) lines.push(`Record-Route: ${rr}`);
    lines.push(`From: ${fromHdr}`);
    lines.push(`To: ${toHdr}`);
    lines.push(`Call-ID: ${callId}`);
    lines.push(`CSeq: ${cseqHdr}`);
    lines.push(`Contact: <sip:${this.user}@${this.localIp}:${this.localPort}>`);
    lines.push("User-Agent: YalecomConsole/1.0");
    if (sdp) {
      lines.push("Content-Type: application/sdp");
      lines.push(`Content-Length: ${Buffer.byteLength(sdp, "utf8")}`);
    } else {
      lines.push("Content-Length: 0");
    }
    this.sendRaw(lines.join("\r\n") + "\r\n\r\n" + sdp);
  }

  sendAck(reqUri, fromHdr, toHdr, callId, cseq, branch, routes = [], authHdr = null, authHdrName = "Authorization") {
    const lines = [
      `ACK ${reqUri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=${branch};rport`,
      "Max-Forwards: 70",
      `From: ${fromHdr}`,
      `To: ${toHdr}`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} ACK`,
    ];
    for (const r of routes) lines.push(`Route: ${r}`);
    if (authHdr) lines.push(`${authHdrName}: ${authHdr}`);
    lines.push("Content-Length: 0");
    this.sendRaw(lines.join("\r\n") + "\r\n\r\n");
  }

  sendInviteMsg(line) {
    const dlg = line._dialog;
    const sdp = buildSdp(this.localIp, dlg.rtpPort, line.held ? "sendonly" : "sendrecv");
    const lines = [
      `INVITE ${dlg.reqUri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=${dlg.activeBranch};rport`,
      "Max-Forwards: 70",
      `From: ${dlg.fromHdr}`,
      `To: ${dlg.toHdr}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.cseq} INVITE`,
      `Contact: <sip:${this.user}@${this.localIp}:${this.localPort}>`,
      "User-Agent: YalecomConsole/1.0",
      "Allow: INVITE, ACK, CANCEL, OPTIONS, BYE, REFER, NOTIFY, INFO, UPDATE",
      "Content-Type: application/sdp",
    ];
    if (dlg.authHeader) lines.push(`${dlg.authHeaderName}: ${dlg.authHeader}`);
    lines.push(`Content-Length: ${Buffer.byteLength(sdp, "utf8")}`);
    this.sendRaw(lines.join("\r\n") + "\r\n\r\n" + sdp);
  }

  sendDialogReq(line, method, extraHeaders = [], body = "") {
    const dlg = line._dialog;
    if (!dlg) return;
    dlg.cseq = (dlg.cseq || 1) + 1;
    const branch = `z9hG4bK${randId(10)}`;
    const lines = [
      `${method} ${dlg.targetUri || dlg.reqUri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=${branch};rport`,
      "Max-Forwards: 70",
      `From: ${line.direction === "inbound" ? dlg.toHdr : dlg.fromHdr}`,
      `To: ${line.direction === "inbound" ? dlg.fromHdr : dlg.toHdr}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.cseq} ${method}`,
    ];
    for (const r of dlg.routes || []) lines.push(`Route: ${r}`);
    for (const h of extraHeaders) lines.push(h);
    lines.push(`Content-Length: ${Buffer.byteLength(body, "utf8")}`);
    this.sendRaw(lines.join("\r\n") + "\r\n\r\n" + body);
  }

  async answer(lineId, { enableWebAudio = false } = {}) {
    const line = this.lines[lineId - 1];
    if (!line || line.state !== "ringing_in" || !line._dialog) return;

    const rtpPort = await this.openRtpSocket(line);
    const sdp = buildSdp(this.localIp, rtpPort, "sendrecv");
    const dlg = line._dialog;

    this.sendSipReply(200, "OK", dlg.vias, dlg.fromHdr, dlg.toHdr, dlg.callId, dlg.cseqHdr, sdp, dlg.routes);
    line.state = "connected";
    line.connectedAt = Date.now();
    if (enableWebAudio) {
      this.activeAudioLine = line.lineId;
    }
    this.emitState();
  }

  reject(lineId) {
    const line = this.lines[lineId - 1];
    if (!line || line.state !== "ringing_in" || !line._dialog) return;
    const dlg = line._dialog;
    this.sendSipReply(486, "Busy Here", dlg.vias, dlg.fromHdr, dlg.toHdr, dlg.callId, dlg.cseqHdr);
    this.addHistory({
      direction: "inbound",
      number: line.remoteNumber,
      status: "rejected",
      durationSec: 0,
    });
    this.resetLine(line);
  }

  async dial(number, requestedLineId = null) {
    const cleanNum = String(number || "").replace(/[^\d+*#]/g, "");
    if (!cleanNum) return { ok: false, error: "กรุณาระบุเบอร์โทรศัพท์" };

    const line = this.acquireFreeLine(requestedLineId);

    if (!line || line.state !== "idle") {
      const limitLabel = this.unlimitedLines ? "ไม่จำกัดคู่สาย" : `ใช้งานครบ ${this.maxLines} คู่สายแล้ว`;
      return { ok: false, error: `ไม่มีคู่สายว่างในขณะนี้ (${limitLabel})` };
    }

    const callId = `${randId(16)}@${this.localIp}`;
    const tag = randId(8);
    const reqUri = `sip:${cleanNum}@${this.host}`;

    line.state = "dialing";
    line.direction = "outbound";
    line.remoteNumber = cleanNum;
    line.remoteName = "";
    line.startedAt = Date.now();
    line.connectedAt = null;
    line.muted = false;
    line.held = false;
    const startedMem = this.memory.startSession(cleanNum, "outbound");
    line.sessionId = startedMem?.sessionId || null;
    line.callerTotalCalls = startedMem?.caller?.totalCalls || 1;
    line.callerHasHistory = Boolean(
      this.memory.buildAiContextPrompt(cleanNum, line.sessionId)
    );
    line._dialog = {
      callId,
      reqUri,
      targetUri: reqUri,
      fromHdr: `<sip:${this.user}@${this.host}>;tag=${tag}`,
      toHdr: `<sip:${cleanNum}@${this.host}>`,
      cseq: 1,
      activeBranch: `z9hG4bK${randId(10)}`,
      authAttempts: 0,
      authHeader: null,
      authHeaderName: "Authorization",
      routes: [],
      remoteRtpIp: null,
      remoteRtpPort: null,
      rtpPort: null,
      rtpSocket: null,
    };

    await this.openRtpSocket(line);
    this.sendInviteMsg(line);
    this.activeAudioLine = line.lineId;
    this.emitState();
    return { ok: true, lineId: line.lineId };
  }

  hangup(lineId, { silentPrank = false } = {}) {
    const line = this.lines[lineId - 1];
    if (!line || line.state === "idle") return;
    if (line.state === "ringing_in") {
      this.reject(lineId);
      return;
    }
    const dlg = line._dialog;
    if (line.state === "dialing" || line.state === "ringing_out") {
      const lines = [
        `CANCEL ${dlg.reqUri} SIP/2.0`,
        `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=${dlg.activeBranch};rport`,
        "Max-Forwards: 70",
        `From: ${dlg.fromHdr}`,
        `To: ${dlg.toHdr}`,
        `Call-ID: ${dlg.callId}`,
        `CSeq: ${dlg.cseq} CANCEL`,
        "Content-Length: 0",
      ];
      this.sendRaw(lines.join("\r\n") + "\r\n\r\n");
      this.addHistory({
        direction: "outbound",
        number: line.remoteNumber,
        status: "cancelled",
        durationSec: 0,
      });
      this.resetLine(line, "cancelled");
      return;
    }

    this.sendDialogReq(line, "BYE");
    const dur = line.connectedAt ? Math.round((Date.now() - line.connectedAt) / 1000) : 0;
    this.addHistory({
      direction: line.direction || "outbound",
      number: line.remoteNumber,
      status: silentPrank ? "blocked" : "answered",
      durationSec: dur,
    });
    this.resetLine(line, silentPrank ? "blocked" : "answered", { silentPrank });
  }

  toggleMute(lineId) {
    const line = this.lines[lineId - 1];
    if (!line || line.state !== "connected") return;
    line.muted = !line.muted;
    this.emitState();
  }

  toggleHold(lineId) {
    const line = this.lines[lineId - 1];
    if (!line || (line.state !== "connected" && line.state !== "held")) return;
    line.held = !line.held;
    line.state = line.held ? "held" : "connected";
    this.emitState();
  }

  sendDtmf(lineId, digit) {
    const line = this.lines[lineId - 1];
    if (!line || line.state !== "connected") return;
    const body = `Signal=${digit}\r\nDuration=160\r\n`;
    this.sendDialogReq(line, "INFO", ["Content-Type: application/dtmf-relay"], body);
  }

  setActiveAudioLine(lineId) {
    if (!lineId) {
      this.activeAudioLine = null;
      this.emitState();
      return;
    }
    if (lineId >= 1 && lineId <= this.lines.length) {
      const target = this.lines[lineId - 1];
      if (!target || target.aiActive) return;
      this.activeAudioLine = lineId;
      this.emitState();
    }
  }

  setAutoAnswerAi(enabled) {
    this.autoAnswerAi = Boolean(enabled);
    this.emitState();
  }

  setAiVoiceMode(mode) {
    const clean = String(mode || "").trim().toLowerCase();
    if (!VALID_AI_VOICE_MODES.has(clean)) {
      return { ok: false, error: "โหมดเสียง AI ไม่ถูกต้อง (รองรับ jarvis หรือ gemini_live)" };
    }
    if (clean === "gemini_live") {
      if (!this.geminiLiveApiKey) {
        return { ok: false, error: "ยังไม่ได้ตั้งค่า GEMINI_LIVE_API_KEY ในระบบ" };
      }
      const budget = this.getGeminiBudgetStatus();
      if (!budget.allowed) {
        if (budget.reason === "credit_expired") {
          return {
            ok: false,
            error: `เครดิตฟรีหมดอายุแล้วตั้งแต่ ${budget.creditExpiresOn} กรุณาใช้โหมด J.A.R.V.I.S หรืออัปเดตวันหมดอายุเครดิตใหม่เพื่อป้องกันการถูกเรียกเก็บเงิน`,
          };
        }
        const capDetail =
          budget.reason === "monthly_budget_exceeded"
            ? `รายเดือน (฿${budget.monthThb}/฿${budget.monthlyBudgetThb})`
            : `รายวัน (฿${budget.todayThb}/฿${budget.dailyBudgetThb})`;
        return {
          ok: false,
          error: `ค่าใช้จ่าย Gemini Live ถึงเพดาน${capDetail} แล้ว กรุณาใช้โหมด J.A.R.V.I.S หรือปรับเพิ่มงบประมาณ`,
        };
      }
    }
    this.aiVoiceMode = clean;
    this._saveRuntimeSettings();
    this.emitState();
    return { ok: true, mode: this.aiVoiceMode };
  }

  _applyJarvisTtsStatus(data) {
    if (!data || typeof data !== "object") return;
    this.ttsAvailable = {
      elevenlabs: Boolean(data.elevenlabsAvailable),
      omnivoice: Boolean(data.omnivoiceAvailable ?? true),
      omnivoiceLoaded: Boolean(data.omnivoiceLoaded),
      quotaFallbackActive: Boolean(data.quotaFallbackActive),
    };
  }

  async _fetchJarvisTts(method, bodyObj = null, timeoutMs = 4000) {
    const base = String(this.jarvisAdminUrl || this.jarvisUrl || "").replace(/\/+$/, "");
    if (!base) throw new Error("ไม่ได้กำหนด JARVIS_URL");
    const init = {
      method,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (bodyObj !== null) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(bodyObj);
    }
    const res = await fetch(`${base}/tts/provider`, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async syncTtsWithJarvis() {
    try {
      const info = await this._fetchJarvisTts("GET", null, 3500);
      this._applyJarvisTtsStatus(info);
      let desired = this.ttsProvider;
      if (!this._hasPersistedTtsProvider && VALID_TTS_PROVIDERS.has(info.provider)) {
        desired = info.provider;
        this.ttsProvider = desired;
        this._hasPersistedTtsProvider = true;
      } else if (desired === "elevenlabs" && !info.elevenlabsAvailable) {
        desired = "omnivoice";
        this.ttsProvider = desired;
      }

      if (info.provider !== desired) {
        const pushed = await this._fetchJarvisTts("POST", { provider: desired }, 45_000);
        this._applyJarvisTtsStatus(pushed);
        if (VALID_TTS_PROVIDERS.has(pushed.provider)) {
          this.ttsProvider = pushed.provider;
        }
      }
      this._ttsSyncedOnce = true;
      this.emitState();
      return { ok: true, provider: this.ttsProvider };
    } catch {
      return { ok: false };
    }
  }

  async setTtsProvider(provider) {
    let clean = String(provider || "").trim().toLowerCase();
    if (clean === "local") clean = "omnivoice";
    if (!VALID_TTS_PROVIDERS.has(clean)) {
      return { ok: false, error: "เสียงพูด AI ไม่ถูกต้อง (รองรับ elevenlabs หรือ omnivoice)" };
    }
    if (this.ttsSwitching) {
      return { ok: false, error: "กำลังสลับโมเดลเสียงพูดอยู่ กรุณารอสักครู่" };
    }
    this.ttsSwitching = true;
    this.ttsTargetProvider = clean;
    this.emitState();
    try {
      const data = await this._fetchJarvisTts("POST", { provider: clean }, 45_000);
      this._applyJarvisTtsStatus(data);
      this.ttsProvider = VALID_TTS_PROVIDERS.has(data.provider) ? data.provider : clean;
      this._hasPersistedTtsProvider = true;
      this._ttsSyncedOnce = true;
      this._saveRuntimeSettings();
      return { ok: true, provider: this.ttsProvider, ttsAvailable: this.ttsAvailable };
    } catch (err) {
      return { ok: false, error: `สลับเสียงพูดไม่สำเร็จ: ${err.message}` };
    } finally {
      this.ttsSwitching = false;
      this.ttsTargetProvider = null;
      this.emitState();
    }
  }

  async answerWithAi(lineId) {
    const line = this.lines[lineId - 1];
    if (!line || line.state !== "ringing_in") return;
    await this.answer(lineId);
    await this.attachAiToLine(lineId);
  }

  async attachAiToLine(lineId) {
    const line = this.lines[lineId - 1];
    if (!line || !line._dialog) return { ok: false, error: "ไม่พบคู่สายที่ใช้งานอยู่" };
    if (line.state === "held") return { ok: false, error: "กรุณากด 'คุยต่อ' ก่อนให้ AI รับช่วงต่อ" };
    if (line.state !== "connected") return { ok: false, error: "คู่สายยังไม่พร้อมเชื่อมต่อ AI" };
    if (line._dialog._jarvis) return { ok: true };

    const budgetStatus =
      this.aiVoiceMode === "gemini_live" && Boolean(this.geminiLiveApiKey)
        ? this.getGeminiBudgetStatus()
        : null;
    const budgetBlocked = Boolean(budgetStatus && !budgetStatus.allowed);
    if (budgetBlocked) {
      console.warn(
        `[SIP] Line ${lineId} Gemini Live budget exceeded (${budgetStatus.reason}) -> auto-fallback to J.A.R.V.I.S`
      );
      if (
        (budgetStatus.reason === "credit_expired" || budgetStatus.reason === "monthly_budget_exceeded") &&
        this.aiVoiceMode === "gemini_live"
      ) {
        this.aiVoiceMode = "jarvis";
        this._saveRuntimeSettings();
      }
    }
    const useGeminiLive = this.aiVoiceMode === "gemini_live" && Boolean(this.geminiLiveApiKey) && !budgetBlocked;
    const engineLabel = (eng) => (eng === "gemini_live" ? "Gemini Live 4" : "J.A.R.V.I.S");

    line.aiActive = true;
    line.aiEngine = useGeminiLive ? "gemini_live" : "jarvis";
    if (line._dialog) {
      line._dialog._ttsProvider = useGeminiLive ? null : this.ttsProvider;
    }
    if (!useGeminiLive && !this._ttsSyncedOnce) {
      void this.syncTtsWithJarvis();
    }
    if (this.activeAudioLine === lineId) {
      this.activeAudioLine = null;
    }
    line.aiTranscript = useGeminiLive
      ? "กำลังเชื่อมต่อ Gemini Live 4 (Full-Duplex)..."
      : budgetBlocked
        ? "งบ Gemini Live ถึงเพดาน • สลับใช้ J.A.R.V.I.S อัตโนมัติ..."
        : "กำลังเชื่อมต่อ J.A.R.V.I.S...";
    this.emitState();

    const memCtx = this.memory.buildAiContextPrompt(line.remoteNumber, line.sessionId);
    const crmCtx = this.crm.buildCrmPromptSnippet(line.remoteNumber);
    const cust = this.crm.getCustomer(line.remoteNumber);
    const prevRec = this.memory.getCaller(line.remoteNumber);
    const prevDoneSess = (prevRec?.sessions || []).find((s) => s.id !== line.sessionId && (s.analysis?.topic || s.messages?.length > 0));
    const lastTopic = prevDoneSess?.analysis?.topic || cust?.tags?.[cust.tags.length - 1] || "";
    const normalizedPhone = normalizePhone(line.remoteNumber);
    const rawCleanedCustName = cleanCustomerName(cust?.name || "");
    const cleanedCustName = isPlausibleCustomerName(rawCleanedCustName, { explicit: true }) ? rawCleanedCustName : "";
    if (cleanedCustName && cleanedCustName !== cust?.name) {
      try {
        this.crm.upsertCustomer({ phone: normalizedPhone, name: cleanedCustName });
        line.crmName = cleanedCustName;
      } catch {}
    } else if (!cleanedCustName && line.crmName && !isPlausibleCustomerName(line.crmName, { explicit: true })) {
      line.crmName = "";
    }
    const callerMeta = {
      phone: normalizedPhone,
      name: cleanedCustName,
      company: cust?.company || "",
      totalCalls: Math.max(Number(cust?.totalCalls || 0), Number(line.callerTotalCalls || 0)),
      lastTopic: String(lastTopic || "").slice(0, 80),
    };
    // J.A.R.V.I.S asks the language question in code (_lang_turn in jarvis/voice_agent.py); told to ask as well,
    // the LLM asked or switched on misheard words
    const languageChangeRule = "ห้ามเปลี่ยนภาษาหรือถามเรื่องเปลี่ยนภาษาเอง ระบบจะถามยืนยันกับลูกค้าเองเมื่อได้ยินภาษาอื่นชัดเจน";
    const langInstruction = line.isNewCaller
      ? `[สายใหม่ค่าเริ่มต้นภาษาไทย] คุยด้วยภาษาไทยเป็นค่าเริ่มต้นและแจ้งลูกค้าว่าคุยได้ทุกภาษา ${languageChangeRule}`
      : `[ภาษาของลูกค้า] ลูกค้าเบอร์เดิมใช้ ${LANGUAGE_LABELS[line.language || "th"]} กรุณาฟังและแปลคำตอบเป็น ${LANGUAGE_LABELS[line.language || "th"]} ${languageChangeRule}`;
    const initialContext = [langInstruction, crmCtx ? `[ข้อมูล CRM] ${crmCtx}` : "", memCtx || ""]
      .filter(Boolean)
      .join(" ")
      .slice(0, 700) || null;
    const geminiInitialContext = [crmCtx ? `[ข้อมูล CRM] ${crmCtx}` : "", memCtx || ""]
      .filter(Boolean)
      .join(" ")
      .slice(0, 700) || null;

    const buildSessionCallbacks = (eng, getSession) => {
      const isCurrent = () => Boolean(line._dialog && line._dialog._jarvis === getSession());
      return {
      onAudioFromJarvis: (pcmuPayload) => {
        if (!line.aiActive || line.state !== "connected" || !isCurrent()) return;
        this.sendRtpAudio(lineId, pcmuPayload);
      },
      onFlushAudio: () => {
        if (!isCurrent()) return;
        this.clearRtpQueue(lineId);
      },
      onLanguageDetected: (detectedLang) => {
        if (!isCurrent()) return;
        if (!VALID_LANGUAGES.has(detectedLang) || line.language === detectedLang) return;
        line.language = detectedLang;
        line.pendingLanguageConfirm = null;
        line.isNewCaller = false;
        this.crm.setCustomerLanguage(line.remoteNumber, detectedLang);
        this.emitState();
      },
      onSubtitle: (evt) => {
        if (!evt || !isCurrent()) return;
        if (evt.kind === "callback_request") {
          this.handleCallbackRequest(line, evt);
          return;
        }
        if (!line.aiActive) return;
        if (evt.kind === "partial" && evt.text) {
          line.aiPartial = evt.text;
          line.aiStatus = eng === "gemini_live" ? "ผู้โทรกำลังพูด (Full-Duplex)..." : "ผู้โทรกำลังพูด...";
          this.emitState();
          return;
        }
        if (evt.kind === "status" && evt.text) {
          line.aiStatus = evt.text;
          this.emitState();
          return;
        }
        if (evt.kind === "done") {
          line.aiStatus = eng === "gemini_live" ? "พร้อมรับฟัง (Full-Duplex)" : "พร้อมรับฟัง";
          line.aiPartial = "";
          this.emitState();
          return;
        }
        if (evt.kind === "caller_name" && evt.name) {
          const syncedName = cleanCustomerName(evt.name);
          if (syncedName && isPlausibleCustomerName(syncedName, { explicit: true }) && syncedName !== line.crmName) {
            line.crmName = syncedName;
            try {
              this.crm.upsertCustomer({ phone: line.remoteNumber, name: syncedName });
            } catch {}
            this.emitState();
          }
          return;
        }
        if ((evt.kind === "user" || evt.kind === "bot") && evt.text) {
          const role = evt.kind === "user" ? "caller" : "ai";
          const isFiller = Boolean(evt.filler);
          const prevBotMsg = (line.liveMessages || []).filter((m) => m.role === "ai").slice(-1)[0]?.text || "";
          if (!isFiller) {
            this.memory.appendMessage(line.remoteNumber, line.sessionId, role, evt.text);
            line.liveMessages = [
              ...(line.liveMessages || []).slice(-7),
              { at: new Date().toISOString(), role, text: evt.text },
            ];
          }
          if (evt.kind === "user") {
            line.aiPartial = "";
            line.aiStatus = "กำลังค้นหาคำตอบ...";
            line.liveSignal = detectLiveCallSignal(line.liveMessages);
            // Auto-capture (or explicitly correct) caller's name into CRM + sync to AI session immediately
            const detected = extractCallerNameFromText(evt.text, prevBotMsg);
            if (detected && detected.name && (!line.crmName || detected.explicit)) {
              line.crmName = detected.name;
              try {
                this.crm.upsertCustomer({ phone: line.remoteNumber, name: detected.name });
                const activeSess = getSession();
                void activeSess?.pushLanguage(line.language, false, false, null, null, {
                  ...(activeSess?.callerMeta || {}),
                  phone: normalizedPhone,
                  name: detected.name,
                });
              } catch {}
            }
          } else {
            line.aiStatus = isFiller
              ? "กำลังเช็กข้อมูล..."
              : eng === "gemini_live"
                ? "Gemini Live 4 กำลังพูด (Full-Duplex)..."
                : "J.A.R.V.I.S กำลังพูด...";
          }
          const prefix = evt.kind === "user" ? "ผู้โทร: " : `${engineLabel(eng)}: `;
          line.aiTranscript = `${prefix}${evt.text}`;
          this.emitState();
        }
      },
      onStateChange: (st) => {
        if (!isCurrent()) return;
        if (st === "failed" || st === "closed") {
          if (line.aiActive) {
            line.aiTranscript = `การเชื่อมต่อ ${engineLabel(eng)} สิ้นสุดลง`;
            this.emitState();
          }
        }
      },
    };
    };

    let handedOffToJarvis = false;
    const handoffGeminiToJarvis = async (geminiRef, reason, detail) => {
      if (handedOffToJarvis) return;
      if (line.state !== "connected" || !line._dialog || line._dialog._jarvis !== geminiRef) return;
      handedOffToJarvis = true;
      console.warn(`[SIP] Line ${lineId} Gemini Live budget handoff (${reason}): ${detail} -> switching seamlessly to J.A.R.V.I.S`);
      try {
        const gUsage = typeof geminiRef.getUsageSummary === "function" ? geminiRef.getUsageSummary() : null;
        const durSoFar = line.connectedAt ? Math.round((Date.now() - line.connectedAt) / 1000) : 0;
        const gCost = calculateCallCost({
          engine: "gemini_live",
          durationSec: durSoFar,
          messages: line.liveMessages || [],
          usage: gUsage,
        });
        line._dialog._handedOffGemini = { usage: gUsage, cost: gCost, reason };
        if (line.sessionId) {
          this.spendLedger.record({
            sessionId: line.sessionId,
            startedAt: line.startedAt || new Date().toISOString(),
            microThb: gCost.totalMicroThb,
            engine: "gemini_live",
          });
        }
      } catch {}

      const recentLines = (line.liveMessages || [])
        .slice(-4)
        .map((m) => `${m.role === "caller" ? "ลูกค้า" : "AI"}: ${String(m.text || "").slice(0, 120)}`)
        .join(" | ");
      const handoffContext = [
        initialContext || "",
        "[สลับมาใช้ J.A.R.V.I.S ต่อเนื่องกลางสาย ห้ามทักทายเปิดสายใหม่ ให้ฟังและตอบต่อเรื่องเดิมทันที]",
        recentLines ? `[บทสนทนาล่าสุดในสายนี้] ${recentLines}` : "",
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 900);

      const nextJarvis = createSession("jarvis", handoffContext, { skipGreeting: true });
      line._dialog._jarvis = nextJarvis;
      line.aiEngine = "jarvis";
      line.aiStatus = "ถึงงบ Gemini Live • กำลังสลับใช้ J.A.R.V.I.S ต่อในสายเดิม...";
      line.aiTranscript = `สลับใช้ J.A.R.V.I.S ต่อเนื่อง (${detail || reason})`;
      this.clearRtpQueue(lineId);
      this.emitState();
      try { void geminiRef.close(); } catch {}

      try {
        await nextJarvis.connect();
        if (line.aiActive && line._dialog?._jarvis === nextJarvis) {
          line.aiStatus = "พร้อมรับฟัง (J.A.R.V.I.S ต่อเนื่อง)";
          line.aiTranscript = "J.A.R.V.I.S รับช่วงดูแลต่อในสายเดิมแล้ว";
          this.emitState();
        }
      } catch (err) {
        console.warn(`[SIP] Line ${lineId} J.A.R.V.I.S handoff failed: ${err.message}`);
        if (line.state === "connected") {
          line.aiActive = false;
          line.aiEngine = null;
          line.aiStatus = `สลับไป J.A.R.V.I.S ไม่สำเร็จ: ${err.message}`;
          if (line._dialog) line._dialog._jarvis = null;
          this.emitState();
        }
      }
    };

    const createSession = (eng, overrideContext = null, opts = {}) => {
      let ref = null;
      const cbs = buildSessionCallbacks(eng, () => ref);
      if (eng === "gemini_live") {
        const effectivePerCallMicro = this._computeEffectivePerCallBudgetMicro(budgetStatus);
        ref = new GeminiLiveCallSession({
          lineId,
          apiKey: this.geminiLiveApiKey,
          model: this.geminiLiveModel,
          voice: this.geminiLiveVoice,
          brainStore: this.brainStore,
          jarvisUrl: this.jarvisUrl,
          initialContext: overrideContext || geminiInitialContext,
          callerMeta,
          language: line.language,
          isNewCaller: line.isNewCaller,
          contextTriggerTokens: this.costGuard.contextTriggerTokens,
          contextTargetTokens: this.costGuard.contextTargetTokens,
          thinkingLevel: this.costGuard.thinkingLevel,
          brainCharBudget: this.costGuard.brainCharBudget,
          maxCallDurationSec: this.costGuard.maxCallDurationSec,
          idleTimeoutSec: this.costGuard.idleTimeoutSec,
          perCallBudgetThb: formatMicroThb(effectivePerCallMicro, 6),
          onCostUpdate: () => {
            if (handedOffToJarvis) return;
            const st = this.getGeminiBudgetStatus();
            if (!st.allowed) {
              console.warn(
                `[SIP] Global Gemini Live budget reached mid-call (${st.reason}) -> switching active call & default mode to J.A.R.V.I.S without dropping`
              );
              if (this.aiVoiceMode === "gemini_live") {
                this.aiVoiceMode = "jarvis";
                this._saveRuntimeSettings();
              }
              void handoffGeminiToJarvis(ref, st.reason || "global_budget_exceeded", "ครบงบ Gemini Live • สลับเป็น J.A.R.V.I.S");
            }
          },
          onAutoHangup: ({ reason, detail }) => {
            if (reason === "per_call_budget_exceeded") {
              void handoffGeminiToJarvis(ref, reason, detail);
              return;
            }
            console.warn(`[SIP] Line ${lineId} Gemini Live auto-hangup (${reason}): ${detail}`);
            this.addHistory({
              direction: line.direction || "inbound",
              number: line.remoteNumber || "unknown",
              status: "answered",
              durationSec: line.connectedAt ? Math.round((Date.now() - line.connectedAt) / 1000) : 0,
            });
            this.hangup(lineId);
          },
          ...cbs,
        });
      } else {
        ref = new JarvisCallSession({
          lineId,
          jarvisUrl: this.jarvisUrl,
          initialContext: overrideContext || initialContext,
          callerMeta,
          language: line.language,
          isNewCaller: line.isNewCaller,
          skipGreeting: Boolean(opts.skipGreeting),
          ...cbs,
        });
      }
      return ref;
    };

    let activeEngine = useGeminiLive ? "gemini_live" : "jarvis";
    let session = createSession(activeEngine);
    line._dialog._jarvis = session;
    try {
      await session.connect();
      if (line.aiActive) {
        line.aiEngine = activeEngine;
        line.aiTranscript =
          activeEngine === "gemini_live"
            ? "Gemini Live 4 พร้อมคุยสด (Full-Duplex)"
            : "J.A.R.V.I.S พร้อมสนทนาแล้ว";
        this.emitState();
      }
      return { ok: true, engine: activeEngine };
    } catch (err) {
      // Fail-soft: if Gemini Live 4 fails to connect, automatically fall back to local J.A.R.V.I.S so the call is never dropped!
      if (activeEngine === "gemini_live" && line.state === "connected" && line._dialog) {
        console.warn(`[SIP] Line ${lineId} Gemini Live 4 connect failed (${err.message}); falling back to J.A.R.V.I.S`);
        try { await session.close(); } catch {}
        activeEngine = "jarvis";
        line.aiEngine = "jarvis";
        line.aiTranscript = "Gemini Live ขัดข้อง • กำลังสลับใช้ J.A.R.V.I.S สำรอง...";
        this.emitState();
        session = createSession("jarvis");
        line._dialog._jarvis = session;
        try {
          await session.connect();
          if (line.aiActive) {
            line.aiTranscript = "J.A.R.V.I.S พร้อมสนทนาแล้ว (โหมดสำรอง)";
            this.emitState();
          }
          return { ok: true, engine: "jarvis", fallback: true };
        } catch (fallbackErr) {
          line.aiActive = false;
          line.aiEngine = null;
          line.aiTranscript = `เชื่อมต่อ AI ไม่สำเร็จ: ${fallbackErr.message}`;
          line._dialog._jarvis = null;
          this.emitState();
          return { ok: false, error: `เชื่อมต่อ AI ไม่สำเร็จ: ${fallbackErr.message}` };
        }
      }
      line.aiActive = false;
      line.aiEngine = null;
      line.aiTranscript = `เชื่อมต่อ ${engineLabel(activeEngine)} ไม่สำเร็จ: ${err.message}`;
      line._dialog._jarvis = null;
      this.emitState();
      return { ok: false, error: `เชื่อมต่อ ${engineLabel(activeEngine)} ไม่สำเร็จ: ${err.message}` };
    }
  }

  async takeOverFromAi(lineId) {
    const line = this.lines[lineId - 1];
    if (!line || !line._dialog) return;
    line.aiActive = false;
    line.aiEngine = null;
    line.aiTranscript = "";
    line.aiPartial = "";
    line.aiStatus = "";
    if (line.held) {
      line.held = false;
      line.state = "connected";
    }
    if (line._dialog._jarvis) {
      await line._dialog._jarvis.close();
      line._dialog._jarvis = null;
    }
    this.activeAudioLine = lineId;
    this.emitState();
  }
}
