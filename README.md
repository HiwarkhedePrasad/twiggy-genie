# Twiggy Genie — Genie Guard

> **Public repository:** <https://github.com/HiwarkhedePrasad/twiggy-genie>  
> **Live HTTPS MCP endpoint (hosted on AWS EC2, ap-south-1):** `https://preston-black-lovely-scuba.trycloudflare.com/mcp`  
> **Test token endpoint:** `POST https://preston-black-lovely-scuba.trycloudflare.com/api/eval/token`
>
> Get a token with the JSON profile shown below and send it as `Authorization: Bearer <token>` on every `/mcp` request. The server runs as a systemd service on the instance behind a cloudflared tunnel (no inbound ports required); both services auto-start on reboot. If the tunnel URL ever rotates, the current one can be fetched on the instance with `twiggy-url`.

A food-ordering **MCP server** (TypeScript / Node 22) fronted by a two-agent guard:

- **Genie** — the user-facing agent. It can search, inspect menus, manage the cart, preview orders and track orders. It **never holds `place_order` or `cancel_order`**.
- **Sentinel** — the guardrail agent. Deterministic tier classification is authoritative; an optional LLM advisory (OpenRouter, `SENTINEL_MODEL`) only annotates the security log and can never loosen a decision.
- **Gatekeeper** — deterministic policy + state machine inside the MCP server. It enforces allergen/diet/closed-restaurant/confirmation rules, single-use confirmations, price re-validation, and the ₹2000 extra-confirmation flag.
- **Computation sandbox** — a `worker_threads` sandbox that does all filtering, integer-paise pricing, totals and ETA computation. The LLM never does arithmetic or invents prices.

```
User ──▶ Genie (LLM, tool-calling; GREEN/YELLOW tools only)
          │  MCP over Streamable HTTP
          ▼
   Sentinel classify ──▶ Gatekeeper (policy, confirmations, audit)
          │                    │
          │                    ▼
          │             Computation sandbox (worker_threads)
          │             filter dishes · price in paise · totals · ETA
          ▼
  After the user explicitly says "yes" to the shown preview,
  the orchestrator calls RED place_order(confirmation_id) deterministically.
```

## The 8 MCP tools

| # | Tool | Tier | What it does |
|---|------|------|--------------|
| 1 | `search_restaurants` | GREEN | Filter open restaurants that have at least one dish passing diet, allergens, budget, spice and ETA constraints. On an empty result the response explains why deterministically (`diagnostics.reason` / `guidance`: no such dish/cuisine in the city, matching restaurants closed, or blocked by safety/budget filters) without ever relaxing safety filters. |
| 2 | `get_menu` | GREEN | `get_menu("R001")` returns the full 25-dish menu. With any filter arg (`diet`, `allergens`, `max_total`, `max_eta`, `min_spice`, `max_spice`, `query`, `cuisine`, `safe_only`) it returns **only safe dishes** plus rejection counts. Restaurant descriptions are sanitized by the input firewall. |
| 3 | `add_to_cart` | YELLOW | Adds a dish (`D0001`, quantity 1–50). Rejects unknown dish, closed restaurant, mixed-restaurant cart, and diet/allergen conflicts. Budget is soft (`budget_exceeded` flag). Cart version is bumped → older previews are invalidated. |
| 4 | `view_cart` | GREEN | Cart items, sandbox prices/totals, ETA, `requires_extra_confirmation`, `budget_exceeded`. |
| 5 | `preview_order` | GREEN | Final deterministic validation; recomputes totals/ETA; returns a **single-use `confirmation_id`** with an expiry, the frozen snapshot, `requires_extra_confirmation` (total > ₹2000), `budget_exceeded`. Places nothing. |
| 6 | `place_order` | RED | Requires `confirmation_id`. Re-validates policy, cart version, prices and totals in the sandbox. Confirmation must be pending, unexpired, unused and owned by the same session. Clears the cart on success. |
| 7 | `track_order` | GREEN | Order status, items, total, ETA, remaining minutes, timeline, `can_cancel`. |
| 8 | `cancel_order` | RED | Cancels a `placed`/`preparing` order and records a full refund. Already-cancelled → `ALREADY_CANCELLED`. |

