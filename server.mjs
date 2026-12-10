import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import next from "next";
import { WebSocketServer } from "ws";
import {
  buildClearSessionCookie,
  buildSessionSetCookie,
  collectSecretTerms,
  createSessionToken,
  sanitizeFreeTextForViewer,
  sanitizeStateForViewer,
  sanitizeTicketForViewer,
  verifyGoogleIdToken,
  verifySessionFromCookieHeader,
} from "./lib/auth.mjs";
import { LocalBrainStore } from "./lib/brain-store.mjs";
import { getRecordingPath } from "./lib/call-recorder.mjs";
import { QualityReviewStore } from "./lib/quality-review-store.mjs";
import { runQualityReviewCycle } from "./lib/quality-reviewer.mjs";
import { SipEngine } from "./lib/sip-engine.mjs";
import { TableBookingStore } from "./lib/table-booking-store.mjs";

const envPath = path.resolve(process.cwd(), ".env.local");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envPath);
}

const dev = process.env.NODE_ENV !== "production";
const hostname = "0.0.0.0";
const port = Number(process.env.PORT || 3000);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

const brainStore = new LocalBrainStore();
const tableStore = new TableBookingStore();
const qualityStore = new QualityReviewStore();
const QUALITY_REVIEW_INTERVAL_MS = Math.max(60_000, Number(process.env.QUALITY_REVIEW_INTERVAL_MS || 5 * 60_000));

const sip = new SipEngine({
  host: process.env.SIP_HOST || "",
  failoverHost: process.env.SIP_FAILOVER_HOST || "",
  port: Number(process.env.SIP_PORT || 5060),
  user: process.env.SIP_USER || "",
  password: process.env.SIP_PASSWORD || "",
  maxLines: Number(process.env.SIP_MAX_LINES || 5),
  jarvisUrl: process.env.JARVIS_URL || "http://127.0.0.1:7861",
  autoAnswerAi: process.env.AUTO_ANSWER_AI !== "false",
  ollamaBaseUrl: process.env.OLLAMA_BASE_URL || "https://ollama.com",
  ollamaModel: process.env.OLLAMA_MODEL || "deepseek-v4.1-flash",
  ollamaApiKey: process.env.OLLAMA_API_KEY || "",
});

function readJsonBody(req, maxBytes = 32768) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function isRequestHttps(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return proto === "https" || Boolean(req.socket?.encrypted);
}

function isDirectLoopback(req) {
  const addr = String(req.socket?.remoteAddress || "");
  const isLoop = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  const host = String(req.headers.host || "").toLowerCase();
  const localHost =
    host.startsWith("127.0.0.1:") ||
    host.startsWith("localhost:") ||
    host === "127.0.0.1" ||
    host === "localhost";
  const hasProxy = Boolean(
    req.headers["x-forwarded-for"] ||
    req.headers["x-forwarded-proto"] ||
    req.headers["x-forwarded-host"] ||
    req.headers["x-real-ip"]
  );
  return isLoop && localHost && !hasProxy;
}

