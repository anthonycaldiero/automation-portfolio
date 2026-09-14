# ai-content-pipeline

Batch AI content generation with the guardrails that make it safe at scale: rate-limit (429) backoff, per-row retries with a dead-letter list (one bad row never kills the run), a strict JSON output contract for downstream steps, and resumable progress. Zero dependencies, Node 18+.
