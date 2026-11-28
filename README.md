# Automation & Growth Systems — Anthony Caldiero

Sanitized, runnable samples of the patterns I use in production to run content, data, and operations across dozens of accounts 24/7 — reliably, without babysitting. Over 10+ years I grew social audiences into the millions (**@Dunk, 2.7M**) and built **1,000+ automation scripts & AI workflows**. These show the *patterns*, written clean and generic.

## Projects
- **[llm-router](./llm-router)** — resilient multi-provider LLM client: races/failovers across providers, rejects HTTP-200 error bodies, per-provider cooldown. AI infra that never hard-fails.
- **[self-healing-monitor](./self-healing-monitor)** — keeps unattended jobs alive by checking **outcomes, not liveness** (a fresh log full of errors is not "healthy"). Restart + alert only on real failure.
- **[resilient-scraper](./resilient-scraper)** — 24/7 scraping past anti-bot: fingerprint, jittered pacing, bounded concurrency, resumable "seen" set.
- **[ai-content-pipeline](./ai-content-pipeline)** — batch AI generation with 429 backoff, per-row dead-letter, strict JSON contract, resumable progress.

## Stack
Node.js · Playwright/Puppeteer · REST/GraphQL APIs · multi-provider LLM routing · RAG & agent tool-calls · n8n/Make · self-healing monitors

📩 antcaldieropb@gmail.com · New York, NY · open to remote / NYC automation, growth and AI-ops roles · case study: [the AI agent that ran my job search](https://demo.botbuiltagency.com/job-agent/)
