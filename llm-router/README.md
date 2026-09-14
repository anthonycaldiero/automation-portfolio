# llm-router

A resilient multi-provider LLM client. Any single provider will rate-limit you, return an empty body, hand back an HTTP 200 whose body is actually an error, or leak chain-of-thought — this router treats "get a valid completion" as the goal and providers as interchangeable, unreliable backends.

- **Races** the fastest providers for the first *valid* answer, then **falls back** through the rest.
- **Validates the body** — an HTTP 200 is not success; a 200-with-error-body is rejected and the provider is cooled off.
- **Short cooldown** on 429/402 so the budget isn't spent re-discovering the same rate limit; **fails open** if everyone is cooling off.
- Scales the "too short to be real" floor to the request; strips markdown + reasoning-model chain-of-thought.

Zero dependencies, Node 18+. `makeProvider()` adapts any OpenAI-compatible endpoint (OpenAI, Groq, Together, Mistral, local Ollama…).

```js
import { complete, makeProvider } from './index.mjs';
const providers = [
  makeProvider('groq',   { url: 'https://api.groq.com/openai/v1/chat/completions', apiKey: process.env.GROQ_KEY, model: 'llama-3.1-8b-instant' }),
  makeProvider('ollama', { url: 'http://localhost:11434/v1/chat/completions', model: 'llama3' }), // local last-resort
];
const { text, provider, ms } = await complete('One-sentence summary of: ...', providers);
```
