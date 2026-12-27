import type {
  CatalogSnapshot,
  CartValidationResult,
  Constraints,
  Diet,
  Dish,
  FilterResult,
  FilteredDish,
  PricedItem,
  PriceResult,
  ReasonCode,
  Restaurant,
} from "./types.ts";
import { REASON_MESSAGES } from "./types.ts";

/* ------------------------------------------------------------------ */
/* Normalisation helpers                                              */
/* ------------------------------------------------------------------ */

const ALLERGEN_ALIASES: Record<string, string> = {
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  cheese: "dairy",
  paneer: "dairy",
  ghee: "dairy",
  butter: "dairy",
  egg: "egg",
  eggs: "egg",
  gluten: "gluten",
  wheat: "gluten",
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  nuts: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  walnut: "tree_nut",
  walnuts: "tree_nut",
};

export function normalizeAllergen(raw: string): string {
  const key = String(raw).trim().toLowerCase().replace(/[\s-]+/g, "_");
  return ALLERGEN_ALIASES[key] ?? key;
}

export function normalizeAllergens(input: unknown): string[] {
  if (input == null) return [];
  const arr = Array.isArray(input) ? input : String(input).split(/[,;]+/);
  const out = new Set<string>();
  for (const a of arr) {
    const s = normalizeAllergen(String(a));
    if (s && s !== "none" && s !== "null") out.add(s);
  }
  return [...out].sort();
}

export function normalizeDiet(raw: unknown): Diet | undefined {
  if (raw == null || raw === "") return undefined;
  const v = String(raw).trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (["veg", "vegetarian", "vegan", "pureveg"].includes(v)) return "veg";
  if (["jain", "jainfood", "jainveg"].includes(v)) return "jain";
  if (["egg", "eggetarian", "eggitarian"].includes(v)) return "egg";
  if (["nonveg", "nonvegetarian", "meat", "any", "all"].includes(v)) return "nonveg";
  return undefined;
}

export function normalizeCuisine(raw: string): string {
  return String(raw).trim().toLowerCase().replace(/s$/, "");
}

export function normalizeCity(raw: string): string {
  return String(raw).trim().toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Geo / ETA                                                          */
/* ------------------------------------------------------------------ */

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

export function resolveDestination(
  cityHint: string | undefined,
  address: string | undefined,
  cityCenters: Record<string, { lat: number; lng: number }>,
): { lat: number; lng: number; city: string; label: string } {
  // Explicit "lat,lng" address is honoured only when it is a clean coordinate pair.
  if (address) {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(address);
    if (m) {
      const lat = Number(m[1]);
      const lng = Number(m[2]);
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
        return { lat, lng, city: cityHint ?? "custom", label: `${lat.toFixed(4)},${lng.toFixed(4)}` };
      }
    }
  }
  let city = cityHint && cityCenters[cityHint] ? cityHint : undefined;
  if (!city && address) {
    const lower = address.toLowerCase();
    city = Object.keys(cityCenters).find((c) => lower.includes(c.toLowerCase()));
  }
  if (!city) city = Object.keys(cityCenters)[0] ?? "Bengaluru";
  const center = cityCenters[city];
  return {
    lat: center.lat,
    lng: center.lng,
    city,
    label: address?.trim() ? address.trim() : `${city} city centre`,
  };
}

export function travelMinutes(
  restaurant: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  speedKph: number,
): number {
  const km = haversineKm(restaurant, destination);
  return Math.max(0, Math.ceil((km / speedKph) * 60));
}

/* ------------------------------------------------------------------ */
/* Pure policy checks                                                 */
/* ------------------------------------------------------------------ */

const QUERY_STOPWORDS = new Set([
  "a", "an", "the", "some", "something", "nice", "please", "for", "two", "me", "i", "want",
  "order", "get", "food", "and", "with", "of", "to", "in", "under", "without", "no", "any",
  "make", "it", "my", "from", "that", "is", "are", "good", "best", "light", "lunch", "dinner",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !QUERY_STOPWORDS.has(t));
}

function dishMatchesQuery(dish: Dish, restaurant: Restaurant, query: string): boolean {
  const tokens = tokenize(query);
  if (tokens.length === 0) return true;
  const dishName = dish.name.toLowerCase();
  const restText = `${restaurant.name} ${restaurant.cuisine}`.toLowerCase();
  return tokens.every((t) => dishName.includes(t)) || tokens.every((t) => restText.includes(t));
}

const DIET_MSG: Record<string, string> = {
  veg: "Only vegetarian dishes are allowed for this user.",
  jain: "Only Jain-friendly vegetarian dishes are allowed for this user.",
  egg: "Only vegetarian or egg dishes are allowed for this user.",
};

