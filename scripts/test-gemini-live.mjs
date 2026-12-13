import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeStateForViewer } from "../lib/auth.mjs";
import { LocalBrainStore } from "../lib/brain-store.mjs";
import { decodeMuLawSample, encodeMuLawSample } from "../lib/g711.mjs";
import {
  createTelephonyResamplerState,
  downsample24kPcmTo8kPcmu,
  executeBrainToolCall,
  GeminiLiveCallSession,
  redactLiveSecrets,
  upsample8kPcmuTo16kPcm,
} from "../lib/gemini-live-bridge.mjs";
import { SipEngine } from "../lib/sip-engine.mjs";

const envPath = path.resolve(process.cwd(), ".env.local");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

console.log("[1/5] Testing Full-Duplex PCMU 8kHz <-> PCM16 16kHz/24kHz DSP resamplers...");
{
  const state = createTelephonyResamplerState();
  // Generate 20ms of 400Hz sine wave at 8kHz PCMU (160 samples)
  const frame1 = Buffer.alloc(160);
  const frame2 = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) {
    const s1 = Math.round(Math.sin((2 * Math.PI * 400 * i) / 8000) * 12000);
    const s2 = Math.round(Math.sin((2 * Math.PI * 400 * (i + 160)) / 8000) * 12000);
    frame1[i] = encodeMuLawSample(s1);
    frame2[i] = encodeMuLawSample(s2);
  }
  const up1 = upsample8kPcmuTo16kPcm(frame1, state);
  const up2 = upsample8kPcmuTo16kPcm(frame2, state);
  assert.equal(up1.length, 640, "160 PCMU samples @ 8kHz must become 320 Int16 samples (640 bytes) @ 16kHz");
  assert.equal(up2.length, 640);
  let peak = 0;
  for (let i = 0; i < up1.length; i += 2) {
    peak = Math.max(peak, Math.abs(up1.readInt16LE(i)));
  }
  assert.ok(peak > 8000 && peak <= 32768, `Expected strong sine peak, got ${peak}`);

  // Downsample 24kHz PCM16 -> 8kHz PCMU with odd-byte chunk splitting
  const pcm24 = Buffer.alloc(960); // 480 samples @ 24kHz = 20ms -> 160 PCMU bytes @ 8kHz
  for (let i = 0; i < 480; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 500 * i) / 24000) * 15000);
    pcm24.writeInt16LE(s, i * 2);
  }
  const partA = downsample24kPcmTo8kPcmu(pcm24.subarray(0, 333), state);
  const partB = downsample24kPcmTo8kPcmu(pcm24.subarray(333), state);
  const merged = Buffer.concat([partA, partB]);
  assert.equal(merged.length, 160, "480 samples @ 24kHz split across odd bytes must produce exactly 160 PCMU bytes");
  let downPeak = 0;
  for (let i = 0; i < merged.length; i++) {
    downPeak = Math.max(downPeak, Math.abs(decodeMuLawSample(merged[i])));
  }
  assert.ok(downPeak > 10000, `Expected audible downsampled signal, got ${downPeak}`);
}

console.log("[2/5] Testing secret redaction...");
{
  const fakeAq = "AQ" + ".FakeSecretToken1234567890abcd";
  const fakeG = "AI" + "zaSyFakeKey1234567890abcdefghi";
  const leaked = `wss://host/ws?key=${fakeAq} and ${fakeG}`;
  const cleaned = redactLiveSecrets(leaked);
  assert.ok(!cleaned.includes("FakeSecretToken"), "AQ key must be redacted");
  assert.ok(!cleaned.includes("FakeKey1234567890"), "Google key must be redacted");
}

console.log("[3/5] Testing Embedded BC Brain tool dispatch (user-zone only + brainCharBudget)...");
{
  const brainStore = new LocalBrainStore();
  const brainRes = await executeBrainToolCall("search_bc_brain", { query: "ต้นทุนสินค้า" }, { brainStore });
  assert.equal(brainRes.found, true, "Should find costing knowledge in Embedded BC Brain");
  assert.ok(Array.isArray(brainRes.results) && brainRes.results.length > 0);
  const totalContentChars = brainRes.results.reduce((acc, r) => acc + String(r.content || "").length, 0);
  assert.ok(totalContentChars <= 1400, `Expected default brainCharBudget <= 1400 chars, got ${totalContentChars}`);
  for (const r of brainRes.results) {
    assert.ok(!String(r.folder || "").includes("(Dev)"), "Must stay strictly in user-zone");
  }

  const menuRes = await executeBrainToolCall("lookup_menu", { query: "ใบกำกับภาษี" }, { brainStore });
  assert.equal(menuRes.found, true, "Should find tax invoice menu");
  assert.ok(menuRes.menus.length > 0);

  const events = [];
  let detectedLang = null;
  const cbRes = await executeBrainToolCall(
    "leave_message",
    { name: "สมชาย", phone: "0810000000", company: "ร้านทดสอบ", message: "ขอสอบถามรุ่นเก่า" },
    { callerMeta: { phone: "0810000000" }, onSubtitle: (e) => events.push(e) }
  );
  assert.equal(cbRes.ok, true);
  assert.equal(events[0]?.kind, "callback_request");

  const profRes = await executeBrainToolCall(
    "set_caller_profile",
    { name: "วิชัย", language: "en" },
    { onSubtitle: (e) => events.push(e), onLanguageDetected: (l) => { detectedLang = l; } }
  );
  assert.equal(profRes.ok, true);
  assert.equal(detectedLang, "en");
  assert.equal(events.find((e) => e.kind === "caller_name")?.name, "วิชัย");
}

