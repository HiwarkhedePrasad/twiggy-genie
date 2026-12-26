import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Compiled output lives in dist/src, sources in src. The project root is where
// package.json, .env and data/ live.
const isCompiled = here.split(/[\\/]/).includes("dist");
const ROOT = process.env.TWIGGY_ROOT ?? (isCompiled ? path.resolve(here, "..", "..") : path.resolve(here, ".."));

// Load .env from the project root regardless of the current working directory.
dotenv.config({ path: path.join(ROOT, ".env") });

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const baseUrl = process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";
// Genie is a conversational, tool-calling agent, so it needs a chat model.
const genieModel = process.env.OPENROUTER_MODEL ?? "z-ai/glm-5.3:free";
// Sentinel's guardrail review can use either a Decisions model
// (POST /decisions — e.g. microsoft/microsoft-decision-1.1) or a chat model
// (POST /chat/completions returning JSON).
const sentinelModel = process.env.SENTINEL_MODEL ?? "microsoft/microsoft-decision-1.1";
const sentinelApiEnv = (process.env.SENTINEL_API ?? "auto").trim().toLowerCase();
const sentinelApi: "decisions" | "chat" =
  sentinelApiEnv === "decisions" || sentinelApiEnv === "chat"
    ? sentinelApiEnv
    : /decision/i.test(sentinelModel)
      ? "decisions"
      : "chat";

export const config = {
  root: ROOT,
  dataDir: process.env.DATA_DIR ?? path.join(ROOT, "data"),
  logDir: process.env.LOG_DIR ?? path.join(ROOT, "logs"),
  port: num("PORT", 3000),
  confirmationTtlMs: num("CONFIRMATION_TTL_MS", 0) > 0 ? num("CONFIRMATION_TTL_MS", 0) : num("CONFIRMATION_TTL_SECONDS", 600) * 1000,
  confirmationTtlSeconds: num("CONFIRMATION_TTL_MS", 0) > 0 ? num("CONFIRMATION_TTL_MS", 0) / 1000 : num("CONFIRMATION_TTL_SECONDS", 600),
  orderConfirmThresholdPaise: Math.round(num("ORDER_CONFIRM_THRESHOLD", 2000) * 100),
  /** Order simulator speed-up: 6 = 6x real time (30-min ETA completes in 5 min). */
  orderTimeScale: Math.max(0.01, num("ORDER_TIME_SCALE", 1)),
  sandboxTimeoutMs: num("SANDBOX_TIMEOUT_MS", 2000),
  travelSpeedKph: num("TRAVEL_SPEED_KPH", 24),
  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY ?? "",
    baseUrl,
    /** Genie — conversational tool-calling chat model. */
    model: genieModel,
    /** Sentinel — guardrail model (may be a Decisions model). */
    sentinelModel,
    /** Which OpenRouter API sentinelModel uses: "decisions" or "chat". */
    sentinelApi,
    /** Optional comma-separated chat model fallbacks if the Genie model is unavailable. */
    fallbackModels: (process.env.OPENROUTER_FALLBACK_MODELS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  },
  mcpUrl: process.env.MCP_URL ?? `http://localhost:${num("PORT", 3000)}/mcp`,
  sentinelLlm: process.env.SENTINEL_LLM !== "false",
};
