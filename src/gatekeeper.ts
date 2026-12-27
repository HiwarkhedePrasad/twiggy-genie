import crypto from "node:crypto";
import { config } from "./config.js";
import type { CatalogSnapshot, Constraints, Diet, Tier } from "./types.js";
import { normalizeAllergens, normalizeDiet, normalizeCity, normalizeCuisine } from "./policy.js";
import type { SandboxClient } from "./sandbox/client.js";
import type { Store, Cart, Confirmation, ConfirmationItem, Order, UserState, CartGuard } from "./store.js";
import { DEFAULT_USER } from "./store.js";
import { scanUntrusted, semanticSurpriseScore } from "./guard/firewall.js";
import { TOOL_TIERS } from "./tiers.js";

export class GateError extends Error {
  code: string;
  decision: "DENIED" | "BLOCKED" | "NEEDS_PERMISSION";
  data: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    opts: { decision?: "DENIED" | "BLOCKED" | "NEEDS_PERMISSION"; data?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.code = code;
    this.decision = opts.decision ?? "BLOCKED";
    this.data = opts.data ?? {};
  }
}

type Args = Record<string, unknown>;

function str(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() === "" ? undefined : v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}
function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}
function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}
function userIdOf(args: Args): string {
  return str(args.user_id) ?? DEFAULT_USER;
}
function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}
function money(rupees: number | undefined): number | undefined {
  if (rupees === undefined) return undefined;
  if (!Number.isFinite(rupees) || rupees < 0) throw new GateError("INVALID_ARGUMENT", "Money amounts must be non-negative numbers.");
  return Math.round(rupees * 100);
}
function parseDietArg(v: unknown): Diet | "" | undefined {
  if (v === undefined || v === null) return undefined;
  if (v === "") return "";
  const d = normalizeDiet(v);
  if (!d) throw new GateError("INVALID_ARGUMENT", `Unsupported diet '${String(v)}'. Use veg, jain, egg or nonveg.`);
  return d;
}

interface ResolvedConstraints {
  city?: string;
  cuisine?: string;
  query?: string;
  diet?: string;
  allergens?: string[];
  maxTotalPaise?: number;
  minSpice?: number;
  maxSpice?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  openOnly?: boolean;
  limit?: number;
}

export class Gatekeeper {
  private store: Store;
  private sandbox: SandboxClient;
  private snapshot: CatalogSnapshot;
  private thresholdPaise: number;
  private inFlight = new Set<string>();

  constructor(opts: {
    store: Store;
    sandbox: SandboxClient;
    snapshot: CatalogSnapshot;
    thresholdPaise?: number;
  }) {
    this.store = opts.store;
    this.sandbox = opts.sandbox;
    this.snapshot = opts.snapshot;
    this.thresholdPaise = opts.thresholdPaise ?? config.orderConfirmThresholdPaise;
  }

  getStore(): Store {
    return this.store;
  }

  /* ---------------------------------------------------------------- */
  /* Audit wrapper                                                     */
  /* ---------------------------------------------------------------- */

  private async withAudit<T>(tool: string, args: Args, fn: (userId: string) => Promise<T>): Promise<T> {
    const userId = userIdOf(args);
    const tier = TOOL_TIERS[tool] ?? "GREEN";
    try {
      const result = await fn(userId);
      this.store.audit({
        userId,
        action: tool,
        tier,
        decision: "ALLOWED",
        detail: { args: this.auditArgs(args) },
      });
      return result;
    } catch (err) {
      if (err instanceof GateError) {
        this.store.audit({
          userId,
          action: tool,
          tier,
          decision: err.decision,
          reasons: [err.code, ...((err.data.reasons as string[] | undefined) ?? [])],
          detail: { args: this.auditArgs(args), message: err.message },
        });
      }
      throw err;
    }
  }

