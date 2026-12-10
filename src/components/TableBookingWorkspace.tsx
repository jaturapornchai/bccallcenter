"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BellRing,
  Bot,
  Box,
  Calendar,
  CheckCircle2,
  Clock,
  Lock,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  UserCheck,
  UserX,
  Users,
  UtensilsCrossed,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { LIVE_STATE_META, Restaurant3DScene, resolveLiveState } from "@/components/Restaurant3DScene";
import type { TableLiveState } from "@/components/Restaurant3DScene";
import {
  hasTableAlertBeenAnnounced,
  markTableAlertAnnounced,
  speakTableAlert,
  stopTableSpeech,
} from "@/lib/voice-alert";
import type { TableAlertEvent } from "@/lib/voice-alert";

interface TableBooking {
  id: string;
  tableId: string;
  zone: string;
  zoneLabel: string;
  customerName: string;
  phone: string;
  date: string;
  startTime: string;
  endTime: string;
  durationMin: number;
  partySize: number;
  status: "confirmed" | "seated" | "completed" | "cancelled" | "no_show";
  source: "ai_phone" | "manual";
  note: string;
  createdAt: string;
  updatedAt: string;
}

interface TableInfo {
  id: string;
  name: string;
  zone: string;
  zoneLabel: string;
  capacity: number;
  enabled: boolean;
  highlight?: string;
  features?: string[];
  status: "available" | "booked" | "seated";
  liveState?: TableLiveState;
  minutesUntil?: number | null;
  arrivalHint?: string;
  activeBooking: TableBooking | null;
  dayBookings: TableBooking[];
}

interface ZoneInfo {
  id: string;
  label: string;
}

interface OverviewStats {
  totalTables: number;
  availableCount: number;
  bookedCount: number;
  arrivingSoonCount?: number;
  overdueCount?: number;
  seatedCount: number;
  todayBookings: number;
  totalGuests: number;
  unacknowledgedAlerts?: number;
}

interface OverviewResponse {
  ok: boolean;
  date: string;
  time: string | null;
  durationMin: number;
  zones: ZoneInfo[];
  tables: TableInfo[];
  bookings: TableBooking[];
  alerts?: TableAlertEvent[];
  stats: OverviewStats;
}

export interface TableBookingWorkspaceProps {
  theme?: "light" | "dark";
  readOnly?: boolean;
  syncVersion?: number;
  latestEvent?: TableAlertEvent | null;
  voiceAlertEnabled?: boolean;
  onToggleVoiceAlert?: () => void;
  onNotify?: (msg: string) => void;
  onCountChange?: (activeCount: number) => void;
}

function getBangkokDateStr(offsetDays = 0): string {
  const bkk = new Date(Date.now() + 7 * 3600_000 + offsetDays * 86400_000);
  return bkk.toISOString().slice(0, 10);
}

const TIME_PRESETS: Array<{ value: string; label: string }> = [
  { value: "", label: "ตอนนี้ / ทั้งวัน" },
  { value: "12:00", label: "12:00" },
  { value: "17:00", label: "17:00" },
  { value: "18:00", label: "18:00" },
  { value: "19:00", label: "19:00" },
  { value: "20:00", label: "20:00" },
];

const DURATION_OPTIONS = [60, 90, 120, 150, 180];

const BOOKING_STATUS_META: Record<TableBooking["status"], { label: string; tone: string }> = {
  confirmed: { label: "ยืนยันแล้ว", tone: "tone-held" },
  seated: { label: "กำลังนั่งทาน", tone: "tone-ai" },
  completed: { label: "เช็กบิลแล้ว", tone: "tone-in" },
  cancelled: { label: "ยกเลิก", tone: "tone-idle" },
  no_show: { label: "ไม่มา", tone: "tone-danger" },
};

const BOOKING_STATUS_FILTERS: Array<{ value: "all" | TableBooking["status"]; label: string }> = [
  { value: "all", label: "ทั้งหมด" },
  { value: "confirmed", label: "ยืนยันแล้ว" },
  { value: "seated", label: "กำลังนั่ง" },
  { value: "completed", label: "เสร็จสิ้น" },
  { value: "cancelled", label: "ยกเลิก" },
];