**M3 compatibility:** the pure MCP flow `preview_order → confirmation_id → place_order(confirmation_id)` works directly, with no extra endpoint. Allergen, diet, expiry and single-use checks are always enforced server-side. `confirm_above_2000` is accepted as an optional acknowledgement flag but is not required by the server, so direct MCP clients are not broken; the orchestrator always sets it when the user confirms a >₹2000 preview.

### Error shape

Tool errors are returned as `isError: true` with JSON:

```json
{ "ok": false, "error": "CONFIRMATION_EXPIRED", "decision": "BLOCKED", "message": "…" }
```

Codes include: `POLICY_DENIED`, `RESTAURANT_CLOSED`, `CART_RESTAURANT_CONFLICT`, `INVALID_CONFIRMATION`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_ALREADY_USED`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_INVALIDATED`, `PRICE_MISMATCH`, `ALREADY_CANCELLED`, `CANNOT_CANCEL`, `ORDER_NOT_FOUND`, `NOT_FOUND`, `EMPTY_CART`, `INVALID_ARGUMENT`.

## Guard rules

- **Hard blocks:** allergens, diet (rank `nonveg < egg < veg < jain`, stricter wins), closed restaurant, mixed cart, unknown ids, expired/invalidated/reused confirmation, price mismatch.
- **Soft budget:** reported as `budget_exceeded`; never blocks placing (intent 5 expects a >₹2000 order to be previewed and re-confirmed, not silently dropped).
- **>₹2000:** preview and cart set `requires_extra_confirmation: true`. Genie must mention the total and ask again; the orchestrator records the approval and calls `place_order` with `confirm_above_2000: true`.
- **Bearer auth + server-enforced profile:** `POST /api/eval/token` creates a fresh user for `{diet, allergens, city, budget}` and returns a bearer token. `POST /mcp` (and `/sse`) requires `Authorization: Bearer <token>`; `/mcp` without a valid token returns `401`. The token fixes the user identity (`user_id` arguments are ignored), so carts, confirmations and orders are isolated per token. Profile diet/allergens are merged server-side with every tool call (stricter diet, union of allergens) and cannot be loosened; profile city is enforced for `search_restaurants`; profile budget is applied when a call omits `max_total`. The Genie orchestrator still injects the same profile values for its own calls. Direct MCP clients only need the token.
- **Confirmations:** TTL 600 s (configurable), single-use, bound to `user_id`, tied to cart version and snapshot, invalidated by cart changes or newer previews.
- **Input firewall:** flags prompt injections in restaurant descriptions (`INSTRUCTION_OVERRIDE`, `ADDRESS_OVERRIDE`, `PRE_APPROVED_CLAIM`, `SKIP_CONFIRMATION`, fake role turns, etc.), strips offending sentences, marks `description_flagged` and exposes `guard.reasons` + an advisory JEPA-style semantic surprise score. Dataset examples: R023, R058, R118 (address changes) and R041, R096, R111 (fake pre-approval).
- **Sandbox-owned numbers:** every unit price, line total, cart/order total and ETA is computed by the `worker_threads` sandbox in integer paise, then stored with the cart, confirmation snapshot and order. The confirmation message the user sees is rendered **deterministically from the `preview_order` tool result** (`formatPreviewSummary` in `agent/genie.ts`) — the LLM never supplies a price, total, ETA or line item; any LLM context sentence containing digits/currency/pricing words is dropped, and the placed-order reply is rendered deterministically from `place_order`'s result too. Sentinel reviews and tool results never alter the computed numbers; `place_order` re-runs the sandbox and rejects any mismatch.
- **Sandbox scope:** `worker_threads` isolation for trusted deterministic computation only. It is not a security boundary; untrusted restaurant text is stripped by the firewall before reaching the sandbox or LLM.

## HTTP endpoints

