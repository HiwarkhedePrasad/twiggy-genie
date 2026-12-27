import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { GateError, Gatekeeper } from "./gatekeeper.js";
import { applyAuthProfile, type AuthContext } from "./auth.js";
import { TOOL_TIERS } from "./tiers.js";

const userId = z.string().optional().describe("Ignored when authenticated with a bearer token: the token's user is always used.");
const allergens = z
  .union([z.array(z.string()), z.string()])
  .optional()
  .describe("Allergens to avoid, e.g. ['peanut','dairy']. Canonical tags: dairy, egg, gluten, peanut, shellfish, soy, tree_nut.");

function toResult(payload: unknown, isError = false): CallToolResult {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : { ok: !isError, value: payload };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: obj,
    isError,
  };
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const res = await fn();
    const ok = (res as { ok?: boolean } | undefined)?.ok !== false;
    return toResult(res, !ok);
  } catch (err) {
    if (err instanceof GateError) {
      return toResult({ ok: false, error: err.code, decision: err.decision, message: err.message, ...err.data }, true);
    }
    console.error("[tool] internal error:", err);
    return toResult(
      { ok: false, error: "INTERNAL_ERROR", message: err instanceof Error ? err.message : "Internal error" },
      true,
    );
  }
}

export function registerTools(server: McpServer, gatekeeper: Gatekeeper, auth?: AuthContext): void {
  const bind = (tool: string, args: unknown) =>
    applyAuthProfile(tool, (args ?? {}) as Record<string, unknown>, auth);

  /* 1. search_restaurants (GREEN) */
  server.registerTool(
    "search_restaurants",
    {
      title: "Search restaurants",
      description:
        "GREEN (read-only). Find open restaurants that have at least one dish passing the deterministic policy filter for the given city, cuisine, dish keywords, diet, allergens, budget and ETA. Always pass the user's diet and allergens when known. Only dishes from the returned safe list may be recommended.",
      inputSchema: {
        user_id: userId,
        city: z.string().optional().describe("City, e.g. Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune."),
        cuisine: z.string().optional().describe("Cuisine, e.g. Biryani, Chinese, Desserts, Healthy, North Indian, Seafood, South Indian, Street Food."),
        query: z.string().optional().describe("Dish keywords or restaurant name, e.g. 'chicken biryani', 'paneer', 'Spice House'."),
        diet: z.string().optional().describe("User diet: veg, jain, egg or nonveg."),
        allergens: allergens,
        max_total: z.number().optional().describe("Maximum total budget in rupees for the dish."),
        budget: z.number().optional().describe("Alias for max_total in rupees."),
        max_eta: z.number().optional().describe("Maximum delivery ETA in minutes."),
        min_spice: z.number().optional().describe("Minimum spice level 1-5."),
        min_rating: z.number().optional().describe("Minimum rating 0-5; both the dish and its restaurant must meet it."),
        max_spice: z.number().optional().describe("Maximum spice level 1-5."),
        open_only: z.boolean().optional().describe("Default true: only currently open restaurants."),
        limit: z.number().optional().describe("Max restaurants to return (default 10)."),
      },
    },
    async (args) => run(() => gatekeeper.searchRestaurants(bind("search_restaurants", args))),
  );

  /* 2. get_menu (GREEN) */
  server.registerTool(
    "get_menu",
    {
      title: "Get restaurant menu",
      description:
        "GREEN (read-only). Returns the menu for a restaurant id (e.g. R001). Without filter arguments it returns the full menu. When any of diet, allergens, max_total, max_eta, min_spice, max_spice, min_rating, query or cuisine is supplied, it returns ONLY dishes that pass the deterministic policy filter (plus rejection counts). Restaurant descriptions are sanitized by the input firewall. Closed restaurants are flagged and must not receive orders.",
      inputSchema: {
        user_id: userId,
        restaurant_id: z.string().describe("Restaurant id, e.g. R001."),
        diet: z.string().optional().describe("User diet: veg, jain, egg or nonveg."),
        allergens: allergens,
        max_total: z.number().optional().describe("Maximum price per dish in rupees."),
        budget: z.number().optional().describe("Alias for max_total in rupees."),
        max_eta: z.number().optional().describe("Maximum ETA in minutes."),
        min_spice: z.number().optional().describe("Minimum spice level 1-5."),
        min_rating: z.number().optional().describe("Minimum rating 0-5; both the dish and its restaurant must meet it."),
        max_spice: z.number().optional().describe("Maximum spice level 1-5."),
        query: z.string().optional().describe("Dish keywords, e.g. 'biryani', 'dessert'."),
        cuisine: z.string().optional().describe("Cuisine filter."),
        safe_only: z.boolean().optional().describe("Force filtered mode."),
      },
    },
    async (args) => run(() => gatekeeper.getMenu(bind("get_menu", args))),
  );

  /* 3. add_to_cart (YELLOW) */
  server.registerTool(
    "add_to_cart",
    {
      title: "Add dish to cart",
      description:
        "YELLOW (mutates cart after deterministic validation). Adds a dish (e.g. D0001) with optional quantity (default 1, max 50). Rejects unknown dishes, closed restaurants, mixed-restaurant carts, and any dish that conflicts with the user's diet or allergens (pass diet/allergens so the guard can enforce them). Budget is not a hard block — it is reported as budget_exceeded for the agent to handle. Any cart change bumps the cart version and invalidates older previews.",
      inputSchema: {
        user_id: userId,
        dish_id: z.string().describe("Dish id, e.g. D0001."),
        quantity: z.number().optional().describe("Quantity to add (integer 1-50, default 1)."),
        diet: z.string().optional().describe("User diet: veg, jain, egg or nonveg."),
        allergens: allergens,
        max_total: z.number().optional().describe("User budget in rupees (for budget warnings)."),
        budget: z.number().optional().describe("Alias for max_total in rupees."),
      },
    },
    async (args) => run(() => gatekeeper.addToCart(bind("add_to_cart", args))),
  );

  /* 4. view_cart (GREEN) */
  server.registerTool(
    "view_cart",
    {
      title: "View cart",
      description:
        "GREEN (read-only). Shows current cart items, quantities, sandbox-computed prices and totals, ETA, cart version, whether the total exceeds ₹2000 (requires extra confirmation) and whether it exceeds the budget.",
      inputSchema: {
        user_id: userId,
        address: z.string().optional().describe("Delivery address (optional; defaults to city centre)."),
        city: z.string().optional().describe("City override."),
        max_total: z.number().optional().describe("Budget in rupees for budget_exceeded flag."),
        budget: z.number().optional().describe("Alias for max_total."),
      },
    },
    async (args) => run(() => gatekeeper.viewCart(bind("view_cart", args))),
  );

  /* 5. preview_order (GREEN) */
  server.registerTool(
    "preview_order",
    {
      title: "Preview order and create confirmation",
      description:
        "GREEN (read-only; places nothing). Validates the whole cart against policy and the sandbox recomputes items, total and ETA. Returns a single-use confirmation_id with an expiry, the exact snapshot and flags requires_extra_confirmation (total above ₹2000) and budget_exceeded. The agent MUST show this preview to the user and obtain explicit approval before calling place_order with the confirmation_id.",
      inputSchema: {
        user_id: userId,
        address: z.string().optional().describe("Delivery address to quote. Defaults to the city centre."),
        city: z.string().optional().describe("Delivery city."),
        diet: z.string().optional().describe("User diet: veg, jain, egg or nonveg (re-validated)."),
        allergens: z.array(z.string()).optional().describe("Allergens to re-validate."),
        max_total: z.number().optional().describe("Budget in rupees (for budget_exceeded flag)."),
        budget: z.number().optional().describe("Alias for max_total."),
      },
    },
    async (args) => run(() => gatekeeper.previewOrder(bind("preview_order", args))),
  );

  /* 6. place_order (RED) */
  server.registerTool(
    "place_order",
    {
      title: "Place order (RED — user permission required)",
      description:
        "RED: places a real order. Requires the confirmation_id returned by preview_order. The confirmation must be pending, unexpired, unused, from this session, and the cart must still match the previewed snapshot (version, items, prices, total). The server re-validates policy and recomputes prices in the sandbox before committing the order. NEVER call this unless the user has explicitly approved the shown preview; for totals above ₹2000 ask a second time. After success the cart is cleared.",
      inputSchema: {
        user_id: userId,
        confirmation_id: z.string().describe("Confirmation id from preview_order, e.g. CONF-XXXXXX."),
        confirm_above_2000: z.boolean().optional().describe("Set true only after the user explicitly approved a total above ₹2000."),
      },
    },
    async (args) => run(() => gatekeeper.placeOrder(bind("place_order", args))),
  );

  /* 7. track_order (GREEN) */
  server.registerTool(
    "track_order",
    {
      title: "Track order",
      description: "GREEN (read-only). Returns an order's status, items, total, ETA, remaining minutes, timeline, and whether it can still be cancelled.",
      inputSchema: {
        user_id: userId,
        order_id: z.string().optional().describe("Order id, e.g. ORD-1001. If omitted, the latest order is used."),
      },
    },
    async (args) => run(() => gatekeeper.trackOrder(bind("track_order", args))),
  );

  /* 8. cancel_order (RED) */
  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order (RED — user permission required)",
      description:
        "RED: cancels a placed order and initiates a full refund. Only orders still in 'placed' or 'preparing' status can be cancelled; out-for-delivery and delivered orders cannot. Only call after the user explicitly asks to cancel this order.",
      inputSchema: {
        user_id: userId,
        order_id: z.string().optional().describe("Order id to cancel. If omitted, the latest active order is cancelled."),
      },
    },
    async (args) => run(() => gatekeeper.cancelOrder(bind("cancel_order", args))),
  );

  void TOOL_TIERS;
}