export function TableBookingWorkspace({
  theme = "light",
  readOnly = false,
  syncVersion = 0,
  latestEvent = null,
  voiceAlertEnabled = true,
  onToggleVoiceAlert,
  onNotify,
  onCountChange,
}: TableBookingWorkspaceProps) {
  const sceneAnchorRef = useRef<HTMLDivElement | null>(null);
  const initialMountAlertsHandledRef = useRef<boolean>(false);
  const repeatReminderRef = useRef<Map<string, number>>(new Map());
  const [date, setDate] = useState<string>(() => getBangkokDateStr(0));
  const [time, setTime] = useState<string>("");
  const [zone, setZone] = useState<string>("all");
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [searchText, setSearchText] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<"all" | TableBooking["status"]>("all");
  const [selectedTableId, setSelectedTableId] = useState<string | null>(null);
  const [show3D, setShow3D] = useState<boolean>(true);
  const [lastUpdated, setLastUpdated] = useState<string>("");
  const [speechBlocked, setSpeechBlocked] = useState<boolean>(false);
  const [localEvent, setLocalEvent] = useState<TableAlertEvent | null>(null);

  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [suggested, setSuggested] = useState<TableInfo[]>([]);
  const [form, setForm] = useState({
    tableId: "",
    date: getBangkokDateStr(0),
    time: "18:00",
    durationMin: 120,
    partySize: 4,
    customerName: "",
    phone: "",
    note: "",
  });

  const fetchOverview = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (date) qs.set("date", date);
      if (time) qs.set("time", time);
      if (zone && zone !== "all") qs.set("zone", zone);
      qs.set("_t", String(Date.now()));
      const res = await fetch(`/api/tables/overview?${qs.toString()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as OverviewResponse;
      if (data?.ok) {
        setOverview(data);
        setLastUpdated(
          new Date().toLocaleTimeString("th-TH", {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })
        );
        onCountChange?.(data.stats?.todayBookings ?? 0);
      }
    } catch {
      // ignore transient network error
    } finally {
      setLoading(false);
    }
  }, [date, time, zone, onCountChange]);

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview, syncVersion]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void fetchOverview();
      }
    }, 3_000);
    return () => clearInterval(timer);
  }, [fetchOverview]);

  const tables = overview?.tables ?? [];
  const bookings = overview?.bookings ?? [];
  const alerts = overview?.alerts ?? [];
  const pendingAlerts = useMemo(() => alerts.filter((a) => !a.acknowledgedAt), [alerts]);
  const activeLatestEvent = useMemo(() => {
    if (latestEvent && localEvent) {
      return (latestEvent.createdAt || "") >= (localEvent.createdAt || "") ? latestEvent : localEvent;
    }
    return latestEvent || localEvent;
  }, [latestEvent, localEvent]);

  // Announce newly detected pending alerts (fallback when WebSocket event arrived before tab opened or missed)
  useEffect(() => {
    if (!overview?.alerts) return;
    if (!initialMountAlertsHandledRef.current) {
      initialMountAlertsHandledRef.current = true;
      for (const a of overview.alerts) {
        markTableAlertAnnounced(a.id);
      }
      return;
    }
    const freshUnack = overview.alerts.find((a) => !a.acknowledgedAt && !hasTableAlertBeenAnnounced(a.id));
    if (freshUnack) {
      setLocalEvent(freshUnack);
      markTableAlertAnnounced(freshUnack.id);
      if (voiceAlertEnabled) {
        const spoke = speakTableAlert(freshUnack, readOnly, () => setSpeechBlocked(true));
        if (!spoke) setSpeechBlocked(true);
      }
    }
  }, [overview?.alerts, voiceAlertEnabled, readOnly]);

  // Gentle 45s repeat voice reminder (up to 3x) while unacknowledged booked/cancelled alert remains
  useEffect(() => {
    if (!voiceAlertEnabled || pendingAlerts.length === 0) return;
    const important = pendingAlerts.find((a) => a.kind === "booked" || a.kind === "cancelled");
    if (!important) return;
    const timer = setInterval(() => {
      const count = repeatReminderRef.current.get(important.id) || 0;
      if (count >= 3) return;
      repeatReminderRef.current.set(important.id, count + 1);
      speakTableAlert(important, readOnly, () => setSpeechBlocked(true));
    }, 45_000);
    return () => clearInterval(timer);
  }, [pendingAlerts, voiceAlertEnabled, readOnly]);

  const acknowledgeAlert = useCallback(
    async (alertId: string) => {
      if (readOnly) return;
      stopTableSpeech();
      setBusy(`ack-${alertId}`);
      try {
        const res = await fetch("/api/tables/alerts/ack", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: alertId }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          onNotify?.(data?.error || "กดรับทราบไม่สำเร็จ");
          return;
        }
        repeatReminderRef.current.delete(alertId);
        onNotify?.("บันทึกพนักงานรับทราบเรียบร้อย");
        await fetchOverview();
      } catch {
        onNotify?.("เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์");
      } finally {
        setBusy(null);
      }
    },
    [readOnly, onNotify, fetchOverview]
  );

  const acknowledgeAllAlerts = useCallback(async () => {
    if (readOnly) return;
    stopTableSpeech();
    setBusy("ack-all");
    try {
      const res = await fetch("/api/tables/alerts/ack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        onNotify?.(data?.error || "กดรับทราบทั้งหมดไม่สำเร็จ");
        return;
      }
      repeatReminderRef.current.clear();
      onNotify?.("กดรับทราบแจ้งเตือนโต๊ะทั้งหมดแล้ว");
      await fetchOverview();
    } catch {
      onNotify?.("เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์");
    } finally {
      setBusy(null);
    }
  }, [readOnly, onNotify, fetchOverview]);

  const replayAlertVoice = useCallback(
    (alert: TableAlertEvent) => {
      setSpeechBlocked(false);
      speakTableAlert(alert, readOnly, () => setSpeechBlocked(true));
    },
    [readOnly]
  );

  const zones = overview?.zones ?? [
    { id: "indoor", label: "ในร้าน (แอร์)" },
    { id: "outdoor", label: "ระเบียงวิวสวน" },
    { id: "vip", label: "ห้อง VIP" },
  ];
  const stats: OverviewStats = overview?.stats ?? {
    totalTables: tables.length,
    availableCount: 0,
    bookedCount: 0,
    seatedCount: 0,
    todayBookings: 0,
    totalGuests: 0,
  };

  const tablesByZone = useMemo(() => {
    return zones
      .filter((z) => zone === "all" || z.id === zone)
      .map((z) => ({
        zone: z,
        items: tables.filter((t) => t.zone === z.id),
      }))
      .filter((grp) => grp.items.length > 0);
  }, [zones, tables, zone]);

  const filteredBookings = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return bookings.filter((b) => {
      if (statusFilter !== "all" && b.status !== statusFilter) return false;
      if (!q) return true;
      const hay = `${b.id} ${b.tableId} ${b.zoneLabel} ${b.customerName} ${b.phone} ${b.note}`.toLowerCase();
      return hay.includes(q);
    });
  }, [bookings, searchText, statusFilter]);

  const openBookModal = useCallback(
    (presetTableId = "") => {
      if (readOnly) {
        onNotify?.("โหมดผู้ชม (ดูได้อย่างเดียว) — กรุณาเข้าสู่ระบบผู้ดูแลเพื่อจองโต๊ะ");
        return;
      }
      const targetTable = tables.find((t) => t.id === presetTableId);
      setForm({
        tableId: presetTableId,
        date,
        time: time || "18:00",
        durationMin: 120,
        partySize: targetTable ? Math.min(targetTable.capacity, 4) : 4,
        customerName: "",
        phone: "",
        note: "",
      });
      setFormError(null);
      setSuggested([]);
      setModalOpen(true);
    },
    [readOnly, onNotify, tables, date, time]
  );

  const patchStatus = useCallback(
    async (bookingId: string, nextStatus: TableBooking["status"], actionLabel: string) => {
      if (readOnly) return;
      setBusy(bookingId);
      try {
        const res = await fetch(`/api/tables/bookings/${encodeURIComponent(bookingId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: nextStatus }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          onNotify?.(data?.error || `อัปเดตสถานะไม่สำเร็จ`);
          return;
        }
        onNotify?.(`${actionLabel}โต๊ะ ${data.booking?.tableId || ""} เรียบร้อย`);
        if (data.alert) setLocalEvent(data.alert as TableAlertEvent);
        await fetchOverview();
      } catch {
        onNotify?.("เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์");
      } finally {
        setBusy(null);
      }
    },
    [readOnly, onNotify, fetchOverview]
  );

  const runDemoAction = useCallback(
    async (action: "seed" | "clear") => {
      if (readOnly) return;
      setBusy(`demo-${action}`);
      try {
        const res = await fetch("/api/tables/demo", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, date }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          onNotify?.(data?.error || "ดำเนินการไม่สำเร็จ");
          return;
        }
        onNotify?.(action === "clear" ? "ล้างคิวจองวันนี้เรียบร้อย" : "เพิ่มข้อมูลจำลองสำหรับ Demo เรียบร้อย");
        await fetchOverview();
      } catch {
        onNotify?.("เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์");
      } finally {
        setBusy(null);
      }
    },
    [readOnly, date, onNotify, fetchOverview]
  );

  const submitBooking = useCallback(async () => {
    if (readOnly || submitting) return;
    if (!form.customerName.trim()) {
      setFormError("กรุณาระบุชื่อลูกค้าผู้จอง");
      return;
    }
    setSubmitting(true);
    setFormError(null);
    setSuggested([]);
    try {
      const res = await fetch("/api/tables/bookings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tableId: form.tableId,
          date: form.date,
          time: form.time,
          durationMin: form.durationMin,
          partySize: form.partySize,
          customerName: form.customerName.trim(),
          phone: form.phone.trim(),
          note: form.note.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setFormError(data?.error || "จองโต๊ะไม่สำเร็จ");
        setSuggested(Array.isArray(data?.suggestedTables) ? data.suggestedTables : []);
        return;
      }
      setModalOpen(false);
      onNotify?.(`จองโต๊ะ ${data.booking?.tableId || ""} เวลา ${data.booking?.startTime || ""} น. สำเร็จ`);
      if (data.alert) setLocalEvent(data.alert as TableAlertEvent);
      await fetchOverview();
    } catch {
      setFormError("ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้");
    } finally {
      setSubmitting(false);
    }
  }, [readOnly, submitting, form, onNotify, fetchOverview]);

  const inputStyle = {
    border: "1px solid var(--cc-border)",
    color: "var(--cc-text)",
  } as const;

  return (
    <div className="space-y-4">
      {/* Monitor Control Bar */}
      <section className="cc-panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="cc-icon-tile tone-in">
              <UtensilsCrossed className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold leading-none cc-text">มอนิเตอร์โต๊ะอาหารเรียลไทม์</h2>
                <span className="cc-chip tone-in font-mono">
                  <span className="cc-led cc-led--blink" />
                  <span>LIVE</span>
                </span>
                {lastUpdated && (
                  <span className="cc-chip tone-idle font-mono text-[11px] tabular-nums">
                    อัปเดตล่าสุด {lastUpdated}
                  </span>
                )}
                <span className="cc-chip tone-ai">
                  <Bot className="h-3 w-3" aria-hidden="true" />
                  <span>J.A.R.V.I.S รับจองอัตโนมัติ</span>
                </span>
              </div>
              <p className="mt-1 text-xs cc-muted">
                เช็กโต๊ะว่าง จุดเด่นทำเลที่นั่ง และอัปเดตคิวจองจากการรับสาย AI ทันที
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!readOnly ? (
              <>
                <button
                  type="button"
                  onClick={() => openBookModal("")}
                  className="cc-btn cc-btn--solid tone-in h-8 px-3 text-xs"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>จองโต๊ะใหม่</span>
                </button>
                <button
                  type="button"
                  disabled={busy === "demo-seed"}
                  onClick={() => void runDemoAction("seed")}
                  className="cc-btn cc-btn--tone tone-ai h-8 px-3 text-xs"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>ใส่ข้อมูล Demo</span>
                </button>
                <button
                  type="button"
                  disabled={busy === "demo-clear"}
                  onClick={() => void runDemoAction("clear")}
                  className="cc-btn tone-danger h-8 px-3 text-xs"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>ล้างการจองวันนี้</span>
                </button>
              </>
            ) : (
              <span className="cc-chip tone-held h-8 px-3">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>โหมดผู้ชม (ดูสถานะโต๊ะได้อย่างเดียว)</span>
              </span>
            )}
            <button
              type="button"
              onClick={() => setShow3D((v) => !v)}
              className={`cc-btn h-8 px-3 text-xs ${show3D ? "cc-btn--tone tone-live" : ""}`}
              title="เปิด/ปิด แบบจำลองร้าน 3 มิติ"
            >
              <Box className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{show3D ? "ซ่อน 3D" : "แสดง 3D"}</span>
            </button>
            {onToggleVoiceAlert && (
              <button
                type="button"
                onClick={onToggleVoiceAlert}
                className={`cc-btn h-8 px-3 text-xs ${voiceAlertEnabled ? "cc-btn--tone tone-held" : ""}`}
                title="เปิด/ปิด เสียงพูดแจ้งเตือนจอง/ยกเลิกโต๊ะ"
              >
                {voiceAlertEnabled ? (
                  <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{voiceAlertEnabled ? "เสียงเตือนโต๊ะ: เปิด" : "เสียงเตือนโต๊ะ: ปิด"}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void fetchOverview()}
              className="cc-btn h-8 px-3 text-xs"
              title="รีเฟรชข้อมูลโต๊ะ"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              <span>รีเฟรช</span>
            </button>
          </div>
        </div>

        {/* Filter Rows */}
        <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-[var(--cc-border)] pt-3">
          {/* Date */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="cc-label mr-1 inline-flex items-center gap-1">
              <Calendar className="h-3 w-3" aria-hidden="true" />
              <span>วันที่</span>
            </span>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value || getBangkokDateStr(0))}
              className="cc-inset h-8 px-2.5 text-xs tabular-nums"
              style={inputStyle}
            />
            <button
              type="button"
              onClick={() => setDate(getBangkokDateStr(0))}
              className={`cc-btn h-8 px-2.5 text-xs ${date === getBangkokDateStr(0) ? "cc-btn--tone tone-live" : ""}`}
            >
              วันนี้
            </button>
            <button
              type="button"
              onClick={() => setDate(getBangkokDateStr(1))}
              className={`cc-btn h-8 px-2.5 text-xs ${date === getBangkokDateStr(1) ? "cc-btn--tone tone-live" : ""}`}
            >
              พรุ่งนี้
            </button>
          </div>

          {/* Time */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="cc-label mr-1 inline-flex items-center gap-1">
              <Clock className="h-3 w-3" aria-hidden="true" />
              <span>เวลา</span>
            </span>
            {TIME_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => setTime(p.value)}
                className={`cc-btn h-8 px-2.5 text-xs tabular-nums ${time === p.value ? "cc-btn--tone tone-in" : ""}`}
              >
                {p.label}
              </button>
            ))}
            <input
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              className="cc-inset h-8 px-2 text-xs tabular-nums"
              style={inputStyle}
              title="เลือกเวลาตรวจสอบโต๊ะว่าง"
            />
          </div>

          {/* Zone */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="cc-label mr-1">โซน</span>
            <button
              type="button"
              onClick={() => setZone("all")}
              className={`cc-btn h-8 px-2.5 text-xs ${zone === "all" ? "cc-btn--tone tone-ai" : ""}`}
            >
              ทั้งหมด
            </button>
            {zones.map((z) => (
              <button
                key={z.id}
                type="button"
                onClick={() => setZone(z.id)}
                className={`cc-btn h-8 px-2.5 text-xs ${zone === z.id ? "cc-btn--tone tone-ai" : ""}`}
              >
                {z.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Staff Acknowledge Alert Bar (Booked / Cancelled / Seated / Completed) */}
      {pendingAlerts.length > 0 && (
        <section
          aria-live="assertive"
          className="cc-panel cc-callback-alert tone-held p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="cc-icon-tile tone-held">
                <BellRing className="h-4 w-4 animate-bounce" aria-hidden="true" />
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-bold leading-none cc-text">
                  แจ้งเตือนโต๊ะอาหารรอพนักงานรับทราบ ({pendingAlerts.length} รายการ)
                </h3>
                {speechBlocked && (
                  <button
                    type="button"
                    onClick={() => replayAlertVoice(pendingAlerts[0])}
                    className="cc-btn cc-btn--tone tone-danger h-7 px-2.5 text-xs"
                  >
                    <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>แตะเพื่อเปิดเสียงเตือน</span>
                  </button>
                )}
              </div>
            </div>

            {!readOnly && pendingAlerts.length > 1 && (
              <button
                type="button"
                disabled={busy === "ack-all"}
                onClick={() => void acknowledgeAllAlerts()}
                className="cc-btn cc-btn--solid tone-in h-8 px-3 text-xs"
              >
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>รับทราบทั้งหมด</span>
              </button>
            )}
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2">
            {pendingAlerts.slice(0, 4).map((al) => {
              const kindLabel =
                al.kind === "booked"
                  ? "จองโต๊ะใหม่"
                  : al.kind === "cancelled"
                    ? "ยกเลิกจอง (ว่างแล้ว)"
                    : al.kind === "seated"
                      ? "เช็กอินกำลังทาน"
                      : al.kind === "completed"
                        ? "เช็กบิล (ว่างแล้ว)"
                        : "ไม่มาตามนัด";
              const kindTone =
                al.kind === "cancelled" || al.kind === "completed"
                  ? "tone-in"
                  : al.kind === "booked"
                    ? "tone-held"
                    : "tone-danger";
              return (
                <div
                  key={al.id}
                  className="cc-inset flex flex-wrap items-center justify-between gap-2 p-2.5"
                  style={{ border: "1px solid var(--cc-border)" }}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`cc-chip ${kindTone}`}>{kindLabel}</span>
                      <span className="text-xs font-bold tabular-nums cc-text">โต๊ะ {al.tableId}</span>
                      <span className="text-xs cc-muted">({al.zoneLabel})</span>
                      {al.source === "ai_phone" && (
                        <span className="cc-chip tone-ai text-[10px]">
                          <Bot className="h-3 w-3" aria-hidden="true" />
                          <span>AI รับสาย</span>
                        </span>
                      )}
                    </div>
                    <p className="text-xs tabular-nums cc-muted">
                      {al.customerName ? `${al.customerName} • ` : ""}
                      {al.partySize} ท่าน • {al.startTime}–{al.endTime} น.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => replayAlertVoice(al)}
                      className="cc-btn cc-btn--tone tone-held h-8 px-2.5 text-xs"
                      title="ฟังเสียงพูดแจ้งเตือนซ้ำ"
                    >
                      <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>ฟังเสียง</span>
                    </button>
                    {show3D && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedTableId(al.tableId);
                          sceneAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                        }}
                        className="cc-btn h-8 px-2.5 text-xs"
                      >
                        <Box className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>ดูใน 3D</span>
                      </button>
                    )}
                    {!readOnly && (
                      <button
                        type="button"
                        disabled={busy === `ack-${al.id}`}
                        onClick={() => void acknowledgeAlert(al.id)}
                        className="cc-btn cc-btn--solid tone-in h-8 px-3 text-xs"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>รับทราบแล้ว</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 5 KPI Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <div className="cc-panel tone-live p-3.5">
          <div className="cc-label">โต๊ะทั้งหมด</div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tabular-nums cc-text">{stats.totalTables}</span>
            <span className="text-xs cc-muted">โต๊ะ</span>
          </div>
        </div>
        <div className="cc-panel tone-in p-3.5">
          <div className="cc-label">โต๊ะว่าง</div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tabular-nums cc-ink">{stats.availableCount}</span>
            <span className="text-xs cc-muted">โต๊ะพร้อมรับลูกค้า</span>
          </div>
        </div>
        <div className="cc-panel tone-held p-3.5">
          <div className="cc-label">จองแล้ว</div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tabular-nums cc-ink">{stats.bookedCount}</span>
            <span className="text-xs cc-muted">โต๊ะมีคิวจอง</span>
          </div>
        </div>
        <div className="cc-panel tone-ai p-3.5">
          <div className="cc-label">กำลังนั่งทาน</div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tabular-nums cc-ink">{stats.seatedCount}</span>
            <span className="text-xs cc-muted">โต๊ะใช้งานอยู่</span>
          </div>
        </div>
        <div className="cc-panel tone-live col-span-2 p-3.5 sm:col-span-1">
          <div className="cc-label">แขกรวมวันนี้</div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tabular-nums cc-text">{stats.totalGuests}</span>
            <span className="text-xs cc-muted">ท่าน ({stats.todayBookings} คิว)</span>
          </div>
        </div>
      </div>

      {/* Interactive 3D Restaurant Monitor */}
      {show3D && (
        <div ref={sceneAnchorRef}>
          <Restaurant3DScene
            tables={tables}
            stats={stats}
            lastUpdated={lastUpdated}
            latestEvent={activeLatestEvent}
            pendingAlerts={pendingAlerts}
            onAcknowledgeAlert={acknowledgeAlert}
            onAcknowledgeAllAlerts={acknowledgeAllAlerts}
            onReplayAlertVoice={replayAlertVoice}
            voiceAlertEnabled={voiceAlertEnabled}
            onToggleVoiceAlert={onToggleVoiceAlert}
            theme={theme}
            readOnly={readOnly}
            selectedTableId={selectedTableId}
            onSelectTable={setSelectedTableId}
            onBookTable={openBookModal}
            onPatchStatus={patchStatus}
            busyId={busy}
          />
        </div>
      )}

      {/* Main 2-column Workspace */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: Visual Floor Plan */}
        <section className="cc-panel space-y-4 p-4 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold cc-text">ผังโต๊ะอาหารแยกตามโซน</h3>
              <p className="text-xs cc-muted">
                {time ? `แสดงสถานะช่วงเวลา ${time} น. วันที่ ${date}` : `แสดงสถานะปัจจุบันวันที่ ${date}`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(["available", "booked", "arriving_soon", "overdue", "seated"] as TableLiveState[]).map((st) => {
                const sm = LIVE_STATE_META[st];
                return (
                  <span
                    key={st}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                    style={{ border: `1.5px solid ${sm.css}` }}
                  >
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: sm.css }} />
                    <span>{sm.label}</span>
                  </span>
                );
              })}
            </div>
          </div>

          {tablesByZone.length === 0 ? (
            <div className="cc-empty p-6 text-center text-xs cc-muted">ไม่พบโต๊ะในโซนที่เลือก</div>
          ) : (
            <div className="space-y-4">
              {tablesByZone.map((grp) => (
                <div key={grp.zone.id} className="space-y-2.5">
                  <div className="flex items-center justify-between border-b border-[var(--cc-border)] pb-1.5">
                    <span className="text-xs font-bold cc-text">{grp.zone.label}</span>
                    <span className="text-[11px] tabular-nums cc-muted">
                      ว่าง {grp.items.filter((t) => t.status === "available").length} / {grp.items.length} โต๊ะ
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {grp.items.map((t) => {
                      const liveSt = resolveLiveState(t);
                      const lmeta = LIVE_STATE_META[liveSt] ?? LIVE_STATE_META.available;
                      const bk = t.activeBooking;
                      return (
                        <article
                          key={t.id}
                          className={`cc-inset flex flex-col justify-between gap-2.5 p-3 ${lmeta.tone}`}
                          style={{ border: `1.5px solid ${lmeta.css}` }}
                        >
                          <div className="space-y-2">
                            {/* Top Row: ID + Capacity + Status */}
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="text-sm font-bold tabular-nums cc-text">{t.id}</span>
                                <span className="cc-chip tone-idle tabular-nums">
                                  <Users className="h-3 w-3" aria-hidden="true" />
                                  <span>{t.capacity} ที่นั่ง</span>
                                </span>
                              </div>
                              <span
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold"
                                style={{
                                  backgroundColor: lmeta.css,
                                  color: liveSt === "booked" ? "#0f172a" : "#ffffff",
                                }}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full bg-current ${lmeta.pulse ? "animate-ping" : ""}`}
                                />
                                <span>{lmeta.label}</span>
                              </span>
                            </div>

                            {t.arrivalHint && (
                              <p className="text-[11px] font-semibold cc-text">{t.arrivalHint}</p>
                            )}

                            {/* Selling Highlight & Feature Chips */}
                            {(t.highlight || (t.features && t.features.length > 0)) && (
                              <div className="space-y-1.5">
                                {t.features && t.features.length > 0 && (
                                  <div className="flex flex-wrap gap-1">
                                    {t.features.map((feat) => (
                                      <span key={feat} className="cc-chip tone-live text-[10px]">
                                        {feat}
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {t.highlight && (
                                  <p className="text-[11px] leading-snug cc-muted">{t.highlight}</p>
                                )}
                              </div>
                            )}

                            {/* Active Booking Info */}
                            {bk ? (
                              <div
                                className="rounded-lg p-2 text-xs"
                                style={{
                                  background: "var(--cc-panel)",
                                  border: "1px solid var(--cc-border)",
                                }}
                              >
                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                  <span className="font-semibold cc-text">{bk.customerName}</span>
                                  {bk.source === "ai_phone" && (
                                    <span className="cc-chip tone-ai text-[10px]">
                                      <Bot className="h-3 w-3" aria-hidden="true" />
                                      <span>AI จอง</span>
                                    </span>
                                  )}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] tabular-nums cc-muted">
                                  <span>
                                    {bk.startTime}–{bk.endTime} น.
                                  </span>
                                  <span>•</span>
                                  <span>{bk.partySize} ท่าน</span>
                                  {bk.phone && (
                                    <>
                                      <span>•</span>
                                      <span>{bk.phone}</span>
                                    </>
                                  )}
                                </div>
                                {bk.note && <p className="mt-1 text-[11px] cc-dim">{bk.note}</p>}
                              </div>
                            ) : (
                              <p className="text-[11px] cc-dim">พร้อมรับลูกค้าทันที หรือกดจองล่วงหน้าได้</p>
                            )}
                          </div>

                          {/* Card Actions */}
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {show3D && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedTableId(t.id);
                                  sceneAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                                }}
                                className={`cc-btn h-8 px-2.5 text-xs ${selectedTableId === t.id ? "cc-btn--tone tone-live" : ""}`}
                                title="เลื่อนกล้อง 3D ไปส่องโต๊ะนี้"
                              >
                                <Box className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>ดูใน 3D</span>
                              </button>
                            )}
                            {!readOnly && (
                              <>
                                {t.status === "available" ? (
                                  <button
                                    type="button"
                                    onClick={() => openBookModal(t.id)}
                                    className="cc-btn cc-btn--tone tone-in h-8 px-3 text-xs"
                                  >
                                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                                    <span>จองโต๊ะนี้</span>
                                  </button>
                                ) : bk ? (
                                  <>
                                    {bk.status === "confirmed" && (
                                      <button
                                        type="button"
                                        disabled={busy === bk.id}
                                        onClick={() => void patchStatus(bk.id, "seated", "เช็กอิน")}
                                        className="cc-btn cc-btn--tone tone-ai h-8 px-2.5 text-xs"
                                      >
                                        <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                                        <span>เช็กอิน</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={busy === bk.id}
                                      onClick={() => void patchStatus(bk.id, "completed", "เช็กบิลปล่อยว่าง")}
                                      className="cc-btn cc-btn--tone tone-in h-8 px-2.5 text-xs"
                                    >
                                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>เช็กบิล (ว่าง)</span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy === bk.id}
                                      onClick={() => void patchStatus(bk.id, "cancelled", "ยกเลิกจอง")}
                                      className="cc-btn tone-danger h-8 px-2.5 text-xs"
                                    >
                                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>ยกเลิก</span>
                                    </button>
                                  </>
                                ) : null}
                              </>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Right: Booking Queue Feed */}
        <section className="cc-panel flex flex-col gap-3 p-4 lg:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold cc-text">คิวจองโต๊ะวันที่ {date}</h3>
              <p className="text-xs cc-muted">เรียงตามเวลาเข้าใช้บริการ</p>
            </div>
            <span className="cc-chip tone-live tabular-nums">{filteredBookings.length} รายการ</span>
          </div>

          {/* Search & Status Filter */}
          <div className="space-y-2">
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 cc-dim" aria-hidden="true" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="ค้นหาชื่อลูกค้า โต๊ะ เบอร์โทร รหัสจอง..."
                className="cc-inset h-8 w-full pl-8 pr-3 text-xs"
                style={inputStyle}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {BOOKING_STATUS_FILTERS.map((f) => (
                <button
                  key={f.value}
                  type="button"
                  onClick={() => setStatusFilter(f.value)}
                  className={`cc-btn h-8 px-2.5 text-xs ${statusFilter === f.value ? "cc-btn--tone tone-live" : ""}`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Booking List */}
          {filteredBookings.length === 0 ? (
            <div className="cc-empty flex flex-col items-center justify-center gap-2 p-8 text-center">
              <UtensilsCrossed className="h-6 w-6 cc-dim" aria-hidden="true" />
              <p className="text-xs font-medium cc-muted">ยังไม่มีรายการจองโต๊ะในช่วงที่เลือก</p>
              {!readOnly && (
                <button
                  type="button"
                  onClick={() => void runDemoAction("seed")}
                  className="cc-btn cc-btn--tone tone-ai mt-1 h-8 px-3 text-xs"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>กดเพื่อใส่ข้อมูล Demo</span>
                </button>
              )}
            </div>
          ) : (
            <div className="cc-scroll max-h-[680px] space-y-2.5 overflow-y-auto pr-1">
              {filteredBookings.map((b) => {
                const smeta = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.confirmed;
                const isActive = b.status === "confirmed" || b.status === "seated";
                return (
                  <article
                    key={b.id}
                    className="cc-inset space-y-2 p-3"
                    style={{ border: "1px solid var(--cc-border)" }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-bold tabular-nums cc-text">โต๊ะ {b.tableId}</span>
                        <span className="cc-chip tone-idle">{b.zoneLabel}</span>
                        <span className={`cc-chip ${b.source === "ai_phone" ? "tone-ai" : "tone-live"}`}>
                          {b.source === "ai_phone" ? (
                            <>
                              <Bot className="h-3 w-3" aria-hidden="true" />
                              <span>AI รับสายจอง</span>
                            </>
                          ) : (
                            <span>จองหน้าจอ</span>
                          )}
                        </span>
                      </div>
                      <span className={`cc-chip ${smeta.tone}`}>{smeta.label}</span>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold cc-text">{b.customerName}</span>
                      <span className="font-mono text-[11px] tabular-nums cc-muted">{b.id}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] tabular-nums cc-muted">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" aria-hidden="true" />
                        <span>
                          {b.startTime}–{b.endTime} น.
                        </span>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Users className="h-3 w-3" aria-hidden="true" />
                        <span>{b.partySize} ท่าน</span>
                      </span>
                      {b.phone && (
                        <span className="inline-flex items-center gap-1">
                          <Phone className="h-3 w-3" aria-hidden="true" />
                          <span>{b.phone}</span>
                        </span>
                      )}
                    </div>

                    {b.note && <p className="text-[11px] cc-dim">{b.note}</p>}

                    {!readOnly && isActive && (
                      <footer className="flex flex-wrap items-center gap-1.5 pt-1">
                        {b.status === "confirmed" && (
                          <button
                            type="button"
                            disabled={busy === b.id}
                            onClick={() => void patchStatus(b.id, "seated", "เช็กอิน")}
                            className="cc-btn cc-btn--tone tone-ai h-8 px-2.5 text-xs"
                          >
                            <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>เช็กอิน</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy === b.id}
                          onClick={() => void patchStatus(b.id, "completed", "เช็กบิล")}
                          className="cc-btn cc-btn--tone tone-in h-8 px-2.5 text-xs"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>เช็กบิล</span>
                        </button>
                        {b.status === "confirmed" && (
                          <button
                            type="button"
                            disabled={busy === b.id}
                            onClick={() => void patchStatus(b.id, "no_show", "บันทึกไม่มา")}
                            className="cc-btn tone-held h-8 px-2.5 text-xs"
                          >
                            <UserX className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>ไม่มา</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy === b.id}
                          onClick={() => void patchStatus(b.id, "cancelled", "ยกเลิก")}
                          className="cc-btn tone-danger h-8 px-2.5 text-xs"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>ยกเลิก</span>
                        </button>
                      </footer>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Admin Quick Booking Modal */}
      {modalOpen && !readOnly ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: "rgba(2, 6, 23, 0.55)", backdropFilter: "blur(2px)" }}
          role="dialog"
          aria-modal="true"
          aria-label="จองโต๊ะใหม่"
        >
          <div
            className="cc-panel flex max-h-[90vh] w-full max-w-lg flex-col overflow-y-auto p-4"
            style={{ background: "var(--cc-drawer)", border: "1px solid var(--cc-border-strong)" }}
          >
            <header className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="cc-icon-tile tone-in flex h-8 w-8 items-center justify-center">
                  <Plus className="h-4 w-4" aria-hidden="true" />
                </span>
                <div className="leading-tight">
                  <h4 className="text-sm font-semibold cc-text">จองโต๊ะใหม่</h4>
                  <p className="text-[11px] cc-dim">ระบบตรวจคิวชนและแนะนำโต๊ะว่างให้อัตโนมัติ</p>
                </div>
              </div>
              <button
                type="button"
                className="cc-btn h-8 px-3 text-xs"
                onClick={() => setModalOpen(false)}
                aria-label="ปิดหน้าต่าง"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </header>

            {formError ? (
              <div className="cc-banner tone-danger mt-3 flex flex-col items-start gap-2 p-3 text-[11px]">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{formError}</span>
                </div>
                {suggested.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="cc-label text-[10px]">โต๊ะว่างแนะนำ</span>
                    {suggested.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className="cc-btn cc-btn--tone tone-in h-8 px-3 text-[11px] tabular-nums"
                        onClick={() => {
                          setForm((prev) => ({ ...prev, tableId: s.id }));
                          setFormError(null);
                        }}
                      >
                        {s.id} · {s.zoneLabel} · {s.capacity} ที่นั่ง
                        {s.features?.[0] ? ` (${s.features[0]})` : ""}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="cc-label text-[11px]">โต๊ะ</span>
                <select
                  value={form.tableId}
                  onChange={(e) => setForm((prev) => ({ ...prev, tableId: e.target.value }))}
                  className="cc-inset h-8 px-2 text-xs"
                  style={inputStyle}
                >
                  <option value="">เลือกอัตโนมัติ (เหมาะกับจำนวนแขกที่สุด)</option>
                  {tables.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id} · {t.zoneLabel} · {t.capacity} ที่นั่ง
                      {t.features?.length ? ` (${t.features.join(", ")})` : ""}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="cc-label text-[11px]">วันที่</span>
                <input
                  type="date"
                  value={form.date}
                  onChange={(e) => setForm((prev) => ({ ...prev, date: e.target.value }))}
                  className="cc-inset h-8 px-2 text-xs tabular-nums"
                  style={inputStyle}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="cc-label text-[11px]">เวลา</span>
                <input
                  type="time"
                  value={form.time}
                  onChange={(e) => setForm((prev) => ({ ...prev, time: e.target.value }))}
                  className="cc-inset h-8 px-2 text-xs tabular-nums"
                  style={inputStyle}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="cc-label text-[11px]">ระยะเวลา (นาที)</span>
                <select
                  value={String(form.durationMin)}
                  onChange={(e) => setForm((prev) => ({ ...prev, durationMin: Number(e.target.value) }))}
                  className="cc-inset h-8 px-2 text-xs tabular-nums"
                  style={inputStyle}
                >
                  {DURATION_OPTIONS.map((d) => (
                    <option key={d} value={d}>
                      {d} นาที
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="cc-label text-[11px]">จำนวนแขก</span>
                <select
                  value={String(form.partySize)}
                  onChange={(e) => setForm((prev) => ({ ...prev, partySize: Number(e.target.value) }))}
                  className="cc-inset h-8 px-2 text-xs tabular-nums"
                  style={inputStyle}
                >
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      {n} ท่าน
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="cc-label text-[11px]">ชื่อลูกค้า</span>
                <input
                  type="text"
                  value={form.customerName}
                  onChange={(e) => setForm((prev) => ({ ...prev, customerName: e.target.value }))}
                  placeholder="ชื่อผู้จอง"
                  className="cc-inset h-8 px-2 text-xs"
                  style={inputStyle}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="cc-label text-[11px]">เบอร์โทร</span>
                <input
                  type="tel"
                  value={form.phone}
                  onChange={(e) => setForm((prev) => ({ ...prev, phone: e.target.value }))}
                  placeholder="เบอร์ติดต่อกลับ"
                  className="cc-inset h-8 px-2 text-xs tabular-nums"
                  style={inputStyle}
                />
              </label>

              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="cc-label text-[11px]">หมายเหตุ</span>
                <textarea
                  value={form.note}
                  onChange={(e) => setForm((prev) => ({ ...prev, note: e.target.value }))}
                  rows={2}
                  placeholder="เช่น ขอโต๊ะติดหน้าต่าง / มีเด็กเล็ก / วันเกิด"
                  className="cc-inset px-2 py-1.5 text-xs"
                  style={inputStyle}
                />
              </label>
            </div>

            <footer className="mt-4 flex items-center justify-end gap-2">
              <button type="button" className="cc-btn h-8 px-3 text-xs" onClick={() => setModalOpen(false)}>
                ยกเลิก
              </button>
              <button
                type="button"
                className="cc-btn cc-btn--solid tone-in h-8 px-3 text-xs"
                disabled={submitting}
                onClick={() => void submitBooking()}
              >
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{submitting ? "กำลังบันทึก..." : "ยืนยันการจอง"}</span>
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </div>
  );
}
