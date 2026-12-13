import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  calculateCallCost,
  evaluateGeminiBudget,
  formatMicroThb,
  getBangkokDateKey,
  getCostGuardConfig,
  parseDecimalToScaledInt,
  summarizeCallCosts,
  unitsToMicroThb,
} from "../lib/call-cost.mjs";
import { GeminiSpendLedger } from "../lib/gemini-spend-ledger.mjs";

console.log("[1/4] Testing BigInt decimal precision (0.1 + 0.2 & rounding boundaries)...");
{
  const a = parseDecimalToScaledInt("0.1", 6);
  const b = parseDecimalToScaledInt("0.2", 6);
  const c = parseDecimalToScaledInt("0.3", 6);
  assert.equal(a + b, c, "0.1 + 0.2 must equal 0.3 exactly in micro-THB");
  assert.equal(formatMicroThb(a + b, 2), "0.30");
  assert.equal(formatMicroThb(5_000n, 2), "0.01", "Half-up rounding boundary 0.005 -> 0.01");
  assert.equal(formatMicroThb(4_999n, 2), "0.00", "Rounding boundary 0.004999 -> 0.00");
}

console.log("[2/4] Testing exact Gemini Live 4 token billing & reconciliation...");
{
  // 1000 audio in tokens @ $3/1M * 34 THB/USD = $0.003 * 34 = 0.102 THB = 102,000 micro-THB
  // 1000 audio out + 250 thoughts = 1250 @ $12/1M * 34 = $0.015 * 34 = 0.510 THB = 510,000 micro-THB
  // 1000 text in @ $0.75/1M * 34 = 0.0255 THB = 25,500 micro-THB
  // Total = 637,500 micro-THB = 0.6375 THB -> 0.64 THB
  const cost = calculateCallCost({
    engine: "gemini_live",
    durationSec: 45,
    usage: {
      measured: true,
      audioInputTokens: 1000,
      audioOutputTokens: 1000,
      thoughtsTokens: 250,
      textInputTokens: 1000,
      textOutputTokens: 0,
      uplinkAudioSec: 45,
      downlinkAudioSec: 20,
    },
    env: { COST_USD_TO_THB: "34.00" },
  });
  assert.equal(cost.currency, "THB");
  assert.equal(cost.accuracy, "exact");
  assert.equal(cost.totalMicroThb, "637500");
  assert.equal(cost.totalThbExact, "0.6375");
  assert.equal(cost.totalThb, "0.64");

  const itemSum = cost.items.reduce((acc, it) => acc + BigInt(it.microThb), 0n);
  assert.equal(itemSum.toString(), cost.totalMicroThb, "Item breakdown must reconcile exactly with totalMicroThb");
}

console.log("[3/4] Testing J.A.R.V.I.S Hybrid + QA cost calculation & reconciliation...");
{
  // Default ElevenLabs is flat subscription (฿0 per call)
  const flatCost = calculateCallCost({
    engine: "jarvis",
    durationSec: 65,
    messages: [
      { role: "ai", text: "สวัสดีครับ ผมเจาร์วิส ยินดีต้อนรับครับ" },
      { role: "caller", text: "โปรแกรมคิดต้นทุนสินค้าแบบไหนครับ" },
      { role: "ai", text: "โปรแกรมคำนวณต้นทุนแบบถัวเฉลี่ยเคลื่อนที่ครับ" },
    ],
    qaUsage: { provider: "antigravity" },
    analysisStatus: "done",
    hasAnalysis: true,
    env: { COST_USD_TO_THB: "34.00" },
  });
  const ttsItem = flatCost.items.find((i) => i.key === "jarvis_tts");
  assert.equal(ttsItem?.microThb, "0", "Flat-plan ElevenLabs TTS must be ฿0");
  assert.equal(flatCost.items.find((i) => i.key === "qa_analysis")?.microThb, "0", "Antigravity QA must be ฿0");

  // Optional pay-as-you-go override still computes accurately ($0.04/1000 * 34 = 1.36 THB)
  const elMicro = unitsToMicroThb(1000, 400_000n, 340_000n);
  assert.equal(elMicro, 1_360_000n);

  const cost = calculateCallCost({
    engine: "jarvis",
    durationSec: 65,
    messages: [
      { role: "ai", text: "สวัสดีครับ ผมเจาร์วิส ยินดีต้อนรับครับ" },
      { role: "caller", text: "โปรแกรมคิดต้นทุนสินค้าแบบไหนครับ" },
      { role: "ai", text: "โปรแกรมคำนวณต้นทุนแบบถัวเฉลี่ยเคลื่อนที่ครับ" },
    ],
    qaUsage: { inputTokens: 1000, outputTokens: 500 },
    analysisStatus: "done",
    hasAnalysis: true,
    env: { COST_USD_TO_THB: "34.00", COST_ELEVENLABS_USD_1M_CHARS: "40.00" },
  });
  assert.equal(cost.engine, "jarvis");
  assert.ok(BigInt(cost.totalMicroThb) > 0n);
  const itemSum = cost.items.reduce((acc, it) => acc + BigInt(it.microThb), 0n);
  assert.equal(itemSum.toString(), cost.totalMicroThb);
  assert.ok(cost.items.some((i) => i.key === "qa_analysis"));
  assert.ok(cost.items.some((i) => i.key === "local_ai" && i.microThb === "0"));
}

