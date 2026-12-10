import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeFreeTextForViewer } from "./auth.mjs";
import { normalizePhone } from "./call-memory.mjs";

const DATA_DIR = path.resolve(process.cwd(), "data");
const DEFAULT_STORE_PATH = path.join(DATA_DIR, "table-bookings.json");

export const TABLE_ZONES = [
  { id: "indoor", label: "ในร้าน (แอร์)" },
  { id: "outdoor", label: "ระเบียงวิวสวน" },
  { id: "vip", label: "ห้อง VIP" },
];

const ZONE_LABELS = Object.fromEntries(TABLE_ZONES.map((z) => [z.id, z.label]));

export const ACTIVE_BOOKING_STATUSES = new Set(["confirmed", "seated"]);
export const ALL_BOOKING_STATUSES = new Set(["confirmed", "seated", "completed", "cancelled", "no_show"]);

export function todayBangkok(now = new Date()) {
  const bkk = new Date(now.getTime() + 7 * 3600_000);
  return bkk.toISOString().slice(0, 10);
}

export function nowBangkokTime(now = new Date()) {
  const bkk = new Date(now.getTime() + 7 * 3600_000);
  return bkk.toISOString().slice(11, 16);
}

export function timeToMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return h * 60 + min;
}

export function minutesToTime(totalMinutes) {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = String(Math.floor(clamped / 60)).padStart(2, "0");
  const m = String(clamped % 60).padStart(2, "0");
  return `${h}:${m}`;
}

export function intervalsOverlap(s1, e1, s2, e2) {
  return s1 < e2 && s2 < e1;
}

function createDefaultTables() {
  return [
    {
      id: "T01",
      name: "โต๊ะ T01",
      zone: "indoor",
      capacity: 2,
      enabled: true,
      highlight: "ติดหน้าต่างกระจกใส บรรยากาศสว่าง เป็นส่วนตัว เหมาะสำหรับ 2 ท่าน",
      features: ["ติดหน้าต่าง", "เป็นส่วนตัว"],
    },
    {
      id: "T02",
      name: "โต๊ะ T02",
      zone: "indoor",
      capacity: 2,
      enabled: true,
      highlight: "ติดหน้าต่างมุมสงบ ใกล้บาร์เครื่องดื่ม เหมาะสำหรับ 2 ท่าน",
      features: ["ติดหน้าต่าง", "มุมสงบ"],
    },
    {
      id: "T03",
      name: "โต๊ะ T03",
      zone: "indoor",
      capacity: 4,
      enabled: true,
      highlight: "ติดหน้าต่างบานใหญ่ โต๊ะยอดนิยม แอร์เย็นสบาย เหมาะสำหรับ 3-4 ท่าน",
      features: ["ติดหน้าต่าง", "โต๊ะยอดนิยม"],
    },
    {
      id: "T04",
      name: "โต๊ะ T04",
      zone: "indoor",
      capacity: 4,
      enabled: true,
      highlight: "โซนกลางร้าน โต๊ะกว้าง วางอาหารได้เยอะ เสิร์ฟสะดวก เหมาะสำหรับ 4 ท่าน",
      features: ["โต๊ะกว้าง", "โซนกลางร้าน"],
    },
    {
      id: "T05",
      name: "โต๊ะ T05",
      zone: "indoor",
      capacity: 4,
      enabled: true,
      highlight: "มุมโซฟานุ่ม นั่งสบาย เหมาะสำหรับครอบครัวมีเด็กเล็กหรือผู้สูงอายุ 4 ท่าน",
      features: ["โซฟานุ่ม", "เหมาะสำหรับครอบครัว"],
    },
    {
      id: "T06",
      name: "โต๊ะ T06",
      zone: "indoor",
      capacity: 6,
      enabled: true,
      highlight: "โต๊ะยาวพิเศษติดกระจก วิวสวย นั่งสบาย 6 ท่าน เหมาะสำหรับกลุ่มเพื่อนหรือครอบครัวใหญ่",
      features: ["ติดหน้าต่าง", "โต๊ะยาว"],
    },
    {
      id: "T07",
      name: "โต๊ะ T07",
      zone: "outdoor",
      capacity: 2,
      enabled: true,
      highlight: "ระเบียงริมสวน ลมธรรมชาติ บรรยากาศโรแมนติกยามเย็น เหมาะสำหรับ 2 ท่าน",
      features: ["วิวสวน", "โรแมนติก"],
    },
    {
      id: "T08",
      name: "โต๊ะ T08",
      zone: "outdoor",
      capacity: 4,
      enabled: true,
      highlight: "ระเบียงวิวสวนสวย ใต้แสงไฟวอร์มไลท์ เหมาะสำหรับนั่งชิล 3-4 ท่าน",
      features: ["วิวสวน", "แสงไฟสวย"],
    },
    {
      id: "T09",
      name: "โต๊ะ T09",
      zone: "outdoor",
      capacity: 4,
      enabled: true,
      highlight: "ริมบ่อปลาและต้นไม้ร่มรื่น อากาศโปร่ง เหมาะสำหรับครอบครัว 4 ท่าน",
      features: ["วิวสวน", "ริมบ่อปลา"],
    },
    {
      id: "T10",
      name: "โต๊ะ T10",
      zone: "outdoor",
      capacity: 6,
      enabled: true,
      highlight: "ศาลาระเบียงกว้าง วิวสวนมุมพาโนรามา นั่งสบาย 6 ท่าน เหมาะสำหรับสังสรรค์กลุ่ม",
      features: ["วิวสวน", "ระเบียงกว้าง"],
    },
    {
      id: "V01",
      name: "ห้อง VIP 1",
      zone: "vip",
      capacity: 8,
      enabled: true,
      highlight: "ห้อง VIP ส่วนตัว เก็บเสียง มีทีวีจอใหญ่ แอร์แยก เหมาะเลี้ยงรับรองหรือประชุม 6-8 ท่าน",
      features: ["ห้องส่วนตัว", "ทีวีจอใหญ่"],
    },
    {
      id: "V02",
      name: "ห้อง VIP 2",
      zone: "vip",
      capacity: 12,
      enabled: true,
      highlight: "ห้อง VIP ใหญ่พิเศษ มีคาราโอเกะ โต๊ะจัดเลี้ยงยาว รองรับได้สูงสุด 12 ท่าน",
      features: ["ห้องส่วนตัว", "คาราโอเกะ"],
    },
  ];
}