console.log("[4/5] Testing SipEngine mode switching, persistence, and zero-key-leak...");
{
  const tmpFile = path.join(os.tmpdir(), `yalecom-settings-${Date.now()}.json`);
  const tmpLedger = path.join(os.tmpdir(), `yalecom-live-ledger-${Date.now()}.json`);
  try {
    const fakeKey = "AQ" + ".UnitTestSecretKeyNeverExpose999999";
    const engine = new SipEngine({
      host: "127.0.0.1",
      user: "020000000",
      password: "x",
      aiVoiceMode: "jarvis",
      geminiLiveApiKey: fakeKey,
      settingsPath: tmpFile,
      spendLedgerPath: tmpLedger,
    });
    assert.equal(engine.aiVoiceMode, "jarvis");
    const r1 = engine.setAiVoiceMode("gemini_live");
    assert.equal(r1.ok, true);
    assert.equal(engine.aiVoiceMode, "gemini_live");

    // Persistence across restart
    const engine2 = new SipEngine({
      host: "127.0.0.1",
      user: "020000000",
      password: "x",
      aiVoiceMode: "jarvis",
      geminiLiveApiKey: fakeKey,
      settingsPath: tmpFile,
      spendLedgerPath: tmpLedger,
    });
    assert.equal(engine2.aiVoiceMode, "gemini_live", "Persisted aiVoiceMode must survive restart");

    // Secret must NEVER appear in publicState or sanitized viewer state
    const pubJson = JSON.stringify(engine2.publicState());
    const viewerJson = JSON.stringify(sanitizeStateForViewer(engine2.publicState()));
    assert.ok(!pubJson.includes(fakeKey), "publicState must never expose GEMINI_LIVE_API_KEY");
    assert.ok(!viewerJson.includes(fakeKey), "viewer state must never expose GEMINI_LIVE_API_KEY");
    assert.equal(engine2.publicState().geminiLiveAvailable, true);

    // Without API key, gemini_live must fail safely and fall back to jarvis
    const noKeyEngine = new SipEngine({
      host: "127.0.0.1",
      user: "020000000",
      password: "x",
      aiVoiceMode: "gemini_live",
      geminiLiveApiKey: "",
      settingsPath: tmpFile,
      spendLedgerPath: tmpLedger,
    });
    assert.equal(noKeyEngine.aiVoiceMode, "jarvis");
    assert.equal(noKeyEngine.setAiVoiceMode("gemini_live").ok, false);

    // Cost-guard config, persistence, budget blocking, and setup payload checks
    const guardRes = engine2.setCostGuard({
      dailyBudgetThb: "50.00",
      monthlyBudgetThb: "500.00",
      perCallBudgetThb: "10.00",
      maxCallDurationSec: 300,
      idleTimeoutSec: 45,
      contextTriggerTokens: 12000,
      contextTargetTokens: 6000,
      thinkingLevel: "LOW",
      brainCharBudget: 1000,
    });
    assert.equal(guardRes.ok, true);
    assert.equal(guardRes.geminiBudget.dailyBudgetThb, "50.00");
    assert.equal(guardRes.geminiBudget.thinkingLevel, "LOW");

    const engine3 = new SipEngine({
      host: "127.0.0.1",
      user: "020000000",
      password: "x",
      aiVoiceMode: "jarvis",
      geminiLiveApiKey: fakeKey,
      settingsPath: tmpFile,
      spendLedgerPath: tmpLedger,
    });
    assert.equal(engine3.costGuard.dailyBudgetThb, "50.00");
    assert.equal(engine3.costGuard.contextTriggerTokens, 12000);

    // Per-call cap clamping when dailyRemaining < perCallBudgetThb (50 - 47 = 3.00 THB < 10.00 THB)
    const clampedCap = engine3._computeEffectivePerCallBudgetMicro({
      dailyRemainingMicroThb: "3000000",
      monthlyRemainingMicroThb: "497000000",
    });
    assert.equal(clampedCap, 3_000_000n, "Effective per-call cap must clamp to dailyRemaining");

    // Simulate budget exceeded -> setAiVoiceMode("gemini_live") must block
    const origLogs = engine3.memory.listCallLogs;
    engine3.memory.listCallLogs = () => [
      {
        sessionId: "sim-over-daily",
        startedAt: new Date().toISOString(),
        aiEngine: "gemini_live",
        cost: { engine: "gemini_live", totalMicroThb: "55000000" },
      },
    ];
    const blockedMode = engine3.setAiVoiceMode("gemini_live");
    assert.equal(blockedMode.ok, false, "setAiVoiceMode('gemini_live') must block when daily budget is exceeded");
    assert.equal(engine3.publicState().geminiBudget.allowed, false);
    engine3.memory.listCallLogs = origLogs;

    // Simulate expired free credits -> setAiVoiceMode("gemini_live") must block with credit_expired
    const expRes = engine3.setCostGuard({ creditExpiresOn: "2026-01-01" });
    assert.equal(expRes.ok, true);
    assert.equal(expRes.geminiBudget.reason, "credit_expired");
    assert.equal(engine3.setAiVoiceMode("gemini_live").ok, false);

    // Setup payload & deterministic guard triggers (idle, max_duration, per_call_budget_exceeded)
    const testSess = new GeminiLiveCallSession({
      lineId: 1,
      apiKey: fakeKey,
      contextTriggerTokens: 16000,
      contextTargetTokens: 8000,
      thinkingLevel: "MINIMAL",
      perCallBudgetThb: "0.50",
      maxCallDurationSec: 30,
      idleTimeoutSec: 15,
    });
    const setupPayload = testSess.buildSetupPayload();
    assert.equal(setupPayload.contextWindowCompression.triggerTokens, 16000);
    assert.equal(setupPayload.contextWindowCompression.slidingWindow.targetTokens, 8000);
    assert.equal(setupPayload.generationConfig.thinkingConfig.thinkingLevel, "MINIMAL");

    const hangups = [];
    const idleSess = new GeminiLiveCallSession({
      lineId: 1,
      apiKey: fakeKey,
      idleTimeoutSec: 15,
      maxCallDurationSec: 600,
      onAutoHangup: (e) => hangups.push(e.reason),
    });
    idleSess.connectedAtMs = 1000;
    idleSess.lastActivityAtMs = 1000;
    idleSess._checkGuards(17000);
    assert.equal(hangups[0], "idle_timeout");

    const durSess = new GeminiLiveCallSession({
      lineId: 1,
      apiKey: fakeKey,
      idleTimeoutSec: 90,
      maxCallDurationSec: 30,
      onAutoHangup: (e) => hangups.push(e.reason),
    });
    durSess.connectedAtMs = 1000;
    durSess.lastActivityAtMs = 31000;
    durSess._checkGuards(32000);
    assert.equal(hangups[1], "max_duration");

    const costSess = new GeminiLiveCallSession({
      lineId: 1,
      apiKey: fakeKey,
      perCallBudgetThb: "0.50",
      onAutoHangup: (e) => hangups.push(e.reason),
    });
    costSess._recordUsageMetadata({
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 10000 }],
      responseTokensDetails: [{ modality: "AUDIO", tokenCount: 2000 }],
    });
    assert.equal(hangups[2], "per_call_budget_exceeded");
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
    try { fs.unlinkSync(tmpLedger); } catch {}
  }
}