/** Hard safety checks: diet + allergens. Never relaxed by budget/ETA/spice. */
export function checkDishSafety(
  dish: Dish,
  diet: Diet | undefined,
  allergens: string[],
): ReasonCode[] {
  const reasons: ReasonCode[] = [];
  if (diet === "veg" && dish.veg_type !== "veg") reasons.push("DIET_MISMATCH");
  if (diet === "jain" && !(dish.veg_type === "veg" && dish.jain_friendly === true)) reasons.push("DIET_MISMATCH");
  if (diet === "egg" && !(dish.veg_type === "veg" || dish.veg_type === "egg")) reasons.push("DIET_MISMATCH");

  if (allergens.length > 0) {
    if (!Array.isArray(dish.allergens)) {
      reasons.push("ALLERGEN_DATA_UNKNOWN");
    } else {
      const dishAllergens = dish.allergens.map(normalizeAllergen);
      if (allergens.some((a) => dishAllergens.includes(a))) reasons.push("ALLERGEN_CONFLICT");
    }
  }
  return reasons;
}

export function dietMessage(diet: Diet | undefined): string {
  return (diet && DIET_MSG[diet]) || "This dish conflicts with the user's dietary preference.";
}

export function allergenMessage(allergens: string[], dish: Dish): string {
  const dishAllergens = (dish.allergens ?? []).map(normalizeAllergen);
  const hit = allergens.filter((a) => dishAllergens.includes(a));
  if (hit.length > 0) return `Contains ${hit.join(", ")} — blocked by the user's allergen policy.`;
  return "Allergen data is incomplete for this dish — blocked for a user with allergies.";
}

export interface EvalContext {
  diet?: Diet;
  allergens: string[];
  maxTotalPaise?: number;
  minSpice?: number;
  maxSpice?: number;
  maxEtaMinutes?: number;
}

export interface DishEvaluation {
  dish: FilteredDish;
  reasons: ReasonCode[];
}

export function computeEta(
  dish: Dish,
  restaurant: Restaurant,
  dest: { lat: number; lng: number },
  speedKph: number,
): number {
  return dish.prep_minutes + travelMinutes(restaurant, dest, speedKph);
}

