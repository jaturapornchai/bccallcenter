import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeFreeTextForViewer } from "./auth.mjs";

const DATA_DIR = path.resolve(process.cwd(), "data");
const DEFAULT_STORE_PATH = path.join(DATA_DIR, "quality-reviews.json");
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

function normalizeRequestKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export class QualityReviewStore {
  constructor(storePath = DEFAULT_STORE_PATH) {
    this.storePath = storePath;
    this.reviewedSessionIds = [];
    this.reviewedMissKeys = [];
    this.lastRunAt = null;
    this.nextRunAt = null;
    this.lastRunSummary = null;
    this.runHistory = [];
    this.requests = [];
    this.tokenStats = {
      totalLlmCalls: 0,
      totalTokensUsed: 0,
      totalZeroTokenSkipped: 0,
      totalReusedQa: 0,
    };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.storePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          this.reviewedSessionIds = Array.isArray(parsed.reviewedSessionIds) ? parsed.reviewedSessionIds.slice(-500) : [];
          this.reviewedMissKeys = Array.isArray(parsed.reviewedMissKeys) ? parsed.reviewedMissKeys.slice(-300) : [];
          this.lastRunAt = parsed.lastRunAt || null;
          this.nextRunAt = parsed.nextRunAt || null;
          this.lastRunSummary = parsed.lastRunSummary || null;
          this.runHistory = Array.isArray(parsed.runHistory) ? parsed.runHistory.slice(0, 20) : [];
          this.requests = Array.isArray(parsed.requests) ? parsed.requests.slice(0, 100) : [];
          const ts = parsed.tokenStats && typeof parsed.tokenStats === "object" ? parsed.tokenStats : {};
          this.tokenStats = {
            totalLlmCalls: Number(ts.totalLlmCalls) || 0,
            totalTokensUsed: Number(ts.totalTokensUsed) || 0,
            totalZeroTokenSkipped: Number(ts.totalZeroTokenSkipped) || 0,
            totalReusedQa: Number(ts.totalReusedQa) || 0,
          };
          return;
        }
      }
    } catch (err) {
      console.warn("[QualityReviewStore] Failed to load:", err.message);
    }
    this.save();
  }

  save() {
    try {
      const dir = path.dirname(this.storePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = `${this.storePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            reviewedSessionIds: this.reviewedSessionIds.slice(-500),
            reviewedMissKeys: this.reviewedMissKeys.slice(-300),
            lastRunAt: this.lastRunAt,
            nextRunAt: this.nextRunAt,
            lastRunSummary: this.lastRunSummary,
            runHistory: this.runHistory.slice(0, 20),
            requests: this.requests.slice(0, 100),
            tokenStats: this.tokenStats,
          },
          null,
          2
        ),
        "utf8"
      );
      fs.renameSync(tmp, this.storePath);
    } catch (err) {
      console.warn("[QualityReviewStore] Failed to save:", err.message);
    }
  }

  isSessionReviewed(sessionId) {
    return this.reviewedSessionIds.includes(String(sessionId || "").trim());
  }

  markSessionReviewed(sessionId, { persist = true } = {}) {
    const clean = String(sessionId || "").trim();
    if (!clean) return;
    if (!this.reviewedSessionIds.includes(clean)) {
      this.reviewedSessionIds.push(clean);
      if (this.reviewedSessionIds.length > 500) {
        this.reviewedSessionIds = this.reviewedSessionIds.slice(-500);
      }
      if (persist) this.save();
    }
  }

  isMissReviewed(key) {
    return this.reviewedMissKeys.includes(String(key || "").trim().toLowerCase());
  }

  markMissReviewed(key, { persist = true } = {}) {
    const clean = String(key || "").trim().toLowerCase();
    if (!clean) return;
    if (!this.reviewedMissKeys.includes(clean)) {
      this.reviewedMissKeys.push(clean);
      if (this.reviewedMissKeys.length > 300) {
        this.reviewedMissKeys = this.reviewedMissKeys.slice(-300);
      }
      if (persist) this.save();
    }
  }

  upsertRequest({
    title,
    question = "",
    reason = "",
    neededInfo = "",
    category = "ข้อมูลสินค้า/บริการ",
    priority = "medium",
    sessionId = "",
  } = {}) {
    const cleanTitle = String(title || question || "").trim().slice(0, 140);
    const cleanQuestion = String(question || title || "").trim().slice(0, 320);
    if (!cleanTitle || cleanTitle.length < 3) {
      return { ok: false, error: "กรุณาระบุหัวข้อที่ต้องการข้อมูล" };
    }
    const cleanPriority = ["high", "medium", "low"].includes(priority) ? priority : "medium";
    const keyTitle = normalizeRequestKey(cleanTitle);
    const keyQ = normalizeRequestKey(cleanQuestion);
    const nowIso = new Date().toISOString();

    const existing = this.requests.find((r) => {
      if (r.status !== "open") return false;
      const rt = normalizeRequestKey(r.title);
      const rq = normalizeRequestKey(r.question);
      return (keyTitle && (rt === keyTitle || rq === keyTitle)) || (keyQ && (rq === keyQ || rt === keyQ));
    });

    if (existing) {
      existing.occurrences = (Number(existing.occurrences) || 1) + 1;
      existing.updatedAt = nowIso;
      if (sessionId && !existing.sourceSessionIds.includes(sessionId)) {
        existing.sourceSessionIds.push(sessionId);
      }
      if ((PRIORITY_RANK[cleanPriority] ?? 1) < (PRIORITY_RANK[existing.priority] ?? 1)) {
        existing.priority = cleanPriority;
      }
      if (neededInfo && neededInfo.length > (existing.neededInfo || "").length) {
        existing.neededInfo = String(neededInfo).trim().slice(0, 400);
      }
      this.save();
      return { ok: true, created: false, request: existing };
    }

    const reqItem = {
      id: `REQ-${nowIso.slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
      title: cleanTitle,
      question: cleanQuestion,
      reason: String(reason || "AI พบคำถามจากสายเข้าที่ยังไม่มีข้อมูลยืนยัน").trim().slice(0, 320),
      neededInfo: String(neededInfo || "ขอข้อเท็จจริงหรือคำตอบที่ถูกต้องจากลุงจืดเพื่อบันทึกเข้าคลังความรู้ AI").trim().slice(0, 400),
      category: String(category || "ข้อมูลจากสายลูกค้า").trim().slice(0, 60),
      priority: cleanPriority,
      sourceSessionIds: sessionId ? [sessionId] : [],
      occurrences: 1,
      status: "open",
      answerText: "",
      answeredAt: null,
      answeredBy: "",
      promotedSlug: "",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.requests.unshift(reqItem);
    if (this.requests.length > 100) {
      this.requests = this.requests.slice(0, 100);
    }
    this.save();
    return { ok: true, created: true, request: reqItem };
  }

  answerRequest(id, { answerText = "", answeredBy = "ลุงจืด", promotedSlug = "" } = {}) {
    const cleanId = String(id || "").trim();
    const cleanAns = String(answerText || "").trim();
    if (!cleanAns || cleanAns.length < 2) {
      return { ok: false, status: 400, error: "กรุณาระบุข้อมูลหรือคำตอบที่ต้องการสอน AI" };
    }
    const item = this.requests.find((r) => r.id === cleanId);
    if (!item) {
      return { ok: false, status: 404, error: "ไม่พบรายการคำขอข้อมูลที่ระบุ" };
    }
    const nowIso = new Date().toISOString();
    item.status = "answered";
    item.answerText = cleanAns.slice(0, 2000);
    item.answeredAt = nowIso;
    item.answeredBy = String(answeredBy || "ลุงจืด").slice(0, 60);
    item.promotedSlug = String(promotedSlug || "").slice(0, 100);
    item.updatedAt = nowIso;
    this.save();
    return { ok: true, request: item };
  }

  dismissRequest(id, actorName = "ผู้ดูแล") {
    const cleanId = String(id || "").trim();
    const item = this.requests.find((r) => r.id === cleanId);
    if (!item) {
      return { ok: false, status: 404, error: "ไม่พบรายการคำขอข้อมูลที่ระบุ" };
    }
    const nowIso = new Date().toISOString();
    item.status = "dismissed";
    item.answeredBy = String(actorName || "ผู้ดูแล").slice(0, 60);
    item.updatedAt = nowIso;
    this.save();
    return { ok: true, request: item };
  }

  recordRun({
    scannedCalls = 0,
    analyzedCalls = 0,
    newRequests = 0,
    llmCalls = 0,
    tokensUsed = 0,
    skippedZeroTokenCalls = 0,
    reusedQaCalls = 0,
    status = "ok",
    message = "",
    nextRunAt = null,
  } = {}) {
    const nowIso = new Date().toISOString();
    this.lastRunAt = nowIso;
    this.nextRunAt = nextRunAt;
    const nScanned = Number(scannedCalls) || 0;
    const nAnalyzed = Number(analyzedCalls) || 0;
    const nNew = Number(newRequests) || 0;
    const nLlm = Number(llmCalls) || 0;
    const nTokens = Number(tokensUsed) || 0;
    const nSkipped = Number(skippedZeroTokenCalls) || 0;
    const nReused = Number(reusedQaCalls) || 0;
    const cleanStatus = String(status || "ok");
    const cleanMsg = String(message || "").slice(0, 260);

    this.tokenStats.totalLlmCalls += nLlm;
    this.tokenStats.totalTokensUsed += nTokens;
    this.tokenStats.totalZeroTokenSkipped += nSkipped;
    this.tokenStats.totalReusedQa += nReused;

    const summaryObj = {
      scannedCalls: nScanned,
      analyzedCalls: nAnalyzed,
      newRequests: nNew,
      llmCalls: nLlm,
      tokensUsed: nTokens,
      skippedZeroTokenCalls: nSkipped,
      reusedQaCalls: nReused,
      status: cleanStatus,
      message: cleanMsg,
    };
    this.lastRunSummary = summaryObj;

    const prev = this.runHistory[0];
    const isIdleRun = nAnalyzed === 0 && nNew === 0 && nLlm === 0 && cleanStatus === "ok";
    const prevIsIdle =
      prev &&
      (Number(prev.analyzedCalls) || 0) === 0 &&
      (Number(prev.newRequests) || 0) === 0 &&
      (Number(prev.llmCalls) || 0) === 0 &&
      prev.status === "ok";

    if (isIdleRun && prevIsIdle) {
      this.runHistory[0] = {
        ...prev,
        at: nowIso,
        scannedCalls: nScanned,
        message: cleanMsg,
        idleChecks: (Number(prev.idleChecks) || 1) + 1,
      };
    } else {
      this.runHistory.unshift({
        at: nowIso,
        ...summaryObj,
        idleChecks: isIdleRun ? 1 : 0,
      });
      if (this.runHistory.length > 20) {
        this.runHistory = this.runHistory.slice(0, 20);
      }
    }
    this.save();
    return summaryObj;
  }

  getOverview({ intervalMin = 5 } = {}) {
    const sortedRequests = this.requests.slice().sort((a, b) => {
      const sa = a.status === "open" ? 0 : a.status === "answered" ? 1 : 2;
      const sb = b.status === "open" ? 0 : b.status === "answered" ? 1 : 2;
      if (sa !== sb) return sa - sb;
      if (sa === 0) {
        const pa = PRIORITY_RANK[a.priority] ?? 1;
        const pb = PRIORITY_RANK[b.priority] ?? 1;
        if (pa !== pb) return pa - pb;
      }
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });

    const openCount = sortedRequests.filter((r) => r.status === "open").length;
    const answeredCount = sortedRequests.filter((r) => r.status === "answered").length;
    return {
      ok: true,
      intervalMin,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      lastRunSummary: this.lastRunSummary,
      runHistory: this.runHistory.slice(0, 12),
      requests: sortedRequests.slice(0, 40),
      openCount,
      answeredCount,
      tokenStats: { ...this.tokenStats },
    };
  }

  sanitizeOverviewForViewer(overview, sanitizeCtx = {}) {
    if (!overview) return overview;
    // Keep system owner label ("ลุงจืด") intact in status banners while masking real caller PII
    const filteredCtx = {
      ...sanitizeCtx,
      secretNames: (sanitizeCtx.secretNames || []).filter(
        (n) => !/^(?:คุณ|พี่|ลุง)?จืด$/i.test(String(n || "").trim())
      ),
    };
    const scrub = (txt) => (txt ? sanitizeFreeTextForViewer(String(txt), filteredCtx) : "");
    return {
      ...overview,
      lastRunSummary: overview.lastRunSummary
        ? { ...overview.lastRunSummary, message: scrub(overview.lastRunSummary.message) }
        : null,
      runHistory: (overview.runHistory || []).map((h) => ({
        ...h,
        message: scrub(h.message),
      })),
      requests: (overview.requests || []).map((r) => ({
        ...r,
        title: scrub(r.title),
        question: scrub(r.question),
        reason: scrub(r.reason),
        neededInfo: scrub(r.neededInfo),
        answerText: scrub(r.answerText),
        answeredBy: r.answeredBy ? "ผู้ดูแล" : "",
      })),
    };
  }
}
