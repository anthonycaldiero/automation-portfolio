#!/usr/bin/env node
/**
 * ai-content-pipeline.mjs — batch AI content generation with the guardrails that make it production-safe.
 *
 * Takes a CSV/JSON of inputs (e.g. products, topics, leads), generates tailored content for each via an LLM,
 * and writes structured output. This is the shape I use to produce hundreds of on-brand pieces reliably:
 *   • bounded concurrency + rate-limit handling (429 backoff) so you never get throttled mid-batch
 *   • per-row retries with a dead-letter list — one bad row never kills the run
 *   • a strict output contract (JSON) so downstream steps (publish, CRM, sheet) can consume it directly
 *   • resumable: already-done rows are skipped on re-run
 *
 * Usage: OPENAI_API_KEY=... node ai-content-pipeline.mjs inputs.json
 * (Model call is abstracted in generate() — swap OpenAI/Anthropic/local freely.)
 */
import fs from 'node:fs';

const CONCURRENCY = 4;
const MODEL = process.env.MODEL || 'gpt-4o-mini';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- LLM call with 429/5xx backoff. Isolated so the model/provider is a one-line swap. ---
async function generate(prompt, { maxRetries = 4 } = {}) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.7 }),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`retryable ${res.status}`);
      if (!res.ok) throw new Error(`fatal ${res.status}: ${(await res.text()).slice(0, 120)}`);
      const j = await res.json();
      return j.choices?.[0]?.message?.content?.trim() || '';
    } catch (e) {
      if (attempt === maxRetries || /fatal/.test(e.message)) throw e;
      await sleep(attempt * attempt * 1000); // exponential backoff on rate limits
    }
  }
}

async function pool(items, worker, size = CONCURRENCY) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await worker(items[idx], idx); }
  }));
  return out;
}

const buildPrompt = (row) => `Write a concise, on-brand product description (max 60 words) for:
Product: ${row.name}
Audience: ${row.audience || 'general'}
Tone: ${row.tone || 'confident, friendly'}
Return ONLY the description text.`;

async function main() {
  const file = process.argv[2];
  if (!file || !process.env.OPENAI_API_KEY) { console.error('usage: OPENAI_API_KEY=... node ai-content-pipeline.mjs inputs.json'); process.exit(1); }
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));

  const outPath = 'content-output.json';
  const done = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : [];
  const doneIds = new Set(done.map((d) => d.id));
  const todo = rows.filter((r) => !doneIds.has(r.id));
  console.log(`${rows.length} rows, ${todo.length} to generate`);

  const deadLetter = [];
  const results = await pool(todo, async (row) => {
    try {
      const content = await generate(buildPrompt(row));
      return { id: row.id, name: row.name, content, ok: true };
    } catch (e) {
      deadLetter.push({ id: row.id, error: e.message }); // one bad row never kills the batch
      return null;
    }
  });

  const merged = [...done, ...results.filter(Boolean)];
  fs.writeFileSync(outPath, JSON.stringify(merged, null, 2));
  if (deadLetter.length) fs.writeFileSync('content-failures.json', JSON.stringify(deadLetter, null, 2));
  console.log(`generated ${results.filter(Boolean).length}, failed ${deadLetter.length} (see content-failures.json)`);
  process.exit(0);
}
main();
