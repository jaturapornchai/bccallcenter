"use client";

import type { CrmTicket } from "@/types/sip";

const THAI_DIGITS = ["ศูนย์", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];

/** แปลงเบอร์โทรเป็นคำอ่านไทยทีละหลัก เพื่อไม่ให้เบราว์เซอร์อ่านตัวเลขเป็นหลักล้าน */
export function formatPhoneForSpeech(phone: string): string {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  return digits
    .split("")
    .map((d) => THAI_DIGITS[Number(d)] ?? d)
    .join(" ");
}

function cleanTopicForSpeech(subject: string): string {
  return String(subject || "")
    .replace(/^ขอให้โทรกลับ(?:\s*\([^)]*\))?\s*[:：\-]?\s*/i, "")
    .replace(/^ลูกค้าขอให้พนักงานโทรกลับ\s*/i, "")
    .trim()
    .slice(0, 65);
}

/** สร้างข้อความเสียงพูดภาษาไทยสำหรับแจ้งเตือน Ticket โทรกลับ (รองรับโหมดผู้ชมที่ปกปิดข้อมูล) */
export function buildTicketSpeechText(ticket: CrmTicket, readOnly: boolean): string {
  const cbPhone = ticket.callbackPhone || ticket.phone || "";
  const merged = Math.max(1, Number(ticket.mergedCount || 1));
  if (readOnly || cbPhone.includes("•")) {
    return merged > 1
      ? `แจ้งเตือนครับ มีเคสลูกค้าขอให้โทรกลับอัปเดตเพิ่มเติม รวม ${merged} ครั้ง กรุณาตรวจสอบรายการบนหน้าจอครับ`
      : "แจ้งเตือนครับ มีเคสลูกค้าขอให้โทรกลับใหม่ กรุณาตรวจสอบรายการบนหน้าจอครับ";
  }
  const cleanName = String(ticket.customerName || "").trim();
  const namePart = cleanName && !cleanName.includes("ปกปิด") ? ` คุณ${cleanName}` : "";
  const spokenPhone = formatPhoneForSpeech(cbPhone);
  const phonePart = spokenPhone ? ` เบอร์ ${spokenPhone}` : "";
  const mergedPart = merged > 1 ? ` ติดต่อซ้ำรวม ${merged} ครั้ง` : "";
  const topic = cleanTopicForSpeech(ticket.subject);
  const topicPart = topic ? ` เรื่อง ${topic}` : "";
  return `แจ้งเตือนครับ มีลูกค้าขอให้โทรกลับ${namePart}${phonePart}${mergedPart}${topicPart} กรุณากดรับทราบหรือปิดเคสครับ`.slice(0, 190);
}

function pickThaiVoice(synth: SpeechSynthesis): SpeechSynthesisVoice | null {
  try {
    const voices = synth.getVoices();
    if (!voices || voices.length === 0) return null;
    const thaiVoices = voices.filter((v) => String(v.lang || "").toLowerCase().startsWith("th"));
    if (thaiVoices.length === 0) return null;
    return (
      thaiVoices.find((v) => /google|microsoft|niwat|premwadee/i.test(v.name)) ||
      thaiVoices[0]
    );
  } catch {
    return null;
  }
}

/** พูดแจ้งเตือนเคสโทรกลับด้วย Web Speech API (ภาษาไทย) */
export function speakTicketAlert(
  ticket: CrmTicket,
  readOnly: boolean,
  onBlocked?: () => void
): boolean {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
  try {
    const nav = navigator as Navigator & { userActivation?: { hasBeenActive: boolean } };
    if (nav.userActivation && !nav.userActivation.hasBeenActive) {
      return false;
    }
    const synth = window.speechSynthesis;
    const utter = new SpeechSynthesisUtterance(buildTicketSpeechText(ticket, readOnly));
    utter.lang = "th-TH";
    utter.rate = 1.0;
    utter.pitch = 1.0;
    utter.volume = 1.0;
    const voice = pickThaiVoice(synth);
    if (voice) utter.voice = voice;
    if (onBlocked) {
      utter.onerror = (ev) => {
        if (ev.error === "not-allowed") onBlocked();
      };
    }
    synth.cancel();
    synth.speak(utter);
    return true;
  } catch {
    return false;
  }
}

export function stopTicketSpeech(): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
  } catch {}
}

export function sendBrowserTicketNotification(ticket: CrmTicket, readOnly: boolean): void {
  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  try {
    const body =
      readOnly || (ticket.callbackPhone || ticket.phone || "").includes("•")
        ? `รหัสเคส ${ticket.id} — มีลูกค้าขอให้โทรกลับ`
        : [
            ticket.customerName ? `คุณ${ticket.customerName}` : "",
            ticket.callbackPhone || ticket.phone || "",
            ticket.subject || "",
          ]
            .filter(Boolean)
            .join(" • ");
    new Notification("แจ้งเตือนลูกค้าขอให้โทรกลับ", {
      body,
      tag: ticket.id,
    });
  } catch {}
}

export interface TableAlertEvent {
  id: string;
  kind: "booked" | "cancelled" | "seated" | "completed" | "no_show" | string;
  tableId: string;
  zone: string;
  zoneLabel: string;
  customerName: string;
  partySize: number;
  date: string;
  startTime: string;
  endTime: string;
  source: "ai_phone" | "manual" | string;
  bookingId: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string;
}

