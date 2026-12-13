"use client";

import { useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Plus,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldOff,
  Trash2,
  UserCheck,
} from "lucide-react";
import { formatDateTime, formatPhone } from "@/components/LineCard";
import type { CallShieldState } from "@/types/sip";

interface CallShieldPanelProps {
  shield?: CallShieldState;
  readOnly?: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onBlockNumber: (phone: string, reason: string, durationMin: number) => void;
  onUnblockNumber: (phone: string) => void;
  onAddWhitelist: (phone: string, note: string) => void;
  onRemoveWhitelist: (phone: string) => void;
}

export function CallShieldPanel({
  shield,
  readOnly = false,
  onToggleEnabled,
  onBlockNumber,
  onUnblockNumber,
  onAddWhitelist,
  onRemoveWhitelist,
}: CallShieldPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [blockPhone, setBlockPhone] = useState("");
  const [blockReason, setBlockReason] = useState("แกล้งยิงสาย/ก่อกวน");
  const [blockDuration, setBlockDuration] = useState(0);
  const [wlPhone, setWlPhone] = useState("");
  const [wlNote, setWlNote] = useState("");

  const enabled = shield?.config?.enabled !== false;
  const cfg = shield?.config;
  const stats = shield?.stats;
  const blockedList = shield?.blocked || [];
  const whitelist = shield?.whitelist || [];
  const events = shield?.events || [];

  const handleSubmitBlock = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !blockPhone.trim()) return;
    onBlockNumber(blockPhone.trim(), blockReason.trim() || "บล็อกโดยผู้ดูแลระบบ", blockDuration);
    setBlockPhone("");
  };

  const handleSubmitWhitelist = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !wlPhone.trim()) return;
    onAddWhitelist(wlPhone.trim(), wlNote.trim());
    setWlPhone("");
    setWlNote("");
  };

  return (
    <section className={`cc-panel ${enabled ? "tone-in" : "tone-held"} px-4 py-3.5`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={`cc-chip ${enabled ? "tone-in" : "tone-held"}`}>
            {enabled ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldOff className="h-3.5 w-3.5" />}
            <span>เกราะป้องกันยิงสาย / คนแกล้ง</span>
          </span>
          <span className="cc-chip tone-idle tabular-nums">
            <span>บล็อกวันนี้</span>
            <span className="font-mono font-bold">{stats?.blockedToday ?? 0}</span>
          </span>
          <span className={`cc-chip tabular-nums ${(stats?.activeBlockedCount ?? 0) > 0 ? "tone-danger" : "tone-idle"}`}>
            <ShieldBan className="h-3 w-3" />
            <span>แบนอยู่ {stats?.activeBlockedCount ?? 0} เบอร์</span>
          </span>
          {(stats?.whitelistCount ?? 0) > 0 && (
            <span className="cc-chip tone-live tabular-nums">
              <UserCheck className="h-3 w-3" />
              <span>ยกเว้น {stats?.whitelistCount}</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && (
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              onClick={() => onToggleEnabled(!enabled)}
              className={`cc-btn h-8 gap-2 text-xs ${enabled ? "cc-btn--tone tone-in" : "tone-held"}`}
            >
              <span>{enabled ? "ป้องกันเปิดอยู่" : "ปิดชั่วคราว"}</span>
              <span className={`cc-switch ${enabled ? "is-on" : ""}`} aria-hidden="true">
                <span className="cc-switch__knob" />
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="cc-btn h-8 px-3 text-xs"
          >
            <span>{expanded ? "ซ่อนรายละเอียด" : "จัดการ/ดูกฎป้องกัน"}</span>
            {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* Active protection rule summary strip */}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] cc-dim">
        <span>• ซ้อนสูงสุด {cfg?.maxConcurrentPerCaller ?? 1} คู่สาย/เบอร์</span>
        <span>• ยิงถี่ &gt;{cfg?.burstMaxCalls ?? 3} สาย/{cfg?.burstWindowSec ?? 60} วิ → แบน {cfg?.burstBanMin ?? 15} นาที</span>
        <span>• ยิงแล้ววาง ≤{cfg?.shortCallMaxSec ?? 6} วิ ({cfg?.shortCallMaxCount ?? 3} ครั้ง) → แบน {cfg?.shortCallBanMin ?? 30} นาที</span>
        <span>• เปิดสายเงียบ {cfg?.silentPrankSec ?? 45} วิ → ตัดอัตโนมัติ (฿0)</span>
        <span>• เกิน {cfg?.hourlyMaxCalls ?? 12} สาย/ชม. → แบน {cfg?.hourlyBanMin ?? 60} นาที</span>
      </div>

      {expanded && (
        <div className="mt-4 space-y-4 border-t pt-4" style={{ borderColor: "var(--cc-border)" }}>
          {!readOnly && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <form onSubmit={handleSubmitBlock} className="cc-inset space-y-2 p-3">
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold cc-text">
                  <ShieldBan className="h-3.5 w-3.5 text-rose-500" />
                  <span>เพิ่มเบอร์บล็อก (ปฏิเสธก่อนรับสาย ฿0)</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={blockPhone}
                    onChange={(e) => setBlockPhone(e.target.value)}
                    placeholder="เบอร์โทร เช่น 0812345678"
                    className="h-8 min-w-[140px] flex-1 rounded-lg border border-[var(--cc-border)] bg-[var(--cc-panel)] px-2.5 text-xs cc-text outline-none"
                  />
                  <select
                    value={blockDuration}
                    onChange={(e) => setBlockDuration(Number(e.target.value))}
                    className="h-8 rounded-lg border border-[var(--cc-border)] bg-[var(--cc-panel)] px-2 text-xs cc-text outline-none"
                  >
                    <option value={0}>บล็อกถาวร</option>
                    <option value={15}>15 นาที</option>
                    <option value={60}>1 ชั่วโมง</option>
                    <option value={1440}>24 ชั่วโมง</option>
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={blockReason}
                    onChange={(e) => setBlockReason(e.target.value)}
                    placeholder="เหตุผล"
                    className="h-8 flex-1 rounded-lg border border-[var(--cc-border)] bg-[var(--cc-panel)] px-2.5 text-xs cc-text outline-none"
                  />
                  <button type="submit" className="cc-btn cc-btn--solid tone-danger h-8 px-3 text-xs">
                    <ShieldBan className="h-3.5 w-3.5" />
                    <span>บล็อกเบอร์</span>
                  </button>
                </div>
              </form>

              <form onSubmit={handleSubmitWhitelist} className="cc-inset space-y-2 p-3">
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold cc-text">
                  <UserCheck className="h-3.5 w-3.5 text-sky-500" />
                  <span>เบอร์ยกเว้น Whitelist (ไม่มีวันโดนแบนอัตโนมัติ)</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={wlPhone}
                    onChange={(e) => setWlPhone(e.target.value)}
                    placeholder="เบอร์ทีมงาน / VIP"
                    className="h-8 min-w-[140px] flex-1 rounded-lg border border-[var(--cc-border)] bg-[var(--cc-panel)] px-2.5 text-xs cc-text outline-none"
                  />
                  <input
                    type="text"
                    value={wlNote}
                    onChange={(e) => setWlNote(e.target.value)}
                    placeholder="หมายเหตุ (เช่น ลุงจืด)"
                    className="h-8 min-w-[120px] flex-1 rounded-lg border border-[var(--cc-border)] bg-[var(--cc-panel)] px-2.5 text-xs cc-text outline-none"
                  />
                  <button type="submit" className="cc-btn cc-btn--tone tone-live h-8 px-3 text-xs">
                    <Plus className="h-3.5 w-3.5" />
                    <span>เพิ่ม</span>
                  </button>
                </div>
              </form>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {/* Blocked numbers */}
            <div className="cc-inset p-3">
              <div className="mb-2 flex items-center justify-between text-xs font-semibold cc-text">
                <span>เบอร์ที่ถูกบล็อก ({blockedList.length})</span>
                <span className="text-[11px] font-normal cc-dim">รวมทั้งหมด {stats?.totalBlocked ?? 0} ครั้ง</span>
              </div>
              {blockedList.length === 0 ? (
                <p className="py-3 text-center text-xs cc-dim">ยังไม่มีเบอร์ที่ถูกบล็อก</p>
              ) : (
                <div className="max-h-44 space-y-1.5 overflow-y-auto">
                  {blockedList.map((b) => (
                    <div key={b.phone} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--cc-border)] px-2.5 py-1.5 text-xs">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-semibold cc-text">{formatPhone(b.phone)}</span>
                          <span className={`cc-chip h-4 px-1.5 text-[10px] ${b.expiresAt ? "tone-held" : "tone-danger"}`}>
                            {b.expiresAt ? `หมด ${formatDateTime(b.expiresAt)}` : "ถาวร"}
                          </span>
                        </div>
                        <div className="truncate text-[11px] cc-dim">{b.reason}</div>
                      </div>
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() => onUnblockNumber(b.phone)}
                          className="cc-btn h-7 shrink-0 px-2 text-[11px]"
                          title="ปลดบล็อกเบอร์นี้"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>ปลด</span>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Recent shield events + Whitelist */}
            <div className="cc-inset p-3">
              <div className="mb-2 flex items-center justify-between text-xs font-semibold cc-text">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>ประวัติการป้องกันล่าสุด ({events.length})</span>
                </span>
                {whitelist.length > 0 && <span className="text-[11px] font-normal cc-dim">ยกเว้น {whitelist.length} เบอร์</span>}
              </div>
              {whitelist.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {whitelist.map((w) => (
                    <span key={w.phone} className="cc-chip tone-live font-mono text-[11px]">
                      <span>{formatPhone(w.phone)}{w.note ? ` (${w.note})` : ""}</span>
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() => onRemoveWhitelist(w.phone)}
                          className="ml-1 opacity-70 hover:opacity-100"
                          title="ลบออกจาก Whitelist"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
              {events.length === 0 ? (
                <p className="py-3 text-center text-xs cc-dim">ยังไม่พบการยิงสายหรือพฤติกรรมก่อกวน</p>
              ) : (
                <div className="max-h-44 space-y-1.5 overflow-y-auto">
                  {events.slice(0, 12).map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--cc-border)] px-2.5 py-1.5 text-[11px]">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-semibold cc-text">{formatPhone(ev.phone)}</span>
                          <span className="cc-chip tone-danger h-4 px-1.5 font-mono text-[10px]">SIP {ev.sipCode}</span>
                        </div>
                        <div className="truncate cc-dim">{ev.reason}</div>
                      </div>
                      <span className="shrink-0 font-mono tabular-nums cc-dim">{formatDateTime(ev.at)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