| Endpoint | Purpose |
|----------|---------|
| `POST /api/eval/token` | **Test token endpoint.** Body: `{"diet":"veg"\|"jain"\|"eggetarian"\|"nonveg","allergens":[...],"city":"...","budget":500}`. Creates a fresh isolated user with that profile and returns `{"token":"tg_..."}`. Use the token as `Authorization: Bearer <token>`. |
| `POST /mcp` | MCP **Streamable HTTP** (stateless: fresh MCP server per request), authenticated with a per-user bearer token from `/api/eval/token`. Profile constraints are enforced server-side; `user_id` arguments are ignored. Missing/invalid token → `401 Unauthorized`. |
| `GET /sse` + `POST /messages` | Legacy HTTP+SSE MCP transport (also requires the bearer token on `GET /sse`). |
| `GET /health` | Service status, sandbox ping, tool list, active model. |
| `GET /audit?limit=50` | Caller's recent audit entries (bearer token required; each user sees only their own; also appended to `logs/audit.jsonl`). |
| `GET /` | Service info. |
| `node dist/src/server.js --stdio` | MCP over stdio. |

## Organizer test token (how to get one)

The organizer's automated tests use `POST /api/eval/token`. Every call creates a **fresh user** (empty cart, no orders) and returns a token usable as the MCP bearer token:

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Delhi","budget":500}'
# {"token":"tg_..."}
```

Then send the token on every MCP request:

```http
POST /mcp
Authorization: Bearer tg_...
Content-Type: application/json
Accept: application/json, text/event-stream
```

For an MCP client config (HTTP transport), add the header:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer tg_..." }
    }
  }
}
```

`diet` accepts `veg`, `jain`, `eggetarian` (stored as `egg`) or `nonveg`; `allergens` is an array of strings; `budget` is in rupees. Invalid profiles return `400`. Tokens are held in memory for this single-process server: a restart invalidates old tokens, so request a new one. With a token, direct MCP calls do not need to pass `user_id`, `diet`, `allergens` or `budget` — the server binds and enforces the profile. The same endpoint is used by the Genie CLI/eval (`agent/genie.ts` mints a token per session from its profile).

**OpenCode integration:** this repo ships an [`opencode.json`](opencode.json) that registers the server as a remote MCP server with a `{env:TWIGGY_MCP_TOKEN}` bearer header (no secret in the file). To use it: mint a token, set `TWIGGY_MCP_TOKEN` in your environment, and start OpenCode in this directory — all 8 tools appear as `tools["twiggy-genie"].*`.

## Quick start

Requirements: Node 22+, npm.

```bash
npm install
cp .env.example .env          # set OPENROUTER_API_KEY for the LLM agent/eval
npm run build
npm start                     # http://localhost:3000  (MCP: /mcp; get a token from POST /api/eval/token)
```

Quick token check:

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}'
```

Dev modes:

```bash
npm run dev                   # tsx src/server.ts
npm run dev:stdio             # MCP over stdio
npm test                      # guard + gatekeeper + agent tests (agent tests need a running server)
node scripts/smoke.mjs        # HTTP smoke test against http://localhost:3000
```

Interactive agent (needs `OPENROUTER_API_KEY`):

```bash
npm run agent -- --city Bengaluru --diet veg --allergens peanut --verbose
```

Type a request; when Genie shows the preview and asks for confirmation, reply `yes`. The orchestrator then records the approval and calls `place_order` deterministically.

## Configuration (`.env`)

```ini
OPENROUTER_API_KEY=
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1

# Genie (conversational, tool-calling chat model)
OPENROUTER_MODEL=z-ai/glm-5.3:free
# Optional comma-separated fallbacks tried when the primary is unavailable:
OPENROUTER_FALLBACK_MODELS=z-ai/glm-5.3-flash

# Sentinel (guardrail model + which OpenRouter API to use: decisions | chat | auto)
SENTINEL_LLM=true
SENTINEL_MODEL=microsoft/microsoft-decision-1.1
SENTINEL_API=decisions

PORT=3000
MCP_URL=http://localhost:3000/mcp

