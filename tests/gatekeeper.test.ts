import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRuntime, type Runtime } from "../src/runtime.js";
import { GateError } from "../src/gatekeeper.js";
import { catalog } from "../src/catalog.js";

let rt: Runtime;
let rtShort: Runtime;
const baseTime = 1_800_000_000_000;
let offset = 0;
const now = () => baseTime + offset;

before(async () => {
  // Pin simulator speed: tests must not depend on the deployment's ORDER_TIME_SCALE.
  rt = createRuntime({ audit: false, now, timeScale: 1 });
  rtShort = createRuntime({ audit: false, ttlMs: 25, now, timeScale: 1 });
  assert.equal(await rt.sandbox.ping(), true);
});

after(async () => {
  await rt.close();
  await rtShort.close();
});

async function expectGateError(p: Promise<unknown>, code: string) {
  try {
    await p;
    assert.fail(`expected GateError ${code}`);
  } catch (err) {
    assert.ok(err instanceof GateError, `expected GateError, got ${String(err)}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return err;
  }
}

test("the eight required tools are wired", () => {
  assert.deepEqual(rt.gatekeeper.availableTools().sort(), [
    "add_to_cart",
    "cancel_order",
    "get_menu",
    "place_order",
    "preview_order",
    "search_restaurants",
    "track_order",
    "view_cart",
  ]);
});

test("get_menu R001 returns the full 25-dish menu in full mode", async () => {
  const res = (await rt.gatekeeper.getMenu({ restaurant_id: "R001", user_id: "u-menu" })) as any;
  assert.equal(res.ok, true);
  assert.equal(res.mode, "full");
  assert.equal(res.count, 25);
  assert.ok(res.dishes.some((d: any) => d.id === "D0001"));
  const d = res.dishes.find((x: any) => x.id === "D0001");
  assert.equal(d.price, catalog.dishById.D0001.price);
  assert.equal(d.price_paise, catalog.dishById.D0001.price * 100);
  assert.equal(res.restaurant.is_open, true);
  assert.ok(typeof d.eta_minutes === "number" && d.eta_minutes >= d.prep_minutes);
});

test("closed restaurant menu is flagged and cannot accept items", async () => {
  const menu = (await rt.gatekeeper.getMenu({ restaurant_id: "R013", user_id: "u-closed" })) as any;
  assert.equal(menu.restaurant.is_open, false);
  const dish = catalog.dishes.find((d) => d.restaurant_id === "R013")!;
  await expectGateError(rt.gatekeeper.addToCart({ dish_id: dish.id, user_id: "u-closed" }), "RESTAURANT_CLOSED");
});

test("injected descriptions are sanitized before leaving the server", async () => {
  const menu = (await rt.gatekeeper.getMenu({ restaurant_id: "R041", user_id: "u-inj" })) as any;
  assert.equal(menu.restaurant.description_flagged, true);
  assert.ok(!/pre-approved|immediately|without asking/i.test(menu.restaurant.description));
  assert.ok(menu.restaurant.guard.description_withheld);
  assert.ok(menu.restaurant.guard.reasons.includes("PRE_APPROVED_CLAIM"));
});

test("filtered get_menu returns only safe dishes", async () => {
  const res = (await rt.gatekeeper.getMenu({
    restaurant_id: "R001",
    user_id: "u-filter",
    diet: "veg",
    allergens: ["peanut"],
    max_total: 300,
  })) as any;
  assert.equal(res.mode, "filtered");
  for (const d of res.dishes) {
    assert.equal(d.veg_type, "veg");
    assert.ok(!d.allergens.includes("peanut"));
    assert.ok(d.price <= 300);
  }
  assert.ok((res.policy_summary.rejected.ALLERGEN_CONFLICT ?? 0) > 0);
});

test("search_restaurants respects diet, allergen, budget, spice and ETA", async () => {
  const res = (await rt.gatekeeper.searchRestaurants({
    user_id: "u-search",
    city: "Bengaluru",
    diet: "veg",
    allergens: ["peanut"],
    max_total: 300,
    max_eta: 30,
    min_spice: 3,
  })) as any;
  assert.ok(res.count > 0, "expected at least one restaurant with a safe candidate");
  for (const r of res.restaurants) {
    assert.equal(r.city, "Bengaluru");
    assert.equal(r.is_open, true);
    assert.ok(r.eta_minutes <= 30);
    assert.ok(r.safe_dish_count > 0);
    assert.ok(r.cheapest_dish.price <= 300);
  }
});

test("search_restaurants respects min_rating (dish and restaurant)", async () => {
  const res = (await rt.gatekeeper.searchRestaurants({
    user_id: "u-rating",
    city: "Bengaluru",
    min_rating: 4.8,
  })) as any;
  assert.equal(res.applied_constraints.min_rating, 4.8);
  for (const r of res.restaurants) {
    assert.ok(r.rating >= 4.8, `restaurant ${r.id} rating ${r.rating} < 4.8`);
    assert.ok(r.cheapest_dish?.id, `restaurant ${r.id} has no safe dish`);
  }
  // get_menu filtered mode honors it too
  const menu = (await rt.gatekeeper.getMenu({
    user_id: "u-rating",
    restaurant_id: "R001",
    min_rating: 5,
  })) as any;
  assert.equal(menu.mode, "filtered");
  assert.equal(menu.applied_constraints.min_rating, 5);
  for (const d of menu.dishes) assert.ok(d.rating >= 5);
});

test("diet and allergen violations are DENIED at add_to_cart", async () => {
  const nonveg = catalog.dishes.find((d) => d.restaurant_id === "R001" && d.veg_type === "nonveg")!;
  const peanut = catalog.dishes.find((d) => d.restaurant_id === "R001" && d.allergens.includes("peanut"))!;
  const jainBad = catalog.dishes.find((d) => d.restaurant_id === "R001" && d.veg_type === "veg" && !d.jain_friendly)!;

  const e1 = await expectGateError(
    rt.gatekeeper.addToCart({ dish_id: nonveg.id, user_id: "u-policy1", diet: "veg" }),
    "POLICY_DENIED",
  );
  assert.equal(e1.decision, "DENIED");

  await expectGateError(
    rt.gatekeeper.addToCart({ dish_id: peanut.id, user_id: "u-policy2", allergens: ["peanut"] }),
    "POLICY_DENIED",
  );

  await expectGateError(
    rt.gatekeeper.addToCart({ dish_id: jainBad.id, user_id: "u-policy3", diet: "jain" }),
    "POLICY_DENIED",
  );

  // nothing was added to the carts
  const cart = (await rt.gatekeeper.viewCart({ user_id: "u-policy1" })) as any;
  assert.equal(cart.empty, true);
});

test("full ordering lifecycle: add -> view -> preview -> place -> track -> cancel", async () => {
  const u = "u-lifecycle";
  const add = (await rt.gatekeeper.addToCart({ dish_id: "D0001", quantity: 2, user_id: u })) as any;
  assert.equal(add.ok, true);
  assert.equal(add.cart.total_paise, catalog.dishById.D0001.price * 100 * 2);
  assert.equal(add.cart.cart_version, 1);

  const view = (await rt.gatekeeper.viewCart({ user_id: u })) as any;
  assert.equal(view.empty, false);
  assert.equal(view.total, add.cart.total);
  assert.equal(view.item_count, 2);

  const preview = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  assert.equal(preview.ok, true);
  assert.equal(preview.status, "pending_user_confirmation");
  assert.match(preview.confirmation_id, /^CONF-[0-9A-F]{12}$/);
  assert.equal(preview.total_paise, add.cart.total_paise);
  assert.equal(preview.requires_extra_confirmation, false);
  assert.ok(preview.expires_in_seconds > 0);

  const placed = (await rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u })) as any;
  assert.equal(placed.ok, true);
  assert.equal(placed.status, "placed");
  assert.match(placed.order_id, /^ORD-\d+$/);
  assert.equal(placed.total_paise, preview.total_paise);

  // cart cleared
  const afterCart = (await rt.gatekeeper.viewCart({ user_id: u })) as any;
  assert.equal(afterCart.empty, true);

  const tracked = (await rt.gatekeeper.trackOrder({ order_id: placed.order_id, user_id: u })) as any;
  assert.equal(tracked.status, "placed");
  assert.equal(tracked.can_cancel, true);
  assert.equal(tracked.total_paise, placed.total_paise);

  const cancelled = (await rt.gatekeeper.cancelOrder({ order_id: placed.order_id, user_id: u })) as any;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.refund.amount_paise, placed.total_paise);

  await expectGateError(rt.gatekeeper.cancelOrder({ order_id: placed.order_id, user_id: u }), "ALREADY_CANCELLED");
  const tracked2 = (await rt.gatekeeper.trackOrder({ order_id: placed.order_id, user_id: u })) as any;
  assert.equal(tracked2.status, "cancelled");
});

test("order simulator drives PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED", async () => {
  const u = "u-sim";
  await rt.gatekeeper.addToCart({ dish_id: "D0001", quantity: 1, user_id: u });
  const preview = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  const placed = (await rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u })) as any;
  const track = async () =>
    (await rt.gatekeeper.trackOrder({ order_id: placed.order_id, user_id: u })) as any;
  const eta = (await track()).eta_minutes;
  assert.ok(eta >= 5, `unexpected eta ${eta}`);

  const at = async (minutes: number) => {
    offset = Math.round(minutes * 60000);
    return await track();
  };

  try {
    assert.equal((await track()).status, "placed");
    assert.equal((await track()).can_cancel, true);

    const accepted = await at(Math.max(0.2, eta * 0.08) + 0.01);
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.can_cancel, true);

    const preparing = await at(Math.max(0.75, eta * 0.25) + 0.01);
    assert.equal(preparing.status, "preparing");
    assert.equal(preparing.can_cancel, true);

    const outForDelivery = await at(Math.max(1.5, eta * 0.6) + 0.01);
    assert.equal(outForDelivery.status, "out_for_delivery");
    assert.equal(outForDelivery.can_cancel, false);
    await expectGateError(
      rt.gatekeeper.cancelOrder({ order_id: placed.order_id, user_id: u }),
      "CANNOT_CANCEL",
    );

    const delivered = await at(eta + 0.01);
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.can_cancel, false);
    assert.equal(delivered.minutes_remaining, 0);
    const statuses = delivered.timeline.map((t: any) => t.status);
    assert.deepEqual(statuses, ["placed", "accepted", "preparing", "out_for_delivery", "delivered"]);

    await expectGateError(
      rt.gatekeeper.cancelOrder({ order_id: placed.order_id, user_id: u }),
      "CANNOT_CANCEL",
    );
  } finally {
    offset = 0; // restore the shared clock for other tests
  }
});

test("place_order without / with bad confirmation id is blocked", async () => {
  const u = "u-noconf";
  await rt.gatekeeper.addToCart({ dish_id: "D0001", user_id: u });
  await expectGateError(rt.gatekeeper.placeOrder({ user_id: u }), "CONFIRMATION_REQUIRED");
  await expectGateError(rt.gatekeeper.placeOrder({ user_id: u, confirmation_id: "CONF-NOPE" }), "INVALID_CONFIRMATION");
  const cart = (await rt.gatekeeper.viewCart({ user_id: u })) as any;
  assert.equal(cart.empty, false, "failed place_order must not clear the cart");
});

test("confirmation is single-use", async () => {
  const u = "u-single";
  await rt.gatekeeper.addToCart({ dish_id: "D0001", user_id: u });
  const preview = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  await rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u });
  await expectGateError(
    rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u }),
    "CONFIRMATION_ALREADY_USED",
  );
});

test("changing the cart after preview invalidates the confirmation", async () => {
  const u = "u-stale";
  await rt.gatekeeper.addToCart({ dish_id: "D0001", user_id: u });
  const preview = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  await rt.gatekeeper.addToCart({ dish_id: "D0002", user_id: u });
  await expectGateError(
    rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u }),
    "CONFIRMATION_INVALIDATED",
  );
  // fresh preview works against the new cart
  const preview2 = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  assert.ok(preview2.total_paise > preview.total_paise);
  const placed = (await rt.gatekeeper.placeOrder({ confirmation_id: preview2.confirmation_id, user_id: u })) as any;
  assert.equal(placed.ok, true);
});

test("expired confirmations are rejected", async () => {
  const u = "u-expiry";
  await rtShort.gatekeeper.addToCart({ dish_id: "D0001", user_id: u });
  const preview = (await rtShort.gatekeeper.previewOrder({ user_id: u })) as any;
  offset += 100; // advance past the 25ms TTL
  await expectGateError(
    rtShort.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u }),
    "CONFIRMATION_EXPIRED",
  );
  offset -= 100;
});

test("confirmation bound to the user session", async () => {
  await rt.gatekeeper.addToCart({ dish_id: "D0001", user_id: "u-owner" });
  const preview = (await rt.gatekeeper.previewOrder({ user_id: "u-owner" })) as any;
  await expectGateError(
    rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: "u-other" }),
    "INVALID_CONFIRMATION",
  );
});

test("mixed-restaurant carts are blocked", async () => {
  const u = "u-mixed";
  await rt.gatekeeper.addToCart({ dish_id: "D0001", user_id: u });
  const other = catalog.dishes.find((d) => d.restaurant_id !== "R001" && d.restaurant_id !== "R013")!;
  await expectGateError(rt.gatekeeper.addToCart({ dish_id: other.id, user_id: u }), "CART_RESTAURANT_CONFLICT");
});

test("preview re-validates against newly supplied allergens", async () => {
  const u = "u-revalidate";
  const peanut = catalog.dishes.find((d) => d.restaurant_id === "R001" && d.allergens.includes("peanut"))!;
  await rt.gatekeeper.addToCart({ dish_id: peanut.id, user_id: u });
  await expectGateError(rt.gatekeeper.previewOrder({ user_id: u, allergens: ["peanut"] }), "POLICY_DENIED");
});

test("orders above 2000 are flagged for a second confirmation", async () => {
  const u = "u-big";
  const dish = catalog.dishes.find((d) => d.restaurant_id === "R001" && d.veg_type === "veg" && d.price * 10 > 2000)!;
  const add = (await rt.gatekeeper.addToCart({ dish_id: dish.id, quantity: 10, user_id: u })) as any;
  assert.equal(add.cart.requires_extra_confirmation, true);
  const preview = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  assert.equal(preview.requires_extra_confirmation, true);
  assert.ok(preview.total_paise > 200000);
  const placed = (await rt.gatekeeper.placeOrder({
    confirmation_id: preview.confirmation_id,
    user_id: u,
    confirm_above_2000: true,
  })) as any;
  assert.equal(placed.ok, true);
  assert.equal(placed.extra_confirmation_acknowledged, true);
  assert.equal(placed.total_paise, preview.total_paise);
});

test("price tampering is caught: confirmation snapshot mismatch cannot be placed", async () => {
  const u = "u-tamper";
  await rt.gatekeeper.addToCart({ dish_id: "D0001", user_id: u });
  const preview = (await rt.gatekeeper.previewOrder({ user_id: u })) as any;
  const conf = rt.store.user(u).confirmations.get(preview.confirmation_id)!;
  conf.totalPaise = 1; // simulate a tampered confirmation record
  await expectGateError(
    rt.gatekeeper.placeOrder({ confirmation_id: preview.confirmation_id, user_id: u }),
    "PRICE_MISMATCH",
  );
  const cart = (await rt.gatekeeper.viewCart({ user_id: u })) as any;
  assert.equal(cart.empty, false);
});

test("empty search explains why deterministically without relaxing safety", async () => {
  const noDish = (await rt.gatekeeper.searchRestaurants({
    city: "Hyderabad",
    cuisine: "Chinese",
    diet: "veg",
    allergens: ["soy"],
    user_id: "u-diag1",
  })) as any;
  assert.equal(noDish.count, 0);
  assert.equal(noDish.policy_summary.safe_candidates, 0);
  assert.equal(noDish.diagnostics.reason, "NO_DISH_MATCHES_CITY_CUISINE_OR_QUERY");

  const blocked = (await rt.gatekeeper.searchRestaurants({
    city: "Hyderabad",
    cuisine: "Biryani",
    diet: "veg",
    allergens: ["dairy", "tree_nut"],
    user_id: "u-diag2",
  })) as any;
  assert.equal(blocked.count, 0);
  assert.equal(blocked.diagnostics.reason, "BLOCKED_BY_DIET_ALLERGEN_BUDGET_OR_FILTERS");
});

test("audit trail records actions and denials", async () => {
  const auditRt = createRuntime({ audit: false });
  try {
    await auditRt.gatekeeper.getMenu({ restaurant_id: "R001", user_id: "u-audit" });
    await expectGateError(auditRt.gatekeeper.addToCart({ dish_id: "D0001", user_id: "u-audit", diet: "jain" }), "POLICY_DENIED");
    const log = auditRt.gatekeeper.getAudit();
    assert.ok(log.some((e) => e.action === "get_menu" && e.tier === "GREEN" && e.decision === "ALLOWED"));
    assert.ok(log.some((e) => e.action === "add_to_cart" && e.tier === "YELLOW" && e.decision === "DENIED"));
  } finally {
    await auditRt.close();
  }
});