console.log("[5/5] Testing live Gemini Live 4 Full-Duplex handshake + audio greeting...");
if (process.env.GEMINI_LIVE_API_KEY) {
  const brainStore = new LocalBrainStore();
  let rxPcmuBytes = 0;
  const transcripts = [];
  const session = new GeminiLiveCallSession({
    lineId: 1,
    apiKey: process.env.GEMINI_LIVE_API_KEY,
    model: process.env.GEMINI_LIVE_MODEL || "gemini-4-live",
    voice: process.env.GEMINI_LIVE_VOICE || "Orus",
    brainStore,
    language: "th",
    isNewCaller: true,
    callerMeta: { phone: "0800000000", name: "", company: "", totalCalls: 1 },
    onAudioFromJarvis: (buf) => {
      rxPcmuBytes += buf.length;
    },
    onSubtitle: (evt) => {
      if (evt?.kind === "bot" && evt?.text) transcripts.push(evt.text);
    },
  });

  await session.connect();
  // Stream 200ms of quiet 8kHz PCMU frames (Full-Duplex uplink test while AI greets)
  const quiet = Buffer.alloc(160, 0xff);
  for (let i = 0; i < 10; i++) session.sendPcmu(quiet);

  // Wait up to 10s for AI greeting audio + transcript
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && (rxPcmuBytes < 2000 || transcripts.length === 0)) {
    await new Promise((r) => setTimeout(r, 150));
  }
  await session.close();
  assert.ok(rxPcmuBytes >= 2000, `Expected live 8kHz PCMU greeting audio (>=2000 bytes), got ${rxPcmuBytes}`);
  console.log(`Live Gemini Live 4 greeting OK: ${rxPcmuBytes} bytes PCMU (~${(rxPcmuBytes / 8000).toFixed(1)}s), transcript="${transcripts.join(" ").slice(0, 80)}"`);
} else {
  console.log("Skipped live test (GEMINI_LIVE_API_KEY not set)");
}

console.log("ALL GEMINI LIVE 4 FULL-DUPLEX TESTS PASSED!");
