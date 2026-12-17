import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { calculateCallCost } from "../lib/call-cost.mjs";
import { SipEngine } from "../lib/sip-engine.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yalecom-tts-test-"));

function cleanup() {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
}

function makeFakeJarvis(initialProvider = "elevenlabs", { elevenlabsAvailable = true } = {}) {
  let provider = initialProvider;
  const posts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8") || "{}";
      if (req.url === "/tts/provider" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            provider,
            elevenlabsAvailable,
            omnivoiceAvailable: true,
            omnivoiceLoaded: provider === "omnivoice",
            quotaFallbackActive: false,
          })
        );
        return;
      }
      if (req.url === "/tts/provider" && req.method === "POST") {
        const parsed = JSON.parse(bodyStr);
        posts.push(parsed.provider);
        if (parsed.provider === "elevenlabs" && !elevenlabsAvailable) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "ELEVENLABS_API_KEY missing" }));
          return;
        }
        provider = parsed.provider;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            provider,
            elevenlabsAvailable,
            omnivoiceAvailable: true,
            omnivoiceLoaded: provider === "omnivoice",
            quotaFallbackActive: false,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        getProvider: () => provider,
        posts,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

try {
  const jarvis = await makeFakeJarvis("elevenlabs", { elevenlabsAvailable: true });
  const settingsPath = path.join(tmpDir, "runtime-settings.json");

  const sip1 = new SipEngine({
    host: "127.0.0.1",
    port: 5060,
    user: "test",
    password: "test",
    autoAnswerAi: false,
    jarvisUrl: jarvis.url,
    settingsPath,
  });

  // 1. Default provider synced from Jarvis + exposed via publicState()
  await sip1.syncTtsWithJarvis();
  assert.equal(sip1.ttsProvider, "elevenlabs");
  assert.equal(sip1.publicState().ttsProvider, "elevenlabs");
  assert.equal(sip1.publicState().ttsAvailable.elevenlabs, true);
  assert.equal(sip1.publicState().ttsAvailable.omnivoice, true);

  // 2. Switch to Local OmniVoice -> updates Jarvis, state, and runtime-settings.json
  const res1 = await sip1.setTtsProvider("omnivoice");
  assert.equal(res1.ok, true);
  assert.equal(res1.provider, "omnivoice");
  assert.equal(jarvis.getProvider(), "omnivoice");
  assert.equal(sip1.publicState().ttsProvider, "omnivoice");

  const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(saved.ttsProvider, "omnivoice");

  // 3. Invalid provider rejected cleanly
  const bad = await sip1.setTtsProvider("unknown");
  assert.equal(bad.ok, false);
  assert.equal(sip1.ttsProvider, "omnivoice");

  // 4. Restarted SipEngine (or restarted Jarvis still at default elevenlabs) pushes persisted "omnivoice" back to Jarvis
  await jarvis.close();
  const restartedJarvis = await makeFakeJarvis("elevenlabs", { elevenlabsAvailable: true });
  const sip2 = new SipEngine({
    host: "127.0.0.1",
    port: 5060,
    user: "test",
    password: "test",
    autoAnswerAi: false,
    jarvisUrl: restartedJarvis.url,
    settingsPath,
  });
  assert.equal(sip2.ttsProvider, "omnivoice");
  await sip2.syncTtsWithJarvis();
  assert.equal(restartedJarvis.getProvider(), "omnivoice");
  assert.deepEqual(restartedJarvis.posts, ["omnivoice"]);

  // 5. Switch back to elevenlabs persists & syncs
  const res2 = await sip2.setTtsProvider("elevenlabs");
  assert.equal(res2.ok, true);
  assert.equal(restartedJarvis.getProvider(), "elevenlabs");
  const saved2 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(saved2.ttsProvider, "elevenlabs");

  await restartedJarvis.close();

  // 6. Port 7861 public Jarvis URL automatically targets admin port 7860 for TTS sync/control
  const defaultPortSip = new SipEngine({
    host: "127.0.0.1",
    port: 5060,
    user: "test",
    password: "test",
    autoAnswerAi: false,
    jarvisUrl: "http://127.0.0.1:7861",
  });
  assert.equal(defaultPortSip.jarvisAdminUrl, "http://127.0.0.1:7860");

  // 7. Call cost attribution when Local OmniVoice is active -> 0.00 THB & OmniVoice Thai label
  const omniCost = calculateCallCost({
    engine: "jarvis",
    durationSec: 45,
    messages: [
      { role: "caller", text: "สวัสดีครับ" },
      { role: "ai", text: "สวัสดีครับ มีอะไรให้ช่วยไหมครับ" },
    ],
    usage: {
      engine: "jarvis",
      ttsProvider: "omnivoice",
      userTurns: 1,
      aiCharsSpoken: 35,
    },
  });
  const ttsItem = omniCost.items.find((i) => i.key === "jarvis_tts");
  assert.ok(ttsItem, "expected jarvis_tts cost item");
  assert.match(ttsItem.label, /OmniVoice|Local Model/);
  assert.equal(ttsItem.microThb, "0");

  console.log("test-tts-provider.mjs: ALL PASSED");
} finally {
  cleanup();
}
