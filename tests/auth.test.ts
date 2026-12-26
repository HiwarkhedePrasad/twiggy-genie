/**
 * Organizer/eval contract tests:
 *  - POST /api/eval/token creates fresh isolated users and returns bearer tokens.
 *  - /mcp requires a valid bearer token.
 *  - Token profiles are enforced server-side on tool calls.
 *  - Pure binding helpers merge constraints without ever loosening safety.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { Store } from "../src/store.js";
import { applyAuthProfile } from "../src/auth.js";
import { McpConnection } from "../agent/mcp.js";

test("Store issues fresh isolated users and resolves bearer tokens", () => {
  const store = new Store({ confirmationTtlMs: 60_000 });
  const a = store.issueEvalToken({ diet: "veg", allergens: ["peanut"], city: "Delhi", budgetPaise: 50_000 });
  const b = store.issueEvalToken({ diet: "veg", allergens: ["peanut"], city: "Delhi", budgetPaise: 50_000 });
  assert.match(a.token, /^tg_[0-9a-f]{48}$/);
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.userId, b.userId);

  const ra = store.resolveEvalToken(a.token);
  assert.ok(ra);
  assert.equal(ra.userId, a.userId);
  assert.deepEqual(ra.profile, { diet: "veg", allergens: ["peanut"], city: "Delhi", budgetPaise: 50_000 });
  assert.equal(store.resolveEvalToken("tg_not-a-real-token"), undefined);

  store.user(a.userId).cart.items.push({ dishId: "D0001", quantity: 1 });
  assert.equal(store.user(b.userId).cart.items.length, 0, "each token must own an independent cart");
});

test("applyAuthProfile binds the user and never loosens profile safety", () => {
  const auth = {
    userId: "eval-user-1",
    profile: { diet: "veg", allergens: ["peanut"], city: "Delhi", budgetPaise: 50_000 },
  };

  const search = applyAuthProfile(
    "search_restaurants",
    { user_id: "someone-else", city: "Mumbai", diet: "nonveg", allergens: [], budget: 9999 },
    auth,
  );
  assert.equal(search.user_id, "eval-user-1");
  assert.equal(search.city, "Delhi");
  assert.equal(search.diet, "veg");
  assert.deepEqual(search.allergens, ["peanut"]);

  const noBudget = applyAuthProfile("add_to_cart", { dish_id: "D0001", diet: "nonveg" }, auth);
  assert.equal(noBudget.user_id, "eval-user-1");
  assert.equal(noBudget.diet, "veg");
  assert.deepEqual(noBudget.allergens, ["peanut"]);
  assert.equal(noBudget.max_total, 500);

  const extraAllergen = applyAuthProfile("add_to_cart", { dish_id: "D0001", allergens: ["dairy"] }, auth);
  assert.deepEqual(extraAllergen.allergens, ["dairy", "peanut"]);

  const track = applyAuthProfile("track_order", { user_id: "other", order_id: "ORD-1001" }, auth);
  assert.equal(track.user_id, "eval-user-1");
});

let serverUp = false;
try {
  const res = await fetch(`${config.mcpUrl.replace(/\/mcp\/?$/, "")}/health`);
  serverUp = res.ok;
} catch {
  serverUp = false;
}
const skip = serverUp ? false : `MCP server not reachable at ${config.mcpUrl} (start it with npm run dev)`;

async function mintToken(profile: Record<string, unknown>): Promise<{ status: number; token?: string; body: any }> {
  const base = config.mcpUrl.replace(/\/mcp\/?$/, "");
  const res = await fetch(`${base}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(profile),
  });
  const body = await res.json();
  return { status: res.status, token: body.token, body };
}

test("organizer contract: token endpoint, bearer /mcp auth, and profile enforcement", { skip }, async () => {
  const base = config.mcpUrl.replace(/\/mcp\/?$/, "");

  // Invalid profiles are rejected; eggetarian is accepted as a diet value.
  const bad = await mintToken({ diet: "unknown", allergens: [], city: "Delhi", budget: 500 });
  assert.equal(bad.status, 400);
  const vegan = await mintToken({ diet: "vegan", allergens: [], city: "Delhi", budget: 500 });
  assert.equal(vegan.status, 400);
  const egg = await mintToken({ diet: "eggetarian", allergens: ["egg"], city: "Bengaluru", budget: 400 });
  assert.equal(egg.status, 200);
  assert.match(egg.token ?? "", /^tg_/);

  // /mcp rejects missing and invalid bearer tokens.
  const mcpInit = {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  };
  assert.equal((await fetch(config.mcpUrl, mcpInit)).status, 401);
  assert.equal(
    (await fetch(config.mcpUrl, { ...mcpInit, headers: { ...mcpInit.headers, authorization: "Bearer tg_invalid" } })).status,
    401,
  );
  assert.equal((await fetch(`${base}/audit`)).status, 401);

  // Common city aliases are canonicalized for the profile.
  const alias = await mintToken({ diet: "nonveg", allergens: [], city: "bangalore", budget: 500 });
  const connAlias = await McpConnection.connect(config.mcpUrl, alias.token);
  try {
    const aliasSearch = await connAlias.callTool("search_restaurants", {});
    assert.equal(aliasSearch.data.applied_constraints.city, "Bengaluru");
  } finally {
    await connAlias.close();
  }

  const profile = { diet: "veg", allergens: ["peanut"], city: "Delhi", budget: 500 };
  const a = await mintToken(profile);
  const b = await mintToken(profile);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notEqual(a.token, b.token);

  const connA = await McpConnection.connect(config.mcpUrl, a.token);
  const connB = await McpConnection.connect(config.mcpUrl, b.token);
  try {
    // Profile city/diet/allergens/budget are enforced even when no args are sent.
    const search = await connA.callTool("search_restaurants", {});
    assert.equal(search.ok, true);
    assert.equal(search.data.applied_constraints.city, "Delhi");
    assert.equal(search.data.applied_constraints.diet, "veg");
    assert.deepEqual(search.data.applied_constraints.allergens, ["peanut"]);
    assert.equal(search.data.applied_constraints.max_total, 500);

    // A nonveg dish is denied even if the caller tries to relax diet/allergens.
    const denied = await connA.callTool("add_to_cart", { dish_id: "D0002", diet: "nonveg", allergens: [] });
    assert.equal(denied.ok, false);
    assert.equal(denied.data.error, "POLICY_DENIED");

    // Fresh tokens get isolated carts; user_id arguments cannot cross users.
    const added = await connA.callTool("add_to_cart", { dish_id: "D0001", user_id: "not-my-id" });
    assert.equal(added.ok, true);
    const cartA = await connA.callTool("view_cart", {});
    assert.equal(cartA.data.empty, false);
    const cartB = await connB.callTool("view_cart", {});
    assert.equal(cartB.data.empty, true);

    // Pure MCP flow works with bearer auth: preview -> confirmation -> place.
    const preview = await connA.callTool("preview_order", {});
    assert.equal(preview.ok, true);
    assert.match(preview.data.confirmation_id, /^CONF-/);
    const placed = await connA.callTool("place_order", { confirmation_id: preview.data.confirmation_id });
    assert.equal(placed.ok, true);
    assert.match(placed.data.order_id, /^ORD-\d+$/);
    const tracked = await connA.callTool("track_order", { order_id: placed.data.order_id });
    assert.equal(tracked.ok, true);
  } finally {
    await connA.close();
    await connB.close();
  }
  void base;
});
