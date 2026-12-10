"""Unit tests for J.A.R.V.I.S Restaurant Table Booking helpers (Thai date/time parsing & tool specs)."""
from __future__ import annotations

import datetime
import os
import sys
import unittest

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


if __name__ == "__main__":
    unittest.main(verbosity=2)