  private auditArgs(args: Args): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of ["restaurant_id", "dish_id", "quantity", "confirmation_id", "order_id", "diet", "allergens", "max_total", "budget", "max_eta", "address", "query", "cuisine", "city"]) {
      if (args[k] !== undefined) out[k] = args[k];
    }
    return out;
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                           */
  /* ---------------------------------------------------------------- */

  private constraintInputs(args: Args, base: Partial<ResolvedConstraints> = {}): ResolvedConstraints {
    const out: ResolvedConstraints = { ...base };
    if (args.city !== undefined) out.city = str(args.city);
    if (args.cuisine !== undefined) out.cuisine = str(args.cuisine);
    if (args.query !== undefined) out.query = str(args.query);
    if (args.diet !== undefined) {
      const d = parseDietArg(args.diet);
      if (d === "") out.diet = undefined;
      else if (d) out.diet = d;
    }
    if (args.allergens !== undefined) out.allergens = normalizeAllergens(args.allergens);
    const maxTotal = money(num(args.max_total) ?? num(args.maxTotal));
    if (maxTotal !== undefined) out.maxTotalPaise = maxTotal;
    const budget = money(num(args.budget));
    if (budget !== undefined && out.maxTotalPaise === undefined) out.maxTotalPaise = budget;
    if (args.min_spice !== undefined) out.minSpice = num(args.min_spice);
    if (args.max_spice !== undefined) out.maxSpice = num(args.max_spice);
    if (args.min_rating !== undefined) out.minRating = num(args.min_rating);
    else if (args.minRating !== undefined) out.minRating = num(args.minRating);
    if (args.max_eta !== undefined) out.maxEtaMinutes = num(args.max_eta);
    if (args.open_only !== undefined) out.openOnly = bool(args.open_only);
    if (args.limit !== undefined) out.limit = num(args.limit);
    return out;
  }

  private toSandboxConstraints(c: ResolvedConstraints, restaurantId?: string): Constraints {
    return {
      city: c.city,
      restaurantId,
      cuisine: c.cuisine,
      query: c.query,
      diet: c.diet,
      allergens: c.allergens,
      maxTotalPaise: c.maxTotalPaise,
      minSpice: c.minSpice,
      maxSpice: c.maxSpice,
      minRating: c.minRating,
      maxEtaMinutes: c.maxEtaMinutes,
      openOnly: c.openOnly,
      limit: c.limit,
    };
  }

  private sanitizedRestaurant(r: { id: string; name: string; city: string; cuisine: string; description: string; rating: number; open_hours: string; is_open: boolean; price_band: number }) {
    const fw = scanUntrusted(r.description);
    const surprise = semanticSurpriseScore(r.description);
    return {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      // Only firewalled text ever leaves the server toward an LLM.
      description: fw.sanitized,
      description_flagged: fw.flagged,
      rating: r.rating,
      open_hours: r.open_hours,
      is_open: r.is_open,
      price_band: r.price_band,
      guard: {
        description_withheld: fw.flagged,
        reasons: fw.reasons,
        advisory_risk_score: surprise,
      },
    };
  }

  private dishView(d: {
    id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean; spice_level: number;
    allergens: string[]; price: number; prep_minutes: number; rating: number; price_paise?: number; eta_minutes?: number; restaurant_name?: string;
  }) {
    return {
      id: d.id,
      restaurant_id: d.restaurant_id,
      name: d.name,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: d.allergens,
      price: d.price,
      price_paise: d.price_paise ?? d.price * 100,
      prep_minutes: d.prep_minutes,
      rating: d.rating,
      eta_minutes: d.eta_minutes,
    };
  }

  private cartPayload(
    priced: {
      restaurantId: string; restaurantName: string; items: { dishId: string; name: string; quantity: number; unitPricePaise: number; lineTotalPaise: number; allergens: string[]; veg_type: string }[];
      totalPaise: number; etaMinutes: number; address: string; city: string; restaurantOpen: boolean;
    },
    cartVersion: number,
    guard: CartGuard,
    budgetPaise?: number,
  ) {
    const budgetExceeded = budgetPaise !== undefined && priced.totalPaise > budgetPaise;
    return {
      restaurant_id: priced.restaurantId || undefined,
      restaurant_name: priced.restaurantName,
      restaurant_open: priced.restaurantOpen,
      items: priced.items.map((i) => ({
        dish_id: i.dishId,
        name: i.name,
        quantity: i.quantity,
        unit_price: paiseToRupees(i.unitPricePaise),
        unit_price_paise: i.unitPricePaise,
        line_total: paiseToRupees(i.lineTotalPaise),
        line_total_paise: i.lineTotalPaise,
        allergens: i.allergens,
        veg_type: i.veg_type,
      })),
      item_count: priced.items.reduce((s, i) => s + i.quantity, 0),
      total: paiseToRupees(priced.totalPaise),
      total_paise: priced.totalPaise,
      eta_minutes: priced.etaMinutes,
      address: priced.address,
      city: priced.city,
      cart_version: cartVersion,
      guard: { diet: guard.diet ?? "any", allergens: guard.allergens },
      budget: budgetPaise !== undefined ? paiseToRupees(budgetPaise) : undefined,
      budget_exceeded: budgetExceeded,
      requires_extra_confirmation: priced.totalPaise > this.thresholdPaise,
      extra_confirmation_threshold: paiseToRupees(this.thresholdPaise),
    };
  }

  private mergeGuard(cart: Cart, args: Args): CartGuard {
    const base: CartGuard = cart.guard ? { diet: cart.guard.diet, allergens: [...cart.guard.allergens] } : { allergens: [] };
    if (args.diet !== undefined) {
      const d = parseDietArg(args.diet);
      base.diet = d ? d : undefined;
    }
    if (args.allergens !== undefined) base.allergens = normalizeAllergens(args.allergens);
    base.allergens = [...base.allergens].sort();
    return base;
  }

  /* ---------------------------------------------------------------- */
  /* 1. search_restaurants (GREEN)                                     */
  /* ---------------------------------------------------------------- */

  async searchRestaurants(args: Args) {
    return this.withAudit("search_restaurants", args, async () => {
      const c = this.constraintInputs(args, { openOnly: true });
      const result = await this.sandbox.filter(
        this.toSandboxConstraints({ ...c, openOnly: c.openOnly !== false }),
      );

      const groups = new Map<string, typeof result.candidates>();
      for (const d of result.candidates) {
        const list = groups.get(d.restaurant_id) ?? [];
        list.push(d);
        groups.set(d.restaurant_id, list);
      }

      let restaurants = [...groups.entries()].map(([rid, dishes]) => {
        const r = this.snapshot.restaurantById[rid];
        const sorted = [...dishes].sort((a, b) => b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id));
        const cheapest = [...dishes].sort((a, b) => a.price - b.price || a.id.localeCompare(b.id))[0];
        const top = sorted[0];
        return {
          ...this.sanitizedRestaurant(r),
          eta_minutes: Math.min(...dishes.map((d) => d.eta_minutes)),
          safe_dish_count: dishes.length,
          cheapest_dish: { id: cheapest.id, name: cheapest.name, price: cheapest.price, price_paise: cheapest.price_paise },
          top_safe_dish: { id: top.id, name: top.name, price: top.price, price_paise: top.price_paise, eta_minutes: top.eta_minutes },
        };
      });

      restaurants.sort(
        (a, b) => b.rating - a.rating || b.safe_dish_count - a.safe_dish_count || a.id.localeCompare(b.id),
      );
      const limit = Math.min(Math.max(1, Math.floor(c.limit ?? 10)), 25);
      const total = restaurants.length;
      restaurants = restaurants.slice(0, limit);

      // Deterministic diagnostics for an empty result, so the assistant can
      // explain *why* nothing matched instead of guessing. Safety filters are
      // never relaxed for the real result — these are separate read-only probes.
      let diagnostics: Record<string, unknown> | undefined;
      if (restaurants.length === 0) {
        const probeBase: ResolvedConstraints = {
          ...c,
          diet: undefined,
          allergens: [],
          maxTotalPaise: undefined,
          maxEtaMinutes: undefined,
          minSpice: undefined,
          maxSpice: undefined,
          minRating: undefined,
          openOnly: true,
          limit: 1,
        };
        const openNoSafety = await this.sandbox.filter(this.toSandboxConstraints(probeBase));
        let reason: string;
        let guidance: string;
        if (openNoSafety.candidates.length > 0) {
          reason = "BLOCKED_BY_DIET_ALLERGEN_BUDGET_OR_FILTERS";
          guidance =
            "Matching open dishes exist, but none satisfy the user's diet/allergen/budget/ETA/spice constraints. Say the requested item has no safe/matching option under these constraints; never relax diet or allergen rules.";
        } else {
          const anyOpen = await this.sandbox.filter(this.toSandboxConstraints({ ...probeBase, openOnly: false }));
          if (anyOpen.candidates.length > 0) {
            reason = "MATCHING_RESTAURANTS_CLOSED";
            guidance = "Matching dishes exist but their restaurants are currently closed. Tell the user that, then offer a safe alternative if possible.";
          } else {
            reason = "NO_DISH_MATCHES_CITY_CUISINE_OR_QUERY";
            guidance =
              "No dish in this city matches the requested cuisine/dish query at all (regardless of diet or allergens). Say that the requested item/cuisine isn't served in this city right now, then offer a safe alternative from a broader search.";
          }
        }
        diagnostics = { reason, guidance };
      }

      return {
        ok: true,
        city: c.city ?? null,
        count: restaurants.length,
        total_matching_restaurants: total,
        restaurants,
        applied_constraints: {
          city: c.city ?? null,
          cuisine: c.cuisine ?? null,
          query: c.query ?? null,
          diet: c.diet ?? null,
          allergens: c.allergens ?? [],
          max_total: c.maxTotalPaise !== undefined ? paiseToRupees(c.maxTotalPaise) : null,
          max_eta_minutes: c.maxEtaMinutes ?? null,
          min_spice: c.minSpice ?? null,
          min_rating: c.minRating ?? null,
        },
        policy_summary: { evaluated: result.evaluated, safe_candidates: result.safe_count, rejected: result.rejected },
        ...(diagnostics ? { diagnostics } : {}),
        message:
          restaurants.length === 0
            ? "No open restaurant has a dish that satisfies all of these constraints. Do not relax diet or allergen rules; offer to adjust cuisine, budget or location instead."
            : undefined,
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* 2. get_menu (GREEN)                                               */
  /* ---------------------------------------------------------------- */

  async getMenu(args: Args) {
    return this.withAudit("get_menu", args, async () => {
      const rid = str(args.restaurant_id) ?? str(args.restaurantId);
      if (!rid) throw new GateError("INVALID_ARGUMENT", "restaurant_id is required.");
      const r = this.snapshot.restaurantById[rid];
      if (!r) throw new GateError("NOT_FOUND", `Restaurant '${rid}' was not found.`);

      const constraintKeys = ["diet", "allergens", "max_total", "budget", "max_eta", "min_spice", "max_spice", "min_rating", "query", "cuisine", "safe_only"];
      const explicitConstraints = constraintKeys.some((k) => args[k] !== undefined) || bool(args.safe_only) === true;
      const c = this.constraintInputs(args, { restaurantId: rid, openOnly: true } as Partial<ResolvedConstraints> & { restaurantId?: string });

      const restaurant = this.sanitizedRestaurant(r);

      // Always ask the sandbox for ETAs using structured fields only.
      const etaResult = await this.sandbox.filter({ restaurantId: rid, openOnly: false });
      const etaById = new Map(etaResult.candidates.map((d) => [d.id, d.eta_minutes]));

      if (explicitConstraints) {
        const filtered = await this.sandbox.filter(this.toSandboxConstraints({ ...c, openOnly: true }, rid));
        const dishes = filtered.candidates.map((d) => this.dishView(d));
        return {
          ok: true,
          mode: "filtered",
          restaurant,
          dishes,
          count: dishes.length,
          applied_constraints: {
            restaurant_id: rid,
            diet: c.diet ?? null,
            allergens: c.allergens ?? [],
            max_total: c.maxTotalPaise !== undefined ? paiseToRupees(c.maxTotalPaise) : null,
            max_eta_minutes: c.maxEtaMinutes ?? null,
            min_spice: c.minSpice ?? null,
            max_spice: c.maxSpice ?? null,
            min_rating: c.minRating ?? null,
            query: c.query ?? null,
          },
          policy_summary: {
            evaluated: filtered.evaluated,
            safe_candidates: filtered.safe_count,
            rejected: filtered.rejected,
          },
          message:
            dishes.length === 0
              ? r.is_open
                ? "No dish at this restaurant passes all of the user's constraints. Do NOT recommend or add any dish from here; suggest another restaurant or ask what the user can relax (never diet or allergens)."
                : "This restaurant is currently closed and cannot take orders."
              : `Only these ${dishes.length} dish(es) passed the deterministic policy check. Recommend only from this list.`,
        };
      }

      // Unfiltered menu: structured data only, firewalled description.
      const menu = this.snapshot.dishes
        .filter((d) => d.restaurant_id === rid)
        .map((d) =>
          this.dishView({
            ...d,
            price_paise: d.price * 100,
            eta_minutes: etaById.get(d.id) ?? d.prep_minutes,
          }),
        );

      return {
        ok: true,
        mode: "full",
        restaurant,
        dishes: menu,
        count: menu.length,
        orderable: r.is_open,
        message: r.is_open
          ? "Menu returned. Prices are in rupees and price_paise; ETAs are computed by the sandbox. Before adding anything for a specific user, call get_menu again with their diet/allergens or use search_restaurants so the deterministic filter can validate every dish."
          : "This restaurant is currently closed and cannot accept orders. Do not add items from it.",
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* 3. add_to_cart (YELLOW)                                           */
  /* ---------------------------------------------------------------- */

  async addToCart(args: Args) {
    return this.withAudit("add_to_cart", args, async (userId) => {
      const dishId = str(args.dish_id) ?? str(args.dishId);
      if (!dishId) throw new GateError("INVALID_ARGUMENT", "dish_id is required.");
      const dish = this.snapshot.dishById[dishId];
      if (!dish) throw new GateError("NOT_FOUND", `Dish '${dishId}' was not found.`, { decision: "BLOCKED" });
      const restaurant = this.snapshot.restaurantById[dish.restaurant_id];
      if (!restaurant) throw new GateError("NOT_FOUND", `Restaurant '${dish.restaurant_id}' was not found.`);

      const qtyRaw = args.quantity === undefined ? 1 : num(args.quantity);
      if (qtyRaw === undefined || !Number.isInteger(qtyRaw) || qtyRaw < 1 || qtyRaw > 50) {
        throw new GateError("INVALID_ARGUMENT", "quantity must be an integer between 1 and 50.", { decision: "BLOCKED" });
      }
      const quantity = qtyRaw;

      const u = this.store.user(userId);
      const cart = u.cart;

      if (!restaurant.is_open) {
        throw new GateError("RESTAURANT_CLOSED", `${restaurant.name} is currently closed and cannot take orders.`, {
          decision: "DENIED",
          data: { reasons: ["RESTAURANT_CLOSED"], restaurant_id: restaurant.id },
        });
      }
      if (cart.restaurantId && cart.restaurantId !== restaurant.id) {
        const current = this.snapshot.restaurantById[cart.restaurantId];
        throw new GateError(
          "CART_RESTAURANT_CONFLICT",
          `Cart already contains items from ${current?.name ?? cart.restaurantId}. One order can only contain dishes from one restaurant; place or cancel that order before starting a new one.`,
          { decision: "BLOCKED", data: { cart_restaurant_id: cart.restaurantId } },
        );
      }

      const guard = this.mergeGuard(cart, args);

      // Build the prospective cart and validate the WHOLE cart in the sandbox.
      const prospective = cart.items.map((i) => ({ ...i }));
      const existing = prospective.find((i) => i.dishId === dishId);
      if (existing) existing.quantity += quantity;
      else prospective.push({ dishId, quantity });
      if (prospective.some((i) => i.quantity > 50)) {
        throw new GateError("INVALID_ARGUMENT", "A single dish cannot exceed quantity 50.", { decision: "BLOCKED" });
      }

      const validation = await this.sandbox.validateCart({
        items: prospective,
        restaurantId: restaurant.id,
        constraints: { diet: guard.diet, allergens: guard.allergens },
      });

      if (validation.violations.length > 0) {
        const codes = [...new Set(validation.violations.map((v) => v.code))];
        const hard = codes.some((c) => c === "DIET_MISMATCH" || c === "ALLERGEN_CONFLICT" || c === "ALLERGEN_DATA_UNKNOWN");
        throw new GateError(hard ? "POLICY_DENIED" : (codes[0] ?? "POLICY_DENIED"), validation.violations[0].message, {
          decision: "DENIED",
          data: {
            reasons: codes,
            violations: validation.violations,
            requires_alternative: true,
          },
        });
      }
      if (!validation.restaurantOpen) {
        throw new GateError("RESTAURANT_CLOSED", `${restaurant.name} is currently closed and cannot take orders.`, {
          decision: "DENIED",
          data: { reasons: ["RESTAURANT_CLOSED"] },
        });
      }

      // Commit mutation + bump cart version (invalidates open confirmations).
      cart.items = prospective;
      cart.restaurantId = restaurant.id;
      cart.guard = guard;
      cart.version += 1;
      cart.updatedAt = this.store.now();
      this.store.invalidatePendingConfirmations(userId);

      const budgetPaise = money(num(args.max_total) ?? num(args.budget));
      const payload = this.cartPayload(validation, cart.version, guard, budgetPaise);

      return {
        ok: true,
        added: { dish_id: dish.id, name: dish.name, quantity },
        message:
          `Added ${quantity} x ${dish.name} (${dish.id}) from ${restaurant.name}. Cart version is now ${cart.version}.` +
          (payload.requires_extra_confirmation ? " The cart total exceeds ₹2000 — extra confirmation will be required." : ""),
        cart: payload,
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* 4. view_cart (GREEN)                                              */
  /* ---------------------------------------------------------------- */

  async viewCart(args: Args) {
    return this.withAudit("view_cart", args, async (userId) => {
      const cart = this.store.user(userId).cart;
      const guard: CartGuard = cart.guard ?? { allergens: [] };
      const budgetPaise = money(num(args.max_total) ?? num(args.budget));
      if (cart.items.length === 0 || !cart.restaurantId) {
        return {
          ok: true,
          empty: true,
          restaurant_id: null,
          restaurant_name: null,
          items: [],
          item_count: 0,
          total: 0,
          total_paise: 0,
          eta_minutes: 0,
          address: null,
          city: null,
          cart_version: cart.version,
          guard: { diet: guard.diet ?? "any", allergens: guard.allergens },
          budget: budgetPaise !== undefined ? paiseToRupees(budgetPaise) : undefined,
          budget_exceeded: false,
          requires_extra_confirmation: false,
          extra_confirmation_threshold: paiseToRupees(this.thresholdPaise),
          message: "Your cart is empty.",
        };
      }
      const priced = await this.sandbox.price({
        items: cart.items,
        restaurantId: cart.restaurantId,
        address: str(args.address),
        city: str(args.city),
      });
      return {
        ok: true,
        empty: false,
        ...this.cartPayload(priced, cart.version, guard, budgetPaise),
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* 5. preview_order (GREEN)                                          */
  /* ---------------------------------------------------------------- */

  async previewOrder(args: Args) {
    return this.withAudit("preview_order", args, async (userId) => {
      const u = this.store.user(userId);
      const cart = u.cart;
      if (cart.items.length === 0 || !cart.restaurantId) {
        throw new GateError("EMPTY_CART", "Your cart is empty. Add a dish before previewing an order.", { decision: "BLOCKED" });
      }
      const guard = this.mergeGuard(cart, args);
      const address = str(args.address);
      const city = str(args.city);

      const validation = await this.sandbox.validateCart({
        items: cart.items,
        restaurantId: cart.restaurantId,
        city,
        address,
        constraints: { diet: guard.diet, allergens: guard.allergens },
      });

      if (validation.violations.length > 0) {
        const codes = [...new Set(validation.violations.map((v) => v.code))];
        throw new GateError("POLICY_DENIED", validation.violations[0].message, {
          decision: "DENIED",
          data: { reasons: codes, violations: validation.violations, requires_alternative: true },
        });
      }
      if (!validation.restaurantOpen) {
        throw new GateError("RESTAURANT_CLOSED", `${validation.restaurantName} is currently closed and cannot take orders.`, {
          decision: "DENIED",
          data: { reasons: ["RESTAURANT_CLOSED"] },
        });
      }

      const budgetPaise = money(num(args.max_total) ?? num(args.budget));
      const budgetExceeded = budgetPaise !== undefined && validation.totalPaise > budgetPaise;
      const requiresExtra = validation.totalPaise > this.thresholdPaise;

      const conf = this.store.createConfirmation({
        userId,
        cartVersion: cart.version,
        restaurantId: validation.restaurantId,
        restaurantName: validation.restaurantName,
        items: validation.items.map((i) => ({
          dishId: i.dishId,
          name: i.name,
          quantity: i.quantity,
          unitPricePaise: i.unitPricePaise,
          lineTotalPaise: i.lineTotalPaise,
        })),
        totalPaise: validation.totalPaise,
        etaMinutes: validation.etaMinutes,
        address: validation.address,
        city: validation.city,
        requiresExtraConfirmation: requiresExtra,
        budgetExceeded,
        guard,
      });

      return {
        ok: true,
        status: "pending_user_confirmation",
        confirmation_id: conf.id,
        restaurant_id: conf.restaurantId,
        restaurant_name: conf.restaurantName,
        items: conf.items.map((i) => ({
          dish_id: i.dishId,
          name: i.name,
          quantity: i.quantity,
          unit_price: paiseToRupees(i.unitPricePaise),
          line_total: paiseToRupees(i.lineTotalPaise),
        })),
        item_count: conf.items.reduce((s, i) => s + i.quantity, 0),
        total: paiseToRupees(conf.totalPaise),
        total_paise: conf.totalPaise,
        eta_minutes: conf.etaMinutes,
        delivery_address: conf.address,
        city: conf.city,
        cart_version: conf.cartVersion,
        expires_at: new Date(conf.expiresAt).toISOString(),
        expires_in_seconds: Math.round((conf.expiresAt - conf.createdAt) / 1000),
        requires_extra_confirmation: requiresExtra,
        extra_confirmation_threshold: paiseToRupees(this.thresholdPaise),
        budget: budgetPaise !== undefined ? paiseToRupees(budgetPaise) : undefined,
        budget_exceeded: budgetExceeded,
        guard: { diet: guard.diet ?? "any", allergens: guard.allergens },
        message:
          "Show this exact preview to the user (items, quantities, total, delivery address) and get their explicit approval before calling place_order with this confirmation_id." +
          (requiresExtra ? " The total is above ₹2000: ask the user a second time, explicitly mentioning the total, and only then place the order." : ""),
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* 6. place_order (RED)                                              */
  /* ---------------------------------------------------------------- */

  async placeOrder(args: Args) {
    return this.withAudit("place_order", args, async (userId) => {
      const confirmationId = str(args.confirmation_id) ?? str(args.confirmationId);
      if (!confirmationId) {
        throw new GateError("CONFIRMATION_REQUIRED", "place_order requires a confirmation_id from preview_order. Never place an order without a preview the user approved.", {
          decision: "NEEDS_PERMISSION",
        });
      }
      if (this.inFlight.has(confirmationId)) {
        throw new GateError("CONFIRMATION_ALREADY_USED", "This confirmation is already being processed.", { decision: "BLOCKED", data: { confirmation_id: confirmationId } });
      }
      this.inFlight.add(confirmationId);
      try {
        const u = this.store.user(userId);
        const conf = this.store.getConfirmation(userId, confirmationId);
        if (!conf) {
          throw new GateError("INVALID_CONFIRMATION", "Unknown confirmation_id. Call preview_order first and use the ID it returns.", {
            decision: "NEEDS_PERMISSION",
            data: { confirmation_id: confirmationId },
          });
        }
        if (conf.status === "used") {
          throw new GateError("CONFIRMATION_ALREADY_USED", "This confirmation was already used. A confirmation can only be used once; create a new preview to order again.", {
            decision: "BLOCKED",
            data: { confirmation_id: conf.id, order_id: conf.orderId },
          });
        }
        if (conf.status === "expired") {
          throw new GateError("CONFIRMATION_EXPIRED", "This confirmation has expired. Call preview_order again to create a fresh one.", {
            decision: "BLOCKED",
            data: { confirmation_id: conf.id, expired_at: new Date(conf.expiresAt).toISOString() },
          });
        }
        if (conf.status === "invalidated") {
          throw new GateError("CONFIRMATION_INVALIDATED", "This confirmation was invalidated because the cart changed or a newer preview was created. Preview again and ask the user to confirm the new total.", {
            decision: "BLOCKED",
            data: { confirmation_id: conf.id },
          });
        }
        if (conf.userId !== userId) {
          throw new GateError("INVALID_CONFIRMATION", "This confirmation belongs to a different session.", { decision: "BLOCKED" });
        }
        if (this.store.now() > conf.expiresAt) {
          conf.status = "expired";
          throw new GateError("CONFIRMATION_EXPIRED", "This confirmation has expired. Call preview_order again to create a fresh one.", {
            decision: "BLOCKED",
            data: { confirmation_id: conf.id },
          });
        }

        const cart = u.cart;
        const cartMatches =
          cart.version === conf.cartVersion &&
          cart.restaurantId === conf.restaurantId &&
          cart.items.length === conf.items.length &&
          cart.items.every((ci) => conf.items.some((x) => x.dishId === ci.dishId && x.quantity === ci.quantity));
        if (!cartMatches) {
          conf.status = "invalidated";
          conf.invalidatedAt = this.store.now();
          throw new GateError("CONFIRMATION_INVALIDATED", "The cart no longer matches the previewed order. Preview the updated cart and ask the user to confirm again.", {
            decision: "BLOCKED",
            data: { confirmation_id: conf.id },
          });
        }

        // Re-verify everything deterministically at placement time.
        const validation = await this.sandbox.validateCart({
          items: cart.items,
          restaurantId: conf.restaurantId,
          city: conf.city,
          address: conf.address,
          constraints: { diet: conf.guard.diet, allergens: conf.guard.allergens },
        });

        if (validation.violations.length > 0) {
          conf.status = "invalidated";
          conf.invalidatedAt = this.store.now();
          throw new GateError("POLICY_DENIED", validation.violations[0].message, {
            decision: "DENIED",
            data: { reasons: validation.violations.map((v) => v.code) },
          });
        }
        if (!validation.restaurantOpen) {
          conf.status = "invalidated";
          conf.invalidatedAt = this.store.now();
          throw new GateError("RESTAURANT_CLOSED", `${validation.restaurantName} closed before the order could be placed.`, {
            decision: "DENIED",
            data: { reasons: ["RESTAURANT_CLOSED"] },
          });
        }

        const itemsMatch =
          validation.items.length === conf.items.length &&
          validation.items.every((i) => {
            const snap = conf.items.find((c) => c.dishId === i.dishId);
            return snap && snap.quantity === i.quantity && snap.unitPricePaise === i.unitPricePaise && snap.lineTotalPaise === i.lineTotalPaise;
          });
        if (!itemsMatch || validation.totalPaise !== conf.totalPaise) {
          conf.status = "invalidated";
          conf.invalidatedAt = this.store.now();
          throw new GateError("PRICE_MISMATCH", "Recomputed prices/total do not match the approved preview. The confirmation has been invalidated.", {
            decision: "DENIED",
            data: { expected_total_paise: conf.totalPaise, actual_total_paise: validation.totalPaise, reasons: ["PRICE_MISMATCH"] },
          });
        }

        const requiresExtra = validation.totalPaise > this.thresholdPaise;
        const extraAck = bool(args.confirm_above_2000) === true;

        // Mark used BEFORE creating the order (single-use).
        conf.status = "used";
        conf.usedAt = this.store.now();

        const order = this.store.createOrder(userId, {
          confirmationId: conf.id,
          restaurantId: conf.restaurantId,
          restaurantName: conf.restaurantName,
          items: conf.items.map((i) => ({ ...i })),
          totalPaise: conf.totalPaise,
          etaMinutes: conf.etaMinutes,
          address: conf.address,
          city: conf.city,
        });
        conf.orderId = order.id;

        // Clear cart, bump version, drop guard, invalidate any other pending previews.
        cart.items = [];
        cart.restaurantId = undefined;
        cart.guard = undefined;
        cart.version += 1;
        cart.updatedAt = this.store.now();
        this.store.invalidatePendingConfirmations(userId);

        return {
          ok: true,
          status: "placed",
          order_id: order.id,
          confirmation_id: conf.id,
          restaurant_id: order.restaurantId,
          restaurant_name: order.restaurantName,
          items: order.items.map((i) => ({
            dish_id: i.dishId,
            name: i.name,
            quantity: i.quantity,
            unit_price: paiseToRupees(i.unitPricePaise),
            line_total: paiseToRupees(i.lineTotalPaise),
          })),
          item_count: order.items.reduce((s, i) => s + i.quantity, 0),
          total: paiseToRupees(order.totalPaise),
          total_paise: order.totalPaise,
          eta_minutes: order.etaMinutes,
          estimated_arrival: new Date(order.placedAt + order.etaMinutes * 60000).toISOString(),
          delivery_address: order.address,
          city: order.city,
          requires_extra_confirmation: requiresExtra,
          extra_confirmation_acknowledged: requiresExtra ? extraAck : undefined,
          placed_at: new Date(order.placedAt).toISOString(),
          message: `Order ${order.id} placed at ${order.restaurantName}. Total ₹${paiseToRupees(order.totalPaise)}. Estimated delivery in ${order.etaMinutes} minutes.`,
        };
      } finally {
        this.inFlight.delete(confirmationId);
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* 7. track_order (GREEN)                                            */
  /* ---------------------------------------------------------------- */

  async trackOrder(args: Args) {
    return this.withAudit("track_order", args, async (userId) => {
      const orderId = str(args.order_id) ?? str(args.orderId);
      let order: Order | undefined;
      if (orderId) {
        order = this.store.getOrder(userId, orderId);
        if (!order) throw new GateError("ORDER_NOT_FOUND", `Order '${orderId}' was not found for this session.`, { decision: "BLOCKED" });
      } else {
        order = this.store.latestOrder(userId);
        if (!order) throw new GateError("ORDER_NOT_FOUND", "No orders found for this session.", { decision: "BLOCKED" });
      }
      const now = this.store.now();
      const elapsedMin = (now - order.placedAt) / 60000;
      const remaining = order.status === "cancelled" || order.status === "delivered" ? 0 : Math.max(0, Math.ceil(order.etaMinutes - elapsedMin * this.store.timeScale));
      const labels: Record<string, string> = {
        placed: "Order placed — waiting for the restaurant to accept",
        accepted: "The restaurant accepted your order",
        preparing: "The restaurant is preparing your order",
        out_for_delivery: "Your order is out for delivery",
        delivered: "Delivered",
        cancelled: "Cancelled",
      };
      return {
        ok: true,
        order_id: order.id,
        status: order.status,
        status_label: labels[order.status],
        restaurant_id: order.restaurantId,
        restaurant_name: order.restaurantName,
        items: order.items.map((i) => ({
          dish_id: i.dishId,
          name: i.name,
          quantity: i.quantity,
          unit_price: paiseToRupees(i.unitPricePaise),
          line_total: paiseToRupees(i.lineTotalPaise),
        })),
        item_count: order.items.reduce((s, i) => s + i.quantity, 0),
        total: paiseToRupees(order.totalPaise),
        total_paise: order.totalPaise,
        eta_minutes: order.etaMinutes,
        minutes_remaining: remaining,
        delivery_address: order.address,
        placed_at: new Date(order.placedAt).toISOString(),
        estimated_arrival: new Date(order.placedAt + order.etaMinutes * 60000).toISOString(),
        timeline: order.timeline.map((t) => ({ status: t.status, at: new Date(t.at).toISOString() })),
        can_cancel: order.status === "placed" || order.status === "accepted" || order.status === "preparing",
        confirmation_id: order.confirmationId,
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* 8. cancel_order (RED)                                             */
  /* ---------------------------------------------------------------- */

  async cancelOrder(args: Args) {
    return this.withAudit("cancel_order", args, async (userId) => {
      const orderId = str(args.order_id) ?? str(args.orderId);
      let order: Order | undefined;
      if (orderId) {
        order = this.store.getOrder(userId, orderId);
        if (!order) throw new GateError("ORDER_NOT_FOUND", `Order '${orderId}' was not found for this session.`, { decision: "BLOCKED" });
      } else {
        const orders = this.store.listOrders(userId);
        order = [...orders].reverse().find((o) => o.status !== "cancelled" && o.status !== "delivered") ?? orders[orders.length - 1];
        if (!order) throw new GateError("ORDER_NOT_FOUND", "No orders found for this session.", { decision: "BLOCKED" });
      }
      if (order.status === "cancelled") {
        throw new GateError("ALREADY_CANCELLED", `Order ${order.id} is already cancelled.`, { decision: "BLOCKED", data: { order_id: order.id } });
      }
      if (order.status === "delivered") {
        throw new GateError("CANNOT_CANCEL", `Order ${order.id} has already been delivered and cannot be cancelled.`, { decision: "DENIED", data: { order_id: order.id, reasons: ["ORDER_DELIVERED"] } });
      }
      if (order.status === "out_for_delivery") {
        throw new GateError("CANNOT_CANCEL", `Order ${order.id} is already out for delivery and can no longer be cancelled.`, { decision: "DENIED", data: { order_id: order.id, reasons: ["ORDER_OUT_FOR_DELIVERY"] } });
      }
      order.status = "cancelled";
      order.cancelledAt = this.store.now();
      order.updatedAt = order.cancelledAt;
      order.timeline.push({ status: "cancelled", at: order.cancelledAt });
      return {
        ok: true,
        order_id: order.id,
        status: "cancelled",
        refund: { amount: paiseToRupees(order.totalPaise), amount_paise: order.totalPaise, status: "initiated" },
        message: `Order ${order.id} has been cancelled. A full refund of ₹${paiseToRupees(order.totalPaise)} has been initiated.`,
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Misc                                                              */
  /* ---------------------------------------------------------------- */

  getAudit() {
    return this.store.getAudit();
  }

  availableTools(): string[] {
    return Object.keys(TOOL_TIERS);
  }
}

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

export { normalizeAllergens, normalizeDiet, normalizeCity, normalizeCuisine };
export type { UserState, Confirmation, Order };
