import { extractFirstJsonObject } from "./call-analyzer.mjs";

const ABSTAIN_OR_UNCERTAIN_RE =
  /ยังไม่มีข้อมูลยืนยัน|ไม่พบข้อมูล|ไม่แน่ใจ|ขออภัย|ขัดข้อง|ไม่สามารถตรวจสอบ|Abstain|ต้องตรวจสอบกับ|ไม่มีข้อมูลในระบบ/i;

const TRIVIAL_GREETING_RE =
  /^(?:(?:ฮัลโหล|สวัสดี|ได้ยินไหม|ทดสอบ|เทส|ok|hello|hi)(?:\s*(?:ครับ|ค่ะ|คะ))?|ครับ|ค่ะ|คะ)[\s!?.,]*$/i;

const BOILERPLATE_GREETING_RE = /ผมจาร์วิส\s*ผู้ช่วยเอไออัตโนมัติของบีซีคอลเซ็นเตอร์/i;

const BATCH_AUDITOR_SYSTEM_PROMPT = `ตรวจคุณภาพหลายสายของ "ลุงจืด" แล้วตอบ JSON เท่านั้น:
{"items":[{"id":"<sessionId>","need":false},{"id":"<id>","need":true,"title":"<หัวข้อสั้น>","q":"<คำถามลูกค้า>","reason":"<สาเหตุ>","needInfo":"<ข้อมูลที่ต้องการจากลุงจืด>","cat":"<หมวด>","pri":"high|medium|low"}]}
กฎ:
- ห้ามเดาหรือแต่งข้อเท็จจริง
- ถ้า need=false ใส่แค่ id และ need
- ตั้ง need=true เฉพาะเมื่อ AI ตอบไม่ได้ ตอบผิด/ขัดแย้ง หรือต้องขอข้อมูล/นโยบายใหม่จากลุงจืดจริง`;

function maskPhones(text) {
  return String(text || "").replace(/(?:\+66|66|0)[\d][\d\s-]{6,12}\d/g, (m) => {
    const digits = m.replace(/\D/g, "");
    return `XXX-XXX-${digits.slice(-4)}`;
  });
}

/**
 * Tier 0 local zero-token classifier:
 * - defer: post-call QA still running
 * - reused_qa: reuse missingInfo produced inside post-call QA (0 extra tokens)
 * - trivial_skip: too short or pure greeting/audio check (0 tokens)
 * - clean_qa_skip: resolved cleanly with high QA score and no uncertain phrase (0 tokens)
 * - needs_llm: escalate to batched LLM review
 */
export function classifySessionLocally(sess) {
  if (!sess || !Array.isArray(sess.messages) || sess.messages.length === 0) {
    return { action: "trivial_skip" };
  }
  if (sess.analysisStatus === "analyzing") {
    return { action: "defer" };
  }
  if (
    sess.analysis &&
    !sess.analysis.error &&
    Object.prototype.hasOwnProperty.call(sess.analysis, "missingInfo")
  ) {
    return { action: "reused_qa", missingInfo: sess.analysis.missingInfo || null };
  }

  const callerTexts = sess.messages
    .filter((m) => m.role === "caller")
    .map((m) => String(m.text || "").trim())
    .filter(Boolean);
  const callerJoined = callerTexts.join(" ").trim();
  if (!callerJoined || callerJoined.length < 10 || TRIVIAL_GREETING_RE.test(callerJoined)) {
    return { action: "trivial_skip" };
  }

  const aiJoined = sess.messages
    .filter((m) => m.role === "ai" || m.role === "assistant")
    .map((m) => String(m.text || ""))
    .join(" ");
  if (
    sess.analysis &&
    !sess.analysis.error &&
    sess.analysis.resolved === true &&
    Number(sess.analysis.aiQualityScore || 0) >= 8 &&
    !sess.analysis.needsHumanFollowUp &&
    !ABSTAIN_OR_UNCERTAIN_RE.test(aiJoined)
  ) {
    return { action: "clean_qa_skip" };
  }

  return { action: "needs_llm" };
}

/**
 * Compact transcript representation for multi-call batched auditing.
 */
