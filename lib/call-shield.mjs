import fs from "node:fs";
import path from "node:path";
import { normalizePhone } from "./call-memory.mjs";

const DATA_DIR = path.resolve(process.cwd(), "data");
const DEFAULT_SHIELD_PATH = path.join(DATA_DIR, "call-shield.json");

export const DEFAULT_SHIELD_CONFIG = {
  enabled: true,
  maxConcurrentPerCaller: 1, // กันยิงยึดหลายคู่สายจากเบอร์เดียวกัน
  burstMaxCalls: 3, // โทรเข้าเกิน 3 ครั้ง
  burstWindowSec: 60, // ภายใน 60 วินาที -> Auto-Ban
  burstBanMin: 15, // แบนชั่วคราว 15 นาที
  shortCallMaxSec: 6, // โทรแล้ววาง/คุยสั้น <= 6 วินาที
  shortCallMaxCount: 3, // ครบ 3 ครั้ง
  shortCallWindowMin: 10, // ภายใน 10 นาที -> Auto-Ban
  shortCallBanMin: 30, // แบนชั่วคราว 30 นาที
  hourlyMaxCalls: 12, // เกิน 12 สายต่อชั่วโมง -> Auto-Ban
  hourlyBanMin: 60, // แบนชั่วคราว 60 นาที
  globalFloodMaxInvites: 20, // กันยิงหลายเบอร์พร้อมกัน: เกิน 20 INVITE / 10 วินาที
  globalFloodWindowSec: 10,
  silentPrankSec: 45, // เปิดสาย AI ทิ้งไว้ไม่พูดเลยเกิน 45 วิ -> วางสายอัตโนมัติ (กันผลาญเครดิต)
  autoPermanentAfterStrikes: 3, // โดน Auto-Ban ครบ 3 รอบใน 24 ชม. -> บล็อกถาวร
};

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export class CallShield {
  constructor({ storePath = DEFAULT_SHIELD_PATH, envWhitelist = "" } = {}) {
    this.storePath = storePath;
    this.config = { ...DEFAULT_SHIELD_CONFIG };
    this.blocked = new Map(); // phone -> { phone, reason, blockedAt, expiresAt (null=permanent), manual, strikes }
    this.whitelist = new Map(); // phone -> { phone, note, addedAt }
    this.events = []; // recent blocked / shield events (max 60)
    this.stats = {
      totalBlocked: 0,
      autoBans: 0,
      silentPranksCut: 0,
    };

    // In-memory sliding windows (fast, zero disk churn per INVITE)
    this._inviteTimes = new Map(); // phone -> number[] (ms timestamps)
    this._shortCallTimes = new Map(); // phone -> number[] (ms timestamps)
    this._strikeTimes = new Map(); // phone -> number[] (ms timestamps, 24h)
    this._globalInvites = []; // number[] (ms timestamps)

    this.load();
    this._seedEnvWhitelist(envWhitelist);
  }

  _seedEnvWhitelist(raw) {
    const list = String(raw || "")
      .split(/[\s,;]+/)
      .map((x) => normalizePhone(x))
      .filter((x) => x.length >= 6);
    for (const phone of list) {
      if (!this.whitelist.has(phone)) {
        this.whitelist.set(phone, {
          phone,
          note: "Whitelist (env)",
          addedAt: new Date().toISOString(),
        });
      }
    }
  }

  load() {
    try {
      if (!this.storePath || !fs.existsSync(this.storePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (parsed.config && typeof parsed.config === "object") {
          this.config = { ...DEFAULT_SHIELD_CONFIG, ...parsed.config };
        }
        if (Array.isArray(parsed.blocked)) {
          for (const b of parsed.blocked) {
            const p = normalizePhone(b?.phone);
            if (!p) continue;
            this.blocked.set(p, {
              phone: p,
              reason: String(b.reason || "ถูกบล็อก").slice(0, 160),
              blockedAt: b.blockedAt || new Date().toISOString(),
              expiresAt: b.expiresAt || null,
              manual: Boolean(b.manual),
              strikes: Number(b.strikes || 1),
            });
          }
        }
        if (Array.isArray(parsed.whitelist)) {
          for (const w of parsed.whitelist) {
            const p = normalizePhone(w?.phone);
            if (!p) continue;
            this.whitelist.set(p, {
              phone: p,
              note: String(w.note || "").slice(0, 80),
              addedAt: w.addedAt || new Date().toISOString(),
            });
          }
        }
        if (Array.isArray(parsed.events)) {
          this.events = parsed.events.slice(0, 60);
        }
        if (parsed.stats && typeof parsed.stats === "object") {
          this.stats = {
            totalBlocked: Number(parsed.stats.totalBlocked || 0),
            autoBans: Number(parsed.stats.autoBans || 0),
            silentPranksCut: Number(parsed.stats.silentPranksCut || 0),
          };
        }
      }
    } catch (err) {
      console.warn("[CallShield] Failed to load:", err.message);
    }
  }

  save() {
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const payload = {
        config: this.config,
        blocked: Array.from(this.blocked.values()),
        whitelist: Array.from(this.whitelist.values()),
        events: this.events.slice(0, 60),
        stats: this.stats,
      };
      fs.writeFileSync(this.storePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    } catch (err) {
      console.warn("[CallShield] Failed to save:", err.message);
    }
  }

  _pruneExpiredBlocks(nowMs = Date.now()) {
    let changed = false;
    for (const [phone, rec] of this.blocked.entries()) {
      if (rec.expiresAt && Date.parse(rec.expiresAt) <= nowMs) {
        this.blocked.delete(phone);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  _pushEvent({ phone, rule, reason, sipCode, action = "blocked", nowMs = Date.now() }) {
    this.events.unshift({
      id: `${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date(nowMs).toISOString(),
      phone: phone || "unknown",
      rule,
      reason,
      sipCode: sipCode || 603,
      action,
    });
    if (this.events.length > 60) this.events.length = 60;
    if (action === "blocked") this.stats.totalBlocked += 1;
    this.save();
  }

  _applyAutoBan(phone, reason, durationMin, nowMs = Date.now()) {
    const dayAgo = nowMs - 24 * 3600_000;
    const prevStrikes = (this._strikeTimes.get(phone) || []).filter((t) => t > dayAgo);
    prevStrikes.push(nowMs);
    this._strikeTimes.set(phone, prevStrikes);

    const isPermanent =
      this.config.autoPermanentAfterStrikes > 0 &&
      prevStrikes.length >= this.config.autoPermanentAfterStrikes;
    const expiresAt = isPermanent ? null : new Date(nowMs + durationMin * 60_000).toISOString();
    const finalReason = isPermanent
      ? `${reason} (บล็อกถาวร: ผิดกฎ ${prevStrikes.length} ครั้ง/24 ชม.)`
      : `${reason} (แบนชั่วคราว ${durationMin} นาที)`;

    this.blocked.set(phone, {
      phone,
      reason: finalReason,
      blockedAt: new Date(nowMs).toISOString(),
      expiresAt,
      manual: false,
      strikes: prevStrikes.length,
    });
    this.stats.autoBans += 1;
    this.save();
    return { isPermanent, expiresAt, reason: finalReason };
  }

  /**
   * Evaluate an inbound SIP INVITE BEFORE ringing or answering (฿0 AI cost if blocked).
   * Returns { allowed: true } or { allowed: false, sipCode, sipReason, rule, reason }.
   */
  checkInboundInvite(rawPhone, { activeCallsFromSamePhone = 0, nowMs = Date.now() } = {}) {
    if (!this.config.enabled) {
      return { allowed: true };
    }
    this._pruneExpiredBlocks(nowMs);
    const phone = normalizePhone(rawPhone);

    // 1. Whitelist always bypasses anti-flood / block rules
    if (phone && this.whitelist.has(phone)) {
      return { allowed: true, whitelisted: true };
    }

    // 2. Global SIP flood guard (protects against multi-number DDoS / call bombing)
    const gWindowMs = this.config.globalFloodWindowSec * 1000;
    this._globalInvites = this._globalInvites.filter((t) => nowMs - t <= gWindowMs);
    this._globalInvites.push(nowMs);
    if (this._globalInvites.length > this.config.globalFloodMaxInvites) {
      const reason = `ตรวจพบการยิงสายรวมผิดปกติ (${this._globalInvites.length} สาย/${this.config.globalFloodWindowSec} วิ)`;
      this._pushEvent({ phone, rule: "global_flood", reason, sipCode: 503, nowMs });
      return {
        allowed: false,
        sipCode: 503,
        sipReason: "Service Unavailable",
        rule: "global_flood",
        reason,
      };
    }

    // 3. Active blacklist / temp-ban check
    if (phone && this.blocked.has(phone)) {
      const rec = this.blocked.get(phone);
      this._pushEvent({ phone, rule: "blacklist", reason: rec.reason, sipCode: 603, nowMs });
      return {
        allowed: false,
        sipCode: 603,
        sipReason: "Decline",
        rule: "blacklist",
        reason: rec.reason,
      };
    }

    // 4. Per-caller concurrent line cap (prevents 1 caller from seizing all 5 SIP lines)
    if (phone && activeCallsFromSamePhone >= this.config.maxConcurrentPerCaller) {
      const reason = `โทรซ้อนขณะมีสายใช้งานอยู่แล้ว (${activeCallsFromSamePhone} คู่สาย)`;
      this._pushEvent({ phone, rule: "concurrent_limit", reason, sipCode: 486, nowMs });
      return {
        allowed: false,
        sipCode: 486,
        sipReason: "Busy Here",
        rule: "concurrent_limit",
        reason,
      };
    }

    if (phone) {
      // Track per-caller INVITE timestamps up to 1 hour
      const hourAgo = nowMs - 3600_000;
      const times = (this._inviteTimes.get(phone) || []).filter((t) => t > hourAgo);
      times.push(nowMs);
      this._inviteTimes.set(phone, times);

      // 5. Short-window burst call-bomb guard (e.g. >3 calls in 60s)
      const burstWindowMs = this.config.burstWindowSec * 1000;
      const burstCount = times.filter((t) => nowMs - t <= burstWindowMs).length;
      if (burstCount > this.config.burstMaxCalls) {
        const ban = this._applyAutoBan(
          phone,
          `ยิงสายถี่ผิดปกติ (${burstCount} ครั้ง/${this.config.burstWindowSec} วิ)`,
          this.config.burstBanMin,
          nowMs
        );
        this._pushEvent({ phone, rule: "burst_flood", reason: ban.reason, sipCode: 603, nowMs });
        return {
          allowed: false,
          sipCode: 603,
          sipReason: "Decline",
          rule: "burst_flood",
          reason: ban.reason,
        };
      }

      // 6. Hourly quota cap (e.g. >12 calls in 1 hour)
      if (times.length > this.config.hourlyMaxCalls) {
        const ban = this._applyAutoBan(
          phone,
          `โทรถี่เกินโควตา (${times.length} ครั้ง/ชม.)`,
          this.config.hourlyBanMin,
          nowMs
        );
        this._pushEvent({ phone, rule: "hourly_limit", reason: ban.reason, sipCode: 603, nowMs });
        return {
          allowed: false,
          sipCode: 603,
          sipReason: "Decline",
          rule: "hourly_limit",
          reason: ban.reason,
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Record call termination to detect ring-drop / short-call pranks and silent-call credit drainers.
   */
  recordCallEnded(rawPhone, { durationSec = 0, cancelled = false, silentPrank = false, nowMs = Date.now() } = {}) {
    if (!this.config.enabled) return null;
    const phone = normalizePhone(rawPhone);
    if (!phone || this.whitelist.has(phone)) return null;

    if (silentPrank) {
      this.stats.silentPranksCut += 1;
      const reason = `เปิดสายเงียบไม่พูดเกิน ${this.config.silentPrankSec} วินาที (วางสายอัตโนมัติ)`;
      this._pushEvent({ phone, rule: "silent_prank", reason, sipCode: 200, action: "cut", nowMs });
    }

    const isShortOrPrank = Boolean(cancelled || silentPrank || durationSec <= this.config.shortCallMaxSec);
    if (!isShortOrPrank) return null;

    const winMs = this.config.shortCallWindowMin * 60_000;
    const list = (this._shortCallTimes.get(phone) || []).filter((t) => nowMs - t <= winMs);
    list.push(nowMs);
    this._shortCallTimes.set(phone, list);

    if (list.length >= this.config.shortCallMaxCount) {
      this._shortCallTimes.set(phone, []);
      const ban = this._applyAutoBan(
        phone,
        silentPrank
          ? `แกล้งโทรเปิดสายเงียบซ้ำ (${list.length} ครั้ง/${this.config.shortCallWindowMin} นาที)`
          : `แกล้งยิงสายแล้ววางซ้ำ (${list.length} ครั้ง/${this.config.shortCallWindowMin} นาที)`,
        this.config.shortCallBanMin,
        nowMs
      );
      this._pushEvent({ phone, rule: "short_call_prank", reason: ban.reason, sipCode: 603, action: "auto_ban", nowMs });
      return ban;
    }
    return null;
  }

  setEnabled(enabled) {
    this.config.enabled = Boolean(enabled);
    this.save();
    return { ok: true, enabled: this.config.enabled };
  }

  updateConfig(patch = {}) {
    if (!patch || typeof patch !== "object") return { ok: false, error: "ข้อมูลตั้งค่าไม่ถูกต้อง" };
    if (patch.enabled !== undefined) this.config.enabled = Boolean(patch.enabled);
    if (patch.maxConcurrentPerCaller !== undefined)
      this.config.maxConcurrentPerCaller = clampInt(patch.maxConcurrentPerCaller, 1, 5, this.config.maxConcurrentPerCaller);
    if (patch.burstMaxCalls !== undefined)
      this.config.burstMaxCalls = clampInt(patch.burstMaxCalls, 2, 20, this.config.burstMaxCalls);
    if (patch.burstWindowSec !== undefined)
      this.config.burstWindowSec = clampInt(patch.burstWindowSec, 15, 300, this.config.burstWindowSec);
    if (patch.burstBanMin !== undefined)
      this.config.burstBanMin = clampInt(patch.burstBanMin, 1, 1440, this.config.burstBanMin);
    if (patch.shortCallMaxCount !== undefined)
      this.config.shortCallMaxCount = clampInt(patch.shortCallMaxCount, 2, 15, this.config.shortCallMaxCount);
    if (patch.hourlyMaxCalls !== undefined)
      this.config.hourlyMaxCalls = clampInt(patch.hourlyMaxCalls, 3, 100, this.config.hourlyMaxCalls);
    if (patch.silentPrankSec !== undefined)
      this.config.silentPrankSec = clampInt(patch.silentPrankSec, 15, 180, this.config.silentPrankSec);
    this.save();
    return { ok: true, config: this.config };
  }

  blockNumber(rawPhone, reason = "บล็อกโดยผู้ดูแลระบบ", durationMin = 0) {
    const phone = normalizePhone(rawPhone);
    if (!phone || phone.length < 4) return { ok: false, error: "กรุณาระบุเบอร์โทรให้ถูกต้อง" };
    // Blocking removes from whitelist if present
    this.whitelist.delete(phone);
    const dur = Number(durationMin || 0);
    const expiresAt = dur > 0 ? new Date(Date.now() + dur * 60_000).toISOString() : null;
    const cleanReason = String(reason || "บล็อกโดยผู้ดูแลระบบ").trim().slice(0, 160);
    const rec = {
      phone,
      reason: cleanReason,
      blockedAt: new Date().toISOString(),
      expiresAt,
      manual: true,
      strikes: 1,
    };
    this.blocked.set(phone, rec);
    this._pushEvent({ phone, rule: "manual_block", reason: cleanReason, sipCode: 603, action: "manual_ban" });
    return { ok: true, entry: rec };
  }

  unblockNumber(rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone) return { ok: false, error: "ไม่พบเบอร์โทร" };
    const existed = this.blocked.delete(phone);
    this._inviteTimes.delete(phone);
    this._shortCallTimes.delete(phone);
    this._strikeTimes.delete(phone);
    if (existed) this.save();
    return { ok: true, removed: existed };
  }

  addWhitelist(rawPhone, note = "") {
    const phone = normalizePhone(rawPhone);
    if (!phone || phone.length < 4) return { ok: false, error: "กรุณาระบุเบอร์โทรให้ถูกต้อง" };
    this.blocked.delete(phone);
    const rec = {
      phone,
      note: String(note || "").trim().slice(0, 80),
      addedAt: new Date().toISOString(),
    };
    this.whitelist.set(phone, rec);
    this.save();
    return { ok: true, entry: rec };
  }

  removeWhitelist(rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone) return { ok: false, error: "ไม่พบเบอร์โทร" };
    const existed = this.whitelist.delete(phone);
    if (existed) this.save();
    return { ok: true, removed: existed };
  }

  publicState() {
    this._pruneExpiredBlocks();
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const blockedToday = this.events.filter(
      (e) => e.action === "blocked" && String(e.at || "").slice(0, 10) === todayPrefix
    ).length;
    return {
      config: { ...this.config },
      blocked: Array.from(this.blocked.values()).sort((a, b) =>
        String(b.blockedAt || "").localeCompare(String(a.blockedAt || ""))
      ),
      whitelist: Array.from(this.whitelist.values()).sort((a, b) =>
        String(b.addedAt || "").localeCompare(String(a.addedAt || ""))
      ),
      events: this.events.slice(0, 30),
      stats: {
        ...this.stats,
        activeBlockedCount: this.blocked.size,
        whitelistCount: this.whitelist.size,
        blockedToday,
      },
    };
  }
}
