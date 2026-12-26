import { config } from "../src/config.js";

export interface LlmToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface LlmTool {
  type: "function";
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export interface ChatOptions {
  model?: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Extra attempts for transient 429/5xx gateway errors. Default 2. */
  retries?: number;
}

export class OpenRouterError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string) {
    super(`OpenRouter request failed (${status}): ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
  }
}

export function hasLlmKey(): boolean {
  return Boolean(config.openrouter.apiKey && config.openrouter.apiKey.trim());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransient(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Chat completion with tool calling (OpenRouter /chat/completions).
 * Retries transient 429/5xx errors a couple of times with backoff, which
 * matters for free-tier models with shared upstream capacity.
 */
export async function chatCompletion(opts: ChatOptions): Promise<LlmMessage> {
  if (!hasLlmKey()) {
    throw new Error(
      "OPENROUTER_API_KEY is missing. Add it to .env (see .env.example). The MCP server and all deterministic tools work without it.",
    );
  }
  const retries = Math.max(0, opts.retries ?? 2);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await chatCompletionOnce(opts);
    } catch (err) {
      lastErr = err;
      if (err instanceof OpenRouterError && isTransient(err.status) && attempt < retries) {
        await sleep(1500 * Math.pow(2.5, attempt)); // 1.5s, 3.75s, ...
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function chatCompletionOnce(opts: ChatOptions): Promise<LlmMessage> {
  const model = opts.model ?? config.openrouter.model;
  const fallbacks = config.openrouter.fallbackModels.filter((m) => m !== model);
  const body: Record<string, unknown> = {
    model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.1,
    max_tokens: opts.maxTokens ?? 1400,
  };
  if (fallbacks.length > 0 && model === config.openrouter.model) {
    // Primary model first; OpenRouter may fall back to the listed models when
    // the primary errors or is rate-limited.
    body.models = [model, ...fallbacks];
    body.route = "fallback";
  }
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools;
    body.tool_choice = "auto";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 90000);
  let res: Response;
  try {
    res = await fetch(`${config.openrouter.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.openrouter.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://twiggy-genie.local",
        "X-Title": "Twiggy Genie",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  if (!res.ok) throw new OpenRouterError(res.status, text);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`OpenRouter returned non-JSON: ${text.slice(0, 300)}`);
  }
  // Some providers return an error object with HTTP 200.
  if (!json?.choices && json?.error) {
    const msg = String(json.error?.message ?? JSON.stringify(json.error)).slice(0, 500);
    const status = Number(json.error?.code) || 502;
    throw new OpenRouterError(status, msg);
  }
  const choice = json?.choices?.[0];
  if (!choice?.message) throw new Error(`OpenRouter returned no message: ${text.slice(0, 300)}`);
  const msg = choice.message;
  const out: LlmMessage = {
    role: "assistant",
    content: typeof msg.content === "string" ? msg.content : msg.content == null ? null : JSON.stringify(msg.content),
  };
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    out.tool_calls = msg.tool_calls.map((tc: any) => ({
      id: String(tc.id),
      type: "function" as const,
      function: {
        name: String(tc.function?.name ?? ""),
        arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
      },
    }));
  }
  return out;
}