export function compactSessionForBatch(sess) {
  const lines = [];
  const recent = (sess?.messages || []).slice(-10);
  for (const m of recent) {
    const raw = maskPhones(String(m.text || "").replace(/\s+/g, " ").trim());
    if (!raw) continue;
    if ((m.role === "ai" || m.role === "assistant") && BOILERPLATE_GREETING_RE.test(raw) && raw.length < 95) {
      continue;
    }
    const prefix = m.role === "caller" ? "L" : m.role === "agent" ? "A" : "S";
    lines.push(`${prefix}:${raw.slice(0, 140)}`);
  }
  const clipped = lines.slice(-8);
  if (sess?.analysis && !sess.analysis.error) {
    const score = sess.analysis.aiQualityScore ?? "-";
    const resolvedFlag = sess.analysis.resolved ? 1 : 0;
    const tip = String(sess.analysis.aiCoachingTip || "").replace(/\s+/g, " ").trim().slice(0, 80);
    clipped.push(`QA:s=${score},r=${resolvedFlag}${tip ? `,tip=${tip}` : ""}`);
  }
  return `[#${sess.sessionId} ${sess.durationSec || 0}s]\n${clipped.join("\n")}`;
}

async function auditBatchSessions({
  sessions,
  ollamaBaseUrl,
  ollamaModel,
  ollamaApiKey,
  fetchImpl = fetch,
}) {
  if (!ollamaApiKey || !Array.isArray(sessions) || sessions.length === 0) {
    return { byId: null, llmCalls: 0, tokensUsed: 0 };
  }

  const userPrompt = sessions.map((s) => compactSessionForBatch(s)).join("\n---\n");
  const cleanBase = (ollamaBaseUrl || "https://ollama.com").replace(/\/+$/, "");
  const modelName = ollamaModel || "deepseek-v4.1-flash";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetchImpl(`${cleanBase}/api/chat`, {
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
        options: {
          num_predict: 420,
          temperature: 0.1,
        },
        messages: [
          { role: "system", content: BATCH_AUDITOR_SYSTEM_PROMPT },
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
    const hasCounts = Number.isFinite(data?.prompt_eval_count) || Number.isFinite(data?.eval_count);
    const tokensUsed = hasCounts
      ? (Number(data.prompt_eval_count) || 0) + (Number(data.eval_count) || 0)
      : Math.ceil((BATCH_AUDITOR_SYSTEM_PROMPT.length + userPrompt.length + raw.length) / 3);

    const parsed = JSON.parse(extractFirstJsonObject(raw));
    const list = Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.results)
        ? parsed.results
        : Array.isArray(parsed)
          ? parsed
          : [];
    const byId = new Map();
    for (const item of list) {
      const id = String(item?.id || "").trim();
      if (id) byId.set(id, item);
    }
    return { byId, llmCalls: 1, tokensUsed };
  } catch (err) {
    console.warn("[QualityReviewer] Batched audit failed:", err.message);
    return { byId: null, llmCalls: 0, tokensUsed: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function buildDeterministicFallback(sess) {
  const botJoined = (sess.messages || [])
    .filter((m) => m.role === "ai" || m.role === "assistant")
    .map((m) => m.text || "")
    .join(" ");
  const firstCaller = (sess.messages || []).find((m) => m.role === "caller")?.text || "";
  if (ABSTAIN_OR_UNCERTAIN_RE.test(botJoined) && firstCaller.trim().length >= 6) {
    return {
      need: true,
      title: firstCaller.trim().slice(0, 80),
      question: firstCaller.trim(),
      reason: "AI ตอบในสายว่ายังไม่มีข้อมูลยืนยัน",
      neededInfo: "ขอข้อมูลคำตอบหรือข้อเท็จจริงที่ถูกต้องจากลุงจืดสำหรับคำถามนี้",
      category: "ข้อมูลจากสายลูกค้า",
      priority: "high",
    };
  }
  return { need: false };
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
  fetchImpl = fetch,
} = {}) {
  if (cycleRunning) {
    return { skipped: true, reason: "already_running" };
  }
  cycleRunning = true;
  const nextRunAt = new Date(Date.now() + intervalMs).toISOString();

  let scannedCalls = 0;
  let analyzedCalls = 0;
  let newRequests = 0;
  let llmCalls = 0;
  let tokensUsed = 0;
  let skippedZeroTokenCalls = 0;
  let reusedQaCalls = 0;

  const upsertFromPayload = (payload, sessionId) => {
    const title = String(payload?.title || payload?.q || payload?.question || "").trim();
    const question = String(payload?.question || payload?.q || title).trim();
    if (!title && !question) return;
    const res = qualityStore.upsertRequest({
      title: title || question,
      question: question || title,
      reason: payload?.reason || "ตรวจพบช่องว่างข้อมูลจากสายเข้าล่าสุด",
      neededInfo: payload?.neededInfo || payload?.needInfo || "ขอข้อมูลเพิ่มเติมจากลุงจืดเพื่อสอน AI",
      category: payload?.category || payload?.cat || "ข้อมูลจากสายลูกค้า",
      priority: payload?.priority || payload?.pri || "medium",
      sessionId,
    });
    if (res.ok && res.created) {
      newRequests += 1;
      onNewRequest?.(res.request);
    }
  };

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

    const candidates = completed
      .filter((s) => !qualityStore.isSessionReviewed(s.sessionId))
      .slice(0, 5);

    const suspectBatch = [];
    for (const sess of candidates) {
      const verdict = classifySessionLocally(sess);
      if (verdict.action === "defer") {
        continue;
      }
      if (verdict.action === "reused_qa") {
        reusedQaCalls += 1;
        skippedZeroTokenCalls += 1;
        analyzedCalls += 1;
        if (verdict.missingInfo) {
          upsertFromPayload(verdict.missingInfo, sess.sessionId);
        }
        qualityStore.markSessionReviewed(sess.sessionId);
        continue;
      }
      if (verdict.action === "trivial_skip" || verdict.action === "clean_qa_skip") {
        skippedZeroTokenCalls += 1;
        analyzedCalls += 1;
        qualityStore.markSessionReviewed(sess.sessionId);
        continue;
      }
      suspectBatch.push(sess);
    }

    if (suspectBatch.length > 0) {
      const batchRes = await auditBatchSessions({
        sessions: suspectBatch,
        ollamaBaseUrl,
        ollamaModel,
        ollamaApiKey,
        fetchImpl,
      });
      llmCalls += batchRes.llmCalls;
      tokensUsed += batchRes.tokensUsed;

      for (const sess of suspectBatch) {
        const item = batchRes.byId?.get(sess.sessionId) || buildDeterministicFallback(sess);
        const need = Boolean(item?.need ?? item?.needsInfoFromJead);
        if (need) {
          upsertFromPayload(item, sess.sessionId);
        }
        qualityStore.markSessionReviewed(sess.sessionId);
        analyzedCalls += 1;
      }
    }

    // Also inspect recent Brain Miss Log items (0 tokens, local lookup only)
    if (brainStore && typeof brainStore.getMissLog === "function") {
      const missLog = brainStore.getMissLog({ isAdmin: true, limit: 15 });
      for (const item of missLog.items || []) {
        const rawKey = String(item.rawKey || item.query || "").trim().toLowerCase();
        if (!rawKey || rawKey.length < 6 || qualityStore.isMissReviewed(rawKey)) continue;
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

    const tokenHint =
      skippedZeroTokenCalls > 0
        ? `ฟรี ${skippedZeroTokenCalls} สาย • ใช้ ${tokensUsed} tok`
        : `ใช้ ${tokensUsed} tok`;

    let msg;
    if (newRequests > 0 && analyzedCalls > 0) {
      msg = `ตรวจ ${analyzedCalls} สายใหม่ (${tokenHint}) — พบ ${newRequests} เรื่องที่ต้องการข้อมูลเพิ่มจากลุงจืด`;
    } else if (newRequests > 0) {
      msg = `ตรวจคลังสมอง AI (0 tok) — พบ ${newRequests} เรื่องที่ต้องการข้อมูลเพิ่มจากลุงจืด`;
    } else if (analyzedCalls > 0) {
      msg = `ตรวจ ${analyzedCalls} สายใหม่ครบถ้วน (${tokenHint}) — ยังไม่พบข้อมูลขาด`;
    } else {
      msg = "ยังไม่มีสายใหม่เพิ่มเติมในรอบ 5 นาทีล่าสุด (0 tok)";
    }

    const summary = qualityStore.recordRun({
      scannedCalls,
      analyzedCalls,
      newRequests,
      llmCalls,
      tokensUsed,
      skippedZeroTokenCalls,
      reusedQaCalls,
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
      llmCalls,
      tokensUsed,
      skippedZeroTokenCalls,
      reusedQaCalls,
      status: "error",
      message: `ตรวจสายขัดข้อง: ${err.message}`,
      nextRunAt,
    });
    return { skipped: false, ...summary, nextRunAt };
  } finally {
    cycleRunning = false;
  }
}
