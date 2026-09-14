/**
 * llm-router — a resilient multi-provider LLM client.
 *
 * Problem: any single LLM provider will, sooner or later, rate-limit you, return an empty body, hand back
 * an HTTP 200 whose body is actually an error notice, or leak chain-of-thought into the output. If your app
 * calls one provider directly, every one of those becomes a user-facing failure.
 *
 * This router treats "get a valid completion" as the goal and the providers as interchangeable, unreliable
 * backends. It RACES the fast providers for the first *valid* answer, FALLS BACK through the rest in order,
 * remembers which providers are rate-limited (short cooldown) so it stops wasting the budget re-discovering
 * the same 429, and VALIDATES every response before returning it. It never hard-fails on a single provider.
 *
 * Patterns worth noting (all learned the hard way in production):
 *   • An HTTP 200 is not success — a provider can return an error message with a 200 status. Validate the BODY.
 *   • Race for the first VALID answer, not the first responder — a fast-but-bad winner shouldn't throw away a
 *     slightly-slower good one.
 *   • Scale the "too short to be real" floor to what the caller asked for, or you reject good short answers.
 *   • Cooldown is a statement about the next few minutes, not forever — fail OPEN if everyone is cooling off.
 *
 * No dependencies. Node 18+. Bring your own provider adapters (see `makeProvider` at the bottom).
 */

const COOLOFF_MS = 6 * 60 * 1000; // a 429/402 means "not for a few minutes", not "dead"
const cooldown = new Map();       // providerId -> timestamp of last capacity failure

// HTTP-200-with-an-error-body detector. Providers return these in many phrasings/languages; keep it broad
// but anchored to error vocabulary so real content is never discarded.
const PROVIDER_ERROR = [
  /\b(rate[- ]?limit(ed|ing)?|too many requests|quota (exceeded|exhausted))\b/i,
  /\b(insufficient (credits|balance|quota)|billing|payment required|reached its budget)\b/i,
  /\b(invalid|missing|expired) api[- ]?key\b|\bunauthorized\b|\bauthentication failed\b/i,
  /\b(service (unavailable|temporarily)|upstream error|bad gateway|try again (later|in a))\b/i,
  /^\s*\{?\s*"?error"?\s*[:=]/i, // a raw error object as the body
];
const looksLikeError = (t) => typeof t === 'string' && t.length < 600 && PROVIDER_ERROR.some((re) => re.test(t));

// Strip markdown fences and reasoning-model chain-of-thought so consumers get clean content regardless of
// which provider answered.
const stripThink = (s) => String(s).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```[a-z]*\n?|```/gi, '').trim();
const isReasoningDump = (s) => /^(okay|alright|let me|the user (wants|is asking)|first,? I|I need to|I should)\b/i.test(s);

function markCooldown(id) { cooldown.set(id, Date.now()); }
function isCoolingOff(id) {
  const at = cooldown.get(id);
  return at != null && Date.now() - at < COOLOFF_MS;
}

/**
 * @param {string} prompt
 * @param {object[]} providers  ordered: put your fastest/cheapest first. Each: { id, call(prompt,{signal}) }
 * @param {object} [opts] { timeoutMs=15000, minChars, raceFirst=2 }
 * @returns {Promise<{text:string, provider:string, ms:number}>}
 */
export async function complete(prompt, providers, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const deadline = Date.now() + timeoutMs;
  // Scale the validity floor to the request: a "yes/no" answer is legitimately short; only demand length
  // when the caller clearly asked for it.
  const asksShort = /\b(yes or no|one word|reply with|classify|true or false|under \d+ char)/i.test(prompt);
  const minChars = opts.minChars ?? (asksShort ? 1 : 40);
  const valid = (t) => {
    if (!t || looksLikeError(t)) return null;
    const c = stripThink(t);
    return c.length >= minChars && !isReasoningDump(c) ? c : null;
  };

  const live = providers.filter((p) => !isCoolingOff(p.id));
  const pool = live.length ? live : providers; // fail OPEN: if all are cooling off, try anyway

  const attempt = async (p) => {
    const ctl = new AbortController();
    const budget = Math.max(1500, deadline - Date.now());
    const timer = setTimeout(() => ctl.abort(), budget);
    try {
      const raw = await p.call(prompt, { signal: ctl.signal });
      const c = valid(raw);
      if (c) return { text: c, provider: p.id };
      if (looksLikeError(raw)) markCooldown(p.id); // 200-with-error-body → cool it off, don't return it
      return null;
    } catch (err) {
      if (/\b(429|402)\b|rate limit|quota|payment/i.test(String(err && err.message))) markCooldown(p.id);
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const t0 = Date.now();
  // TIER 1: race the fastest N concurrently for the first VALID answer.
  const raceN = Math.min(opts.raceFirst ?? 2, pool.length);
  if (raceN > 0) {
    const winner = await firstValid(pool.slice(0, raceN).map((p) => () => attempt(p)));
    if (winner) return { ...winner, ms: Date.now() - t0 };
  }
  // TIER 2: sequential fallback through the rest until one returns a valid answer or the deadline passes.
  for (const p of pool.slice(raceN)) {
    if (Date.now() >= deadline) break;
    const r = await attempt(p);
    if (r) return { ...r, ms: Date.now() - t0 };
  }
  throw new Error(`all ${pool.length} providers failed within ${timeoutMs}ms`);
}

// Resolve with the first callback that yields a truthy value; ignore rejections/nulls; resolve null if none do.
function firstValid(fns) {
  return new Promise((resolve) => {
    let pending = fns.length;
    if (!pending) return resolve(null);
    let settled = false;
    for (const fn of fns) {
      Promise.resolve()
        .then(fn)
        .then((v) => {
          if (v && !settled) { settled = true; resolve(v); }
        })
        .catch(() => {})
        .finally(() => { if (--pending === 0 && !settled) resolve(null); });
    }
  });
}

/**
 * Adapter helper for any OpenAI-compatible chat endpoint (OpenAI, Groq, Together, Mistral, local Ollama, …).
 * Compose a `providers` array in your preferred order and hand it to `complete()`.
 */
export function makeProvider(id, { url, apiKey, model }) {
  return {
    id,
    async call(prompt, { signal }) {
      const res = await fetch(url, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 1024 }),
      });
      // Deliberately DO NOT throw on !res.ok — some providers return a usable error string with a 200, and
      // some return JSON we can still read; complete() validates the body either way.
      const data = await res.json().catch(() => ({}));
      return data?.choices?.[0]?.message?.content ?? data?.error?.message ?? '';
    },
  };
}

// --- Example -----------------------------------------------------------------
// const providers = [
//   makeProvider('groq',   { url: 'https://api.groq.com/openai/v1/chat/completions', apiKey: process.env.GROQ_KEY, model: 'llama-3.1-8b-instant' }),
//   makeProvider('together',{ url: 'https://api.together.xyz/v1/chat/completions',   apiKey: process.env.TOGETHER_KEY, model: 'meta-llama/Llama-3-8b-chat-hf' }),
//   makeProvider('ollama', { url: 'http://localhost:11434/v1/chat/completions', model: 'llama3' }), // local last-resort
// ];
// const { text, provider, ms } = await complete('Summarize this in one sentence: ...', providers);
// console.log(`[${provider} ${ms}ms] ${text}`);