app.prepare().then(async () => {
  await sip.start();

  const wss = new WebSocketServer({ noServer: true });

  function getActorLabel(nameOrEmail) {
    const raw = String(nameOrEmail || "").trim();
    return raw && !raw.includes("@") ? raw : "ผู้ดูแลท่านอื่น";
  }

  function broadcastToOtherAdmins(senderWs, message, senderEmail = null) {
    if (!message) return;
    const payload = JSON.stringify({ type: "admin_action", message });
    for (const client of wss.clients) {
      if (client === senderWs) continue;
      if (senderEmail && client.userEmail === senderEmail) continue;
      if (client.readyState === 1 && client.isAdmin) {
        client.send(payload);
      }
    }
  }

  function broadcastDataSync(scope, adminMessage = null, senderWs = null, senderEmail = null) {
    const syncPayload = JSON.stringify({ type: "data_sync", scope, ts: Date.now() });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(syncPayload);
      }
    }
    if (adminMessage) {
      broadcastToOtherAdmins(senderWs, adminMessage, senderEmail);
    }
  }

  async function executeQualityReview(reason = "scheduled") {
    const res = await runQualityReviewCycle({
      callMemory: sip.memory,
      brainStore,
      qualityStore,
      ollamaBaseUrl: process.env.OLLAMA_BASE_URL || "https://ollama.com",
      ollamaModel: process.env.OLLAMA_MODEL || "deepseek-v4.1-flash",
      ollamaApiKey: process.env.OLLAMA_API_KEY || "",
      intervalMs: QUALITY_REVIEW_INTERVAL_MS,
    });
    if (!res?.skipped) {
      if (res.analyzedCalls > 0 || res.newRequests > 0 || reason === "manual") {
        broadcastDataSync(
          "quality",
          res.newRequests > 0
            ? `ระบบตรวจสายทุก 5 นาที: พบ ${res.newRequests} เรื่องที่ต้องการข้อมูลจากลุงจืด`
            : null
        );
      }
    }
    return res;
  }

  function broadcastTableEvent(alert) {
    if (!alert) return;
    const adminPayload = JSON.stringify({ type: "table_event", alert, ts: Date.now() });
    const viewerPayload = JSON.stringify({
      type: "table_event",
      alert: tableStore.sanitizeAlertForViewer(alert),
      ts: Date.now(),
    });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(client.isAdmin ? adminPayload : viewerPayload);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    if (req.headers["next-action"]) {
      return sendJson(res, 404, { ok: false, error: "Not Found" });
    }
    const urlPath = (req.url || "").split("?")[0];

    // --- Internal Loopback-Only Idle & SIP Health Checks (no PII, blocked from public/proxy requests) ---
    if (urlPath === "/api/internal/idle" && req.method === "GET") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      const activeCalls = sip.lines.filter((l) => l.state !== "idle").length;
      const lastRegAt = sip.trunk?.lastRegisterAt || null;
      const lastRegMs = lastRegAt ? Date.parse(lastRegAt) : NaN;
      const registerAgeSec = Number.isFinite(lastRegMs) ? Math.max(0, Math.floor((Date.now() - lastRegMs) / 1000)) : null;
      return sendJson(res, 200, {
        idle: activeCalls === 0,
        activeCalls,
        trunkStatus: sip.trunk?.status || "unknown",
        lastRegisterAt: lastRegAt,
        registerAgeSec,
        uptimeSec: Math.floor(process.uptime()),
      });
    }

    if (urlPath === "/api/internal/sip-reregister" && req.method === "POST") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      try {
        await sip.reregister();
        return sendJson(res, 200, {
          ok: true,
          trunkStatus: sip.trunk?.status || "unknown",
        });
      } catch (err) {
        return sendJson(res, 500, {
          ok: false,
          error: err?.message || "reregister failed",
        });
      }
    }

    // --- Internal Loopback-Only Restaurant Table Booking API (called by J.A.R.V.I.S) ---
    if (urlPath === "/api/internal/tables/availability" && req.method === "GET") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const result = tableStore.checkAvailability({
        date: reqUrl.searchParams.get("date") || "",
        time: reqUrl.searchParams.get("time") || "",
        durationMin: Number(reqUrl.searchParams.get("durationMin") || 120),
        partySize: Number(reqUrl.searchParams.get("party_size") || reqUrl.searchParams.get("partySize") || 2),
        tableId: reqUrl.searchParams.get("table_id") || reqUrl.searchParams.get("tableId") || "",
        zone: reqUrl.searchParams.get("zone") || "",
        preference: reqUrl.searchParams.get("preference") || "",
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (urlPath === "/api/internal/tables/by-phone" && req.method === "GET") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const phone = reqUrl.searchParams.get("phone") || "";
      const activeOnly = reqUrl.searchParams.get("activeOnly") !== "false";
      const bookings = tableStore.listBookingsByPhone(phone, { activeOnly });
      return sendJson(res, 200, { ok: true, bookings });
    }

    if (urlPath === "/api/internal/tables/book" && req.method === "POST") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      try {
        const body = await readJsonBody(req);
        const result = tableStore.createBooking({
          tableId: body.table_id || body.tableId || "",
          customerName: body.customer_name || body.customerName || "",
          phone: body.phone || "",
          date: body.date || "",
          time: body.time || "",
          durationMin: Number(body.durationMin || 120),
          partySize: Number(body.party_size || body.partySize || 2),
          zone: body.zone || "",
          preference: body.preference || "",
          note: body.note || "",
          source: "ai_phone",
        });
        if (result.ok) {
          broadcastTableEvent(result.alert);
          broadcastDataSync(
            "tables",
            `J.A.R.V.I.S รับสายจองโต๊ะ ${result.booking.tableId} (${result.booking.startTime})`
          );
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/internal/tables/cancel" && req.method === "POST") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      try {
        const body = await readJsonBody(req);
        const result = tableStore.cancelBooking({
          bookingId: body.booking_id || body.bookingId || "",
          phone: body.phone || "",
          date: body.date || "",
          tableId: body.table_id || body.tableId || "",
        });
        if (result.ok) {
          broadcastTableEvent(result.alert);
          broadcastDataSync("tables", `J.A.R.V.I.S ยกเลิกจองโต๊ะ ${result.booking.tableId}`);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    // --- Auth Endpoints (Google Sign-In + HttpOnly Session Cookie) ---
    if (urlPath === "/api/auth/me" && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie);
      return sendJson(res, 200, {
        authenticated: Boolean(session),
        isAdmin: Boolean(session?.isAdmin),
        email: session?.email || null,
        name: session?.name || null,
        picture: session?.picture || null,
        googleClientId: process.env.GOOGLE_CLIENT_ID || "",
      });
    }

    if (urlPath === "/api/auth/google" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const user = await verifyGoogleIdToken(body.credential);
        const token = createSessionToken(user);
        const cookie = buildSessionSetCookie(token, isRequestHttps(req));
        return sendJson(
          res,
          200,
          {
            ok: true,
            authenticated: true,
            isAdmin: user.isAdmin,
            email: user.email,
            name: user.name,
            picture: user.picture,
            message: user.isAdmin
              ? "เข้าสู่ระบบผู้ดูแลสำเร็จ"
              : "เข้าสู่ระบบแล้ว (โหมดผู้ชมดูได้ทุกฟีเจอร์ — ข้อมูลที่เป็นความลับถูกปกปิดไว้ สงวนสิทธิ์เฉพาะผู้ดูแลระบบ)",
          },
          { "Set-Cookie": cookie }
        );
      } catch (err) {
        return sendJson(res, 401, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/auth/logout" && req.method === "POST") {
      const cookie = buildClearSessionCookie(isRequestHttps(req));
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
    }

    // --- Admin-Only Call Recording Playback (with HTTP Range for Transcript Sync Seek) ---
    if (urlPath.startsWith("/api/recordings/") && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie);
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์ไฟล์บันทึกเสียงเฉพาะผู้ดูแลระบบ" });
      }
      const sessionId = decodeURIComponent(urlPath.slice("/api/recordings/".length));
      const filePath = getRecordingPath(sessionId);
      if (!filePath || !fs.existsSync(filePath)) {
        return sendJson(res, 404, { ok: false, error: "ไม่พบไฟล์บันทึกเสียงของสายนี้" });
      }
      const stat = fs.statSync(filePath);
      const total = stat.size;
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(range));
        const start = m ? Math.min(Number(m[1]), total - 1) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": "audio/wav",
          "Cache-Control": "private, max-age=300",
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        "Content-Length": total,
        "Accept-Ranges": "bytes",
        "Content-Type": "audio/wav",
        "Cache-Control": "private, max-age=300",
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // --- 1-Click Teach AI (Viewer Redacted Read; Admin Write -> J.A.R.V.I.S QA Cache) ---
    if (urlPath === "/api/teach") {
      const session = verifySessionFromCookieHeader(req.headers.cookie);
      if (req.method === "GET") {
        try {
          const r = await fetch(`${sip.jarvisUrl}/teach`, { signal: AbortSignal.timeout(4000) });
          const data = await r.json();
          if (!session?.isAdmin && Array.isArray(data?.entries)) {
            const curState = sip.publicState();
            const ctx = { publicTrunkNumber: curState.trunk?.user || "", ...collectSecretTerms(curState) };
            data.entries = data.entries.map((entry) => ({
              ...entry,
              question: sanitizeFreeTextForViewer(entry.question, ctx),
              answer: sanitizeFreeTextForViewer(entry.answer, ctx),
            }));
          }
          return sendJson(res, r.status, data);
        } catch {
          return sendJson(res, 200, { ok: false, entries: [] });
        }
      }
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "ต้องเข้าสู่ระบบผู้ดูแลก่อนสอนหรือลบคำตอบ AI" });
      }
      if (req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const qStr = String(body.question || "").trim();
          const aStr = String(body.answer || "").trim();
          const promoteToBrain = Boolean(body.promoteToBrain);
          const r = await fetch(`${sip.jarvisUrl}/teach`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              question: qStr,
              answer: aStr,
              lang: String(body.lang || "th").trim() || "th",
            }),
            signal: AbortSignal.timeout(5000),
          });
          const data = await r.json();
          let promoted = null;
          if (r.ok && data?.ok !== false && promoteToBrain) {
            promoted = brainStore.promoteTaughtEntry({ question: qStr, answer: aStr });
          }
          if (r.ok && data?.ok !== false) {
            broadcastDataSync(
              "analytics",
              `${getActorLabel(session.name)}${promoted?.ok ? "สอนและบันทึกเข้าสมอง BC ถาวรแล้ว" : "สอนคำตอบ AI เพิ่มในคลัง"}`,
              null,
              session.email
            );
          }
          return sendJson(res, r.status, { ...data, promoted });
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err.message });
        }
      }
      if (req.method === "DELETE") {
        try {
          const body = await readJsonBody(req);
          const r = await fetch(`${sip.jarvisUrl}/teach`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key: String(body.key || "").trim() }),
            signal: AbortSignal.timeout(5000),
          });
          const data = await r.json();
          if (r.ok && data?.ok !== false) {
            broadcastDataSync("analytics", `${getActorLabel(session.name)}ลบคำตอบ AI ออกจากคลัง`, null, session.email);
          }
          return sendJson(res, r.status, data);
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err.message });
        }
      }
    }

    // --- Analytics & Cache ROI Endpoint (Safe Aggregate Data, PII Scrubbed for Viewers) ---
    if (urlPath === "/api/analytics" && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie);
      const isAdmin = Boolean(session?.isAdmin);
      const allLogs = sip.memory.listCallLogs(300);
      const crmState = sip.crm.publicState();
      const now = new Date();
      const todayKey = now.toISOString().slice(0, 10);

      // Build 7-day trend buckets
      const dailyMap = new Map();
      for (let i = 6; i >= 0; i--) {
        const d = new Date(now.getTime() - i * 86400_000);
        const key = d.toISOString().slice(0, 10);
        dailyMap.set(key, { date: key, calls: 0, answered: 0, highIntent: 0 });
      }

      let todayCalls = 0;
      let totalDurSec = 0;
      let durCount = 0;
      let csatSum = 0;
      let csatN = 0;
      let aiQSum = 0;
      let aiQN = 0;
      let resolvedCount = 0;
      let analyzedCount = 0;
      let highIntentCount = 0;
      let recordedCount = 0;
      const sentiments = { positive: 0, neutral: 0, negative: 0, urgent: 0 };
      const topicCounts = new Map();
      const moduleCounts = new Map();

      for (const log of allLogs) {
        const dayKey = String(log.startedAt || "").slice(0, 10);
        if (dayKey === todayKey) todayCalls++;
        if (log.hasRecording) recordedCount++;
        if (log.durationSec > 0) {
          totalDurSec += log.durationSec;
          durCount++;
        }
        const bucket = dailyMap.get(dayKey);
        if (bucket) {
          bucket.calls++;
          if (log.status === "answered" || log.durationSec > 0) bucket.answered++;
        }
        const a = log.analysis;
        if (a && !a.error) {
          analyzedCount++;
          if (typeof a.csatScore === "number") { csatSum += a.csatScore; csatN++; }
          if (typeof a.aiQualityScore === "number") { aiQSum += a.aiQualityScore; aiQN++; }
          if (a.resolved) resolvedCount++;
          if (a.buyingIntent === "high") {
            highIntentCount++;
            if (bucket) bucket.highIntent++;
          }
          if (a.sentiment && sentiments[a.sentiment] !== undefined) {
            sentiments[a.sentiment]++;
          }
          if (a.topic) {
            const t = String(a.topic).trim().slice(0, 48);
            if (t) topicCounts.set(t, (topicCounts.get(t) || 0) + 1);
          }
          if (Array.isArray(a.interestedModules)) {
            for (const mod of a.interestedModules) {
              const m = String(mod || "").trim().slice(0, 40);
              if (m) moduleCounts.set(m, (moduleCounts.get(m) || 0) + 1);
            }
          }
        }
      }

      let cacheStats = null;
      let taughtCount = 0;
      try {
        const cr = await fetch(`${sip.jarvisUrl}/cache/stats`, { signal: AbortSignal.timeout(3000) });
        if (cr.ok) {
          cacheStats = await cr.json();
          taughtCount = Number(cacheStats?.qa?.taught_entries || 0);
        }
      } catch {}

      const curState = isAdmin ? null : sip.publicState();
      const sanitizeCtx = curState ? { publicTrunkNumber: curState.trunk?.user || "", ...collectSecretTerms(curState) } : null;

      const topTopics = Array.from(topicCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([topic, count]) => ({
          topic: sanitizeCtx ? sanitizeFreeTextForViewer(topic, sanitizeCtx) : topic,
          count,
        }));

      const topModules = Array.from(moduleCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([name, count]) => ({
          name: sanitizeCtx ? sanitizeFreeTextForViewer(name, sanitizeCtx) : name,
          count,
        }));

      return sendJson(res, 200, {
        ok: true,
        generatedAt: now.toISOString(),
        summary: {
          totalCalls: allLogs.length,
          todayCalls,
          avgDurationSec: durCount ? Math.round(totalDurSec / durCount) : 0,
          recordedCalls: recordedCount,
          analyzedCalls: analyzedCount,
          avgCsat: csatN ? Math.round((csatSum / csatN) * 10) / 10 : null,
          avgAiQuality: aiQN ? Math.round((aiQSum / aiQN) * 10) / 10 : null,
          resolvedRatePct: analyzedCount ? Math.round((resolvedCount / analyzedCount) * 100) : null,
          highIntentLeads: highIntentCount,
          totalCustomers: crmState.stats.totalCustomers,
          openTickets: crmState.stats.openTickets,
          taughtFaqs: taughtCount,
        },
        dailyTrend: Array.from(dailyMap.values()),
        sentiments,
        topTopics,
        topModules,
        cache: cacheStats,
      });
    }

    // Embedded Local BC Brain Explorer APIs (reads bcbrain/vault in RAM with hot-reload; viewer restricted to user zone)
    if (urlPath === "/api/brain/overview" && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      const isAdmin = Boolean(session?.isAdmin);
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.searchParams.get("refresh") === "1") {
        brainStore.reload(true);
      }
      const audience = reqUrl.searchParams.get("audience") || "user";
      const folder = reqUrl.searchParams.get("folder") || "";
      const q = (reqUrl.searchParams.get("q") || "").slice(0, 160);
      const limit = Number(reqUrl.searchParams.get("limit") || 150);
      const overview = await brainStore.getOverviewHybrid({ isAdmin, audience, folder, q, limit });
      return sendJson(res, 200, overview);
    }

    if (urlPath === "/api/brain/menus" && req.method === "GET") {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.searchParams.get("refresh") === "1") {
        brainStore.reload(true);
      }
      const q = (reqUrl.searchParams.get("q") || "").slice(0, 120);
      const group = (reqUrl.searchParams.get("group") || "").slice(0, 4);
      const limit = Number(reqUrl.searchParams.get("limit") || 150);
      return sendJson(res, 200, brainStore.searchMenus({ q, group, limit }));
    }

    if (urlPath.startsWith("/api/brain/note/") && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      const isAdmin = Boolean(session?.isAdmin);
      let rawSlug = "";
      try {
        rawSlug = decodeURIComponent(urlPath.slice("/api/brain/note/".length));
      } catch {
        return sendJson(res, 400, { ok: false, error: "รหัสโน้ตไม่ถูกต้อง" });
      }
      const result = brainStore.getNote(rawSlug, { isAdmin });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    // Admin-Only Brain Editor: save/update user-zone .md note, resolve Wishlist, and trigger pgvector incremental sync
    if (urlPath === "/api/brain/notes" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การแก้ไขและเติมคลังสมองเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result = brainStore.saveUserNote({
          slug: body.slug,
          folder: body.folder || "faq",
          title: body.title,
          aliases: body.aliases,
          tags: body.tags,
          body: body.body,
          resolveWishlistSlug: body.resolveWishlistSlug || "",
          clearMissQuery: body.clearMissQuery || "",
        });
        if (result.ok) {
          broadcastDataSync("analytics", `${getActorLabel(session.name)}อัปเดตโน้ตสมอง BC (${result.slug})`, null, session.email);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/brain/promote-teach" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การโปรโมตคำสอนเข้าสมองเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result = brainStore.promoteTaughtEntry({
          question: body.question,
          answer: body.answer,
          slug: body.slug || "",
        });
        if (result.ok) {
          broadcastDataSync("analytics", `${getActorLabel(session.name)}ย้ายคำตอบที่สอนเข้าสมอง BC ถาวร (${result.slug})`, null, session.email);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/brain/misses/clear" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การล้างรายการเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result = brainStore.clearMissEntry(body.query);
        return sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    // --- Restaurant Table Booking & Live Monitor API ---
    if (urlPath === "/api/tables/overview" && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const overview = tableStore.getOverview({
        date: reqUrl.searchParams.get("date") || "",
        time: reqUrl.searchParams.get("time") || "",
        durationMin: Number(reqUrl.searchParams.get("durationMin") || 120),
        zone: reqUrl.searchParams.get("zone") || "",
        partySize: Number(reqUrl.searchParams.get("partySize") || 0),
      });
      if (session?.isAdmin) {
        return sendJson(res, 200, overview);
      }
      const curState = sip.publicState();
      const sanitizeCtx = { publicTrunkNumber: curState.trunk?.user || "", ...collectSecretTerms(curState) };
      return sendJson(res, 200, tableStore.sanitizeOverviewForViewer(overview, sanitizeCtx));
    }

    if (urlPath === "/api/tables/bookings" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การจองโต๊ะผ่านหน้าจอเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result = tableStore.createBooking({ ...body, source: "manual" });
        if (result.ok) {
          broadcastTableEvent(result.alert);
          broadcastDataSync(
            "tables",
            `${getActorLabel(session.name)}จองโต๊ะ ${result.booking.tableId} (${result.booking.startTime})`,
            null,
            session.email
          );
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath.startsWith("/api/tables/bookings/") && (req.method === "PATCH" || req.method === "DELETE")) {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การแก้ไขรายการจองเฉพาะผู้ดูแลระบบ" });
      }
      let bookingId = "";
      try {
        bookingId = decodeURIComponent(urlPath.slice("/api/tables/bookings/".length));
      } catch {
        return sendJson(res, 400, { ok: false, error: "รหัสการจองไม่ถูกต้อง" });
      }
      try {
        const result =
          req.method === "DELETE"
            ? tableStore.cancelBooking({ bookingId })
            : tableStore.updateBooking(bookingId, await readJsonBody(req));
        if (result.ok) {
          broadcastTableEvent(result.alert);
          broadcastDataSync(
            "tables",
            `${getActorLabel(session.name)}อัปเดตโต๊ะ ${result.booking.tableId} (${result.booking.status})`,
            null,
            session.email
          );
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/tables/demo" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การจัดการข้อมูล Demo เฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result =
          body.action === "clear"
            ? tableStore.clearBookings(body.date || "")
            : tableStore.seedDemoBookings(body.date || "");
        if (result.ok) {
          broadcastDataSync(
            "tables",
            `${getActorLabel(session.name)}${body.action === "clear" ? "ล้างคิวจองวันนี้" : "เพิ่มข้อมูล Demo จองโต๊ะแล้ว"}`,
            null,
            session.email
          );
        }
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/tables/alerts/ack" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การกดรับทราบเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const actor = session.name || session.email || "ผู้ดูแล";
        const result = body.all
          ? tableStore.acknowledgeAllAlerts(actor)
          : tableStore.acknowledgeAlert(body.id || "", actor);
        if (result.ok) {
          broadcastDataSync("tables", `${getActorLabel(session.name)}กดรับทราบแจ้งเตือนโต๊ะแล้ว`, null, session.email);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/quality/overview" && req.method === "GET") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      const overview = qualityStore.getOverview({
        intervalMin: Math.round(QUALITY_REVIEW_INTERVAL_MS / 60_000),
      });
      if (session?.isAdmin) {
        return sendJson(res, 200, overview);
      }
      const curState = sip.publicState();
      const sanitizeCtx = { publicTrunkNumber: curState.trunk?.user || "", ...collectSecretTerms(curState) };
      return sendJson(res, 200, qualityStore.sanitizeOverviewForViewer(overview, sanitizeCtx));
    }

    if (urlPath === "/api/quality/run-now" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์สั่งตรวจคุณภาพสายเฉพาะผู้ดูแลระบบ" });
      }
      const summary = await executeQualityReview("manual");
      return sendJson(res, 200, {
        ok: true,
        summary,
        overview: qualityStore.getOverview({ intervalMin: Math.round(QUALITY_REVIEW_INTERVAL_MS / 60_000) }),
      });
    }

    if (urlPath === "/api/quality/requests/answer" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การตอบข้อมูลสอน AI เฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req, 65536);
        const reqId = String(body.id || "").trim();
        const ans = String(body.answer || "").trim();
        const curOv = qualityStore.getOverview();
        const target = (curOv.requests || []).find((r) => r.id === reqId);
        if (!target) {
          return sendJson(res, 404, { ok: false, error: "ไม่พบรายการคำขอข้อมูลที่ระบุ" });
        }
        if (ans.length < 2) {
          return sendJson(res, 400, { ok: false, error: "กรุณาระบุข้อมูลหรือคำตอบอย่างน้อย 2 ตัวอักษร" });
        }
        const qText = String(target.question || target.title || "").trim();
        const promoted = brainStore.promoteTaughtEntry({ question: qText, answer: ans });
        if (promoted?.ok && qText) {
          brainStore.clearMissEntry(qText);
        }
        // Best-effort teach into running J.A.R.V.I.S QA cache
        try {
          await fetch(`${sip.jarvisUrl}/teach`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ question: qText, answer: ans }),
            signal: AbortSignal.timeout(4000),
          });
        } catch {}
        const result = qualityStore.answerRequest(reqId, {
          answerText: ans,
          answeredBy: session.name || session.email || "ลุงจืด",
          promotedSlug: promoted?.slug || "",
        });
        if (result.ok) {
          broadcastDataSync("quality", `${getActorLabel(session.name)}ตอบข้อมูลสอน AI เรื่อง "${target.title.slice(0, 40)}" แล้ว`, null, session.email);
          broadcastDataSync("analytics", null, null, session.email);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), { ...result, promoted });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/quality/requests/dismiss" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การปิดคำขอข้อมูลเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result = qualityStore.dismissRequest(body.id || "", session.name || session.email || "ผู้ดูแล");
        if (result.ok) {
          broadcastDataSync("quality", `${getActorLabel(session.name)}ปิดรายการคำขอข้อมูลแล้ว`, null, session.email);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlPath === "/api/tables/layout" && req.method === "POST") {
      const session = verifySessionFromCookieHeader(req.headers.cookie || "");
      if (!session?.isAdmin) {
        return sendJson(res, 403, { ok: false, error: "สงวนสิทธิ์การตั้งค่าโต๊ะเฉพาะผู้ดูแลระบบ" });
      }
      try {
        const body = await readJsonBody(req);
        const result =
          body.action === "delete" ? tableStore.deleteTable(body.id) : tableStore.upsertTable(body);
        if (result.ok) {
          broadcastDataSync("tables", `${getActorLabel(session.name)}อัปเดตผังโต๊ะอาหารแล้ว`, null, session.email);
        }
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    return handle(req, res);
  });

  const nextUpgradeHandler = app.getUpgradeHandler();

  server.on("upgrade", (req, socket, head) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/ws/sip") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } else {
      nextUpgradeHandler(req, socket, head);
    }
  });

  function broadcastState(state) {
    if (wss.clients.size === 0) return;
    let hasAdmin = false;
    let hasViewer = false;
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      if (client.isAdmin) hasAdmin = true;
      else hasViewer = true;
      if (hasAdmin && hasViewer) break;
    }
    if (!hasAdmin && !hasViewer) return;
    const adminPayload = hasAdmin ? JSON.stringify({ type: "state", data: state, readOnly: false }) : null;
    const viewerPayload = hasViewer
      ? JSON.stringify({
          type: "state",
          data: sanitizeStateForViewer(state),
          readOnly: true,
        })
      : null;
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(client.isAdmin ? adminPayload : viewerPayload);
      }
    }
  }

  sip.on("state", broadcastState);

  sip.on("callback_ticket", (ticket) => {
    const curState = sip.publicState();
    const publicTrunk = curState.trunk?.user || "";
    const secretCtx = collectSecretTerms(curState);
    const adminPayload = JSON.stringify({ type: "callback_ticket", ticket });
    const viewerPayload = JSON.stringify({
      type: "callback_ticket",
      ticket: sanitizeTicketForViewer(ticket, publicTrunk, null, secretCtx),
    });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(client.isAdmin ? adminPayload : viewerPayload);
      }
    }
  });

  sip.on("meter", (levels) => {
    if (wss.clients.size === 0) return;
    const payload = JSON.stringify({ type: "meter", levels, ts: Date.now() });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  });

  // WebSocket keep-alive heartbeat (prevents Caddy / Reverse SSH Tunnel silent idle disconnects)
  const wsHeartbeatTimer = setInterval(() => {
    const hb = JSON.stringify({ type: "heartbeat", serverTime: Date.now() });
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        try { client.terminate(); } catch {}
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
        if (client.readyState === 1) client.send(hb);
      } catch {}
    }
  }, 15000);
  wsHeartbeatTimer.unref?.();

  sip.on("rtp", ({ lineId, payload }) => {
    const line = sip.lines[lineId - 1];
    if (!line || line.aiActive || sip.activeAudioLine !== lineId) return;
    const frame = Buffer.allocUnsafe(1 + payload.length);
    frame[0] = lineId & 0xff;
    payload.copy(frame, 1);
    for (const client of wss.clients) {
      // Only authenticated admin can listen to live audio stream on non-AI human calls
      if (client.readyState === 1 && client.isAdmin) {
        client.send(frame, { binary: true });
      }
    }
  });

  wss.on("connection", (ws, req) => {
    const session = verifySessionFromCookieHeader(req.headers.cookie);
    ws.isAdmin = Boolean(session?.isAdmin);
    ws.userEmail = session?.email || null;
    ws.userName = session?.name || session?.email || "ผู้ดูแลระบบ";
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });

    const current = sip.publicState();
    ws.send(
      JSON.stringify({
        type: "state",
        data: ws.isAdmin ? current : sanitizeStateForViewer(current),
        readOnly: !ws.isAdmin,
        serverTime: Date.now(),
      })
    );

    ws.on("message", async (data, isBinary) => {
      ws.isAlive = true;
      // Allow lightweight ping/sync from all connected viewers for true realtime monitoring
      if (!isBinary) {
        try {
          const probe = JSON.parse(data.toString("utf8"));
          if (probe?.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: probe.ts || Date.now(), serverTime: Date.now() }));
            return;
          }
          if (probe?.type === "sync") {
            const snap = sip.publicState();
            ws.send(
              JSON.stringify({
                type: "state",
                data: ws.isAdmin ? snap : sanitizeStateForViewer(snap),
                readOnly: !ws.isAdmin,
                serverTime: Date.now(),
              })
            );
            return;
          }
        } catch {}
      }

      // Strict server-side read-only enforcement for non-admin viewers
      if (!ws.isAdmin) {
        if (!isBinary) {
          ws.send(
            JSON.stringify({
              type: "error",
              message: "โหมดผู้ชม (ปกปิดความลับ) กรุณาเข้าสู่ระบบผู้ดูแลด้วย Google ก่อนดำเนินการ",
            })
          );
        }
        return;
      }

      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length < 2) return;
        const lineId = buf[0];
        const pcmu = buf.subarray(1);
        sip.sendRtpAudio(lineId, pcmu);
        return;
      }

      try {
        const msg = JSON.parse(data.toString("utf8"));
        const actor = getActorLabel(ws.userName);
        switch (msg.type) {
          case "answer":
            await sip.answer(Number(msg.lineId), { enableWebAudio: true });
            broadcastToOtherAdmins(ws, `${actor}รับสายคู่สาย ${Number(msg.lineId)}`);
            break;
          case "reject":
            sip.reject(Number(msg.lineId));
            broadcastToOtherAdmins(ws, `${actor}ปฏิเสธสายคู่สาย ${Number(msg.lineId)}`);
            break;
          case "hangup":
            sip.hangup(Number(msg.lineId));
            broadcastToOtherAdmins(ws, `${actor}วางสายคู่สาย ${Number(msg.lineId)}`);
            break;
          case "dial": {
            const res = await sip.dial(msg.number, msg.lineId ? Number(msg.lineId) : null);
            if (!res.ok) {
              ws.send(JSON.stringify({ type: "error", message: res.error }));
            }
            break;
          }
          case "mute":
            sip.toggleMute(Number(msg.lineId));
            broadcastToOtherAdmins(ws, `${actor}สลับปิด/เปิดไมค์คู่สาย ${Number(msg.lineId)}`);
            break;
          case "hold":
            sip.toggleHold(Number(msg.lineId));
            broadcastToOtherAdmins(ws, `${actor}สลับพักสาย/คุยต่อคู่สาย ${Number(msg.lineId)}`);
            break;
          case "dtmf":
            sip.sendDtmf(Number(msg.lineId), String(msg.digit || ""));
            break;
          case "setActiveAudioLine":
            sip.setActiveAudioLine(msg.lineId ? Number(msg.lineId) : null);
            break;
          case "setAutoAnswerAi":
            sip.setAutoAnswerAi(Boolean(msg.enabled));
            broadcastToOtherAdmins(ws, `${actor}${msg.enabled ? "เปิด" : "ปิด"} AI รับสายอัตโนมัติ`);
            break;
          case "takeOverFromAi":
            await sip.takeOverFromAi(Number(msg.lineId));
            broadcastToOtherAdmins(ws, `${actor}รับสายแทน AI คู่สาย ${Number(msg.lineId)}`);
            break;
          case "attachAi": {
            const res = await sip.attachAiToLine(Number(msg.lineId));
            if (res && res.ok === false) {
              ws.send(JSON.stringify({ type: "error", message: res.error }));
            } else {
              broadcastToOtherAdmins(ws, `${actor}ให้ J.A.R.V.I.S รับสายคู่สาย ${Number(msg.lineId)}`);
            }
            break;
          }
          case "reanalyze": {
            const res = await sip.runPostCallAnalysis(String(msg.phone || ""), String(msg.sessionId || ""));
            if (res && res.ok === false) {
              ws.send(JSON.stringify({ type: "error", message: res.error }));
            } else {
              broadcastToOtherAdmins(ws, `${actor}สั่งวิเคราะห์ผล QA สายใหม่`);
            }
            break;
          }
          case "crmUpsertCustomer":
            sip.crmUpsertCustomer(msg.customer || {});
            broadcastToOtherAdmins(ws, `${actor}บันทึกข้อมูลลูกค้า CRM`);
            break;
          case "crmCreateTicket":
            sip.crmCreateTicket(msg.ticket || {});
            broadcastToOtherAdmins(ws, `${actor}สร้างเคส CRM ใหม่`);
            break;
          case "crmUpdateTicket":
            sip.crmUpdateTicket(String(msg.id || ""), msg.patch || {}, ws.userName);
            broadcastToOtherAdmins(ws, `${actor}อัปเดตเคส ${String(msg.id || "")}`);
            break;
          case "crmAcknowledgeTicket":
            sip.crmAcknowledgeTicket(String(msg.id || ""), ws.userName);
            broadcastToOtherAdmins(ws, `${actor}รับทราบเคส ${String(msg.id || "")}`);
            break;
          case "crmCloseTicket":
            sip.crmCloseTicket(String(msg.id || ""), ws.userName, String(msg.note || ""));
            broadcastToOtherAdmins(ws, `${actor}ปิดเคส ${String(msg.id || "")}`);
            break;
          case "crmDeleteTicket":
            sip.crmDeleteTicket(String(msg.id || ""));
            broadcastToOtherAdmins(ws, `${actor}ลบเคส ${String(msg.id || "")}`);
            break;
          case "setLineLanguage":
            await sip.setLineLanguage(Number(msg.lineId), msg.language ? String(msg.language) : null);
            broadcastToOtherAdmins(ws, `${actor}เปลี่ยนภาษาคู่สาย ${Number(msg.lineId)}`);
            break;
          case "reregister":
            await sip.reregister();
            broadcastToOtherAdmins(ws, `${actor}สั่งเชื่อมต่อ SIP ใหม่`);
            break;
          default:
            break;
        }
      } catch (err) {
        ws.send(JSON.stringify({ type: "error", message: err.message }));
      }
    });
  });

  server.listen(port, hostname, () => {
    console.log(`> BC Call Center ready on http://localhost:${port}`);
  });

  // Autonomous 5-minute call quality & knowledge-gap reviewer
  setTimeout(() => void executeQualityReview("startup"), 20_000);
  setInterval(() => void executeQualityReview("interval_5m"), QUALITY_REVIEW_INTERVAL_MS);
});
