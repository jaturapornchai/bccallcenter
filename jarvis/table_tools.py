"""Restaurant Table Booking & Availability tools for J.A.R.V.I.S (talks to Node.js TableBookingStore over loopback)."""
from __future__ import annotations

import datetime
import os
import re
from typing import Any
from urllib.parse import urlencode

import httpx

CALLCENTER_URL = os.environ.get("CALLCENTER_URL", "http://127.0.0.1:3000").rstrip("/")
_BKK_TZ = datetime.timezone(datetime.timedelta(hours=7))

TABLE_BOOKING_ASK = re.compile(
    r"(?:จองโต๊ะ|โต๊ะว่าง|ว่างไหม|โต๊ะไหน|เช็กโต๊ะ|เช็คโต๊ะ|คิวจอง|ยกเลิกจอง|ยกเลิกโต๊ะ|ยกเลิกคิว|ยกเลิกการจอง|"
    r"(?:จอง|ออก|เช็ก|เช็ค|ยกเลิก|แคนเซิล|เปลี่ยน|เลื่อน).{0,18}(?:โต๊ะ|ห้อง\s*วี|ห้อง\s*vip|คิว)|"
    r"(?:โต๊ะ|ห้อง\s*วี|ห้อง\s*vip|คิว).{0,18}(?:ว่าง|จอง|ยกเลิก|แคนเซิล|เปลี่ยน|เลื่อน|กี่)|"
    r"ห้อง\s*vip|ห้อง\s*วีไอพี|ห้อง\s*วี\s*0?[12]|ร้านอาหาร|ติดหน้าต่าง|ริมหน้าต่าง|โซฟา|วิวสวน|กี่ที่นั่ง|แนะนำโต๊ะ|นั่งได้กี่คน|"
    r"โต๊ะ\s*[tv]\d{1,2}|table|book(?:ing)?\s+(?:a\s+)?table|reserve|reservation|ຈອງໂຕະ|ໂຕະວ່າງ|ໂຕະ|"
    r"订桌|预订|桌子|予約|席|예약|테이블)",
    re.I,
)

TABLE_CANCEL_ASK = re.compile(
    r"(?:ยกเลิก|แคนเซิล|cancel).{0,20}(?:โต๊ะ|ห้อง|จอง|คิว|เลย|ก่อน|ให้|นะ|ครับ|ค่ะ)|"
    r"^(?:ขอ)?(?:ยกเลิก|แคนเซิล)(?:เลย|ก่อน|ครับ|ค่ะ|ด้วย|ให้หน่อย)?$",
    re.I,
)


def _thai_clock_hint(hhmm: str = "") -> str:
    """Convert HH:MM into clear spoken Thai clock wording (e.g. 19:00 -> หนึ่งทุ่ม) so TTS never misreads hours."""
    m = re.match(r"^\s*(\d{1,2}):(\d{2})\s*$", str(hhmm or ""))
    if not m:
        return ""
    h, mi = int(m.group(1)), int(m.group(2))
    if not (0 <= h <= 23 and 0 <= mi <= 59):
        return ""
    half = "ครึ่ง" if mi == 30 else (f" {mi} นาที" if mi else "")
    thai_h = {
        1: "หนึ่ง", 2: "สอง", 3: "สาม", 4: "สี่", 5: "ห้า", 6: "หก",
        7: "เจ็ด", 8: "แปด", 9: "เก้า", 10: "สิบ", 11: "สิบเอ็ด", 12: "สิบสอง",
    }
    if h == 0:
        return "เที่ยงคืน" + half
    if h == 12:
        return "เที่ยง" + half
    if 1 <= h <= 5:
        return f"ตี{thai_h[h]}{half}"
    if 6 <= h <= 11:
        return f"{thai_h[h]}โมง{half}"
    if h == 13:
        return "บ่ายโมง" + half
    if 14 <= h <= 15:
        return f"บ่าย{thai_h[h - 12]}{half}"
    if 16 <= h <= 18:
        return f"{thai_h[h - 12]}โมงเย็น{half}"
    if 19 <= h <= 23:
        return f"{thai_h[h - 18]}ทุ่ม{half}"
    return f"{h:02d}:{mi:02d}"

TABLE_STATUS = {
    "check_table_availability": "กำลังตรวจสอบโต๊ะว่างให้ครับ",
    "book_table": "กำลังบันทึกการจองโต๊ะให้ครับ",
    "list_table_bookings": "กำลังตรวจสอบรายการจองโต๊ะให้ครับ",
    "cancel_table_booking": "กำลังยกเลิกการจองโต๊ะให้ครับ",
}