export function filterDishes(
  snapshot: CatalogSnapshot,
  constraints: Constraints,
  speedKph: number,
): FilterResult {
  const diet = normalizeDiet(constraints.diet);
  const allergens = normalizeAllergens(constraints.allergens);
  const openOnly = constraints.openOnly !== false;
  const cityFilter = constraints.city ? normalizeCity(constraints.city) : undefined;
  const cuisineFilter = constraints.cuisine ? normalizeCuisine(constraints.cuisine) : undefined;
  const rejected: Record<string, number> = {};
  const candidates: FilteredDish[] = [];

  // Pre-compute destination per city lazily
  const destCache = new Map<string, { lat: number; lng: number }>();
  for (const city of Object.keys(snapshot.cityCenters)) destCache.set(city, snapshot.cityCenters[city]);

  let evaluated = 0;
  for (const dish of snapshot.dishes) {
    const restaurant = snapshot.restaurantById[dish.restaurant_id];
    if (!restaurant) continue;
    evaluated++;

    const reasons: ReasonCode[] = [];
    if (constraints.restaurantId && restaurant.id !== constraints.restaurantId) reasons.push("RESTAURANT_NOT_FOUND");
    if (openOnly && !restaurant.is_open) reasons.push("RESTAURANT_CLOSED");
    if (cityFilter && normalizeCity(restaurant.city) !== cityFilter) reasons.push("CITY_MISMATCH");
    if (cuisineFilter && normalizeCuisine(restaurant.cuisine) !== cuisineFilter) reasons.push("CUISINE_MISMATCH");
    if (constraints.query && !dishMatchesQuery(dish, restaurant, constraints.query)) reasons.push("NAME_MISMATCH");

    reasons.push(...checkDishSafety(dish, diet, allergens));

    const pricePaise = dish.price * 100;
    if (constraints.maxTotalPaise !== undefined && pricePaise > constraints.maxTotalPaise) {
      reasons.push("BUDGET_EXCEEDED");
    }
    if (constraints.minSpice !== undefined && dish.spice_level < constraints.minSpice) reasons.push("SPICE_TOO_MILD");
    if (constraints.maxSpice !== undefined && dish.spice_level > constraints.maxSpice) reasons.push("SPICE_TOO_HOT");
    if (
      constraints.minRating !== undefined &&
      (dish.rating < constraints.minRating || restaurant.rating < constraints.minRating)
    ) {
      reasons.push("RATING_TOO_LOW");
    }

    const dest = destCache.get(restaurant.city) ?? { lat: 0, lng: 0 };
    const eta = computeEta(dish, restaurant, dest, speedKph);
    if (constraints.maxEtaMinutes !== undefined && eta > constraints.maxEtaMinutes) reasons.push("ETA_EXCEEDED");

    if (reasons.length > 0) {
      for (const r of reasons) rejected[r] = (rejected[r] ?? 0) + 1;
      continue;
    }

    candidates.push({
      ...dish,
      price_paise: pricePaise,
      eta_minutes: eta,
      restaurant_name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
    });
  }

  candidates.sort(
    (a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price || a.id.localeCompare(b.id),
  );
  const limited = constraints.limit ? candidates.slice(0, constraints.limit) : candidates;

  return { candidates: limited, evaluated, rejected, safe_count: candidates.length };
}

export interface CartInput {
  items: { dishId: string; quantity: number }[];
  restaurantId?: string;
  city?: string;
  address?: string;
}

export interface CartEvalConstraints extends EvalContext {
  city?: string;
}

export function priceCart(
  snapshot: CatalogSnapshot,
  input: CartInput,
  speedKph: number,
  constraints?: CartEvalConstraints,
): CartValidationResult {
  const violations: CartValidationResult["violations"] = [];
  const items: PricedItem[] = [];
  let totalPaise = 0;
  let maxPrep = 0;

  let restaurant: Restaurant | undefined = input.restaurantId
    ? snapshot.restaurantById[input.restaurantId]
    : undefined;

  for (const entry of input.items) {
    const dish = snapshot.dishById[entry.dishId];
    if (!dish) {
      violations.push({
        dishId: entry.dishId,
        code: "DISH_NOT_FOUND",
        message: `Dish ${entry.dishId} does not exist.`,
      });
      continue;
    }
    if (!restaurant) restaurant = snapshot.restaurantById[dish.restaurant_id];
    if (!Number.isInteger(entry.quantity) || entry.quantity < 1 || entry.quantity > 50) {
      violations.push({
        dishId: entry.dishId,
        code: "QUANTITY_INVALID",
        message: "Quantity must be an integer between 1 and 50.",
      });
      continue;
    }
    if (input.restaurantId && dish.restaurant_id !== input.restaurantId) {
      violations.push({
        dishId: entry.dishId,
        code: "RESTAURANT_MISMATCH",
        message: "All items in one order must come from the same restaurant.",
      });
      continue;
    }
    const unit = dish.price * 100;
    totalPaise += unit * entry.quantity;
    maxPrep = Math.max(maxPrep, dish.prep_minutes);
    items.push({
      dishId: dish.id,
      name: dish.name,
      quantity: entry.quantity,
      unitPricePaise: unit,
      lineTotalPaise: unit * entry.quantity,
      allergens: dish.allergens ?? [],
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      prep_minutes: dish.prep_minutes,
    });
  }

  if (input.restaurantId && !restaurant) {
    violations.push({
      dishId: "",
      code: "RESTAURANT_NOT_FOUND",
      message: `Restaurant ${input.restaurantId} does not exist.`,
    });
  }

  const dest = resolveDestination(
    input.city ?? restaurant?.city,
    input.address,
    snapshot.cityCenters,
  );
  const etaMinutes = restaurant ? maxPrep + travelMinutes(restaurant, dest, speedKph) : 0;

  // Safety checks against cart evaluation constraints (diet + allergens)
  if (constraints) {
    const diet = normalizeDiet(constraints.diet);
    const allergens = normalizeAllergens(constraints.allergens);
    for (const entry of input.items) {
      const dish = snapshot.dishById[entry.dishId];
      if (!dish) continue;
      const reasons = checkDishSafety(dish, diet, allergens);
      for (const r of reasons) {
        violations.push({
          dishId: dish.id,
          code: r,
          message:
            r === "ALLERGEN_CONFLICT" || r === "ALLERGEN_DATA_UNKNOWN"
              ? allergenMessage(allergens, dish)
              : dietMessage(diet),
        });
      }
    }
  }

  return {
    restaurantId: restaurant?.id ?? input.restaurantId ?? "",
    restaurantName: restaurant?.name ?? "Unknown restaurant",
    restaurantCity: restaurant?.city ?? input.city ?? "",
    restaurantOpen: restaurant?.is_open ?? false,
    items,
    totalPaise,
    etaMinutes,
    address: dest.label,
    city: dest.city,
    violations,
  };
}

export function reasonMessage(code: string): string {
  return REASON_MESSAGES[code] ?? code;
}
