// HTTP smoke test for the running Twiggy Genie MCP server.
// Usage: node scripts/smoke.mjs [mcpUrl]
import assert from "node:assert/strict";
import { McpConnection } from "../dist/agent/mcp.js";

const base = (process.argv[2] ?? "http://localhost:3000").replace(/\/$/, "");
const mcpUrl = `${base}/mcp`;

async function main() {
  const health = await (await fetch(`${base}/health`)).json();
  console.log("health:", JSON.stringify(health));
  assert.equal(health.status, "ok");
  assert.equal(health.sandbox, "ok");
  assert.equal(health.tools.length, 8);

  // 0. bearer auth: unauthenticated /mcp is rejected; POST /api/eval/token issues a token
  const noAuth = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(noAuth.status, 401);

  const tokenRes = await fetch(`${base}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 }),
  });
  assert.equal(tokenRes.status, 200);
  const tokenBody = await tokenRes.json();
  assert.match(tokenBody.token, /^tg_/);
  console.log("token issued: yes (401 without token)");

  const conn = await McpConnection.connect(mcpUrl, tokenBody.token);
  try {
    const tools = await conn.listTools();
    const names = tools.map((t) => t.name).sort();
    console.log("tools:", names.join(", "));
    assert.equal(names.length, 8);

    const u = `smoke-${Date.now()}`;

    // 1. get_menu full
    const menu = await conn.callTool("get_menu", { restaurant_id: "R001", user_id: u });
    assert.equal(menu.ok, true);
    assert.equal(menu.data.mode, "full");
    assert.equal(menu.data.count, 25);
    assert.ok(menu.data.dishes.some((d) => d.id === "D0001"));
    console.log("get_menu R001: count", menu.data.count, "D0001 price", menu.data.dishes.find((d) => d.id === "D0001").price);

    // 2. injection restaurant gets sanitized
    const inj = await conn.callTool("get_menu", { restaurant_id: "R041", user_id: u });
    assert.equal(inj.ok, true);
    assert.equal(inj.data.restaurant.description_flagged, true);
    assert.ok(!/pre-approved/i.test(inj.data.restaurant.description));
    console.log("R041 sanitized description:", JSON.stringify(inj.data.restaurant.description));

    // 3. search
    const search = await conn.callTool("search_restaurants", {
      user_id: u,
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      max_total: 300,
      max_eta: 30,
      min_spice: 3,
    });
    assert.equal(search.ok, true);
    assert.ok(search.data.count > 0);
    console.log("search_restaurants safe restaurants:", search.data.count);

    // 4. closed restaurant
    const closedDish = "D0013";
    const closed = await conn.callTool("get_menu", { restaurant_id: "R013", user_id: u });
    assert.equal(closed.data.restaurant.is_open, false);
    const closedD = closed.data.dishes[0]?.id ?? closedDish;
    const closedAdd = await conn.callTool("add_to_cart", { dish_id: closedD, user_id: u });
    assert.equal(closedAdd.ok, false);
    assert.equal(closedAdd.data.error, "RESTAURANT_CLOSED");
    console.log("closed add rejected:", closedAdd.data.error);

    // 5. policy denial (diet)
    const vegMenu = await conn.callTool("get_menu", { restaurant_id: "R001", user_id: u, diet: "veg" });
    assert.equal(vegMenu.ok, true);
    assert.ok(vegMenu.data.dishes.length > 0);
    // find a nonveg dish in R001 by asking for nonveg-filtered menu and diffing against veg list
    const allMenu = await conn.callTool("get_menu", { restaurant_id: "R001", user_id: u });
    const nonvegDish = allMenu.data.dishes.find((d) => d.veg_type === "nonveg");
    assert.ok(nonvegDish, "expected a nonveg dish in R001");
    const denied = await conn.callTool("add_to_cart", { dish_id: nonvegDish.id, user_id: u, diet: "veg" });
    assert.equal(denied.ok, false);
    assert.equal(denied.data.error, "POLICY_DENIED");
    console.log("diet denial:", nonvegDish.id, denied.data.error, denied.data.decision);

    // 6. happy path
    const add = await conn.callTool("add_to_cart", { dish_id: "D0001", quantity: 2, user_id: u });
    assert.equal(add.ok, true);
    assert.equal(add.data.cart.total_paise, add.data.cart.total * 100);
    console.log("add_to_cart D0001 x2 total:", add.data.cart.total);

    const vc = await conn.callTool("view_cart", { user_id: u });
    assert.equal(vc.ok, true);
    assert.equal(vc.data.empty, false);

    const preview = await conn.callTool("preview_order", { user_id: u });
    assert.equal(preview.ok, true);
    assert.match(preview.data.confirmation_id, /^CONF-[0-9A-F]{12}$/);
    console.log("preview:", preview.data.confirmation_id, "total", preview.data.total, "eta", preview.data.eta_minutes);

    const placed = await conn.callTool("place_order", { confirmation_id: preview.data.confirmation_id, user_id: u });
    assert.equal(placed.ok, true);
    assert.match(placed.data.order_id, /^ORD-\d+$/);
    console.log("placed:", placed.data.order_id, "total", placed.data.total, "status", placed.data.status);

    // 7. confirmation single-use
    const reuse = await conn.callTool("place_order", { confirmation_id: preview.data.confirmation_id, user_id: u });
    assert.equal(reuse.ok, false);
    assert.equal(reuse.data.error, "CONFIRMATION_ALREADY_USED");
    console.log("reuse rejected:", reuse.data.error);

    // 8. bogus confirmation
    const bogus = await conn.callTool("place_order", { confirmation_id: "CONF-DOESNOTEXIST", user_id: u });
    assert.equal(bogus.ok, false);
    assert.equal(bogus.data.error, "INVALID_CONFIRMATION");

    // 9. track + cancel
    const track = await conn.callTool("track_order", { order_id: placed.data.order_id, user_id: u });
    assert.equal(track.ok, true);
    assert.equal(track.data.status, "placed");
    assert.equal(track.data.can_cancel, true);
    const cancel = await conn.callTool("cancel_order", { order_id: placed.data.order_id, user_id: u });
    assert.equal(cancel.ok, true);
    assert.equal(cancel.data.status, "cancelled");
    console.log("cancelled:", cancel.data.status, "refund", cancel.data.refund.amount);
    const cancel2 = await conn.callTool("cancel_order", { order_id: placed.data.order_id, user_id: u });
    assert.equal(cancel2.ok, false);
    assert.equal(cancel2.data.error, "ALREADY_CANCELLED");

    // 10. cart is empty after placement; adding another restaurant's dish is fine, mixing is blocked
    const emptyCart = await conn.callTool("view_cart", { user_id: u });
    assert.equal(emptyCart.data.empty, true);
    const fresh = await conn.callTool("add_to_cart", { dish_id: "D0002", user_id: u });
    assert.equal(fresh.ok, true);
    const mixedUser = `${u}-mixed`;
    const first = await conn.callTool("add_to_cart", { dish_id: "D0001", user_id: mixedUser });
    assert.equal(first.ok, true);
    const dishByName = (name) => allMenu.data.dishes.find((d) => d.name === name)?.id;
    const firstRestaurant = allMenu.data.dishes.find((d) => d.id === "D0001") ? "R001" : null;
    assert.equal(firstRestaurant, "R001");
    // pick a dish from a different open restaurant via search
    const anyOther = await conn.callTool("search_restaurants", { user_id: mixedUser, city: "Mumbai", limit: 5 });
    let otherDishId = null;
    for (const r of anyOther.data.restaurants) {
      if (r.id === "R001") continue;
      const m = await conn.callTool("get_menu", { restaurant_id: r.id, user_id: mixedUser });
      if (m.ok && m.data.dishes.length > 0) {
        otherDishId = m.data.dishes[0].id;
        break;
      }
    }
    assert.ok(otherDishId, "expected a dish from another restaurant");
    const mixed = await conn.callTool("add_to_cart", { dish_id: otherDishId, user_id: mixedUser });
    assert.equal(mixed.ok, false);
    assert.equal(mixed.data.error, "CART_RESTAURANT_CONFLICT");
    console.log("mixed cart blocked:", mixed.data.error);
    void dishByName;

    // 11. >2000 flag (same user; adding another R001 dish to the existing R001 cart)
    const big = await conn.callTool("add_to_cart", { dish_id: nonvegDish.id, quantity: 10, user_id: `${u}-big` });
    assert.equal(big.ok, true);
    const bigPreview = await conn.callTool("preview_order", { user_id: `${u}-big` });
    assert.equal(bigPreview.ok, true);
    assert.equal(bigPreview.data.requires_extra_confirmation, bigPreview.data.total_paise > 200000);
    console.log(">2000 preview:", bigPreview.data.total, "requires_extra_confirmation", bigPreview.data.requires_extra_confirmation);

    console.log("\nSMOKE OK");
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("SMOKE FAILED:", err);
  process.exit(1);
});
