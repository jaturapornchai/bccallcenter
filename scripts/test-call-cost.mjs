import assert from "node:assert/strict";
import {
  calculateCallCost,
  formatMicroThb,
  parseDecimalToScaledInt,
  summarizeCallCosts,
  unitsToMicroThb,
} from "../lib/call-cost.mjs";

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
  // ElevenLabs 1000 chars @ $0.04/1000 * 34 = 1.36 THB = 1,360,000 micro-THB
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
    env: { COST_USD_TO_THB: "34.00" },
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
    { COST_USD_TO_THB: "34.00" }
  );
  assert.equal(summary.totalMicroThb, "306000");
  assert.equal(summary.totalThb, "0.31");
  assert.equal(summary.todayMicroThb, "102000");
  assert.equal(summary.todayThb, "0.10");
  assert.equal(summary.avgPerCallMicroThb, "153000");
  assert.equal(summary.avgPerCallThb, "0.15");
  assert.equal(summary.savedByCacheThb, "1.36");
}

console.log("ALL CALL COST ACCOUNTING TESTS PASSED!");