console.log("[4/4] Testing multi-call summary aggregation (BigInt, zero float drift)...");
{
  const today = new Date().toISOString();
  const c1 = calculateCallCost({
    engine: "gemini_live",
    usage: { measured: true, audioInputTokens: 1000, audioOutputTokens: 0, thoughtsTokens: 0, textInputTokens: 0, textOutputTokens: 0 },
    env: { COST_USD_TO_THB: "34.00" },
  }); // 102,000 micro-THB
  const c2 = calculateCallCost({
    engine: "gemini_live",
    usage: { measured: true, audioInputTokens: 2000, audioOutputTokens: 0, thoughtsTokens: 0, textInputTokens: 0, textOutputTokens: 0 },
    env: { COST_USD_TO_THB: "34.00" },
  }); // 204,000 micro-THB

  const summary = summarizeCallCosts(
    [
      { startedAt: today, cost: c1 },
      { startedAt: "2026-01-01T00:00:00Z", cost: c2 },
    ],
    1000,
    { COST_USD_TO_THB: "34.00", COST_ELEVENLABS_USD_1M_CHARS: "40.00" }
  );
  assert.equal(summary.totalMicroThb, "306000");
  assert.equal(summary.totalThb, "0.31");
  assert.equal(summary.todayMicroThb, "102000");
  assert.equal(summary.todayThb, "0.10");
  assert.equal(summary.avgPerCallMicroThb, "153000");
  assert.equal(summary.avgPerCallThb, "0.15");
  assert.equal(summary.savedByCacheThb, "1.36");
  assert.ok(summary.geminiBudget && summary.geminiBudget.allowed === true);
}

