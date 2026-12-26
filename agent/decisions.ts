import { config } from "../src/config.js";

export interface DecisionAnswer {
  type: string;
  /** Probability (0..1) for `noul` questions. */
  noul?: number;
  confidence?: number;
  /** Winning key for `choice` questions. */
  choice?: string;
  /** Expected score on the 0..N-1 scale for `score` questions. */
  score?: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
}

export interface DecisionsResponse {
  id?: string;
  model?: string;
  provider?: string;
  answers: Record<string, DecisionAnswer>;
  usage?: Record<string, unknown>;
}

export interface DecisionsRequest {
  model?: string;
  /** Application state to judge: a string (or multimodal parts). */
  state: string | unknown[];
  questions: Record<string, unknown>;
  timeoutMs?: number;
}

export class DecisionsError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string) {
    super(`OpenRouter Decisions request failed (${status}): ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
  }
}

/**
 * Calls OpenRouter's Decisions API (`POST /api/v1/decisions`).
 * Decisions models (e.g. microsoft/microsoft-decision-1.1) do not emit chat
 * text; they answer typed questions (noul / choice / score / ...) about `state`.
 */
export async function decisions(req: DecisionsRequest): Promise<DecisionsResponse> {
  const apiKey = config.openrouter.apiKey?.trim();
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is missing. Add it to .env to use the Decisions API.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 30000);
  let res: Response;
  try {
    res = await fetch(`${config.openrouter.baseUrl.replace(/\/$/, "")}/decisions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://twiggy-genie.local",
        "X-Title": "Twiggy Genie",
      },
      body: JSON.stringify({
        model: req.model ?? config.openrouter.sentinelModel,
        state: req.state,
        questions: req.questions,
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (!res.ok) throw new DecisionsError(res.status, text);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`OpenRouter Decisions returned non-JSON: ${text.slice(0, 300)}`);
  }
  if (!json || typeof json.answers !== "object" || json.answers === null) {
    throw new Error(`OpenRouter Decisions returned no answers: ${text.slice(0, 300)}`);
  }
  return json as DecisionsResponse;
}