export function formatTableNameForSpeech(tableId: string): string {
  const m = /^([TV])0?(\d{1,2})$/i.exec(String(tableId || "").trim());
  if (!m) return `โต๊ะ ${tableId}`;
  const prefix = m[1].toUpperCase();
  const num = Number(m[2]);
  const numWord =
    num >= 1 && num <= 12
      ? ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า", "สิบ", "สิบเอ็ด", "สิบสอง"][num]
      : String(num);
  return prefix === "V" ? `ห้องวีไอพี ${numWord}` : `โต๊ะ ${numWord}`;
}

export function formatThaiClockForSpeech(hhmm: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return hhmm;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const half = mi === 30 ? "ครึ่ง" : mi > 0 ? ` ${mi} นาที` : "";
  const w = ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า", "สิบ", "สิบเอ็ด", "สิบสอง"];
  if (h === 0) return `เที่ยงคืน${half}`;
  if (h === 12) return `เที่ยง${half}`;
  if (h >= 1 && h <= 5) return `ตี${w[h]}${half}`;
  if (h >= 6 && h <= 11) return `${w[h]}โมง${half}`;
  if (h === 13) return `บ่ายโมง${half}`;
  if (h >= 14 && h <= 15) return `บ่าย${w[h - 12]}${half}`;
  if (h >= 16 && h <= 18) return `${w[h - 12]}โมงเย็น${half}`;
  if (h >= 19 && h <= 23) return `${w[h - 18]}ทุ่ม${half}`;
  return hhmm;
}

export function buildTableAlertSpeechText(alert: TableAlertEvent, readOnly: boolean): string {
  const tbl = formatTableNameForSpeech(alert.tableId);
  const zone = alert.zoneLabel ? ` ${alert.zoneLabel}` : "";
  const cleanName = String(alert.customerName || "").trim();
  const namePart =
    !readOnly && cleanName && !cleanName.includes("ปกปิด") ? ` คุณ${cleanName}` : "";
  const clock = alert.startTime ? formatThaiClockForSpeech(alert.startTime) : "";
  const clockPart = clock ? ` เวลา ${clock}` : "";
  const sizePart = alert.partySize ? ` ${alert.partySize} ท่าน` : "";

  switch (alert.kind) {
    case "booked":
      return `แจ้งเตือนครับ มีการจองโต๊ะใหม่ ${tbl}${zone}${namePart}${sizePart}${clockPart} กรุณากดรับทราบครับ`;
    case "cancelled":
      return `แจ้งเตือนครับ ยกเลิกการจอง ${tbl}${zone}${namePart} ตอนนี้โต๊ะกลับมาว่างแล้ว กรุณากดรับทราบครับ`;
    case "seated":
      return `แจ้งเตือนครับ ${tbl}${namePart} เช็กอินกำลังนั่งทานแล้วครับ`;
    case "completed":
      return `แจ้งเตือนครับ ${tbl} เช็กบิลเรียบร้อย โต๊ะกลับมาว่างแล้วครับ`;
    case "no_show":
      return `แจ้งเตือนครับ ${tbl}${namePart} บันทึกไม่มาตามนัดครับ`;
    default:
      return `แจ้งเตือนอัปเดตสถานะ ${tbl} กรุณาตรวจสอบบนหน้าจอครับ`;
  }
}

export function playTableAlertChime(kind: string): void {
  if (typeof window === "undefined") return;
  try {
    const W = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctor = W.AudioContext || W.webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const notes = kind === "cancelled" || kind === "completed" ? [784, 659] : [523.25, 783.99];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t0 = ctx.currentTime + idx * 0.14;
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.14, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.3);
    });
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 800);
  } catch {}
}

const announcedTableAlertIds = new Set<string>();

export function hasTableAlertBeenAnnounced(id: string): boolean {
  return announcedTableAlertIds.has(id);
}

export function markTableAlertAnnounced(id: string): void {
  if (!id) return;
  announcedTableAlertIds.add(id);
  if (announcedTableAlertIds.size > 120) {
    const first = announcedTableAlertIds.values().next().value;
    if (first) announcedTableAlertIds.delete(first);
  }
}

export function speakTableAlert(
  alert: TableAlertEvent,
  readOnly: boolean,
  onBlocked?: () => void
): boolean {
  markTableAlertAnnounced(alert.id);
  playTableAlertChime(alert.kind);
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
  try {
    const nav = navigator as Navigator & { userActivation?: { hasBeenActive: boolean } };
    if (nav.userActivation && !nav.userActivation.hasBeenActive) {
      return false;
    }
    const synth = window.speechSynthesis;
    const utter = new SpeechSynthesisUtterance(buildTableAlertSpeechText(alert, readOnly));
    utter.lang = "th-TH";
    utter.rate = 1.02;
    utter.pitch = 1.0;
    utter.volume = 1.0;
    const voice = pickThaiVoice(synth);
    if (voice) utter.voice = voice;
    if (onBlocked) {
      utter.onerror = (ev) => {
        if (ev.error === "not-allowed") onBlocked();
      };
    }
    synth.cancel();
    synth.speak(utter);
    return true;
  } catch {
    return false;
  }
}

export function stopTableSpeech(): void {
  stopTicketSpeech();
}
