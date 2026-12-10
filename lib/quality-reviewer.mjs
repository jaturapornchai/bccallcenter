import { extractFirstJsonObject } from "./call-analyzer.mjs";

const AUDITOR_SYSTEM_PROMPT = `คุณคือผู้ตรวจสอบคุณภาพ AI Call Center อัตโนมัติ (ตรวจสายทุก 5 นาที) ของ "ลุงจืด"
วิเคราะห์บทสนทนาสายล่าสุดระหว่าง "ลูกค้า" และ "J.A.R.V.I.S" แล้วตอบเป็น JSON object เท่านั้น (ห้ามใส่ markdown code fence):
{
  "qualityNote": "<สรุปคุณภาพการตอบของ AI ในสายนี้ 1 ประโยคภาษาไทย>",
  "needsInfoFromJead": <true หรือ false>,
  "request": {
    "title": "<หัวข้อสั้นๆ ที่ต้องการข้อมูลเพิ่มจากลุงจืด>",
    "question": "<คำถามจริงที่ลูกค้าถามในสาย>",
    "reason": "<สาเหตุที่ต้องถามลุงจืด เช่น AI ตอบไม่ได้/ติด Abstain/ขาดข้อมูลนโยบายร้าน/ข้อมูลไม่ตรง>",
    "neededInfo": "<ระบุให้ชัดว่าอยากให้ลุงจืดช่วยบอกข้อมูล ตัวเลข เงื่อนไข หรือขั้นตอนอะไรบ้าง>",
    "category": "<หมวดหมู่ เช่น ข้อมูลโปรแกรม BC, จองโต๊ะ/ร้านอาหาร, ราคา/เงื่อนไข, นโยบายร้าน>",
    "priority": "<high | medium | low>"
  }
}

กฎเหล็ก:
- ห้ามเดาหรือแต่งข้อเท็จจริงเอง
- ตั้ง "needsInfoFromJead": true เฉพาะเมื่อในสายนี้มีคำถามจริงที่ J.A.R.V.I.S ตอบไม่ได้ ติด "ยังไม่มีข้อมูลยืนยัน" ตอบผิด/ไม่ครบ หรือต้องได้ข้อเท็จจริง/นโยบายใหม่จากลุงจืดเท่านั้น
- ถ้า AI ตอบได้ครบถ้วนดีอยู่แล้ว หรือเป็นการทักทาย/คุยเล่น/สายหลุดสั้นๆ ให้ตั้ง "needsInfoFromJead": false`;

function maskPhones(text) {
  return String(text || "").replace(/(?:\+66|66|0)[\d][\d\s-]{6,12}\d/g, (m) => {
    const digits = m.replace(/\D/g, "");
    return `XXX-XXX-${digits.slice(-4)}`;
  });
}

