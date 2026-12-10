"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Clock,
  HelpCircle,
  History,
  MessageSquarePlus,
  RefreshCw,
  Send,
  Sparkles,
  X,
  Zap,
} from "lucide-react";

export interface QualityInfoRequest {
  id: string;
  title: string;
  question: string;
  reason: string;
  neededInfo: string;
  category: string;
  priority: "high" | "medium" | "low" | string;
  occurrences: number;
  status: "open" | "answered" | "dismissed" | string;
  answerText: string;
  answeredAt: string | null;
  answeredBy: string;
  promotedSlug: string;
  createdAt: string;
  updatedAt: string;
}

export interface QualityRunHistory {
  at: string;
  scannedCalls: number;
  analyzedCalls: number;
  newRequests: number;
  llmCalls?: number;
  tokensUsed?: number;
  skippedZeroTokenCalls?: number;
  reusedQaCalls?: number;
  idleChecks?: number;
  status: string;
  message: string;
}

export interface QualityTokenStats {
  totalLlmCalls: number;
  totalTokensUsed: number;
  totalZeroTokenSkipped: number;
  totalReusedQa: number;
}

export interface QualityOverview {
  ok: boolean;
  intervalMin: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunSummary: {
    scannedCalls: number;
    analyzedCalls: number;
    newRequests: number;
    llmCalls?: number;
    tokensUsed?: number;
    skippedZeroTokenCalls?: number;
    reusedQaCalls?: number;
    status: string;
    message: string;
  } | null;
  runHistory: QualityRunHistory[];
  requests: QualityInfoRequest[];
  openCount: number;
  answeredCount: number;
  tokenStats?: QualityTokenStats;
}

export interface JeadInfoRequestPanelProps {
  readOnly: boolean;
  syncVersion: number;
  onNotify?: (msg: string) => void;
}

function fmtShortTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleTimeString("th-TH", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "-";
  }
}

const PRIORITY_META: Record<string, { label: string; tone: string }> = {
  high: { label: "สำคัญมาก", tone: "tone-danger" },
  medium: { label: "ต้องการข้อมูล", tone: "tone-held" },
  low: { label: "เพิ่มเติม", tone: "tone-live" },
};

