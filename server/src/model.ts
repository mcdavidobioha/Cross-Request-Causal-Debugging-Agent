/**
 * Provider-agnostic model caller. Set MODEL_PROVIDER to pick which API
 * shape to speak:
 *
 *   MODEL_PROVIDER=anthropic (default)
 *     ANTHROPIC_API_KEY=sk-ant-...
 *     MODEL=claude-sonnet-5                       (default)
 *
 *   MODEL_PROVIDER=openai
 *     OPENAI_API_KEY=sk-...
 *     OPENAI_BASE_URL=https://api.openai.com/v1    (default; override for
 *                                                    any OpenAI-compatible
 *                                                    endpoint -- see below)
 *     MODEL=gpt-4o-mini                             (default)
 *
 * "openai" covers more than OpenAI itself -- anything that speaks the
 * /chat/completions shape works by just changing OPENAI_BASE_URL and
 * OPENAI_API_KEY:
 *   - Gemini's OpenAI-compat layer: https://generativelanguage.googleapis.com/v1beta/openai
 *   - OpenRouter (400+ models):     https://openrouter.ai/api/v1
 *   - Groq:                         https://api.groq.com/openai/v1
 *   - local Ollama:                 http://localhost:11434/v1
 */

export async function callModel(prompt: string): Promise<string> {
  const provider = process.env.MODEL_PROVIDER ?? "anthropic";
  return provider === "openai" ? callOpenAiCompatible(prompt) : callAnthropic(prompt);
}

const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;

/**
 * Wraps fetch with a timeout and a couple of retries on transient failures
 * (network errors, 429 rate limits, 5xx). Does NOT retry on 4xx auth/bad-
 * request errors -- retrying a bad API key just burns time.
 */
async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const resp = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timeout);

      if (resp.ok) return resp;

      const retryable = resp.status === 429 || resp.status >= 500;
      if (!retryable || attempt === MAX_RETRIES) return resp;

      lastError = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      clearTimeout(timeout);
      lastError = err;
      if (attempt === MAX_RETRIES) throw err;
    }

    const backoffMs = 500 * Math.pow(2, attempt); // 500ms, 1000ms, ...
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }

  throw lastError;
}

async function callAnthropic(prompt: string): Promise<string> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error(
      "MODEL_PROVIDER=anthropic (the default) requires ANTHROPIC_API_KEY. " +
        "Set it in a .env file at the project root, or as a real env var. " +
        "Alternatively set MODEL_PROVIDER=openai and OPENAI_API_KEY to use an OpenAI-compatible endpoint instead."
    );
  }
  const model = process.env.MODEL ?? "claude-sonnet-5";

  const resp = await fetchWithRetry("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 300,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Anthropic API error ${resp.status}: ${text}`);
  }

  const data = await resp.json();
  const textBlock = (data.content ?? []).find((b: { type: string }) => b.type === "text");
  return textBlock?.text ?? "";
}

async function callOpenAiCompatible(prompt: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "MODEL_PROVIDER=openai requires OPENAI_API_KEY (works for any OpenAI-compatible endpoint). " +
        "Set it in a .env file at the project root, or as a real env var."
    );
  }
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.MODEL ?? "gpt-4o-mini";

  const resp = await fetchWithRetry(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: 196000,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`OpenAI-compatible API error ${resp.status} (${baseUrl}): ${text}`);
  }

  const data = await resp.json();
  const message = data.choices?.[0]?.message ?? {};
  // Some models (e.g. VLLM-based) put content in reasoning_content when content is null
  return message.content ?? message.reasoning_content ?? "";
}
