import assert from "node:assert/strict";
import { SipEngine } from "../lib/sip-engine.mjs";

function makeEngine(opts = {}) {
  return new SipEngine({
    host: "127.0.0.1",
    port: 5060,
    user: "test",
    password: "test",
    autoAnswerAi: false,
    ...opts,
  });
}

// 1. Default maxLines=0 -> unlimited dynamic auto-scaling with 5 visible standby slots
{
  const sip = makeEngine({ maxLines: 0, minVisibleLines: 5 });
  assert.equal(sip.unlimitedLines, true);
  assert.equal(sip.maxLines, 0);
  assert.equal(sip.lines.length, 5);
  assert.equal(sip.publicState().unlimitedLines, true);

  // Acquire 12 simultaneous lines without hitting any 5-line cap
  const acquired = [];
  for (let i = 1; i <= 12; i++) {
    const line = sip.acquireFreeLine();
    assert.ok(line, `expected line ${i} to be acquired`);
    assert.equal(line.lineId, i);
    line.state = "connected";
    acquired.push(line);
  }
  assert.equal(sip.lines.length, 12);

  // setActiveAudioLine works for dynamic lines > 5
  sip.setActiveAudioLine(12);
  assert.equal(sip.activeAudioLine, 12);

  // Free lines 6..12 -> trailing idle lines trim cleanly back to minVisibleLines (5)
  for (let i = 12; i >= 6; i--) {
    sip.lines[i - 1] = sip.createEmptyLine(i);
    sip.trimTrailingIdleLines();
  }
  assert.equal(sip.lines.length, 5);

  // If line 9 is still busy while lines 6..8 and 10..12 are idle, length trims to 9 (preserving lineId indexing)
  const extra = [];
  for (let i = 6; i <= 10; i++) {
    const l = sip.acquireFreeLine();
    l.state = "connected";
    extra.push(l);
  }
  assert.equal(sip.lines.length, 10);
  sip.lines[9] = sip.createEmptyLine(10); // L10 idle
  sip.lines[5] = sip.createEmptyLine(6);  // L6 idle (L9 still busy)
  sip.trimTrailingIdleLines();
  assert.equal(sip.lines.length, 9);
  assert.equal(sip.lines[8].lineId, 9);
}

// 2. Explicit finite maxLines (e.g. 3) still respects configured cap
{
  const sip = makeEngine({ maxLines: 3 });
  assert.equal(sip.unlimitedLines, false);
  assert.equal(sip.lines.length, 3);
  for (let i = 1; i <= 3; i++) {
    const l = sip.acquireFreeLine();
    assert.ok(l);
    l.state = "connected";
  }
  assert.equal(sip.acquireFreeLine(), null);
}

console.log("PASS: test-unlimited-lines.mjs (all dynamic unlimited-line assertions passed)");
