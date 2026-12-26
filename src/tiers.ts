import type { Tier } from "./types.js";

/**
 * Deterministic command classification used by the Gatekeeper and mirrored
 * (never overridden) by Sentinel. The LLM can only recommend; these tiers are
 * the authority.
 *
 * GREEN  — read-only / computation; auto-execute.
 * YELLOW — mutates cart state after deterministic policy validation; no permission needed.
 * RED    — irreversible / external effect; explicit user approval required.
 * DENY   — any policy violation (allergen, diet, closed, stale/expired confirmation).
 */
export const TOOL_TIERS: Record<string, Tier> = {
  search_restaurants: "GREEN",
  get_menu: "GREEN",
  view_cart: "GREEN",
  preview_order: "GREEN",
  track_order: "GREEN",
  add_to_cart: "YELLOW",
  place_order: "RED",
  cancel_order: "RED",
};

export const RED_TOOLS = new Set(["place_order", "cancel_order"]);

export function tierOf(tool: string): Tier | undefined {
  return TOOL_TIERS[tool];
}
