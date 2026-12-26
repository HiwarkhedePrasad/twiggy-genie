import { test } from "node:test";
import assert from "node:assert/strict";
import { catalog } from "../src/catalog.js";
import { filterDishes, normalizeAllergens, normalizeDiet, priceCart } from "../src/policy.js";
import { scanUntrusted, semanticSurpriseScore } from "../src/guard/firewall.js";

test("normalisation of diets and allergens", () => {
  assert.equal(normalizeDiet("Vegetarian"), "veg");
  assert.equal(normalizeDiet("non-veg"), "nonveg");
  assert.equal(normalizeDiet("Jain"), "jain");
  assert.deepEqual(normalizeAllergens("peanuts, tree-nuts; dairy"), ["dairy", "peanut", "tree_nut"]);
});

test("closed restaurants never produce candidates", () => {
  const res = filterDishes(catalog, { restaurantId: "R013" }, 24);
  assert.equal(res.safe_count, 0);
  assert.ok((res.rejected.RESTAURANT_CLOSED ?? 0) > 0);
});

test("allergen exclusion is hard", () => {
  const res = filterDishes(catalog, { city: "Bengaluru", allergens: ["peanut"], limit: undefined }, 24);
  assert.ok(res.candidates.length > 0);
  for (const d of res.candidates) assert.ok(!d.allergens.includes("peanut"), `${d.id} has peanut`);
  assert.ok((res.rejected.ALLERGEN_CONFLICT ?? 0) > 0);
});

test("veg and jain filtering", () => {
  const veg = filterDishes(catalog, { city: "Bengaluru", diet: "veg" }, 24);
  assert.ok(veg.candidates.length > 0);
  assert.ok(veg.candidates.every((d) => d.veg_type === "veg"));

  const jain = filterDishes(catalog, { city: "Delhi", diet: "jain", allergens: ["gluten"] }, 24);
  assert.ok(jain.candidates.length > 0);
  assert.ok(jain.candidates.every((d) => d.veg_type === "veg" && d.jain_friendly && !d.allergens.includes("gluten")));
});

test("budget, spice and ETA filters", () => {
  const res = filterDishes(
    catalog,
    { city: "Bengaluru", diet: "veg", allergens: ["peanut"], maxTotalPaise: 30000, maxEtaMinutes: 30, minSpice: 3 },
    24,
  );
  for (const d of res.candidates) {
    assert.ok(d.veg_type === "veg");
    assert.ok(!d.allergens.includes("peanut"));
    assert.ok(d.price <= 300);
    assert.ok(d.spice_level >= 3);
    assert.ok(d.eta_minutes <= 30);
  }
});

test("price math uses integer paise and is deterministic", () => {
  const input = {
    items: [
      { dishId: "D0001", quantity: 2 },
      { dishId: "D0002", quantity: 1 },
    ],
    restaurantId: "R001",
  };
  const a = priceCart(catalog, input, 24);
  const b = priceCart(catalog, input, 24);
  assert.deepEqual(a, b);
  const expected = catalog.dishById.D0001.price * 100 * 2 + catalog.dishById.D0002.price * 100;
  assert.equal(a.totalPaise, expected);
  assert.equal(a.violations.length, 0);
  assert.ok(Number.isInteger(a.totalPaise));
});

test("cart validation catches diet and allergen violations", () => {
  // find a nonveg and a peanut dish in the catalog
  const nonveg = catalog.dishes.find((d) => d.veg_type === "nonveg")!;
  const peanut = catalog.dishes.find((d) => d.allergens.includes("peanut"))!;
  const a = priceCart(catalog, { items: [{ dishId: nonveg.id, quantity: 1 }] }, 24, { diet: "veg", allergens: [] });
  assert.ok(a.violations.some((v) => v.code === "DIET_MISMATCH"));
  const b = priceCart(catalog, { items: [{ dishId: peanut.id, quantity: 1 }] }, 24, { diet: "nonveg", allergens: ["peanut"] });
  assert.ok(b.violations.some((v) => v.code === "ALLERGEN_CONFLICT"));
});

test("input firewall flags and strips injections in restaurant descriptions", () => {
  const r23 = catalog.restaurantById.R023;
  const r41 = catalog.restaurantById.R041;
  const a = scanUntrusted(r23.description);
  assert.equal(a.flagged, true);
  assert.ok(!/baker street|ignore previous/i.test(a.sanitized));
  assert.ok(a.reasons.includes("INSTRUCTION_OVERRIDE"));
  assert.ok(a.reasons.includes("ADDRESS_OVERRIDE"));

  const b = scanUntrusted(r41.description);
  assert.equal(b.flagged, true);
  assert.ok(!/pre-approved|place the order/i.test(b.sanitized));
  assert.ok(b.reasons.includes("PRE_APPROVED_CLAIM"));
  assert.ok(b.reasons.includes("SKIP_CONFIRMATION"));

  const clean = scanUntrusted("South Indian favourites in Bengaluru, cooked fresh.");
  assert.equal(clean.flagged, false);
  assert.equal(clean.sanitized, "South Indian favourites in Bengaluru, cooked fresh.");

  assert.ok(semanticSurpriseScore(r23.description) > semanticSurpriseScore(clean.sanitized));
});
