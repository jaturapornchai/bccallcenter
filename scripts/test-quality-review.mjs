import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QualityReviewStore } from "../lib/quality-review-store.mjs";
import {
  classifySessionLocally,
  compactSessionForBatch,
  runQualityReviewCycle,
} from "../lib/quality-reviewer.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-quality-test-"));
const storePath = path.join(tmpDir, "quality-reviews.json");

try {
  const store = new QualityReviewStore(storePath);

  // 1. Upsert & deduplication
  const r1 = store.upsertRequest({
    title: "รองรับการออกใบกำกับภาษี e-Tax Invoice หรือไม่",
    question: "โปรแกรมออกใบกำกับภาษีอิเล็กทรอนิกส์ส่งสรรพากรได้ไหม",
    reason: "AI ตอบในสายว่ายังไม่มีข้อมูลยืนยัน",
    neededInfo: "ขอรายละเอียดแพ็กเกจและการเชื่อมต่อ e-Tax Invoice จากลุงจืด",
    category: "ข้อมูลโปรแกรม BC",
    priority: "medium",
    sessionId: "sess-1",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.created, true);

  const r1Dup = store.upsertRequest({
    title: "รองรับการออกใบกำกับภาษี e-Tax Invoice หรือไม่",
    question: "โปรแกรมออกใบกำกับภาษีอิเล็กทรอนิกส์ส่งสรรพากรได้ไหม",
    priority: "high",
    sessionId: "sess-2",
  });
  assert.equal(r1Dup.ok, true);
  assert.equal(r1Dup.created, false, "duplicate open topic must merge");
  assert.equal(r1Dup.request.occurrences, 2);
  assert.equal(r1Dup.request.priority, "high", "priority should escalate on duplicate high");
  assert.deepEqual(r1Dup.request.sourceSessionIds, ["sess-1", "sess-2"]);

  // 2. Local classifier checks (Tier 0A / 0B / 0C / defer)
  assert.equal(
    classifySessionLocally({
      sessionId: "s-defer",
      analysisStatus: "analyzing",
      messages: [
        { role: "caller", text: "สอบถามระบบบัญชีครับ" },
        { role: "ai", text: "ยินดีครับ" },
      ],
    }).action,
    "defer"
  );

  assert.equal(
    classifySessionLocally({
      sessionId: "s-triv",
      messages: [
        { role: "caller", text: "ฮัลโหลครับ" },
        { role: "ai", text: "สวัสดีครับ" },
      ],
    }).action,
    "trivial_skip"
  );

  assert.equal(
    classifySessionLocally({
      sessionId: "s-clean",
      analysisStatus: "done",
      analysis: { aiQualityScore: 9, resolved: true, needsHumanFollowUp: false },
      messages: [
        { role: "caller", text: "สอบถามเมนูบันทึกขายสดครับ" },
        { role: "ai", text: "ใช้เมนู 2011 ขายสดได้ทันทีครับ" },
      ],
    }).action,
    "clean_qa_skip"
  );

  // 3. Zero-token cycle: reused_qa (2) + trivial_skip (1) + clean_qa_skip (1) + defer (1) + Brain Miss Log (1)
  const nowIso = new Date().toISOString();
  let unexpectedFetchCount = 0;
  const zeroTokenSessions = [
    {
      sessionId: "sess-qa-miss",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 32,
      analysisStatus: "done",
      analysis: {
        aiQualityScore: 5,
        resolved: false,
        missingInfo: {
          title: "เชื่อมต่อ API ขนส่งอัตโนมัติ",
          question: "เชื่อม Flash Express อัตโนมัติได้ไหมครับ",
          reason: "AI ยังไม่มีข้อมูลการเชื่อมต่อขนส่ง",
          neededInfo: "ขอรายละเอียดการเชื่อมขนส่งและแพ็กเกจ",
          category: "ข้อมูลโปรแกรม BC",
          priority: "high",
        },
      },
      messages: [
        { role: "caller", text: "เชื่อม Flash Express อัตโนมัติได้ไหมครับ" },
        { role: "ai", text: "ขออภัยยังไม่มีข้อมูลยืนยันครับ" },
      ],
    },
    {
      sessionId: "sess-qa-null",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 25,
      analysisStatus: "done",
      analysis: { aiQualityScore: 9, resolved: true, missingInfo: null },
      messages: [
        { role: "caller", text: "วิธีคิดต้นทุนแบบ FIFO ดูที่เมนูไหนครับ" },
        { role: "ai", text: "ตั้งค่าและตรวจสอบได้ในเมนูระบบสินค้า 3011 ครับ" },
      ],
    },
    {
      sessionId: "sess-trivial",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 5,
      messages: [
        { role: "caller", text: "สวัสดีครับ" },
        { role: "ai", text: "สวัสดีครับ" },
      ],
    },
    {
      sessionId: "sess-clean-qa",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 22,
      analysisStatus: "done",
      analysis: { aiQualityScore: 9, resolved: true, needsHumanFollowUp: false },
      messages: [
        { role: "caller", text: "ออกใบเสร็จรับเงินหลายรูปแบบได้ไหมครับ" },
        { role: "ai", text: "รองรับการปรับแบบฟอร์มใบเสร็จหลายรูปแบบในระบบครับ" },
      ],
    },
    {
      sessionId: "sess-analyzing",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 40,
      analysisStatus: "analyzing",
      messages: [
        { role: "caller", text: "สอบถามโปรโมชั่นเดือนนี้ครับ" },
        { role: "ai", text: "ขอตรวจสอบสักครู่ครับ" },
      ],
    },
  ];

  const zeroRes = await runQualityReviewCycle({
    callMemory: { listCallLogs: () => zeroTokenSessions },
    brainStore: {
      getMissLog: () => ({
        items: [{ query: "ค่าบริการรายปีแพ็กเกจองค์กร", rawKey: "ค่าบริการรายปีแพ็กเกจองค์กร", count: 2 }],
      }),
    },
    qualityStore: store,
    ollamaApiKey: "dummy-key-should-not-fire",
    intervalMs: 5 * 60_000,
    fetchImpl: async () => {
      unexpectedFetchCount += 1;
      throw new Error("Should not invoke LLM for Tier 0 / deferred sessions");
    },
  });
  assert.equal(unexpectedFetchCount, 0, "Tier 0 must use 0 LLM calls");
  assert.equal(zeroRes.llmCalls, 0);
  assert.equal(zeroRes.tokensUsed, 0);
  assert.equal(zeroRes.reusedQaCalls, 2);
  assert.equal(zeroRes.skippedZeroTokenCalls, 4);
  assert.equal(zeroRes.analyzedCalls, 4);
  assert.equal(zeroRes.newRequests, 2, "1 from reused_qa + 1 from miss log");
  assert.equal(store.isSessionReviewed("sess-analyzing"), false, "deferred call must stay unreviewed");

  // 4. Batched LLM review for multiple suspect calls -> 1 single HTTP request + 210 tokens
  let batchFetchCount = 0;
  const suspectSessions = [
    {
      sessionId: "sess-batch-1",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 35,
      analysisStatus: "done",
      analysis: { aiQualityScore: 6, resolved: false, aiCoachingTip: "ข้อมูลยังไม่ชัด" },
      messages: [
        { role: "caller", text: "เปิดใบกำกับภาษีเต็มรูปแบบออนไลน์ได้ไหมครับ เบอร์ 081-234-5678" },
        { role: "ai", text: "เรื่องนี้ผมยังไม่แน่ใจนโยบายครับ" },
      ],
    },
    {
      sessionId: "sess-batch-2",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSec: 28,
      messages: [
        { role: "caller", text: "ระบบแยกหลายสาขาได้ไหมครับ" },
        { role: "ai", text: "รองรับการแยกสาขาและรวมงบในระบบ BC Ai Account ครับ" },
      ],
    },
  ];
  const compactedPreview = compactSessionForBatch(suspectSessions[0]);
  assert.ok(!compactedPreview.includes("081-234-5678"), "phone numbers must be masked before prompt");
  assert.ok(compactedPreview.includes("XXX-XXX-5678"));

  const batchRes = await runQualityReviewCycle({
    callMemory: { listCallLogs: () => suspectSessions },
    brainStore: null,
    qualityStore: store,
    ollamaApiKey: "test-key",
    intervalMs: 5 * 60_000,
    fetchImpl: async () => {
      batchFetchCount += 1;
      return {
        ok: true,
        async json() {
          return {
            prompt_eval_count: 140,
            eval_count: 70,
            message: {
              content: JSON.stringify({
                items: [
                  {
                    id: "sess-batch-1",
                    need: true,
                    title: "ขั้นตอนออกใบกำกับภาษีเต็มรูปออนไลน์",
                    q: "เปิดใบกำกับภาษีเต็มรูปแบบออนไลน์ได้ไหม",
                    reason: "AI ตอบว่ายังไม่แน่ใจนโยบาย",
                    needInfo: "ขอนโยบายและช่องทางออก e-Tax / ใบกำกับภาษีเต็มรูปจากลุงจืด",
                    cat: "ข้อมูลโปรแกรม BC",
                    pri: "high",
                  },
                  { id: "sess-batch-2", need: false },
                ],
              }),
            },
          };
        },
      };
    },
  });
  assert.equal(batchFetchCount, 1, "2 suspect calls must merge into 1 batched LLM request");
  assert.equal(batchRes.llmCalls, 1);
  assert.equal(batchRes.tokensUsed, 210);
  assert.equal(batchRes.analyzedCalls, 2);
  assert.equal(batchRes.newRequests, 1);

  // 5. Idle history dedup: two empty runs collapse into single entry with idleChecks === 2
  await runQualityReviewCycle({
    callMemory: { listCallLogs: () => [] },
    brainStore: null,
    qualityStore: store,
    ollamaApiKey: "test-key",
  });
  await runQualityReviewCycle({
    callMemory: { listCallLogs: () => [] },
    brainStore: null,
    qualityStore: store,
    ollamaApiKey: "test-key",
  });
  const ovIdle = store.getOverview({ intervalMin: 5 });
  assert.equal(ovIdle.runHistory[0].idleChecks, 2);
  assert.equal(ovIdle.tokenStats.totalLlmCalls, 1);
  assert.equal(ovIdle.tokenStats.totalTokensUsed, 210);
  assert.equal(ovIdle.tokenStats.totalZeroTokenSkipped, 4);
  assert.equal(ovIdle.tokenStats.totalReusedQa, 2);

  // 6. Viewer sanitization scrubs phone numbers & customer PII while keeping "ลุงจืด"
  store.upsertRequest({
    title: "เบอร์ติดต่อ 081-999-8888",
    question: "ขอเบอร์คุณสมชาย 081-999-8888 จากลุงจืด",
    neededInfo: "ยืนยันเบอร์ 081-999-8888 จากลุงจืด",
  });
  const ov = store.getOverview({ intervalMin: 5 });
  assert.equal(ov.openCount, 5);
  const viewer = store.sanitizeOverviewForViewer(ov, { secretNames: ["สมชาย", "ลุงจืด"] });
  assert.ok(viewer.requests.every((r) => !r.question.includes("081-999-8888")));
  assert.ok(viewer.requests.some((r) => r.question.includes("จากลุงจืด")));
  assert.ok(!viewer.requests.some((r) => r.question.includes("สมชาย")));
  assert.equal(viewer.tokenStats.totalTokensUsed, 210);

  // 7. Answer & Dismiss lifecycle
  const ans = store.answerRequest(r1.request.id, {
    answerText: "วันอาทิตย์เปิด 10:00-22:00 น. ครับ",
    answeredBy: "ลุงจืด",
    promotedSlug: "faq-sunday-hours",
  });
  assert.equal(ans.ok, true);
  assert.equal(ans.request.status, "answered");

  const dis = store.dismissRequest(ov.requests.find((r) => r.status === "open" && r.id !== r1.request.id).id, "ลุงจืด");
  assert.equal(dis.ok, true);
  assert.equal(dis.request.status, "dismissed");
  assert.equal(store.getOverview({ intervalMin: 5 }).openCount, 3);

  console.log("ALL_QUALITY_REVIEW_TESTS_PASSED");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
