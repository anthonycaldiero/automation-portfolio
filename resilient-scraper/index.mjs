#!/usr/bin/env node
/**
 * resilient-scraper.mjs — a production-shaped web scraper skeleton.
 *
 * Demonstrates the patterns I use to run scrapers 24/7 across many targets without getting blocked:
 *   • realistic browser fingerprint + human-like pacing (jittered delays, not fixed intervals)
 *   • bounded concurrency so one target's slowness can't stall the whole run
 *   • exponential-backoff retries that give up cleanly instead of hanging
 *   • structured JSON output + a resumable "seen" set so re-runs only fetch what's new
 *
 * Usage: node resilient-scraper.mjs "https://example.com/listings"
 */
import { chromium } from 'playwright';
import fs from 'node:fs';

const SEEN_FILE = '.scraper-seen.json';
const CONCURRENCY = 3;
const MAX_RETRIES = 3;
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min)); // human-like, never a fixed cadence
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const loadSeen = () => { try { return new Set(JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'))); } catch { return new Set(); } };
const saveSeen = (set) => fs.writeFileSync(SEEN_FILE, JSON.stringify([...set].slice(-5000)));

// retry any async fn with exponential backoff — the difference between a scraper that survives
// a flaky site and one that crashes the whole overnight run.
async function withRetry(fn, label) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try { return await fn(); }
    catch (e) { lastErr = e; await sleep(attempt * attempt * 1000 + jitter(0, 800)); }
  }
  console.error(`give up: ${label} — ${lastErr?.message}`);
  return null;
}

// simple bounded-concurrency worker pool (no external deps)
async function pool(items, worker, size = CONCURRENCY) {
  const results = []; let i = 0;
  const runners = Array.from({ length: size }, async () => {
    while (i < items.length) { const idx = i++; results[idx] = await worker(items[idx], idx); }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const start = process.argv[2];
  if (!start) { console.error('usage: node resilient-scraper.mjs <url>'); process.exit(1); }
  const seen = loadSeen();

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    viewport: { width: 1440, height: 900 }, locale: 'en-US',
  });

  // 1) collect item links from the listing page
  const links = await withRetry(async () => {
    const page = await ctx.newPage();
    await page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(jitter(800, 2200)); // let JS settle, look human
    const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.href));
    await page.close();
    return [...new Set(hrefs)].filter((h) => /\/(item|listing|job|product)\//.test(h));
  }, 'listing') || [];

  const fresh = links.filter((l) => !seen.has(l));
  console.log(`${links.length} links, ${fresh.length} new`);

  // 2) fetch each detail page with bounded concurrency + retries
  const records = await pool(fresh, async (url) => {
    const rec = await withRetry(async () => {
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(jitter(500, 1500));
      const data = await page.evaluate(() => ({
        title: document.querySelector('h1')?.innerText?.trim() || '',
        text: (document.querySelector('main, article, body')?.innerText || '').slice(0, 400),
      }));
      await page.close();
      return { url, ...data };
    }, url);
    if (rec) seen.add(url);
    await sleep(jitter(1000, 3000)); // pace between items — the single biggest anti-block lever
    return rec;
  });

  saveSeen(seen);
  fs.writeFileSync('scrape-output.json', JSON.stringify(records.filter(Boolean), null, 2));
  console.log(`wrote ${records.filter(Boolean).length} records to scrape-output.json`);
  await browser.close();
  process.exit(0);
}
main();
