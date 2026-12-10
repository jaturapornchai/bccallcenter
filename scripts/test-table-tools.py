"""Unit tests for J.A.R.V.I.S Restaurant Table Booking helpers (Thai date/time parsing & tool specs)."""
from __future__ import annotations

import datetime
import os
import sys
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JARVIS_DIR = os.path.join(ROOT, "jarvis")
if JARVIS_DIR not in sys.path:
    sys.path.insert(0, JARVIS_DIR)

import table_tools  # noqa: E402


class TestTableTools(unittest.TestCase):
    def setUp(self) -> None:
        self.base = datetime.datetime(2026, 12, 10, 14, 15, tzinfo=table_tools._BKK_TZ)

    def test_parse_thai_date(self) -> None:
        self.assertEqual(table_tools.parse_thai_date("", self.base), "2026-12-10")
        self.assertEqual(table_tools.parse_thai_date("วันนี้", self.base), "2026-12-10")
        self.assertEqual(table_tools.parse_thai_date("พรุ่งนี้", self.base), "2026-12-11")
        self.assertEqual(table_tools.parse_thai_date("มะรืน", self.base), "2026-12-12")
        self.assertEqual(table_tools.parse_thai_date("15/12/2569", self.base), "2026-12-15")

    def test_parse_thai_time(self) -> None:
        self.assertEqual(table_tools.parse_thai_time("18:30", self.base), "18:30")
        self.assertEqual(table_tools.parse_thai_time("หกโมงเย็น", self.base), "18:00")
        self.assertEqual(table_tools.parse_thai_time("1 ทุ่มครึ่ง", self.base), "19:30")
        self.assertEqual(table_tools.parse_thai_time("สองทุ่ม", self.base), "20:00")
        self.assertEqual(table_tools.parse_thai_time("บ่ายสอง", self.base), "14:00")
        self.assertEqual(table_tools.parse_thai_time("เที่ยงครึ่ง", self.base), "12:30")

    def test_table_id_and_specs(self) -> None:
        self.assertEqual(table_tools._normalize_table_id("โต๊ะ T3"), "T03")
        self.assertEqual(table_tools._normalize_table_id("v1"), "V01")
        specs = table_tools.build_table_tool_specs(lambda n, d, p: {"type": "function", "function": {"name": n}})
        names = [s["function"]["name"] for s in specs]
        self.assertEqual(names, ["check_table_availability", "book_table", "list_table_bookings", "cancel_table_booking"])
        self.assertTrue(table_tools.TABLE_BOOKING_ASK.search("อยากจองโต๊ะ 4 คนเย็นนี้ค่ะ"))
        self.assertTrue(table_tools.TABLE_BOOKING_ASK.search("มีโต๊ะติดหน้าต่างสำหรับ 4 คนไหม"))
        self.assertTrue(table_tools.TABLE_BOOKING_ASK.search("ที่จะออกโต๊ะเมื่อกี้ขอยกเลิกก่อน"))
        self.assertTrue(table_tools.TABLE_CANCEL_ASK.search("ยกเลิกเลย"))
        self.assertEqual(table_tools._thai_clock_hint("19:00"), "หนึ่งทุ่ม")
        self.assertEqual(table_tools._thai_clock_hint("18:30"), "หกโมงเย็นครึ่ง")
        self.assertTrue(table_tools.TABLE_BOOKING_ASK.search("วันนี้โต๊ะไหนว่างบ้าง"))
        self.assertTrue(table_tools.TABLE_BOOKING_ASK.search("ຂໍຈອງໂຕະ 4 ຄົນ"))
        self.assertFalse(table_tools.TABLE_BOOKING_ASK.search("วิธีคิดต้นทุนสินค้า FIFO"))

    def test_format_table_choice_includes_highlight_and_capacity(self) -> None:
        formatted = table_tools._format_table_choice({
            "id": "T03",
            "zoneLabel": "ในร้าน (แอร์)",
            "capacity": 4,
            "highlight": "ติดหน้าต่างบานใหญ่ โต๊ะยอดนิยม",
        })
        self.assertIn("T03", formatted)
        self.assertIn("4 ที่นั่ง", formatted)
        self.assertIn("ติดหน้าต่าง", formatted)

    def test_requires_real_name_and_never_exposes_booking_code(self) -> None:
        self.assertTrue(table_tools._is_missing_or_generic_name(""))
        self.assertTrue(table_tools._is_missing_or_generic_name("ลูกค้า"))
        self.assertTrue(table_tools._is_missing_or_generic_name("คุณลูกค้า"))
        self.assertTrue(table_tools._is_missing_or_generic_name("0812345678"))
        self.assertFalse(table_tools._is_missing_or_generic_name("คุณสมชาย"))
        self.assertFalse(table_tools._is_missing_or_generic_name("จืด"))

        _, msg_empty = table_tools.book_table(customer_name="", time="18:00", caller_phone="0812345678")
        self.assertIn("ถามชื่อผู้จอง", msg_empty)
        _, msg_generic = table_tools.book_table(customer_name="ลูกค้า", time="18:00", caller_phone="0812345678")
        self.assertIn("ถามชื่อผู้จอง", msg_generic)

        fake_bk = {
            "ok": True,
            "booking": {
                "id": "BK-20261210-ABCD",
                "tableId": "T03",
                "zoneLabel": "ในร้าน (แอร์)",
                "date": "2026-12-10",
                "startTime": "18:00",
                "endTime": "20:00",
                "partySize": 4,
                "customerName": "คุณสมชาย",
            },
            "table": {"capacity": 4, "highlight": "ติดหน้าต่างบานใหญ่"},
        }
        with patch.object(table_tools, "_http_post", return_value=fake_bk):
            cards, txt = table_tools.book_table(customer_name="คุณสมชาย", time="18:00", caller_phone="0812345678")
        self.assertNotIn("BK-", txt)
        self.assertNotIn("รหัสจอง", txt)
        self.assertIn("คุณสมชาย", txt)
        self.assertNotIn("BK-", cards[0]["title"])

        fake_list = {"ok": True, "bookings": [fake_bk["booking"]]}
        with patch.object(table_tools, "_http_get", return_value=fake_list):
            _, list_txt = table_tools.list_table_bookings(caller_phone="0812345678")
        self.assertNotIn("BK-", list_txt)
        self.assertNotIn("รหัส", list_txt)
        self.assertIn("คุณสมชาย", list_txt)

        with patch.object(table_tools, "_http_post", return_value=fake_bk):
            _, cancel_txt = table_tools.cancel_table_booking(caller_phone="0812345678", table_id="T03")
        self.assertNotIn("BK-", cancel_txt)
        self.assertNotIn("รหัส", cancel_txt)

    def test_extract_quick_table_query(self) -> None:
        q1 = table_tools.extract_quick_table_query("มีโต๊ะติดหน้าต่างสำหรับ 4 คนเย็นนี้ไหม")
        self.assertEqual(q1["party_size"], 4)
        self.assertEqual(q1["time"], "18:00")
        self.assertEqual(q1["preference"], "ติดหน้าต่าง")

        q2 = table_tools.extract_quick_table_query("จองห้อง VIP พรุ่งนี้ 1 ทุ่ม 8 ท่าน")
        self.assertEqual(q2["date"], "พรุ่งนี้")
        self.assertEqual(q2["time"], "19:00")
        self.assertEqual(q2["party_size"], 8)
        self.assertEqual(q2["zone"], "vip")

        q3 = table_tools.extract_quick_table_query("เช็กโต๊ะ T03 เที่ยงครึ่ง 4 คน")
        self.assertEqual(q3["table_id"], "T03")
        self.assertEqual(q3["time"], "12:30")
        self.assertEqual(q3["party_size"], 4)


if __name__ == "__main__":
    unittest.main(verbosity=2)
