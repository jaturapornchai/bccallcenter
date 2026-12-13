import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeStateForViewer } from "../lib/auth.mjs";
import { CallShield } from "../lib/call-shield.mjs";

const tmpPath = path.join(os.tmpdir(), `yalecom-shield-${Date.now()}.json`);

try {
  const shield = new CallShield({ storePath: tmpPath, envWhitelist: "0890000001" });
  const t0 = 1_800_000_000_000;

  console.log("[1/6] Testing Whitelist bypass...");
  for (let i = 0; i < 10; i++) {
    const r = shield.checkInboundInvite("0890000001", { activeCallsFromSamePhone: 2, nowMs: t0 + i * 500 });
    assert.equal(r.allowed, true, "Whitelisted caller must never be blocked");
  }

  console.log("[2/6] Testing concurrent line cap (SIP 486)...");
  {
    const r = shield.checkInboundInvite("0811111111", { activeCallsFromSamePhone: 1, nowMs: t0 });
    assert.equal(r.allowed, false);
    assert.equal(r.sipCode, 486);
    assert.equal(r.rule, "concurrent_limit");
  }

  console.log("[3/6] Testing burst call-bomb auto-ban (>3 calls in 60s -> SIP 603)...");
  {
    assert.equal(shield.checkInboundInvite("0822222222", { nowMs: t0 + 1000 }).allowed, true);
    assert.equal(shield.checkInboundInvite("0822222222", { nowMs: t0 + 2000 }).allowed, true);
    assert.equal(shield.checkInboundInvite("0822222222", { nowMs: t0 + 3000 }).allowed, true);
    const fourth = shield.checkInboundInvite("0822222222", { nowMs: t0 + 4000 });
    assert.equal(fourth.allowed, false);
    assert.equal(fourth.sipCode, 603);
    assert.equal(fourth.rule, "burst_flood");
    // Subsequent call during ban window stays blocked
    const fifth = shield.checkInboundInvite("0822222222", { nowMs: t0 + 120_000 });
    assert.equal(fifth.allowed, false);
    assert.equal(fifth.rule, "blacklist");
  }

  console.log("[4/6] Testing short-call / ring-drop prank guard & strike escalation...");
  {
    const p = "0833333333";
    assert.equal(shield.recordCallEnded(p, { durationSec: 2, cancelled: true, nowMs: t0 + 1000 }), null);
    assert.equal(shield.recordCallEnded(p, { durationSec: 3, cancelled: false, nowMs: t0 + 2000 }), null);
    const ban1 = shield.recordCallEnded(p, { durationSec: 1, silentPrank: true, nowMs: t0 + 3000 });
    assert.ok(ban1 && !ban1.isPermanent, "First 3 short/prank calls should trigger temp ban");

    // 2 more auto-bans within 24h -> permanent ban (autoPermanentAfterStrikes = 3)
    const ban2 = shield._applyAutoBan(p, "ซ้ำรอบ 2", 15, t0 + 3600_000);
    assert.equal(ban2.isPermanent, false);
    const ban3 = shield._applyAutoBan(p, "ซ้ำรอบ 3", 15, t0 + 7200_000);
    assert.equal(ban3.isPermanent, true);
    assert.equal(ban3.expiresAt, null);
  }

  console.log("[5/6] Testing global multi-number flood guard (SIP 503)...");
  {
    const floodShield = new CallShield({ storePath: "" });
    for (let i = 0; i < 20; i++) {
      const r = floodShield.checkInboundInvite(`08500000${String(i).padStart(2, "0")}`, { nowMs: t0 + i * 100 });
      assert.equal(r.allowed, true);
    }
    const over = floodShield.checkInboundInvite("0850000099", { nowMs: t0 + 2500 });
    assert.equal(over.allowed, false);
    assert.equal(over.sipCode, 503);
    assert.equal(over.rule, "global_flood");
  }

  console.log("[6/6] Testing viewer privacy masking of shield state...");
  {
    const state = {
      trunk: { user: "021244148" },
      lines: [],
      history: [],
      callers: [],
      callLogs: [],
      shield: shield.publicState(),
    };
    const masked = sanitizeStateForViewer(state);
    const json = JSON.stringify(masked.shield);
    assert.ok(!json.includes("0822222222"), "Blocked phone must be masked for viewers");
    assert.ok(!json.includes("0833333333"), "Prank phone must be masked for viewers");
    assert.ok(!json.includes("0890000001"), "Whitelisted phone must be masked for viewers");
  }

  console.log("ALL CALL SHIELD TESTS PASSED!");
} finally {
  try { fs.unlinkSync(tmpPath); } catch {}
}
