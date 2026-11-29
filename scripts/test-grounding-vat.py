"""VAT figures worked out from a sourced price pass the number guard only when the 7% rate is sourced."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "jarvis"))
from grounding import numbers, unsourced

src = numbers("รุ่น Standard 25,000 บาท ยังไม่รวมภาษีมูลค่าเพิ่ม 7%")
cases = [
    ("พอรวมภาษีก็ประมาณสองหมื่นหกพันเจ็ดร้อยห้าสิบบาทครับ", src, set()),  # call 1795952133879 18:36:11
    ("ภาษีก็ประมาณหนึ่งพันเจ็ดร้อยห้าสิบบาท", src, set()),  # 18:36:34
    ("ภาษีก็ประมาณหนึ่งพันเจ็ดร้อยห้าสิบบาท", numbers("รุ่น Standard 25,000 บาท"), {"1750"}),  # no 7% source
    ("ราคาสามหมื่นบาท", src, {"30000"}),  # an invented price is still cut
]
fail = 0
for text, known, want in cases:
    got = unsourced(text, known)
    ok = got == want
    fail += not ok
    print("PASS" if ok else "FAIL", text, got)
sys.exit(fail)