async function auditSingleSession({ sess, ollamaBaseUrl, ollamaModel, ollamaApiKey }) {
  if (!ollamaApiKey || !sess?.messages?.length) return null;

  const transcript = sess.messages
    .slice(-18)
    .map((m) => `${m.role === "caller" ? "ลูกค้า" : m.role === "agent" ? "พนักงาน" : "J.A.R.V.I.S"}: ${maskPhones(m.text)}`)
    .join("\n");

  const qaMeta = sess.analysis
    ? `\nผล QA เดิม: คะแนน AI=${sess.analysis.aiQualityScore ?? "-"}, resolved=${sess.analysis.resolved}, coaching=${sess.analysis.aiCoachingTip || "-"}`
    : "";

  const userPrompt = `Session: ${sess.sessionId}\nระยะเวลา: ${sess.durationSec || 0} วินาที${qaMeta}\n\nบทสนทนา:\n${transcript}`;
  const cleanBase = (ollamaBaseUrl || "https://ollama.com").replace(/\/+$/, "");
  const modelName = ollamaModel || "deepseek-v4.1-flash";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(`${cleanBase}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ollamaApiKey}`,
      },
      body: JSON.stringify({
        model: modelName,
        stream: false,
        think: false,
        format: "json",
        messages: [
          { role: "system", content: AUDITOR_SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    const raw = data?.message?.content || "";
    const parsed = JSON.parse(extractFirstJsonObject(raw));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    console.warn("[QualityReviewer] Audit session failed:", sess.sessionId, err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let cycleRunning = false;

export async function runQualityReviewCycle({
  callMemory,
  brainStore,
  qualityStore,
  ollamaBaseUrl = process.env.OLLAMA_BASE_URL || "https://ollama.com",
  ollamaModel = process.env.OLLAMA_MODEL || "deepseek-v4.1-flash",
  ollamaApiKey = process.env.OLLAMA_API_KEY || "",
  intervalMs = 5 * 60_000,
  onNewRequest = null,
} = {}) {
  if (cycleRunning) {
    return { skipped: true, reason: "already_running" };
  }
  cycleRunning = true;
  const nextRunAt = new Date(Date.now() + intervalMs).toISOString();

  let scannedCalls = 0;
  let analyzedCalls = 0;
  let newRequests = 0;

  try {
    const allLogs = callMemory && typeof callMemory.listCallLogs === "function" ? callMemory.listCallLogs(80) : [];
    const completed = allLogs.filter((s) => s.endedAt && Array.isArray(s.messages) && s.messages.length >= 2);
    scannedCalls = completed.length;

    // On first initialization, baseline sessions older than 24h so ancient historical logs don't flood the screen
    if (qualityStore.reviewedSessionIds.length === 0 && !qualityStore.lastRunAt) {
      const cutoff = Date.now() - 24 * 3600_000;
      let seeded = 0;
      for (const s of completed) {
        const ts = new Date(s.endedAt || s.startedAt || 0).getTime();
        if (Number.isFinite(ts) && ts < cutoff) {
          qualityStore.markSessionReviewed(s.sessionId, { persist: false });
          seeded += 1;
        }
      }
      if (seeded > 0) qualityStore.save();
    }

    const unreviewed = completed
      .filter((s) => !qualityStore.isSessionReviewed(s.sessionId))
      .slice(0, 5);

    for (const sess of unreviewed) {
      let audit = await auditSingleSession({ sess, ollamaBaseUrl, ollamaModel, ollamaApiKey });
      // Deterministic fallback if API unavailable/failed: detect explicit unresolved/abstain phrases without inventing content
      if (!audit) {
        const botJoined = sess.messages
          .filter((m) => m.role === "ai")
          .map((m) => m.text || "")
          .join(" ");
        const firstCaller = sess.messages.find((m) => m.role === "caller")?.text || "";
        const hitAbstain = /ยังไม่มีข้อมูลยืนยัน|ไม่พบข้อมูล|Abstain/i.test(botJoined);
        if (hitAbstain && firstCaller.trim().length >= 6) {
          audit = {
            qualityNote: "พบคำถามที่ AI ยังไม่มีข้อมูลยืนยันในสาย",
            needsInfoFromJead: true,
            request: {
              title: firstCaller.trim().slice(0, 80),
              question: firstCaller.trim(),
              reason: "AI ตอบในสายว่ายังไม่มีข้อมูลยืนยัน",
              neededInfo: "ขอข้อมูลคำตอบหรือข้อเท็จจริงที่ถูกต้องจากลุงจืดสำหรับคำถามนี้",
              category: "ข้อมูลจากสายลูกค้า",
              priority: "high",
            },
          };
        } else {
          audit = { qualityNote: "ตรวจสายพื้นฐานเรียบร้อย", needsInfoFromJead: false };
        }
      }

      analyzedCalls += 1;
      if (audit.needsInfoFromJead && audit.request && (audit.request.title || audit.request.question)) {
        const res = qualityStore.upsertRequest({
          title: audit.request.title || audit.request.question,
          question: audit.request.question || audit.request.title,
          reason: audit.request.reason || audit.qualityNote || "ตรวจพบช่องว่างข้อมูลจากสายเข้าล่าสุด",
          neededInfo: audit.request.neededInfo || "ขอข้อมูลเพิ่มเติมจากลุงจืดเพื่อสอน AI",
          category: audit.request.category || "ข้อมูลจากสายลูกค้า",
          priority: audit.request.priority || "medium",
          sessionId: sess.sessionId,
        });
        if (res.ok && res.created) {
          newRequests += 1;
          onNewRequest?.(res.request);
        }
      }
      qualityStore.markSessionReviewed(sess.sessionId);
    }

    // Also inspect recent Brain Miss Log items (questions hitting Abstain in BC Brain)
    if (brainStore && typeof brainStore.getMissLog === "function") {
      const missLog = brainStore.getMissLog({ isAdmin: true, limit: 15 });
      for (const item of missLog.items || []) {
        const rawKey = String(item.rawKey || item.query || "").trim().toLowerCase();
        if (!rawKey || rawKey.length < 6 || qualityStore.isMissReviewed(rawKey)) continue;
        // Skip short STT chatter / fillers
        if (item.query.length < 8) {
          qualityStore.markMissReviewed(rawKey);
          continue;
        }
        const res = qualityStore.upsertRequest({
          title: item.query.slice(0, 90),
          question: item.query,
          reason: `สมอง BC ติด Abstain (พบ ${item.count || 1} ครั้ง)`,
          neededInfo: `ขอคำตอบ ข้อเท็จจริง หรือรหัสเมนูที่ถูกต้องสำหรับเรื่อง "${item.query}" เพื่อบันทึกเข้าสมอง BC`,
          category: "สมอง BC (Abstain)",
          priority: (item.count || 1) >= 2 ? "high" : "medium",
        });
        if (res.ok && res.created) {
          newRequests += 1;
          onNewRequest?.(res.request);
        }
        qualityStore.markMissReviewed(rawKey);
      }
    }

    const msg =
      newRequests > 0
        ? `ตรวจ ${analyzedCalls} สายใหม่ — พบ ${newRequests} เรื่องที่ต้องการข้อมูลเพิ่มจากลุงจืด`
        : analyzedCalls > 0
          ? `ตรวจ ${analyzedCalls} สายใหม่ครบถ้วน — ยังไม่พบข้อมูลขาด`
          : "ยังไม่มีสายใหม่เพิ่มเติมในรอบ 5 นาทีล่าสุด";

    const summary = qualityStore.recordRun({
      scannedCalls,
      analyzedCalls,
      newRequests,
      status: "ok",
      message: msg,
      nextRunAt,
    });
    return { skipped: false, ...summary, nextRunAt };
  } catch (err) {
    const summary = qualityStore.recordRun({
      scannedCalls,
      analyzedCalls,
      newRequests,
      status: "error",
      message: `ตรวจสายขัดข้อง: ${err.message}`,
      nextRunAt,
    });
    return { skipped: false, ...summary, nextRunAt };
  } finally {
    cycleRunning = false;
  }
}
