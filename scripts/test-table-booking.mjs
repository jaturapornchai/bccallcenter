import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TableBookingStore } from "../lib/table-booking-store.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-table-test-"));
const storePath = path.join(tmpDir, "table-bookings.json");

try {
  const store = new TableBookingStore(storePath);
  const ov0 = store.getOverview({ date: "2026-12-10", time: "18:00" });
  assert.equal(ov0.tables.length, 12, "must seed 12 default tables");
  assert.equal(ov0.stats.availableCount, 12);
  assert.ok(ov0.tables.every((t) => typeof t.highlight === "string" && t.highlight.length > 0 && Array.isArray(t.features) && t.features.length > 0), "all tables must expose highlight and features");

  // 0b. Preference ranking prioritizes window tables when asking for ติดหน้าต่าง
  const winAvail = store.checkAvailability({ date: "2026-12-10", time: "18:00", partySize: 4, preference: "ติดหน้าต่าง" });
  assert.equal(winAvail.availableTables[0].id, "T03", "T03 (4-seat window table) should rank first for window preference");

  // 1. Check availability for 4 guests on T03 at 18:00
  const av1 = store.checkAvailability({ date: "2026-12-10", time: "18:00", partySize: 4, tableId: "T03" });
  assert.equal(av1.ok, true);
  assert.equal(av1.requestedTableAvailable, true);

  // 2. Book T03 at 18:00 (18:00-20:00)
  const bk1 = store.createBooking({
    tableId: "T03",
    customerName: "คุณสมชาย",
    phone: "081-234-5678",
    date: "2026-12-10",
    time: "18:00",
    partySize: 4,
    source: "ai_phone",
  });
  assert.equal(bk1.ok, true);
  assert.equal(bk1.booking.tableId, "T03");
  assert.equal(bk1.booking.endTime, "20:00");

  // 3. Check availability on T03 at 19:00 (overlaps 18:00-20:00) -> MUST be unavailable!
  const av2 = store.checkAvailability({ date: "2026-12-10", time: "19:00", partySize: 4, tableId: "T03" });
  assert.equal(av2.requestedTableAvailable, false, "T03 must report unavailable on overlapping slot");
  assert.ok(av2.conflict && av2.conflict.startTime === "18:00");
  assert.ok(av2.suggestedTables.length > 0 && !av2.suggestedTables.some((t) => t.id === "T03"));

  // 4. Attempting to double-book T03 at 19:00 -> MUST fail with 409 TABLE_UNAVAILABLE + suggestions
  const dup = store.createBooking({
    tableId: "T03",
    customerName: "คุณสมหญิง",
    phone: "089-999-8888",
    date: "2026-12-10",
    time: "19:00",
    partySize: 4,
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.status, 409);
  assert.equal(dup.code, "TABLE_UNAVAILABLE");
  assert.ok(Array.isArray(dup.suggestedTables) && dup.suggestedTables.length > 0);

  // 5. Capacity guard: booking T01 (2 seats) for 6 guests must be rejected
  const capFail = store.createBooking({
    tableId: "T01",
    customerName: "คุณวิชัย",
    phone: "081-111-2222",
    date: "2026-12-10",
    time: "18:00",
    partySize: 6,
  });
  assert.equal(capFail.ok, false);
  assert.equal(capFail.code, "CAPACITY_EXCEEDED");

  // 6. Auto-assign smallest fitting VIP/large table for 8 guests
  const vip = store.createBooking({
    customerName: "คุณนภา",
    phone: "082-333-4444",
    date: "2026-12-10",
    time: "19:00",
    partySize: 8,
  });
  assert.equal(vip.ok, true);
  assert.equal(vip.booking.tableId, "V01");

  // 7. Phone lookup & Viewer sanitization
  const byPhone = store.listBookingsByPhone("081-234-5678");
  assert.equal(byPhone.length, 1);
  assert.equal(byPhone[0].id, bk1.booking.id);

  const ov1 = store.getOverview({ date: "2026-12-10", time: "19:00" });
  assert.equal(ov1.stats.bookedCount, 2);
  assert.equal(ov1.stats.availableCount, 10);

  const viewer = store.sanitizeOverviewForViewer(ov1);
  const vBk = viewer.bookings.find((b) => b.id === bk1.booking.id);
  assert.equal(vBk.phone, "•••-•••-••••");
  assert.equal(vBk.customerName, "ลูกค้า (ปกปิด)");

  // 8. Check-in -> seated -> completed releases table T03
  const seated = store.updateBooking(bk1.booking.id, { status: "seated" });
  assert.equal(seated.ok, true);
  assert.equal(store.getOverview({ date: "2026-12-10", time: "19:00" }).stats.seatedCount, 1);

  const done = store.updateBooking(bk1.booking.id, { status: "completed" });
  assert.equal(done.ok, true);
  const av3 = store.checkAvailability({ date: "2026-12-10", time: "19:00", partySize: 4, tableId: "T03" });
  assert.equal(av3.requestedTableAvailable, true, "completed booking must release table");

  // 9. Cancel VIP booking releases V01
  const cancelled = store.cancelBooking({ bookingId: vip.booking.id });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.booking.status, "cancelled");
  assert.equal(store.checkAvailability({ date: "2026-12-10", time: "19:00", partySize: 8, tableId: "V01" }).requestedTableAvailable, true);

  // 10. 5-state live status + arrivalHint + countdowns + persistent alerts & staff acknowledge
  store.seedDemoBookings("");
  const todayOv = store.getOverview({});
  assert.ok(todayOv.serverTime, "overview must include serverTime");
  const statesSeen = new Set(todayOv.tables.map((t) => t.liveState));
  assert.ok(statesSeen.has("available"), "must have available state");
  assert.ok(statesSeen.has("seated"), "must have seated state");
  assert.ok(todayOv.tables.every((t) => typeof t.arrivalHint === "string" && t.arrivalHint.length > 0), "all tables must include arrivalHint");
  const seatedTbl = todayOv.tables.find((t) => t.liveState === "seated");
  assert.ok(seatedTbl && seatedTbl.minutesUntil === 0);

  // Alert creation + viewer sanitization + acknowledge lifecycle
  assert.ok(Array.isArray(todayOv.alerts) && todayOv.alerts.length > 0, "overview must include alerts");
  assert.ok(todayOv.stats.unacknowledgedAlerts > 0, "must track unacknowledgedAlerts count");
  const viewerToday = store.sanitizeOverviewForViewer(todayOv);
  assert.equal(viewerToday.alerts[0].customerName, "ลูกค้า (ปกปิด)");
  const ackOne = store.acknowledgeAlert(todayOv.alerts[0].id, "แอดมินทดสอบ");
  assert.equal(ackOne.ok, true);
  assert.ok(ackOne.alert.acknowledgedAt);
  const ackAll = store.acknowledgeAllAlerts("แอดมินทดสอบ");
  assert.equal(ackAll.ok, true);
  assert.equal(store.getOverview({}).stats.unacknowledgedAlerts, 0, "all alerts should now be acknowledged");

  console.log("ALL_TABLE_BOOKING_TESTS_PASSED");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