_THAI_NUMS = {
    "หนึ่ง": 1, "นึง": 1, "เอ็ด": 1,
    "สอง": 2, "ยี่": 2,
    "สาม": 3,
    "สี่": 4,
    "ห้า": 5,
    "หก": 6,
    "เจ็ด": 7,
    "แปด": 8,
    "เก้า": 9,
    "สิบ": 10,
    "สิบเอ็ด": 11,
    "สิบสอง": 12,
}


def now_bangkok() -> datetime.datetime:
    return datetime.datetime.now(_BKK_TZ)


def parse_thai_date(raw: str = "", base: datetime.datetime | None = None) -> str:
    now = base or now_bangkok()
    s = re.sub(r"\s+", " ", str(raw or "").strip().lower())
    if not s or s in ("วันนี้", "today", "ມື້ນີ້", "今天", "今日", "오늘"):
        return now.strftime("%Y-%m-%d")
    if any(w in s for w in ("พรุ่งนี้", "tomorrow", "ມື້ອື່ນ", "明天", "明日", "내일")):
        return (now + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    if any(w in s for w in ("มะรืน", "day after tomorrow", "ມື້ຮື", "后天", "明後日")):
        return (now + datetime.timedelta(days=2)).strftime("%Y-%m-%d")
    if m := re.search(r"(\d{4})-(\d{1,2})-(\d{1,2})", s):
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if y > 2400:
            y -= 543
        try:
            return datetime.date(y, mo, d).strftime("%Y-%m-%d")
        except ValueError:
            pass
    if m := re.search(r"(\d{1,2})/(\d{1,2})(?:/(\d{2,4}))?", s):
        d, mo = int(m.group(1)), int(m.group(2))
        y = int(m.group(3)) if m.group(3) else now.year
        if y < 100:
            y += 2000
        elif y > 2400:
            y -= 543
        try:
            return datetime.date(y, mo, d).strftime("%Y-%m-%d")
        except ValueError:
            pass
    return now.strftime("%Y-%m-%d")


def _parse_hour_token(tok: str) -> int | None:
    tok = (tok or "").strip()
    if tok.isdigit():
        return int(tok)
    return _THAI_NUMS.get(tok)


def parse_thai_time(raw: str = "", base: datetime.datetime | None = None) -> str:
    now = base or now_bangkok()
    s = re.sub(r"\s+", " ", str(raw or "").strip().lower())
    if not s or s in ("ตอนนี้", "เดี๋ยวนี้", "now", "ຕອນນີ້", "现在", "今", "지금"):
        return now.strftime("%H:%M")
    minute = 30 if "ครึ่ง" in s else 0
    if "เที่ยงคืน" in s:
        return "00:00"
    if "เที่ยง" in s:
        return f"12:{minute:02d}"
    if m := re.search(r"\b(\d{1,2})[:.](\d{2})\b", s):
        h, mi = int(m.group(1)), int(m.group(2))
        if 0 <= h <= 23 and 0 <= mi <= 59:
            return f"{h:02d}:{mi:02d}"
    if "บ่ายโมง" in s:
        return f"13:{minute:02d}"
    if m := re.search(r"บ่าย\s*(\d{1,2}|[ก-๙]+)", s):
        h = _parse_hour_token(m.group(1))
        if h is not None and 1 <= h <= 6:
            return f"{12 + h:02d}:{minute:02d}"
    if m := re.search(r"(\d{1,2}|[ก-๙]+)\s*ทุ่ม", s):
        h = _parse_hour_token(m.group(1))
        if h is not None and 1 <= h <= 5:
            return f"{18 + h:02d}:{minute:02d}"
    if "ทุ่ม" in s:
        return f"19:{minute:02d}"
    if m := re.search(r"(\d{1,2}|[ก-๙]+)\s*โมง(?:เย็น)?", s):
        h = _parse_hour_token(m.group(1))
        if h is not None:
            if ("เย็น" in s or "บ่าย" in s) and 1 <= h <= 6:
                h += 12
            elif h == 4 and "เย็น" not in s and "เช้า" not in s:
                pass
            if 0 <= h <= 23:
                return f"{h:02d}:{minute:02d}"
    if m := re.search(r"\b(\d{1,2})\s*(?:น\.|นาฬิกา|pm|am)\b", s):
        h = int(m.group(1))
        if "pm" in s and 1 <= h <= 11:
            h += 12
        elif "am" in s and h == 12:
            h = 0
        if 0 <= h <= 23:
            return f"{h:02d}:{minute:02d}"
    if m := re.fullmatch(r"\d{1,2}", s):
        h = int(s)
        if 0 <= h <= 23:
            return f"{h:02d}:{minute:02d}"
    return now.strftime("%H:%M")


def _normalize_party_size(val: Any) -> int:
    try:
        n = int(float(str(val or "2").strip()))
        return max(1, min(30, n))
    except Exception:
        return 2


def _normalize_zone(raw: str = "") -> str:
    s = str(raw or "").strip().lower()
    if any(w in s for w in ("vip", "วีไอพี", "ห้องส่วนตัว")):
        return "vip"
    if any(w in s for w in ("outdoor", "นอก", "สวน", "ระเบียง")):
        return "outdoor"
    if any(w in s for w in ("indoor", "ในร้าน", "แอร์", "ด้านใน")):
        return "indoor"
    return ""


def _normalize_table_id(raw: str = "") -> str:
    s = str(raw or "").strip().upper()
    m = re.search(r"([TV])\s*[-_ ]?\s*0?(\d{1,2})", s)
    if m:
        return f"{m.group(1)}{int(m.group(2)):02d}"
    return s.replace("โต๊ะ", "").strip()


TABLE_TOOL_NAMES = frozenset({
    "check_table_availability",
    "book_table",
    "list_table_bookings",
    "cancel_table_booking",
})

_WORD_TABLE_NUM = {
    "หนึ่ง": 1, "1": 1, "สอง": 2, "2": 2, "สาม": 3, "3": 3, "สี่": 4, "4": 4,
    "ห้า": 5, "5": 5, "หก": 6, "6": 6, "เจ็ด": 7, "7": 7, "แปด": 8, "8": 8,
    "เก้า": 9, "9": 9, "สิบ": 10, "10": 10, "สิบเอ็ด": 11, "11": 11, "สิบสอง": 12, "12": 12,
}


def extract_quick_table_query(heard: str = "") -> dict[str, Any]:
    """Extract date, time, party_size, zone, preference, and table_id in <0.5ms for zero-round-trip prefetch."""
    s = re.sub(r"\s+", " ", str(heard or "").strip())
    low = s.lower()

    date = "วันนี้"
    if any(w in low for w in ("พรุ่งนี้", "tomorrow", "ມື້ອື່ນ", "明天", "明日", "내일")):
        date = "พรุ่งนี้"
    elif any(w in low for w in ("มะรืน", "day after tomorrow", "ມື້ຮື", "后天")):
        date = "มะรืน"
    elif m_dt := re.search(r"(\d{1,2}/\d{1,2}(?:/\d{2,4})?|\d{4}-\d{1,2}-\d{1,2})", s):
        date = m_dt.group(1)

    time_str = ""
    if m_tm := re.search(r"(?:\d{1,2}[:.]\d{2}|บ่าย\s*(?:\d{1,2}|[ก-๙]+)|(?:\d{1,2}|[ก-๙]+)\s*ทุ่ม(?:ครึ่ง)?|(?:\d{1,2}|[ก-๙]+)\s*โมง(?:เย็น)?(?:ครึ่ง)?|เที่ยง(?:คืน|ครึ่ง)?|\b\d{1,2}\s*(?:น\.|นาฬิกา|pm|am))", s, re.I):
        time_str = parse_thai_time(m_tm.group(0))
    elif any(w in low for w in ("เย็นนี้", "มื้อเย็น", "ตอนเย็น", "คืนนี้", "ค่ำนี้", "dinner", "evening", "tonight")):
        time_str = "18:00"
    elif any(w in low for w in ("กลางวัน", "มื้อเที่ยง", "lunch", "noon")):
        time_str = "12:00"

    party_size = 2
    if m_ps := re.search(r"(\d{1,2})\s*(?:คน|ท่าน|ที่นั่ง|ที่\b|people|guests|persons?)", low):
        party_size = _normalize_party_size(m_ps.group(1))
    else:
        for word, num in sorted(_WORD_TABLE_NUM.items(), key=lambda kv: -len(kv[0])):
            if re.search(rf"{re.escape(word)}\s*(?:คน|ท่าน|ที่นั่ง)", s):
                party_size = num
                break

    zone = _normalize_zone(s)

    pref = ""
    for kw in ("ติดหน้าต่าง", "ริมหน้าต่าง", "หน้าต่าง", "โซฟา", "วิวสวน", "ริมบ่อปลา", "บ่อปลา", "คาราโอเกะ", "ห้องส่วนตัว", "โรแมนติก", "สงบ", "อากาศดี", "เป็นส่วนตัว", "window", "garden", "sofa", "private", "karaoke"):
        if kw in low:
            pref = "วิวสวน" if kw in ("อากาศดี", "บ่อปลา") else ("ติดหน้าต่าง" if kw in ("ริมหน้าต่าง", "หน้าต่าง", "window") else kw)
            break

    table_id = ""
    if m_id := re.search(r"([TV]\s*[-_ ]?\s*0?\d{1,2})", s, re.I):
        table_id = _normalize_table_id(m_id.group(1))
    elif m_vip := re.search(r"ห้อง\s*วี(?:ไอพี)?\s*(หนึ่ง|สอง|1|2)", s):
        n = _WORD_TABLE_NUM.get(m_vip.group(1))
        if n in (1, 2):
            table_id = f"V{n:02d}"
    elif m_tbl := re.search(r"โต๊ะ\s*(สิบ|เก้า|แปด|เจ็ด|หก|ห้า|สี่|สาม|สอง|หนึ่ง|\d{1,2})", s):
        n = _WORD_TABLE_NUM.get(m_tbl.group(1))
        if n and 1 <= n <= 10:
            table_id = f"T{n:02d}"

    return {
        "date": date,
        "time": time_str,
        "party_size": party_size,
        "table_id": table_id,
        "zone": zone,
        "preference": pref,
    }


def _http_get(path: str, params: dict[str, Any]) -> dict:
    qs = urlencode({k: v for k, v in params.items() if v not in ("", None)})
    with httpx.Client(timeout=5.0) as client:
        r = client.get(f"{CALLCENTER_URL}{path}?{qs}")
        return r.json()


def _http_post(path: str, body: dict[str, Any]) -> dict:
    with httpx.Client(timeout=5.0) as client:
        r = client.post(f"{CALLCENTER_URL}{path}", json=body)
        return r.json()


_GENERIC_NAMES = frozenset({
    "ลูกค้า",
    "คุณลูกค้า",
    "ผู้โทร",
    "ผู้จอง",
    "ไม่ระบุ",
    "ไม่ทราบ",
    "ไม่มี",
    "unknown",
    "customer",
    "guest",
    "caller",
    "none",
    "null",
})


def _is_missing_or_generic_name(raw: str = "") -> bool:
    s = re.sub(r"\s+", " ", str(raw or "").strip())
    if len(s) < 2:
        return True
    if s.lower() in _GENERIC_NAMES:
        return True
    if not re.search(r"[ก-๙a-zA-Z\u0E80-\u0EFF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]", s):
        return True
    return False


def _format_table_choice(t: dict[str, Any]) -> str:
    tid = t.get("id", "")
    zone = t.get("zoneLabel") or t.get("zone") or ""
    cap = t.get("capacity", "")
    hl = str(t.get("highlight") or "").strip()
    base = f"{tid} ({zone}, {cap} ที่นั่ง)"
    return f"{base} — {hl}" if hl else base


def check_table_availability(date="", time="", party_size=2, table_id="", zone="", preference=""):
    """Check real-time restaurant table availability, selling points/highlights, and occupied slots."""
    d_str = parse_thai_date(date)
    t_str = parse_thai_time(time)
    size = _normalize_party_size(party_size)
    tid = _normalize_table_id(table_id)
    z = _normalize_zone(zone)
    pref = str(preference or "").strip()
    try:
        res = _http_get(
            "/api/internal/tables/availability",
            {"date": d_str, "time": t_str, "party_size": size, "table_id": tid, "zone": z, "preference": pref},
        )
    except Exception as e:
        return [], f"ไม่สามารถเชื่อมต่อระบบตรวจสอบโต๊ะได้ชั่วคราว ({type(e).__name__})"

    if not res.get("ok"):
        sug = res.get("suggestedTables") or []
        sug_txt = "; ".join(_format_table_choice(t) for t in sug[:4])
        msg = res.get("error") or "ตรวจสอบโต๊ะไม่สำเร็จ"
        if sug_txt:
            msg += f" โต๊ะว่างแนะนำ: {sug_txt}"
        return [], msg

    avail = res.get("availableTables") or []
    unavail = res.get("unavailableTables") or []
    sug = res.get("suggestedTables") or []
    lines = [res.get("summary") or f"วันที่ {d_str} เวลา {t_str} น."]
    if tid and not res.get("requestedTableAvailable"):
        conflict = res.get("conflict") or {}
        if conflict:
            lines.append(f"โต๊ะ {tid} ไม่ว่าง มีคิวจองเวลา {conflict.get('startTime', '')}-{conflict.get('endTime', '')} น.")
        if sug:
            lines.append("โต๊ะว่างแนะนำที่รองรับได้: " + "; ".join(_format_table_choice(t) for t in sug[:4]))
        else:
            lines.append("ไม่มีโต๊ะว่างอื่นในช่วงเวลานี้ครับ")
    else:
        if avail:
            lines.append("โต๊ะว่างและจุดเด่น: " + "; ".join(_format_table_choice(t) for t in avail[:5]))
        if unavail:
            lines.append(
                "โต๊ะที่ไม่ว่าง (ถูกจองแล้ว): "
                + ", ".join(f"{t['id']} (ติดจอง {t.get('conflict', {}).get('startTime', '')}-{t.get('conflict', {}).get('endTime', '')})" for t in unavail[:6])
            )
    card = {
        "source": "table_booking",
        "title": f"สถานะโต๊ะว่าง {d_str} เวลา {t_str} น.",
        "snippet": "\n".join(lines)[:400],
        "url": None,
    }
    return [card], "\n".join(lines)


def book_table(customer_name="", phone="", date="", time="", party_size=2, table_id="", zone="", preference="", note="", caller_phone="", caller_name=""):
    """Book a restaurant table atomically; requires caller's real name and omits internal booking IDs from speech."""
    cname = str(customer_name or caller_name or "").strip()
    cphone = re.sub(r"[^\d+]", "", str(phone or caller_phone or "").strip())
    if _is_missing_or_generic_name(cname):
        return [], "ยังไม่ได้จอง กรุณาถามชื่อผู้จองจากลูกค้าก่อนทำการจองโต๊ะครับ"
    if len(cphone) < 9:
        return [], "ยังไม่ได้จอง กรุณายืนยันเบอร์โทรศัพท์ติดต่อกลับก่อนทำการจองโต๊ะครับ"
    if not str(time or "").strip():
        return [], "ยังไม่ได้จอง กรุณาถามเวลาที่ลูกค้าต้องการเข้ามาทานอาหาร (เช่น 18:00 น.) ก่อนครับ"
    d_str = parse_thai_date(date)
    t_str = parse_thai_time(time)
    size = _normalize_party_size(party_size)
    tid = _normalize_table_id(table_id)
    z = _normalize_zone(zone)
    pref = str(preference or "").strip()
    try:
        res = _http_post(
            "/api/internal/tables/book",
            {
                "customer_name": cname,
                "phone": cphone,
                "date": d_str,
                "time": t_str,
                "party_size": size,
                "table_id": tid,
                "zone": z,
                "preference": pref,
                "note": str(note or "").strip(),
            },
        )
    except Exception as e:
        return [], f"ไม่สามารถบันทึกลงระบบจองโต๊ะได้ชั่วคราว ({type(e).__name__})"

    if not res.get("ok"):
        sug = res.get("suggestedTables") or []
        msg = res.get("error") or "จองโต๊ะไม่สำเร็จ โต๊ะไม่ว่างในช่วงเวลาดังกล่าว"
        if sug:
            msg += " โต๊ะว่างแนะนำที่เลือกแทนได้: " + "; ".join(_format_table_choice(t) for t in sug[:4])
        return [], msg

    bk = res.get("booking") or {}
    tbl = res.get("table") or {}
    hl = str(tbl.get("highlight") or "").strip()
    cap = tbl.get("capacity") or bk.get("partySize", size)
    hl_part = f" (รองรับ {cap} ที่นั่ง — {hl})" if hl else ""
    st = bk.get("startTime", t_str)
    et = bk.get("endTime", "")
    st_h = _thai_clock_hint(st)
    et_h = _thai_clock_hint(et)
    st_disp = f"{st} น. ({st_h})" if st_h else f"{st} น."
    et_disp = f"{et} น. ({et_h})" if et_h else (f"{et} น." if et else "")
    txt = (
        f"จองโต๊ะสำเร็จแล้ว โต๊ะ {bk.get('tableId', '')} "
        f"({bk.get('zoneLabel', '')}){hl_part} วันที่ {bk.get('date', d_str)} เวลา {st_disp}"
        + (f" ถึง {et_disp}" if et_disp else "")
        + f" สำหรับ {bk.get('partySize', size)} ท่าน ชื่อผู้จอง {bk.get('customerName', cname)}"
    )
    card = {
        "source": "table_booking",
        "title": f"จองโต๊ะ {bk.get('tableId', '')} สำเร็จ",
        "snippet": txt,
        "url": None,
    }
    return [card], txt


def list_table_bookings(phone="", caller_phone=""):
    """List active restaurant bookings for the caller's phone number."""
    cphone = re.sub(r"[^\d+]", "", str(phone or caller_phone or "").strip())
    if len(cphone) < 9:
        return [], "ไม่พบเบอร์โทรสำหรับตรวจสอบคิวจอง กรุณาถามเบอร์โทรลูกค้าครับ"
    try:
        res = _http_get("/api/internal/tables/by-phone", {"phone": cphone, "activeOnly": "true"})
    except Exception as e:
        return [], f"ไม่สามารถดึงคิวจองได้ชั่วคราว ({type(e).__name__})"
    bks = res.get("bookings") or []
    if not bks:
        return [], "ไม่พบรายการจองโต๊ะที่ยังเปิดอยู่สำหรับเบอร์โทรนี้ครับ"
    lines = []
    for b in bks[:5]:
        st = b.get("startTime", "")
        et = b.get("endTime", "")
        st_h = _thai_clock_hint(st)
        et_h = _thai_clock_hint(et)
        t_txt = f"{st} ({st_h}) - {et} ({et_h}) น." if st_h and et_h else f"{st}-{et} น."
        lines.append(
            f"- โต๊ะ {b.get('tableId')} ({b.get('zoneLabel', '')}) วันที่ {b.get('date')} เวลา {t_txt} ({b.get('partySize')} ท่าน ชื่อผู้จอง {b.get('customerName', '')})"
        )
    txt = "รายการจองโต๊ะของเบอร์นี้:\n" + "\n".join(lines)
    return [{"source": "table_booking", "title": "รายการจองโต๊ะของลูกค้า", "snippet": txt, "url": None}], txt


def cancel_table_booking(booking_id="", phone="", date="", table_id="", caller_phone=""):
    """Cancel an active restaurant booking by phone/table/date without asking caller for long IDs."""
    cphone = re.sub(r"[^\d+]", "", str(phone or caller_phone or "").strip())
    bid = str(booking_id or "").strip().upper()
    tid = _normalize_table_id(table_id)
    d_str = parse_thai_date(date) if str(date or "").strip() else ""
    if not bid and len(cphone) < 9:
        return [], "กรุณายืนยันเบอร์โทรศัพท์หรือชื่อและโต๊ะที่จองไว้ก่อนยกเลิกการจองโต๊ะครับ"
    try:
        res = _http_post(
            "/api/internal/tables/cancel",
            {"booking_id": bid, "phone": cphone, "date": d_str, "table_id": tid},
        )
    except Exception as e:
        return [], f"ไม่สามารถยกเลิกการจองโต๊ะได้ชั่วคราว ({type(e).__name__})"
    if not res.get("ok"):
        return [], res.get("error") or "ไม่พบรายการจองที่ต้องการยกเลิกครับ"
    bk = res.get("booking") or {}
    st = bk.get("startTime", "")
    st_h = _thai_clock_hint(st)
    st_disp = f"{st} น. ({st_h})" if st_h else f"{st} น."
    txt = f"ยกเลิกการจองโต๊ะ {bk.get('tableId', '')} วันที่ {bk.get('date', '')} เวลา {st_disp} เรียบร้อยแล้ว โต๊ะกลับมาว่างแล้วครับ"
    return [{"source": "table_booking", "title": f"ยกเลิกจองโต๊ะ {bk.get('tableId', '')} แล้ว", "snippet": txt, "url": None}], txt


def build_table_tool_specs(tool_spec_fn):
    return [
        tool_spec_fn(
            "check_table_availability",
            "ตรวจสอบโต๊ะอาหารว่างและโต๊ะที่ไม่ว่าง(จองแล้ว) ตามวันที่ เวลา จำนวนคน โซน หรือรหัสโต๊ะ ใช้ทุกครั้งเมื่อลูกค้าถามว่ามีโต๊ะว่างไหมหรือโต๊ะไหนว่าง",
            {
                "type": "object",
                "properties": {
                    "date": {"type": "string", "description": "วันที่ เช่น วันนี้, พรุ่งนี้, หรือ YYYY-MM-DD"},
                    "time": {"type": "string", "description": "เวลา เช่น 18:00, หกโมงเย็น, ทุ่มครึ่ง"},
                    "party_size": {"type": "integer", "description": "จำนวนลูกค้า (คน)"},
                    "table_id": {"type": "string", "description": "รหัสโต๊ะถ้าระบุ เช่น T01, T03, V01"},
                    "zone": {"type": "string", "description": "โซนที่ต้องการ เช่น indoor (ในร้าน), outdoor (สวน), vip"},
                    "preference": {"type": "string", "description": "ความต้องการพิเศษ เช่น ติดหน้าต่าง, โซฟา, วิวสวน, ห้องส่วนตัว, คาราโอเกะ"},
                },
                "required": [],
            },
        ),
        tool_spec_fn(
            "book_table",
            "จองโต๊ะอาหารให้ลูกค้าและตรวจชนคิวอัตโนมัติ (ถ้าโต๊ะถูกจองแล้วระบบจะปฏิเสธและบอกโต๊ะว่างอื่น) ต้องถามชื่อจริงของผู้จอง เบอร์โทร และเวลาก่อนเรียกเสมอ และห้ามบอกรหัสจองให้ลูกค้าฟัง",
            {
                "type": "object",
                "properties": {
                    "customer_name": {"type": "string", "description": "ชื่อจริงหรือชื่อเล่นผู้จอง (ถ้ายังไม่รู้ให้ถามลูกค้าก่อน ห้ามใส่คำว่าลูกค้า)"},
                    "phone": {"type": "string", "description": "เบอร์โทรติดต่อกลับ (ถ้าไม่ระบุจะใช้เบอร์สายเข้า)"},
                    "date": {"type": "string", "description": "วันที่จอง เช่น วันนี้, พรุ่งนี้, YYYY-MM-DD"},
                    "time": {"type": "string", "description": "เวลาจอง เช่น 18:00, สองทุ่ม"},
                    "party_size": {"type": "integer", "description": "จำนวนลูกค้า (คน)"},
                    "table_id": {"type": "string", "description": "รหัสโต๊ะที่ลูกค้าเลือก เช่น T03, V01 (เว้นว่างให้ระบบเลือกโต๊ะว่างที่เหมาะสมอัตโนมัติ)"},
                    "zone": {"type": "string", "description": "โซนที่ต้องการ เช่น indoor, outdoor, vip"},
                    "preference": {"type": "string", "description": "จุดเด่นที่ลูกค้าต้องการ เช่น ติดหน้าต่าง, โซฟา, วิวสวน, ห้องส่วนตัว, คาราโอเกะ"},
                    "note": {"type": "string", "description": "หมายเหตุเพิ่มเติม เช่น ขอโต๊ะริมหน้าต่าง, ฉลองวันเกิด"},
                },
                "required": ["time"],
            },
        ),
        tool_spec_fn(
            "list_table_bookings",
            "ดูรายการจองโต๊ะอาหารที่ยังเปิดอยู่ของลูกค้าจากเบอร์โทร",
            {
                "type": "object",
                "properties": {
                    "phone": {"type": "string", "description": "เบอร์โทรลูกค้า (เว้นว่างเพื่อใช้เบอร์สายเข้า)"},
                },
                "required": [],
            },
        ),
        tool_spec_fn(
            "cancel_table_booking",
            "ยกเลิกการจองโต๊ะอาหารของลูกค้าตามเบอร์โทร โต๊ะ หรือวันที่ เพื่อให้โต๊ะกลับมาว่าง (ไม่ต้องถามรหัสจองจากลูกค้า)",
            {
                "type": "object",
                "properties": {
                    "phone": {"type": "string", "description": "เบอร์โทรผู้จอง"},
                    "date": {"type": "string", "description": "วันที่จอง"},
                    "table_id": {"type": "string", "description": "รหัสโต๊ะ เช่น T03"},
                },
                "required": [],
            },
        ),
    ]