export function JeadInfoRequestPanel({ readOnly, syncVersion, onNotify }: JeadInfoRequestPanelProps) {
  const [overview, setOverview] = useState<QualityOverview | null>(null);
  const [runningNow, setRunningNow] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showAnswered, setShowAnswered] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const fetchOverview = useCallback(async () => {
    try {
      const res = await fetch(`/api/quality/overview?_t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as QualityOverview;
      if (data?.ok) {
        setOverview(data);
      }
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview, syncVersion]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void fetchOverview();
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [fetchOverview]);

  const runNow = useCallback(async () => {
    if (readOnly || runningNow) return;
    setRunningNow(true);
    try {
      const res = await fetch("/api/quality/run-now", { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        onNotify?.(data?.error || "ไม่สามารถสั่งตรวจสายได้");
        return;
      }
      if (data.overview) setOverview(data.overview as QualityOverview);
      const msg = data.summary?.message || "ตรวจสายใหม่เรียบร้อย";
      onNotify?.(msg);
    } catch {
      onNotify?.("เกิดข้อผิดพลาดระหว่างสั่งตรวจสาย");
    } finally {
      setRunningNow(false);
    }
  }, [readOnly, runningNow, onNotify]);

  const submitAnswer = useCallback(
    async (id: string) => {
      if (readOnly) return;
      const answer = String(drafts[id] || "").trim();
      if (answer.length < 2) {
        onNotify?.("กรุณาพิมพ์ข้อมูลหรือคำตอบที่ต้องการสอน AI ก่อนบันทึกครับ");
        return;
      }
      setBusyId(id);
      try {
        const res = await fetch("/api/quality/requests/answer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, answer }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          onNotify?.(data?.error || "บันทึกข้อมูลสอน AI ไม่สำเร็จ");
          return;
        }
        setDrafts((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        onNotify?.("บันทึกข้อมูลเข้าสมอง BC และสอน AI เรียบร้อยแล้ว");
        await fetchOverview();
      } catch {
        onNotify?.("เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์");
      } finally {
        setBusyId(null);
      }
    },
    [readOnly, drafts, onNotify, fetchOverview]
  );

  const dismissRequest = useCallback(
    async (id: string) => {
      if (readOnly) return;
      setBusyId(id);
      try {
        const res = await fetch("/api/quality/requests/dismiss", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          onNotify?.(data?.error || "ปิดรายการไม่สำเร็จ");
          return;
        }
        onNotify?.("ปิดรายการคำขอข้อมูลเรียบร้อย");
        await fetchOverview();
      } catch {
        onNotify?.("เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์");
      } finally {
        setBusyId(null);
      }
    },
    [readOnly, onNotify, fetchOverview]
  );

  const openRequests = useMemo(
    () => (overview?.requests || []).filter((r) => r.status === "open"),
    [overview?.requests]
  );
  const answeredRequests = useMemo(
    () => (overview?.requests || []).filter((r) => r.status === "answered").slice(0, 6),
    [overview?.requests]
  );
  const history = overview?.runHistory || [];
  const intervalMin = overview?.intervalMin || 5;
  const hasOpen = openRequests.length > 0;
  const lastTokens = Number(overview?.lastRunSummary?.tokensUsed) || 0;
  const tokenStats = overview?.tokenStats;

  return (
    <section
      className={`cc-panel mb-5 p-4 ${hasOpen ? "tone-held" : "tone-in"}`}
      style={{ border: `1.5px solid ${hasOpen ? "var(--tone-line)" : "var(--cc-border)"}` }}
    >
      {/* Top Status & Schedule Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className={`cc-icon-tile ${hasOpen ? "tone-held" : "tone-ai"}`}>
            {hasOpen ? (
              <MessageSquarePlus className="h-4 w-4 animate-pulse" aria-hidden="true" />
            ) : (
              <Sparkles className="h-4 w-4" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold leading-none cc-text">
                AI ตรวจคุณภาพสายอัตโนมัติ (ทุก {intervalMin} นาที) • ข้อมูลที่ต้องการจากลุงจืด
              </h2>
              <span className="cc-chip tone-live font-mono tabular-nums">
                <Clock className="h-3 w-3" aria-hidden="true" />
                <span>ทุก {intervalMin} นาที</span>
              </span>
              {overview?.lastRunAt && (
                <span className="cc-chip tone-idle font-mono tabular-nums">
                  ตรวจล่าสุด {fmtShortTime(overview.lastRunAt)}
                </span>
              )}
              {overview?.lastRunAt && (
                <span
                  className={`cc-chip font-mono tabular-nums ${lastTokens === 0 ? "tone-in" : "tone-idle"}`}
                  title={
                    tokenStats
                      ? `ยิง AI สะสม ${tokenStats.totalLlmCalls} ครั้ง • ใช้ ${tokenStats.totalTokensUsed} tok • ข้ามฟรี ${tokenStats.totalZeroTokenSkipped} สาย`
                      : "โหมดประหยัด Token"
                  }
                >
                  <Zap className="h-3 w-3" aria-hidden="true" />
                  <span>ประหยัด Token • {lastTokens} tok</span>
                </span>
              )}
              {hasOpen ? (
                <span className="cc-chip tone-danger tabular-nums">
                  รอข้อมูลจากลุงจืด {openRequests.length} เรื่อง
                </span>
              ) : (
                <span className="cc-chip tone-in">
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  <span>ข้อมูลครบถ้วน (ไม่มีค้างถาม)</span>
                </span>
              )}
            </div>
            <p className="mt-1 text-xs cc-muted">
              {overview?.lastRunSummary?.message ||
                "กำลังตรวจสอบสายที่เข้ามาใหม่อัตโนมัติทุก 5 นาที เพื่อปรับปรุงคำตอบและแจ้งหัวข้อที่ยังขาดข้อมูล"}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {answeredRequests.length > 0 && (
            <button
              type="button"
              onClick={() => setShowAnswered((v) => !v)}
              className={`cc-btn h-8 px-2.5 text-xs ${showAnswered ? "cc-btn--tone tone-in" : ""}`}
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>ตอบแล้ว ({answeredRequests.length})</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className={`cc-btn h-8 px-2.5 text-xs ${showHistory ? "cc-btn--tone tone-live" : ""}`}
          >
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            <span>ประวัติตรวจ ({history.length})</span>
          </button>
          {!readOnly && (
            <button
              type="button"
              disabled={runningNow}
              onClick={() => void runNow()}
              className="cc-btn cc-btn--tone tone-ai h-8 px-3 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${runningNow ? "animate-spin" : ""}`} aria-hidden="true" />
              <span>{runningNow ? "กำลังตรวจ..." : "ตรวจสายใหม่ตอนนี้"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Prominent Requests Needing Info from ลุงจืด */}
      {hasOpen && (
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          {openRequests.map((req) => {
            const pmeta = PRIORITY_META[req.priority] || PRIORITY_META.medium;
            const draft = drafts[req.id] ?? "";
            return (
              <article
                key={req.id}
                className="cc-inset flex flex-col justify-between gap-2.5 p-3.5"
                style={{ border: "1px solid var(--tone-line, var(--cc-border))" }}
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`cc-chip ${pmeta.tone}`}>{pmeta.label}</span>
                      <span className="cc-chip tone-idle">{req.category}</span>
                      {req.occurrences > 1 && (
                        <span className="cc-chip tone-ai tabular-nums">พบ {req.occurrences} ครั้ง</span>
                      )}
                    </div>
                    <span className="font-mono text-[11px] tabular-nums cc-dim">
                      {fmtShortTime(req.updatedAt)}
                    </span>
                  </div>

                  <h3 className="flex items-start gap-1.5 text-xs font-bold cc-text">
                    <HelpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                    <span>{req.title}</span>
                  </h3>

                  {req.question && req.question !== req.title && (
                    <p className="text-xs cc-muted">
                      <span className="font-semibold cc-text">คำถามจากสายลูกค้า: </span>
                      {req.question}
                    </p>
                  )}

                  <div
                    className="rounded-lg p-2 text-xs"
                    style={{ background: "var(--cc-panel)", border: "1px solid var(--cc-border)" }}
                  >
                    <p className="font-semibold cc-text">สิ่งที่ต้องการจากลุงจืด:</p>
                    <p className="mt-0.5 leading-snug cc-muted">{req.neededInfo}</p>
                    {req.reason && <p className="mt-1 text-[11px] cc-dim">สาเหตุ: {req.reason}</p>}
                  </div>
                </div>

                {!readOnly && (
                  <div className="space-y-2 pt-1">
                    <textarea
                      rows={2}
                      value={draft}
                      onChange={(e) => setDrafts((prev) => ({ ...prev, [req.id]: e.target.value }))}
                      placeholder="พิมพ์คำตอบ/ข้อเท็จจริงที่ถูกต้องเพื่อให้ AI จำเข้าสมอง BC ทันที..."
                      className="cc-inset w-full px-2.5 py-1.5 text-xs"
                      style={{ border: "1px solid var(--cc-border)", color: "var(--cc-text)" }}
                    />
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={busyId === req.id}
                        onClick={() => void dismissRequest(req.id)}
                        className="cc-btn tone-idle h-8 px-2.5 text-xs"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>ปิดเรื่อง</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyId === req.id}
                        onClick={() => void submitAnswer(req.id)}
                        className="cc-btn cc-btn--solid tone-in h-8 px-3 text-xs"
                      >
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{busyId === req.id ? "กำลังบันทึก..." : "บันทึกและสอน AI ทันที"}</span>
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* Recently Answered Items (optional toggle) */}
      {showAnswered && answeredRequests.length > 0 && (
        <div className="mt-3 space-y-2 border-t border-[var(--cc-border)] pt-3">
          <div className="cc-label">ข้อมูลที่ลุงจืดตอบและสอน AI แล้วล่าสุด</div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {answeredRequests.map((req) => (
              <div
                key={req.id}
                className="cc-inset space-y-1 p-2.5 text-xs"
                style={{ border: "1px solid var(--cc-border)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold cc-text">{req.title}</span>
                  <span className="cc-chip tone-in text-[10px]">สอน AI แล้ว</span>
                </div>
                <p className="cc-muted">{req.answerText}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5-Minute Run History Drawer */}
      {showHistory && (
        <div className="mt-3 space-y-1.5 border-t border-[var(--cc-border)] pt-3">
          <div className="cc-label">ประวัติรอบตรวจคุณภาพสายทุก {intervalMin} นาที</div>
          {history.length === 0 ? (
            <p className="text-xs cc-dim">ยังไม่มีรอบการตรวจสายอัตโนมัติ</p>
          ) : (
            <div className="space-y-1">
              {history.slice(0, 6).map((h, idx) => (
                <div
                  key={`${h.at}-${idx}`}
                  className="cc-inset flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] tabular-nums cc-dim">{fmtShortTime(h.at)}</span>
                    <span className="cc-text">{h.message}</span>
                    {(h.idleChecks ?? 0) > 1 && (
                      <span className="cc-chip tone-idle font-mono text-[10px] tabular-nums">
                        {h.idleChecks} รอบว่าง
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums cc-muted">
                    <span>ตรวจ {h.analyzedCalls}</span>
                    <span>•</span>
                    <span>ฟรี {h.skippedZeroTokenCalls ?? 0}</span>
                    <span>•</span>
                    <span>{h.tokensUsed ?? 0} tok</span>
                    <span>•</span>
                    <span>พบขาด {h.newRequests}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