const DEFAULT_TABLE_BY_ID = Object.fromEntries(createDefaultTables().map((t) => [t.id, t]));

function normalizeTableId(raw) {
  return String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
}

function normalizeDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return todayBangkok();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

export class TableBookingStore {
  constructor(storePath = DEFAULT_STORE_PATH) {
    this.storePath = storePath;
    this.tables = [];
    this.bookings = [];
    this.alerts = [];
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.storePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf8"));
        if (parsed && Array.isArray(parsed.tables) && parsed.tables.length > 0) {
          let dirty = false;
          this.tables = parsed.tables.map((t) => {
            const def = DEFAULT_TABLE_BY_ID[normalizeTableId(t.id)];
            const highlight = t.highlight || def?.highlight || "";
            const features = Array.isArray(t.features) && t.features.length > 0 ? t.features : def?.features || [];
            if (!t.highlight || !Array.isArray(t.features)) dirty = true;
            return { ...t, highlight, features };
          });
          this.bookings = Array.isArray(parsed.bookings) ? parsed.bookings : [];
          this.alerts = Array.isArray(parsed.alerts) ? parsed.alerts.slice(0, 30) : [];
          if (dirty) this.save();
          return;
        }
      }
    } catch (err) {
      console.warn("[TableBooking] Failed to load:", err.message);
    }
    this.tables = createDefaultTables();
    this.bookings = [];
    this.alerts = [];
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
        JSON.stringify({ tables: this.tables, bookings: this.bookings, alerts: this.alerts }, null, 2),
        "utf8"
      );
      fs.renameSync(tmp, this.storePath);
    } catch (err) {
      console.warn("[TableBooking] Failed to save:", err.message);
    }
  }

  _recordAlert(kind, booking) {
    if (!booking) return null;
    const alert = {
      id: `AL-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
      kind: String(kind || "booked"),
      tableId: booking.tableId,
      zone: booking.zone,
      zoneLabel: booking.zoneLabel || ZONE_LABELS[booking.zone] || booking.zone,
      customerName: booking.customerName || "",
      partySize: Number(booking.partySize) || 2,
      date: booking.date,
      startTime: booking.startTime,
      endTime: booking.endTime,
      source: booking.source || "manual",
      bookingId: booking.id,
      createdAt: new Date().toISOString(),
      acknowledgedAt: null,
      acknowledgedBy: "",
    };
    this.alerts.unshift(alert);
    if (this.alerts.length > 30) {
      this.alerts = this.alerts.slice(0, 30);
    }
    return alert;
  }

  acknowledgeAlert(alertId, actorName = "พนักงาน") {
    const cleanId = String(alertId || "").trim();
    const item = this.alerts.find((a) => a.id === cleanId);
    if (!item) {
      return { ok: false, status: 404, error: "ไม่พบรายการแจ้งเตือนที่ต้องการรับทราบ" };
    }
    item.acknowledgedAt = item.acknowledgedAt || new Date().toISOString();
    item.acknowledgedBy = String(actorName || "พนักงาน").slice(0, 60);
    this.save();
    return { ok: true, alert: item };
  }

  acknowledgeAllAlerts(actorName = "พนักงาน") {
    const nowIso = new Date().toISOString();
    const actor = String(actorName || "พนักงาน").slice(0, 60);
    let count = 0;
    for (const a of this.alerts) {
      if (!a.acknowledgedAt) {
        a.acknowledgedAt = nowIso;
        a.acknowledgedBy = actor;
        count += 1;
      }
    }
    if (count > 0) this.save();
    return { ok: true, count };
  }

  sanitizeAlertForViewer(alert) {
    if (!alert) return null;
    return {
      ...alert,
      customerName: alert.customerName ? "ลูกค้า (ปกปิด)" : "",
    };
  }

  _enabledTables(zone = "") {
    const z = String(zone || "").trim().toLowerCase();
    return this.tables.filter((t) => t.enabled !== false && (!z || z === "all" || t.zone === z));
  }

  _bookingWindow(b) {
    const s = timeToMinutes(b.startTime);
    if (s === null) return null;
    const dur = Math.max(30, Math.min(480, Number(b.durationMin) || 120));
    const e = b.endTime ? timeToMinutes(b.endTime) : s + dur;
    return [s, e ?? s + dur];
  }

  _findConflict(tableId, date, startMin, endMin, excludeId = "") {
    const normId = normalizeTableId(tableId);
    return (
      this.bookings.find((b) => {
        if (b.id === excludeId) return false;
        if (b.date !== date) return false;
        if (normalizeTableId(b.tableId) !== normId) return false;
        if (!ACTIVE_BOOKING_STATUSES.has(b.status)) return false;
        const win = this._bookingWindow(b);
        return win ? intervalsOverlap(startMin, endMin, win[0], win[1]) : false;
      }) || null
    );
  }

  _matchesPreference(table, preference = "") {
    const raw = String(preference || "").trim().toLowerCase();
    if (!raw) return false;
    const text = `${table.highlight || ""} ${(table.features || []).join(" ")} ${table.zone || ""}`.toLowerCase();
    const groups = [
      ["ติดหน้าต่าง", "ริมหน้าต่าง", "หน้าต่าง", "กระจก", "window", "view"],
      ["โซฟา", "sofa"],
      ["วิวสวน", "สวน", "garden", "outdoor", "ระเบียง", "บ่อปลา"],
      ["ส่วนตัว", "vip", "private", "ประชุม", "เลี้ยงรับรอง"],
      ["คาราโอเกะ", "karaoke"],
      ["สงบ", "เงียบ", "quiet"],
      ["โรแมนติก", "romantic"],
      ["ครอบครัว", "เด็ก", "ผู้สูงอายุ", "family"],
    ];
    for (const grp of groups) {
      if (grp.some((kw) => raw.includes(kw)) && grp.some((kw) => text.includes(kw))) {
        return true;
      }
    }
    return raw
      .split(/[\s,]+/)
      .filter((w) => w.length >= 2)
      .some((w) => text.includes(w));
  }

  _sortCandidates(tables, preference = "") {
    const pref = String(preference || "").trim();
    return tables.slice().sort((a, b) => {
      if (pref) {
        const ma = this._matchesPreference(a, pref) ? 0 : 1;
        const mb = this._matchesPreference(b, pref) ? 0 : 1;
        if (ma !== mb) return ma - mb;
      }
      return Number(a.capacity) - Number(b.capacity) || a.id.localeCompare(b.id);
    });
  }

  _suggestTables({ date, startMin, endMin, partySize = 2, zone = "", excludeTableId = "", preference = "" }) {
    const size = Math.max(1, Number(partySize) || 1);
    const exId = normalizeTableId(excludeTableId);
    const candidates = this._sortCandidates(
      this._enabledTables(zone)
        .filter((t) => t.id !== exId && Number(t.capacity) >= size)
        .filter((t) => !this._findConflict(t.id, date, startMin, endMin)),
      preference
    );
    if (candidates.length > 0 || !zone) return candidates;
    // If requested zone is full, also suggest fitting tables in other zones
    return this._sortCandidates(
      this._enabledTables("")
        .filter((t) => t.id !== exId && Number(t.capacity) >= size)
        .filter((t) => !this._findConflict(t.id, date, startMin, endMin)),
      preference
    );
  }

  getOverview({ date = "", time = "", durationMin = 120, zone = "", partySize = 0 } = {}) {
    const targetDate = normalizeDate(date) || todayBangkok();
    const cleanTime = String(time || "").trim();
    const checkStart = cleanTime ? timeToMinutes(cleanTime) : null;
    const dur = Math.max(30, Math.min(480, Number(durationMin) || 120));
    const checkEnd = checkStart !== null ? checkStart + dur : null;
    const nowTimeMin = timeToMinutes(nowBangkokTime());
    const todayStr = todayBangkok();
    const minSeats = Math.max(0, Number(partySize) || 0);

    const dayBookings = this.bookings
      .filter((b) => b.date === targetDate)
      .slice()
      .sort((a, b) => (a.startTime || "").localeCompare(b.startTime || "") || a.tableId.localeCompare(b.tableId));

    const tablesView = this._enabledTables(zone)
      .filter((t) => !minSeats || Number(t.capacity) >= minSeats)
      .map((t) => {
        const tableDayBookings = dayBookings.filter((b) => normalizeTableId(b.tableId) === t.id);
        const activeDayBookings = tableDayBookings.filter((b) => ACTIVE_BOOKING_STATUSES.has(b.status));
        let activeBooking = null;
        if (checkStart !== null && checkEnd !== null) {
          activeBooking = this._findConflict(t.id, targetDate, checkStart, checkEnd);
        } else if (targetDate === todayStr && nowTimeMin !== null) {
          // Live current status: seated takes priority, else any booking overlapping right now or upcoming today
          activeBooking =
            activeDayBookings.find((b) => b.status === "seated") ||
            activeDayBookings.find((b) => {
              const w = this._bookingWindow(b);
              return w && intervalsOverlap(nowTimeMin, nowTimeMin + 60, w[0], w[1]);
            }) ||
            activeDayBookings[0] ||
            null;
        } else {
          activeBooking = activeDayBookings.find((b) => b.status === "seated") || activeDayBookings[0] || null;
        }

        const status = activeBooking
          ? activeBooking.status === "seated"
            ? "seated"
            : "booked"
          : "available";

        let liveState = status;
        let minutesUntil = null;
        let arrivalHint = "พร้อมรับลูกค้าทันที";
        if (activeBooking) {
          if (activeBooking.status === "seated") {
            liveState = "seated";
            minutesUntil = 0;
            arrivalHint = `กำลังทาน (ถึง ${activeBooking.endTime} น.)`;
          } else {
            const startMin = timeToMinutes(activeBooking.startTime);
            if (targetDate === todayStr && !cleanTime && nowTimeMin !== null && startMin !== null) {
              const diff = startMin - nowTimeMin;
              minutesUntil = diff;
              if (diff < 0) {
                liveState = "overdue";
                arrivalHint = `เลยเวลานัด +${Math.abs(diff)} นาที (${activeBooking.startTime} น.)`;
              } else if (diff <= 45) {
                liveState = "arriving_soon";
                arrivalHint =
                  diff === 0
                    ? `ถึงเวลานัดแล้ว (${activeBooking.startTime} น.)`
                    : `ใกล้มาในอีก ${diff} นาที (${activeBooking.startTime} น.)`;
              } else {
                liveState = "booked";
                const hrs = Math.floor(diff / 60);
                const mins = diff % 60;
                const remText = hrs > 0 ? (mins > 0 ? `${hrs} ชม. ${mins} น.` : `${hrs} ชม.`) : `${mins} นาที`;
                arrivalHint = `จอง ${activeBooking.startTime} น. (อีก ${remText})`;
              }
            } else {
              liveState = "booked";
              arrivalHint = `จอง ${activeBooking.startTime}–${activeBooking.endTime} น.`;
            }
          }
        }

        return {
          ...t,
          zoneLabel: ZONE_LABELS[t.zone] || t.zone,
          status,
          liveState,
          minutesUntil,
          arrivalHint,
          activeBooking,
          dayBookings: tableDayBookings,
        };
      });

    const activeToday = dayBookings.filter((b) => ACTIVE_BOOKING_STATUSES.has(b.status));
    const recentAlerts = (this.alerts || [])
      .filter((a) => !a.acknowledgedAt || a.date === targetDate || a.date === todayStr)
      .slice(0, 20);
    const stats = {
      totalTables: tablesView.length,
      availableCount: tablesView.filter((t) => t.liveState === "available").length,
      bookedCount: tablesView.filter((t) => t.liveState === "booked").length,
      arrivingSoonCount: tablesView.filter((t) => t.liveState === "arriving_soon").length,
      overdueCount: tablesView.filter((t) => t.liveState === "overdue").length,
      seatedCount: tablesView.filter((t) => t.liveState === "seated").length,
      todayBookings: activeToday.length,
      totalGuests: activeToday.reduce((sum, b) => sum + (Number(b.partySize) || 0), 0),
      unacknowledgedAlerts: recentAlerts.filter((a) => !a.acknowledgedAt).length,
    };

    return {
      ok: true,
      date: targetDate,
      time: cleanTime || null,
      serverTime: nowBangkokTime(),
      durationMin: dur,
      zones: TABLE_ZONES,
      tables: tablesView,
      bookings: dayBookings,
      alerts: recentAlerts,
      stats,
    };
  }

  checkAvailability({ date = "", time = "", durationMin = 120, partySize = 2, tableId = "", zone = "", preference = "" } = {}) {
    const targetDate = normalizeDate(date);
    if (!targetDate) {
      return { ok: false, status: 400, error: "รูปแบบวันที่ไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD)" };
    }
    const cleanTime = String(time || "").trim() || nowBangkokTime();
    const startMin = timeToMinutes(cleanTime);
    if (startMin === null) {
      return { ok: false, status: 400, error: "รูปแบบเวลาไม่ถูกต้อง (ต้องเป็น HH:MM)" };
    }
    const dur = Math.max(30, Math.min(480, Number(durationMin) || 120));
    const endMin = startMin + dur;
    const endTime = minutesToTime(endMin);
    const size = Math.max(1, Math.min(30, Number(partySize) || 2));
    const reqId = normalizeTableId(tableId);

    const enabled = this._enabledTables(zone);
    const availableTables = [];
    const unavailableTables = [];

    for (const t of enabled) {
      const conflict = this._findConflict(t.id, targetDate, startMin, endMin);
      if (conflict) {
        unavailableTables.push({
          ...t,
          zoneLabel: ZONE_LABELS[t.zone] || t.zone,
          conflict: {
            bookingId: conflict.id,
            startTime: conflict.startTime,
            endTime: conflict.endTime,
            status: conflict.status,
          },
        });
      } else if (Number(t.capacity) >= size) {
        availableTables.push({ ...t, zoneLabel: ZONE_LABELS[t.zone] || t.zone });
      }
    }

    const sortedAvailable = this._sortCandidates(availableTables, preference);

    if (reqId) {
      const reqTable = this.tables.find((t) => t.id === reqId && t.enabled !== false);
      if (!reqTable) {
        return {
          ok: false,
          status: 404,
          error: `ไม่พบโต๊ะ ${reqId} ในระบบร้าน`,
          suggestedTables: sortedAvailable.slice(0, 5),
        };
      }
      const conflict = this._findConflict(reqId, targetDate, startMin, endMin);
      const suggested = this._suggestTables({ date: targetDate, startMin, endMin, partySize: size, zone: reqTable.zone, excludeTableId: reqId, preference });
      if (conflict) {
        return {
          ok: true,
          date: targetDate,
          time: cleanTime,
          endTime,
          partySize: size,
          requestedTable: reqTable,
          requestedTableAvailable: false,
          conflict: {
            bookingId: conflict.id,
            startTime: conflict.startTime,
            endTime: conflict.endTime,
            status: conflict.status,
          },
          availableTables: sortedAvailable,
          unavailableTables,
          suggestedTables: suggested.slice(0, 5),
          summary: `โต๊ะ ${reqId} ไม่ว่างในวันที่ ${targetDate} เวลา ${cleanTime}–${endTime} น. (ติดจอง ${conflict.startTime}–${conflict.endTime} น.)`,
        };
      }
      return {
        ok: true,
        date: targetDate,
        time: cleanTime,
        endTime,
        partySize: size,
        requestedTable: reqTable,
        requestedTableAvailable: Number(reqTable.capacity) >= size,
        capacityOk: Number(reqTable.capacity) >= size,
        conflict: null,
        availableTables: sortedAvailable,
        unavailableTables,
        suggestedTables: suggested.slice(0, 5),
        summary:
          Number(reqTable.capacity) >= size
            ? `โต๊ะ ${reqId} (${ZONE_LABELS[reqTable.zone] || reqTable.zone}, ${reqTable.capacity} ที่นั่ง${reqTable.highlight ? ` — ${reqTable.highlight}` : ""}) ว่างวันที่ ${targetDate} เวลา ${cleanTime}–${endTime} น.`
            : `โต๊ะ ${reqId} ว่างแต่รองรับได้ ${reqTable.capacity} ที่นั่ง (ไม่พอสำหรับ ${size} ท่าน)`,
      };
    }

    const summary =
      sortedAvailable.length > 0
        ? `วันที่ ${targetDate} เวลา ${cleanTime}–${endTime} น. สำหรับ ${size} ท่าน มีโต๊ะว่าง ${sortedAvailable.length} โต๊ะ (${sortedAvailable
            .slice(0, 4)
            .map((t) => `${t.id} ${t.capacity} ที่นั่ง`)
            .join(", ")})`
        : `วันที่ ${targetDate} เวลา ${cleanTime}–${endTime} น. ไม่มีโต๊ะว่างสำหรับ ${size} ท่านแล้ว`;

    return {
      ok: true,
      date: targetDate,
      time: cleanTime,
      endTime,
      partySize: size,
      requestedTableAvailable: sortedAvailable.length > 0,
      availableTables: sortedAvailable,
      unavailableTables,
      suggestedTables: sortedAvailable.slice(0, 5),
      summary,
    };
  }

  createBooking({
    tableId = "",
    customerName = "",
    phone = "",
    date = "",
    time = "",
    durationMin = 120,
    partySize = 2,
    zone = "",
    preference = "",
    note = "",
    source = "manual",
    forceCapacity = false,
  } = {}) {
    const cleanName = String(customerName || "").trim();
    if (!cleanName) {
      return { ok: false, status: 400, error: "กรุณาระบุชื่อลูกค้าผู้จอง" };
    }
    const targetDate = normalizeDate(date);
    if (!targetDate) {
      return { ok: false, status: 400, error: "รูปแบบวันที่ไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD)" };
    }
    const cleanTime = String(time || "").trim();
    const startMin = timeToMinutes(cleanTime);
    if (startMin === null) {
      return { ok: false, status: 400, error: "กรุณาระบุเวลาจองเป็นรูปแบบ HH:MM เช่น 18:00" };
    }
    const size = Math.max(1, Math.min(30, Number(partySize) || 0));
    if (!Number.isFinite(Number(partySize)) || Number(partySize) < 1 || Number(partySize) > 30) {
      return { ok: false, status: 400, error: "จำนวนลูกค้าต้องอยู่ระหว่าง 1–30 ท่าน" };
    }
    const dur = Math.max(30, Math.min(480, Number(durationMin) || 120));
    const endMin = startMin + dur;
    const endTime = minutesToTime(endMin);

    let chosen = null;
    const reqId = normalizeTableId(tableId);
    if (reqId) {
      chosen = this.tables.find((t) => t.id === reqId && t.enabled !== false) || null;
      if (!chosen) {
        const suggested = this._suggestTables({ date: targetDate, startMin, endMin, partySize: size, zone });
        return { ok: false, status: 404, error: `ไม่พบโต๊ะ ${reqId}`, suggestedTables: suggested.slice(0, 4) };
      }
      const conflict = this._findConflict(chosen.id, targetDate, startMin, endMin);
      if (conflict) {
        const suggested = this._suggestTables({
          date: targetDate,
          startMin,
          endMin,
          partySize: size,
          zone: chosen.zone,
          excludeTableId: chosen.id,
        });
        return {
          ok: false,
          status: 409,
          code: "TABLE_UNAVAILABLE",
          error: `โต๊ะ ${chosen.id} ไม่ว่างในวันที่ ${targetDate} ช่วงเวลา ${cleanTime}–${endTime} น. (มีคิวจอง ${conflict.startTime}–${conflict.endTime} น.)`,
          conflict: {
            bookingId: conflict.id,
            startTime: conflict.startTime,
            endTime: conflict.endTime,
            status: conflict.status,
          },
          suggestedTables: suggested.slice(0, 4),
        };
      }
      if (!forceCapacity && Number(chosen.capacity) < size) {
        const suggested = this._suggestTables({
          date: targetDate,
          startMin,
          endMin,
          partySize: size,
          zone: chosen.zone,
          excludeTableId: chosen.id,
        });
        return {
          ok: false,
          status: 400,
          code: "CAPACITY_EXCEEDED",
          error: `โต๊ะ ${chosen.id} รองรับได้ ${chosen.capacity} ที่นั่ง ไม่พอสำหรับ ${size} ท่าน`,
          suggestedTables: suggested.slice(0, 4),
        };
      }
    } else {
      const candidates = this._suggestTables({ date: targetDate, startMin, endMin, partySize: size, zone, preference: preference || note });
      if (candidates.length === 0) {
        return {
          ok: false,
          status: 409,
          code: "TABLE_UNAVAILABLE",
          error: `ไม่มีโต๊ะว่างในวันที่ ${targetDate} เวลา ${cleanTime}–${endTime} น. สำหรับ ${size} ท่าน`,
          suggestedTables: [],
        };
      }
      chosen = candidates[0];
    }

    const nowIso = new Date().toISOString();
    const id = `BK-${targetDate.replace(/-/g, "")}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const booking = {
      id,
      tableId: chosen.id,
      zone: chosen.zone,
      zoneLabel: ZONE_LABELS[chosen.zone] || chosen.zone,
      customerName: cleanName.slice(0, 80),
      phone: normalizePhone(phone || ""),
      date: targetDate,
      startTime: minutesToTime(startMin),
      endTime,
      durationMin: dur,
      partySize: size,
      status: "confirmed",
      source: source === "ai_phone" ? "ai_phone" : "manual",
      note: String(note || "").trim().slice(0, 240),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.bookings.push(booking);
    const alert = this._recordAlert("booked", booking);
    this.save();
    return { ok: true, booking, table: chosen, alert };
  }

  updateBooking(id, patch = {}) {
    const idx = this.bookings.findIndex((b) => b.id === id);
    if (idx === -1) {
      return { ok: false, status: 404, error: `ไม่พบรายการจอง ${id}` };
    }
    const current = this.bookings[idx];
    const nextStatus = patch.status ? String(patch.status).trim() : current.status;
    if (!ALL_BOOKING_STATUSES.has(nextStatus)) {
      return { ok: false, status: 400, error: "สถานะการจองไม่ถูกต้อง" };
    }
    const nextDate = patch.date ? normalizeDate(patch.date) : current.date;
    if (!nextDate) {
      return { ok: false, status: 400, error: "รูปแบบวันที่ไม่ถูกต้อง" };
    }
    const nextStart = patch.startTime || patch.time ? String(patch.startTime || patch.time).trim() : current.startTime;
    const startMin = timeToMinutes(nextStart);
    if (startMin === null) {
      return { ok: false, status: 400, error: "รูปแบบเวลาไม่ถูกต้อง" };
    }
    const nextDur = patch.durationMin !== undefined ? Math.max(30, Math.min(480, Number(patch.durationMin) || 120)) : current.durationMin;
    const endMin = startMin + nextDur;
    const nextTableId = patch.tableId ? normalizeTableId(patch.tableId) : current.tableId;
    const tableObj = this.tables.find((t) => t.id === nextTableId && t.enabled !== false);
    if (!tableObj) {
      return { ok: false, status: 404, error: `ไม่พบโต๊ะ ${nextTableId}` };
    }

    if (ACTIVE_BOOKING_STATUSES.has(nextStatus)) {
      const conflict = this._findConflict(nextTableId, nextDate, startMin, endMin, current.id);
      if (conflict) {
        return {
          ok: false,
          status: 409,
          code: "TABLE_UNAVAILABLE",
          error: `โต๊ะ ${nextTableId} ไม่ว่างในวันที่ ${nextDate} เวลา ${minutesToTime(startMin)}–${minutesToTime(endMin)} น.`,
          conflict,
        };
      }
    }

    const updated = {
      ...current,
      tableId: nextTableId,
      zone: tableObj.zone,
      zoneLabel: ZONE_LABELS[tableObj.zone] || tableObj.zone,
      customerName: patch.customerName !== undefined ? String(patch.customerName).trim().slice(0, 80) || current.customerName : current.customerName,
      phone: patch.phone !== undefined ? normalizePhone(patch.phone) : current.phone,
      date: nextDate,
      startTime: minutesToTime(startMin),
      endTime: minutesToTime(endMin),
      durationMin: nextDur,
      partySize: patch.partySize !== undefined ? Math.max(1, Math.min(30, Number(patch.partySize) || current.partySize)) : current.partySize,
      status: nextStatus,
      note: patch.note !== undefined ? String(patch.note).trim().slice(0, 240) : current.note,
      updatedAt: new Date().toISOString(),
    };
    this.bookings[idx] = updated;
    const statusChanged = current.status !== nextStatus;
    const alert = statusChanged && nextStatus !== "confirmed" ? this._recordAlert(nextStatus, updated) : null;
    this.save();
    return { ok: true, booking: updated, alert };
  }

  cancelBooking({ bookingId = "", phone = "", date = "", tableId = "" } = {}) {
    const cleanId = String(bookingId || "").trim().toUpperCase();
    let target = null;
    if (cleanId) {
      target = this.bookings.find((b) => b.id.toUpperCase() === cleanId);
    } else {
      const normPhone = normalizePhone(phone || "");
      const normTable = normalizeTableId(tableId);
      const targetDate = date ? normalizeDate(date) : "";
      target =
        this.bookings
          .filter((b) => ACTIVE_BOOKING_STATUSES.has(b.status))
          .filter((b) => !normPhone || b.phone === normPhone)
          .filter((b) => !normTable || b.tableId === normTable)
          .filter((b) => !targetDate || b.date === targetDate)
          .sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime))[0] || null;
    }
    if (!target) {
      return { ok: false, status: 404, error: "ไม่พบรายการจองที่ต้องการยกเลิก" };
    }
    return this.updateBooking(target.id, { status: "cancelled" });
  }

  listBookingsByPhone(phone, { activeOnly = true } = {}) {
    const norm = normalizePhone(phone || "");
    if (!norm) return [];
    return this.bookings
      .filter((b) => b.phone === norm)
      .filter((b) => !activeOnly || ACTIVE_BOOKING_STATUSES.has(b.status))
      .slice()
      .sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
  }

  upsertTable({ id, name, zone = "indoor", capacity = 4, enabled = true, highlight = "", features = [] } = {}) {
    const cleanId = normalizeTableId(id);
    if (!cleanId) return { ok: false, status: 400, error: "กรุณาระบุรหัสโต๊ะ เช่น T11" };
    const cleanZone = ZONE_LABELS[zone] ? zone : "indoor";
    const cap = Math.max(1, Math.min(30, Number(capacity) || 4));
    const idx = this.tables.findIndex((t) => t.id === cleanId);
    const existing = idx !== -1 ? this.tables[idx] : DEFAULT_TABLE_BY_ID[cleanId];
    const cleanHighlight = String(highlight || existing?.highlight || "").trim().slice(0, 200);
    const cleanFeatures = Array.isArray(features) && features.length > 0
      ? features.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 6)
      : existing?.features || [];
    const record = {
      id: cleanId,
      name: String(name || `โต๊ะ ${cleanId}`).trim().slice(0, 40),
      zone: cleanZone,
      capacity: cap,
      enabled: Boolean(enabled),
      highlight: cleanHighlight,
      features: cleanFeatures,
    };
    if (idx === -1) this.tables.push(record);
    else this.tables[idx] = record;
    this.save();
    return { ok: true, table: record };
  }

  deleteTable(id) {
    const cleanId = normalizeTableId(id);
    const hasActive = this.bookings.some((b) => b.tableId === cleanId && ACTIVE_BOOKING_STATUSES.has(b.status));
    if (hasActive) {
      return { ok: false, status: 409, error: `โต๊ะ ${cleanId} ยังมีคิวจองค้างอยู่ กรุณายกเลิกก่อนลบโต๊ะ` };
    }
    const before = this.tables.length;
    this.tables = this.tables.filter((t) => t.id !== cleanId);
    if (this.tables.length === before) {
      return { ok: false, status: 404, error: `ไม่พบโต๊ะ ${cleanId}` };
    }
    this.save();
    return { ok: true };
  }

  seedDemoBookings(date = "") {
    const targetDate = normalizeDate(date) || todayBangkok();
    const isToday = targetDate === todayBangkok();
    const nowMin = timeToMinutes(nowBangkokTime()) ?? 18 * 60;
    const soonTime = isToday ? minutesToTime(Math.min(22 * 60, nowMin + 20)) : "18:00";
    const seatedTime = isToday ? minutesToTime(Math.max(30, nowMin - 30)) : "18:30";
    const overdueTime = isToday && nowMin >= 30 ? minutesToTime(nowMin - 10) : "19:00";
    const laterTime = isToday ? minutesToTime(Math.min(22 * 60 + 30, nowMin + 150)) : "19:00";

    // Keep any non-demo bookings; replace existing demo entries for this date cleanly
    this.bookings = this.bookings.filter((b) => !(b.date === targetDate && String(b.note || "").startsWith("[Demo]")));
    const demoEntries = [
      {
        tableId: "T03",
        customerName: "คุณสมชาย ใจดี",
        phone: "080-000-0001",
        startTime: soonTime,
        partySize: 4,
        status: "confirmed",
        source: "ai_phone",
        note: "[Demo] ขอโต๊ะริมหน้าต่าง (AI รับสายจอง — ใกล้ถึงเวลานัด)",
      },
      {
        tableId: "T04",
        customerName: "คุณวิภา มั่งมี",
        phone: "080-000-0002",
        startTime: seatedTime,
        partySize: 3,
        status: "seated",
        source: "manual",
        note: "[Demo] กำลังรับประทานอาหาร",
      },
      {
        tableId: "T08",
        customerName: "คุณธนา รักสวน",
        phone: "080-000-0003",
        startTime: overdueTime,
        partySize: 4,
        status: "confirmed",
        source: "ai_phone",
        note: "[Demo] ฉลองวันเกิด (AI รับสายจอง — เลยเวลานัด)",
      },
      {
        tableId: "V01",
        customerName: "บริษัท สยามเทค (คุณนภา)",
        phone: "080-000-0004",
        startTime: laterTime,
        partySize: 8,
        status: "confirmed",
        source: "ai_phone",
        note: "[Demo] เลี้ยงรับรองลูกค้า ห้อง VIP",
      },
    ];
    for (const item of demoEntries) {
      const res = this.createBooking({
        tableId: item.tableId,
        customerName: item.customerName,
        phone: item.phone,
        date: targetDate,
        time: item.startTime,
        durationMin: 120,
        partySize: item.partySize,
        note: item.note,
        source: item.source,
      });
      if (res.ok && item.status !== "confirmed") {
        this.updateBooking(res.booking.id, { status: item.status });
      }
    }
    return { ok: true, date: targetDate };
  }

  clearBookings(date = "") {
    const targetDate = normalizeDate(date) || todayBangkok();
    const before = this.bookings.length;
    this.bookings = this.bookings.filter((b) => b.date !== targetDate);
    this.save();
    return { ok: true, date: targetDate, removed: before - this.bookings.length };
  }

  sanitizeOverviewForViewer(overview, sanitizeCtx = {}) {
    if (!overview) return overview;
    const names = new Set(sanitizeCtx.secretNames || []);
    for (const b of overview.bookings || []) {
      if (b.customerName) names.add(b.customerName);
    }
    const mergedCtx = { ...sanitizeCtx, secretNames: Array.from(names) };
    const maskBooking = (b) => {
      if (!b) return null;
      return {
        ...b,
        customerName: b.customerName ? "ลูกค้า (ปกปิด)" : "",
        phone: b.phone ? "•••-•••-••••" : "",
        note: b.note ? sanitizeFreeTextForViewer(b.note, mergedCtx) : "",
      };
    };
    return {
      ...overview,
      tables: (overview.tables || []).map((t) => ({
        ...t,
        activeBooking: maskBooking(t.activeBooking),
        dayBookings: (t.dayBookings || []).map(maskBooking),
      })),
      bookings: (overview.bookings || []).map(maskBooking),
      alerts: (overview.alerts || []).map((a) => this.sanitizeAlertForViewer(a)),
    };
  }
}