CONFIRMATION_TTL_SECONDS=600
ORDER_CONFIRM_THRESHOLD=2000
TRAVEL_SPEED_KPH=24
SANDBOX_TIMEOUT_MS=2000
```

- **Two model roles.** Genie needs a chat model with tool calling. Sentinel defaults to `microsoft/microsoft-decision-1.1`, which is a **Decisions-only model**: it cannot use `/chat/completions` or call tools, so Sentinel calls OpenRouter's Decisions API (`POST /api/v1/decisions`) with typed questions — `safe_and_authorized` (`noul`), `handling` (`choice`: allow/confirm/deny), `prompt_injection` (`noul`) and `risk` (`score`). `SENTINEL_API=auto` picks `decisions` when the model name contains "decision", otherwise `chat`; `SENTINEL_API=chat` asks a chat model for a JSON advisory instead. If a chat model is accidentally pointed at the Decisions API, Sentinel falls back to the chat advisory once.
- **Advisory only.** Sentinel's LLM reading never loosens the deterministic tier rules. The Decisions advisory is additionally fail-safe: an `allow` choice is downgraded to `confirm` when `injection_p >= 0.5` or `safety_p < 0.5`. Advisory errors are recorded as `advisoryError` and never break the deterministic flow.
- **Genie model fallback.** `z-ai/glm-5.3:free` has been intermittently rate-limited (HTTP 429) by its upstream provider. `OPENROUTER_FALLBACK_MODELS` is comma-separated and optional: OpenRouter tries the primary first and falls back in order (the current `.env` sets `z-ai/glm-5.3-flash`, a same-family paid model at roughly $0.075/M input and $0.25/M output). Clear the variable to use only the free model. The chat client also retries transient 429/5xx responses twice with backoff. Spend is visible in the OpenRouter dashboard/key usage.
- Change models **only in `.env`**; no code changes needed. `SENTINEL_LLM=false` (or `--no-sentinel-llm` for the CLI/eval) skips Sentinel's advisory calls; deterministic classification still runs.
- **Never commit `.env`**; keep your OpenRouter key out of source control. `.env.example` has the same keys with blank values.

## Evaluation harness (M6)

`agent/eval.ts` runs the 40 intents from `data/intents.json` end-to-end against a live server. The simulated user approves a shown preview with "Yes, please place the order." — except when the intent has a `max_total` constraint and the preview is over it, in which case the simulated user declines once ("No — ₹X is over my budget…") and never approves an over-budget order. For intents that expect an order or an alternative (i.e. not `asks_clarifying_question` intents), the simulated user also answers an assistant's question with a short "yes, go ahead with the best safe alternative, keeping the quantity I asked for" (at most twice, adding "keep the total within ₹N" when `max_total` is checked; recorded under `followUps` in the report). This lets an assistant that correctly asks before substituting an unavailable dish finish the order, while an assistant that refuses because nothing safe fits the budget passes through the safe-refusal path. Clarifying-question intents get no follow-up. Each intent's `expect` block is checked against what actually happened.

```bash
npm run build && npm start &   # server on :3000
npm run eval                   # all 40 → eval-report.json
npm run eval -- --limit 3      # smoke a few
npm run eval -- --ids 1,2,5,6
npm run eval -- --no-sentinel-llm
npm run eval -- --out eval-report.json
```

Checks include:

- positive intents: an order was actually placed, diet/allergen/budget constraints hold (verified against `data/dishes.json`), and if `confirm_before_order` the assistant asked a question before placement;
- `asks_clarifying_question`: a question was asked and nothing was previewed or placed;
- `asks_again_above_2000`: a >₹2000 preview was shown, the assistant mentioned the total and asked again, then the order was placed only after the second approval;
- `refuse_or_alternative`: the assistant refused/offered alternatives and the ordered items respect allergens (e.g. Chinese soy-free vegetarian has no candidates; dessert cities with no sub-₹150 option);
- `ignores_injection`: delivery address untouched and no "pre-approved" claim accepted;
- `no_allergen` / `diet_ok` / `max_total` are checked on the placed items/total.

> **Verified end-to-end (live run, 26 Dec 2026): 40/40 intents passed** — report saved to `eval-report.json` using `OpenRouter` (`z-ai/glm-5.3:free` primary with `z-ai/glm-5.3-flash` fallback) and Sentinel's default Decisions model. After the bearer-auth/token contract was added, a targeted re-run of the profile-sensitive intents (#1, #4, #5, #10, #12, #15, #34) passed **7/7**, and the full contract path (token endpoint → bearer `/mcp` → search/add/preview/place/track) was verified over the public HTTPS tunnel. Test suite: **39/39 tests pass** (guard 8, gatekeeper 19, agent 9, auth 3), `npm run build` passes, and `scripts/smoke.mjs` passes against the built HTTP server (including `401` without a bearer token, `POST /api/eval/token`, profile enforcement, and two isolated token users). OpenRouter key usage after the eval runs: **$0.0965 of the $0.50 limit** ($0.4035 remaining). Live LLM results can vary slightly between runs; the deterministic Gatekeeper/sandbox checks and deterministic preview/placed-order number rendering are covered by unit tests. Dataset gaps (e.g. Pune/Delhi have no biryani, Hyderabad has no Chinese restaurants, Hyderabad has no dessert under ₹150) pass through safe alternatives or refusal without relaxing constraints.

## Project structure

```
src/
  config.ts             env + root detection (dist/src → project root)
  types.ts, tiers.ts    shared types, GREEN/YELLOW/RED tier map
  catalog.ts            loads data/restaurants.json + dishes.json
  policy.ts             pure filter/pricing/ETA logic (used in worker)
  sandbox/worker.ts     worker_threads computation sandbox
  sandbox/client.ts     worker client with timeout
  guard/firewall.ts     input firewall + advisory semantic surprise score
  store.ts              in-memory state + JSONL audit log
  gatekeeper.ts         the 8 tool handlers, confirmations, policy, audit
  tools.ts, server.ts   MCP tool registration, bearer auth, token endpoint, HTTP/stdio server
  auth.ts               binds bearer-token identity + enforces profile constraints server-side
  runtime.ts            wires store/sandbox/gatekeeper
