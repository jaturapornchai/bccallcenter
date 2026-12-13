import fs from "node:fs";
import path from "node:path";
import { getBangkokDateKey } from "./call-cost.mjs";

const DEFAULT_LEDGER_PATH = path.resolve(process.cwd(), "data", "gemini-spend-ledger.json");

/**
 * Append-only persistent spend ledger for Gemini Live calls (BigInt micro-THB).
 * Survives even when `call-memory.json` rotates/trims per-caller session history (>30 calls).
 */
export class GeminiSpendLedger {
  constructor(ledgerPath = DEFAULT_LEDGER_PATH) {
    this.ledgerPath = ledgerPath || DEFAULT_LEDGER_PATH;
    this.entries = new Map();
    this.load();
  }

  load() {
    try {
      if (!this.ledgerPath || !fs.existsSync(this.ledgerPath)) return;
      const raw = fs.readFileSync(this.ledgerPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
        for (const [id, rec] of Object.entries(parsed.entries)) {
          if (!rec || typeof rec !== "object") continue;
          const sid = String(rec.sessionId || id || "").trim();
          if (!sid) continue;
          this.entries.set(sid, {
            sessionId: sid,
            startedAt: String(rec.startedAt || ""),
            dateKey: String(rec.dateKey || getBangkokDateKey(rec.startedAt)),
            monthKey: String(rec.monthKey || getBangkokDateKey(rec.startedAt).slice(0, 7)),
            microThb: String(rec.microThb || "0"),
            engine: "gemini_live",
          });
        }
      }
    } catch (err) {
      console.warn("[GeminiSpendLedger] Failed to load:", err.message);
    }
  }

  save() {
    if (!this.ledgerPath) return;
    const tmpPath = `${this.ledgerPath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
      const payload = {
        version: 1,
        entries: Object.fromEntries(this.entries.entries()),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
      fs.renameSync(tmpPath, this.ledgerPath);
    } catch (err) {
      console.warn("[GeminiSpendLedger] Failed to save:", err.message);
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  _upsertEntry({ sessionId, startedAt, microThb, engine = "gemini_live" }) {
    if (engine !== "gemini_live") return false;
    const sid = String(sessionId || "").trim();
    if (!sid) return false;
    let nextMicro;
    try {
      nextMicro = BigInt(microThb || 0n);
    } catch {
      return false;
    }
    if (nextMicro <= 0n) return false;

    const existing = this.entries.get(sid);
    if (existing) {
      let prevMicro = 0n;
      try {
        prevMicro = BigInt(existing.microThb || 0n);
      } catch {
        prevMicro = 0n;
      }
      if (prevMicro >= nextMicro) return false;
    }

    const isoStart = startedAt ? String(startedAt) : new Date().toISOString();
    const dateKey = getBangkokDateKey(isoStart);
    this.entries.set(sid, {
      sessionId: sid,
      startedAt: isoStart,
      dateKey,
      monthKey: dateKey.slice(0, 7),
      microThb: nextMicro.toString(),
      engine: "gemini_live",
    });
    return true;
  }

  record({ sessionId, startedAt, microThb, engine = "gemini_live" }) {
    const changed = this._upsertEntry({ sessionId, startedAt, microThb, engine });
    if (changed) this.save();
    return changed;
  }

  backfillFromLogs(logs = []) {
    if (!Array.isArray(logs) || logs.length === 0) return 0;
    let changed = 0;
    for (const log of logs) {
      const eng = log?.cost?.engine || log?.aiEngine;
      if (eng !== "gemini_live") continue;
      const micro = log?.cost?.totalMicroThb;
      const sid = log?.sessionId || log?.id;
      if (this._upsertEntry({ sessionId: sid, startedAt: log?.startedAt, microThb: micro, engine: eng })) {
        changed++;
      }
    }
    if (changed > 0) this.save();
    return changed;
  }

  getEntries() {
    return Array.from(this.entries.values());
  }
}