console.log("[5/5] Testing Gemini Live cost-guard config, Bangkok calendar boundary & daily/monthly caps...");
{
  // Bangkok midnight boundary: 2026-12-13T16:59:59Z -> 2026-12-13 23:59:59+07:00
  // vs 2026-12-13T17:01:00Z -> 2026-12-14 00:01:00+07:00
  assert.equal(getBangkokDateKey("2026-12-13T16:59:59Z"), "2026-12-13");
  assert.equal(getBangkokDateKey("2026-12-13T17:01:00Z"), "2026-12-14");

  const cfg = getCostGuardConfig({
    GEMINI_DAILY_BUDGET_THB: "10.00",
    GEMINI_MONTHLY_BUDGET_THB: "30.00",
    GEMINI_PER_CALL_BUDGET_THB: "5.00",
    GEMINI_LIVE_MAX_CALL_SEC: "300",
    GEMINI_LIVE_IDLE_TIMEOUT_SEC: "45",
    GEMINI_LIVE_CONTEXT_TRIGGER_TOKENS: "12000",
    GEMINI_LIVE_CONTEXT_TARGET_TOKENS: "6000",
    GEMINI_LIVE_THINKING_LEVEL: "LOW",
    GEMINI_LIVE_BRAIN_CHAR_BUDGET: "1200",
  });
  assert.equal(cfg.dailyBudgetThb, "10.00");
  assert.equal(cfg.monthlyBudgetThb, "30.00");
  assert.equal(cfg.perCallBudgetThb, "5.00");
  assert.equal(cfg.maxCallDurationSec, 300);
  assert.equal(cfg.idleTimeoutSec, 45);
  assert.equal(cfg.contextTriggerTokens, 12000);
  assert.equal(cfg.contextTargetTokens, 6000);
  assert.equal(cfg.thinkingLevel, "LOW");
  assert.equal(cfg.brainCharBudget, 1200);

  const now = new Date("2026-12-14T05:00:00Z"); // 2026-12-14 12:00 Bangkok
  const logs = [
    // J.A.R.V.I.S calls must NOT count toward Gemini Live budget
    { startedAt: "2026-12-14T02:00:00Z", aiEngine: "jarvis", cost: { engine: "jarvis", totalMicroThb: "50000000" } },
    // Same Bangkok day (2026-12-14): 6.00 THB
    { startedAt: "2026-12-13T17:05:00Z", aiEngine: "gemini_live", cost: { engine: "gemini_live", totalMicroThb: "6000000" } },
    // Earlier in same Bangkok month (2026-12-05): 15.00 THB
    { startedAt: "2026-12-05T10:00:00Z", aiEngine: "gemini_live", cost: { engine: "gemini_live", totalMicroThb: "15000000" } },
  ];

  const okState = evaluateGeminiBudget(logs, { config: cfg, now });
  assert.equal(okState.allowed, true);
  assert.equal(okState.todayThb, "6.00");
  assert.equal(okState.monthThb, "21.00");
  assert.equal(okState.dailyRemainingThb, "4.00");
  assert.equal(okState.monthlyRemainingThb, "9.00");

  // In-flight call adds 4.00 THB -> today hits 10.00 THB (month 25.00 < 30.00) -> dailyExceeded
  const dailyBlocked = evaluateGeminiBudget(logs, { config: cfg, now, inFlightMicroThb: 4_000_000n });
  assert.equal(dailyBlocked.allowed, false);
  assert.equal(dailyBlocked.reason, "daily_budget_exceeded");

  // Monthly cap exceeded: add earlier-month call of 10.00 THB -> month = 31.00 >= 30.00
  const monthlyBlocked = evaluateGeminiBudget(
    [
      ...logs,
      { startedAt: "2026-12-02T10:00:00Z", aiEngine: "gemini_live", cost: { engine: "gemini_live", totalMicroThb: "10000000" } },
    ],
    { config: cfg, now }
  );
  assert.equal(monthlyBlocked.allowed, false);
  assert.equal(monthlyBlocked.reason, "monthly_budget_exceeded");

  // Budget = "0" disables cap enforcement (keep credit expiry disabled here too)
  const unlimitedCfg = getCostGuardConfig({
    GEMINI_DAILY_BUDGET_THB: "0",
    GEMINI_MONTHLY_BUDGET_THB: "0",
    GEMINI_FREE_CREDIT_UNTIL: "0",
  });
  const unlimitedState = evaluateGeminiBudget(logs, { config: unlimitedCfg, now, inFlightMicroThb: 99_000_000n });
  assert.equal(unlimitedState.allowed, true);
  assert.equal(unlimitedState.reason, null);

  // Credit expiration hard stop: allowed on 2027-11-15, blocked on 2027-11-16
  const expCfg = getCostGuardConfig({ GEMINI_FREE_CREDIT_UNTIL: "2027-11-15" });
  assert.equal(
    evaluateGeminiBudget([], { config: expCfg, now: new Date("2027-11-15T12:00:00Z") }).allowed,
    true
  );
  const expiredState = evaluateGeminiBudget([], { config: expCfg, now: new Date("2027-11-16T00:00:00Z") });
  assert.equal(expiredState.allowed, false);
  assert.equal(expiredState.creditExpired, true);
  assert.equal(expiredState.reason, "credit_expired");
}

console.log("[6/6] Testing append-only GeminiSpendLedger & zero double-count reconciliation...");
{
  const tmpLedger = path.join(os.tmpdir(), `yalecom-ledger-${Date.now()}.json`);
  try {
    const ledger = new GeminiSpendLedger(tmpLedger);
    ledger.record({
      sessionId: "sess-1",
      startedAt: "2026-12-14T01:00:00Z",
      microThb: "3000000",
      engine: "gemini_live",
    });
    // Reload from disk (simulating restart after call-memory.json rotated/trimmed sess-1)
    const ledger2 = new GeminiSpendLedger(tmpLedger);
    const entries = ledger2.getEntries();
    assert.equal(entries.length, 1);

    const cfg = getCostGuardConfig({ GEMINI_DAILY_BUDGET_THB: "50.00", GEMINI_MONTHLY_BUDGET_THB: "700.00" });
    const now = new Date("2026-12-14T05:00:00Z");

    // Survives when logs array is empty
    const fromLedgerOnly = evaluateGeminiBudget([], { config: cfg, now, ledgerEntries: entries });
    assert.equal(fromLedgerOnly.todayThb, "3.00");

    // Duplicate sessionId in both ledgerEntries and logs must NOT double-count!
    const dedupCheck = evaluateGeminiBudget(
      [{ sessionId: "sess-1", startedAt: "2026-12-14T01:00:00Z", aiEngine: "gemini_live", cost: { engine: "gemini_live", totalMicroThb: "3000000" } }],
      { config: cfg, now, ledgerEntries: entries }
    );
    assert.equal(dedupCheck.todayThb, "3.00");
    assert.equal(dedupCheck.todayCalls, 1);
  } finally {
    try { fs.unlinkSync(tmpLedger); } catch {}
  }
}

console.log("ALL CALL COST ACCOUNTING TESTS PASSED!");