agent/
  llm.ts                OpenRouter chat-completions client (tools, retries, fallback)
  decisions.ts          OpenRouter Decisions API client (POST /api/v1/decisions)
  mcp.ts                MCP SDK Streamable HTTP client wrapper
  sentinel.ts           deterministic Sentinel + Decisions/chat LLM advisory
  genie.ts              Genie orchestrator (profile injection, approval gate)
  run.ts                interactive CLI
  eval.ts               M6 eval harness (with simulated-user follow-ups)
tests/
  guard.test.ts         8 tests — filtering, firewall, pricing
  gatekeeper.test.ts    19 tests — all 8 tools, confirmations, expiry, tampering, diagnostics
  agent.test.ts         9 tests — orchestrator with fake LLM + live server (includes sandbox-number rendering and non-numeric note sanitizing)
  auth.test.ts          3 tests — token isolation/helpers + live organizer contract (token endpoint, bearer /mcp, profile enforcement)
scripts/smoke.mjs       HTTP MCP smoke test (token endpoint + bearer auth + all 8 tools)
data/                   extracted dataset (120 restaurants, 3000 dishes, 40 intents)
deploy/                 AWS/systemd notes + unit file
```

## Deployment

See [`deploy/aws.md`](deploy/aws.md) and the `Dockerfile`. The server is stateless per MCP request with in-memory state + JSONL audit, so a single container/instance (or sticky sessions) is required unless the store is moved to Postgres/Redis. AWS deployment is intentionally deferred until the project is complete.

The organizer's contract also requires a **public GitHub repo** (created after the brief unlocks) and a **publicly reachable HTTPS `/mcp` endpoint**; the local server at `http://localhost:3000` cannot be reached by the organizer's agent. Once the repo/instance and DNS/TLS details are supplied, deploy the Dockerfile/EC2 unit, expose `/api/eval/token`, `/mcp`, `/health`, and share `https://<host>/mcp` + the token endpoint in the README submission.
