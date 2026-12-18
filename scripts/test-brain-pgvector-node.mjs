// Node brain search (lib/brain-pgvector.mjs) must rank with the same 384-d vectors J.A.R.V.I.S stores in brain_chunks.
// Live part reads the real bccallcenter-pg and J.A.R.V.I.S owner line (127.0.0.1:7860); pass --offline to run only the unit part.
//   node scripts/test-brain-pgvector-node.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BrainPgVectorNodeClient,
  inferBrainEmbedDim,
  resolveBrainEmbedUrl,
} from "../lib/brain-pgvector.mjs";
import { LocalBrainStore } from "../lib/brain-store.mjs";

const OFFLINE = process.argv.includes("--offline");
const QUERY = "ต้นทุนเฉลี่ย ขายก่อนซื้อ";

function testUnit() {
  // Same rule as _infer_embed_dim in jarvis/brain_pgvector.py
  assert.equal(inferBrainEmbedDim("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2", ""), 384);
  assert.equal(inferBrainEmbedDim("embeddinggemma:latest", ""), 768);
  assert.equal(inferBrainEmbedDim("bge-m3:latest", ""), 1024);
  assert.equal(inferBrainEmbedDim("bge-m3:latest", "384"), 384, "BRAIN_EMBED_DIM wins over the model name");

  // local:// = model runs inside J.A.R.V.I.S, so embed on its owner line (7860), never the public line (7861)
  assert.equal(resolveBrainEmbedUrl("local://transformers", "http://127.0.0.1:7861"), "http://127.0.0.1:7860/brain/embed");
  assert.equal(resolveBrainEmbedUrl("local://transformers", "http://localhost:7861/"), "http://localhost:7860/brain/embed");
  assert.equal(resolveBrainEmbedUrl("local://transformers", ""), "http://127.0.0.1:7860/brain/embed");
  assert.equal(
    resolveBrainEmbedUrl("http://127.0.0.1:11434/api/embed", "http://127.0.0.1:7861"),
    "http://127.0.0.1:11434/api/embed",
    "an HTTP embed server (Ollama) is used as configured"
  );
  console.log("unit: ok");
}

async function testLive() {
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

  const client = new BrainPgVectorNodeClient();
  assert.ok(client.enabled, "BRAIN_PG_* must be configured in .env.local");
  const pool = client._getPool();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yalecom-brain-pg-test-"));
  let store = null;
  try {
    const { rows: dimRows } = await pool.query("SELECT DISTINCT vector_dims(embedding) AS d FROM brain_chunks");
    const dbDims = dimRows.map((r) => Number(r.d));
    assert.deepEqual(dbDims, [client.embedDim], `client dim ${client.embedDim} must equal brain_chunks dims ${dbDims}`);

    // 1. The query vector comes back with the stored dimension
    const vec = await client.embedQuery(QUERY);
    assert.ok(Array.isArray(vec), `embedQuery returned ${vec} from ${client.embedUrl}`);
    assert.equal(vec.length, client.embedDim);

    // 2. The public line (tunnelled to the internet) does not offer the embed endpoint
    const publicUrl = String(process.env.JARVIS_URL || "http://127.0.0.1:7861").replace(/\/+$/, "");
    const pub = await fetch(`${publicUrl}/brain/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: [QUERY] }),
      signal: AbortSignal.timeout(3000),
    });
    assert.ok([404, 405].includes(pub.status), `public line must not embed, got HTTP ${pub.status}`);

    // 3. Hybrid search returns pgvector hits, with the vector leg ranked by exact cosine
    const sqls = [];
    const realQuery = pool.query.bind(pool);
    pool.query = (sql, params) => {
      sqls.push(String(sql));
      return realQuery(sql, params);
    };
    const hits = await client.hybridSearch({ query: QUERY, audience: "user", limit: 50 });
    pool.query = realQuery;
    assert.ok(Array.isArray(hits) && hits.length > 0, "hybridSearch must return pgvector hits");
    assert.ok(hits.some((h) => h.cosine > 0), "vector leg must contribute cosine scores");
    const searchSql = sqls.find((s) => s.includes("vec_hits")) || "";
    assert.match(searchSql, /ORDER BY s\.cosine DESC/, "vector leg must order by the computed cosine (exact KNN)");
    assert.doesNotMatch(searchSql, /ORDER BY embedding <=>/, "ordering on <=> lets an HNSW index answer approximately");

    // Ground truth: the exact nearest user chunk must be among the hits
    const vecStr = `[${vec.map((x) => Number(x).toFixed(6)).join(",")}]`;
    const { rows: nearest } = await pool.query(
      `SELECT slug, (1.0 - (embedding <=> $1::vector))::float8 AS cosine
       FROM brain_chunks WHERE audience = 'user' ORDER BY 2 DESC LIMIT 1`,
      [vecStr]
    );
    assert.ok(
      hits.some((h) => h.slug === nearest[0].slug),
      `exact nearest chunk ${nearest[0].slug} (cos ${Number(nearest[0].cosine).toFixed(3)}) missing from hits`
    );

    // 4. The Explorer API path (/api/brain/overview -> getOverviewHybrid) reports the pgvector mode
    store = new LocalBrainStore({ missLogPath: path.join(tmpDir, "brain-miss-log.jsonl") });
    const overview = await store.getOverviewHybrid({ isAdmin: false, audience: "user", q: QUERY, limit: 10 });
    assert.equal(overview.mode, "embedded-hybrid-pgvector");
    assert.equal(overview.stats.vector.ready, true);
    console.log(
      `live: ok (dim ${client.embedDim}, ${hits.length} hits, nearest ${nearest[0].slug}, ` +
        `top ${overview.notes.slice(0, 3).map((n) => n.slug).join(", ")})`
    );
  } finally {
    await client.close();
    if (store?.pgVector) await store.pgVector.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

testUnit();
if (OFFLINE) {
  console.log("live: skipped (--offline)");
} else {
  await testLive();
}
console.log("test-brain-pgvector-node: PASS");
