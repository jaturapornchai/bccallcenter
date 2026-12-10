import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QualityReviewStore } from "../lib/quality-review-store.mjs";
import { runQualityReviewCycle } from "../lib/quality-reviewer.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-quality-test-"));
const storePath = path.join(tmpDir, "quality-reviews.json");

try {
  const store = new QualityReviewStore(storePath);

  // 1. Upsert & deduplication
  const r1 = store.upsertRequest({
    title: "เวลาเปิด-ปิดร้านวันอาทิตย์",
    question: "วันอาทิตย์ร้านเปิดกี่โมงถึงกี่โมง",
    reason: "AI ตอบในสายว่ายังไม่มีข้อมูลยืนยัน",
    neededInfo: "ขอเวลาเปิด-ปิดร้านวันหยุดสุดสัปดาห์จากลุงจืด",
    category: "นโยบายร้าน",
    priority: "medium",
    sessionId: "sess-1",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.created, true);

  const r1Dup = store.upsertRequest({
    title: "เวลาเปิด-ปิดร้านวันอาทิตย์",
    question: "วันอาทิตย์ร้านเปิดกี่โมงถึงกี่โมง",
    priority: "high",
    sessionId: "sess-2",
  });
  assert.equal(r1Dup.ok, true);
  assert.equal(r1Dup.created, false, "duplicate open topic must merge");
  assert.equal(r1Dup.request.occurrences, 2);
  assert.equal(r1Dup.request.priority, "high", "priority should escalate on duplicate high");
  assert.deepEqual(r1Dup.request.sourceSessionIds, ["sess-1", "sess-2"]);

  // 2. Fallback review cycle detects unreviewed call hitting "ยังไม่มีข้อมูลยืนยัน" & unreviewed miss log
  const mockMemory = {
    listCallLogs() {
      return [
        {
          sessionId: "sess-new-abstain",
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          durationSec: 25,
          messages: [
            { role: "caller", text: "มีเมนูเจบริการไหมครับ" },
            { role: "ai", text: "ส่วนนี้ผมยังไม่มีข้อมูลยืนยันในระบบครับ" },
          ],
        },
      ];
    },
  };
  const mockBrain = {
    getMissLog() {
      return {
        items: [
          { query: "ค่าบริการรายปีแพ็กเกจองค์กร", rawKey: "ค่าบริการรายปีแพ็กเกจองค์กร", count: 2 },
        ],
      };
    },
  };

  const summary = await runQualityReviewCycle({
    callMemory: mockMemory,
    brainStore: mockBrain,
    qualityStore: store,
    ollamaApiKey: "", // exercises deterministic abstain fallback cleanly
    intervalMs: 5 * 60_000,
  });
  assert.equal(summary.analyzedCalls, 1);
  assert.equal(summary.newRequests, 2, "must detect both call abstain and brain miss log gap");

  // Running a second time with same sessions/misses must not re-review or duplicate
  const summary2 = await runQualityReviewCycle({
    callMemory: mockMemory,
    brainStore: mockBrain,
    qualityStore: store,
    ollamaApiKey: "",
    intervalMs: 5 * 60_000,
  });
  assert.equal(summary2.analyzedCalls, 0);
  assert.equal(summary2.newRequests, 0);

  // 3. Viewer sanitization scrubs phone numbers
  store.upsertRequest({
    title: "เบอร์ติดต่อ 081-999-8888",
    question: "ขอเบอร์คุณสมชาย 081-999-8888",
    neededInfo: "ยืนยันเบอร์ 081-999-8888",
  });
  const ov = store.getOverview({ intervalMin: 5 });
  assert.equal(ov.openCount, 4);
  const viewer = store.sanitizeOverviewForViewer(ov, { secretNames: ["สมชาย"] });
  assert.ok(viewer.requests.every((r) => !r.question.includes("081-999-8888")));

  // 4. Answer & Dismiss lifecycle
  const ans = store.answerRequest(r1.request.id, {
    answerText: "วันอาทิตย์เปิด 10:00-22:00 น. ครับ",
    answeredBy: "ลุงจืด",
    promotedSlug: "faq-sunday-hours",
  });
  assert.equal(ans.ok, true);
  assert.equal(ans.request.status, "answered");

  const dis = store.dismissRequest(ov.requests[3].id, "ลุงจืด");
  assert.equal(dis.ok, true);
  assert.equal(dis.request.status, "dismissed");
  assert.equal(store.getOverview({ intervalMin: 5 }).openCount, 2);

  console.log("ALL_QUALITY_REVIEW_TESTS_PASSED");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
