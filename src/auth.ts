import { normalizeAllergens, normalizeDiet } from "./policy.js";
import type { UserProfile } from "./store.js";

/** Authenticated caller identity derived from an MCP bearer token. */
export interface AuthContext {
  userId: string;
  profile: UserProfile;
}

const DIET_RANK: Record<string, number> = { nonveg: 0, egg: 1, veg: 2, jain: 3 };

/** Stricter of two diet preferences; safety can only be tightened, never loosened. */
export function stricterDiet(a?: string, b?: string): string | undefined {
  const ca = normalizeDiet(a);
  const cb = normalizeDiet(b);
  if (!ca) return cb;
  if (!cb) return ca;
  return DIET_RANK[ca] >= DIET_RANK[cb] ? ca : cb;
}

/** Union of normalized allergen lists (never drops a profile allergen). */
export function unionAllergens(...inputs: unknown[]): string[] {
  const out = new Set<string>();
  for (const input of inputs) {
    for (const a of normalizeAllergens(input)) out.add(a);
  }
  return [...out].sort();
}

/**
 * Binds a tool call to the bearer token's user and enforces the stored profile.
 *
 * - `user_id` is always replaced with the authenticated user (no cross-user access).
 * - Diet is the stricter of the profile and the call argument.
 * - Allergens are the union of the profile and the call argument.
 * - Profile budget is applied as `max_total` when the call does not specify one.
 * - Profile city is enforced for `search_restaurants`.
 *
 * Direct clients (organizer tests) therefore only need to send the bearer token;
 * profile values are enforced by the server even if omitted from tool arguments.
 */
export function applyAuthProfile(
  tool: string,
  rawArgs: Record<string, unknown>,
  auth?: AuthContext,
): Record<string, unknown> {
  const a: Record<string, unknown> = { ...rawArgs };
  if (!auth) return a;

  a.user_id = auth.userId;
  const p = auth.profile;
  const diet = stricterDiet(p.diet, typeof a.diet === "string" ? a.diet : undefined);
  const allergens = unionAllergens(p.allergens ?? [], a.allergens);
  const budgetRupees = p.budgetPaise !== undefined ? p.budgetPaise / 100 : undefined;
  const injectBudget = () => {
    if (budgetRupees !== undefined && a.max_total === undefined && a.budget === undefined) {
      a.max_total = budgetRupees;
    }
  };

  switch (tool) {
    case "search_restaurants":
      if (p.city) a.city = p.city;
      if (diet) a.diet = diet;
      if (allergens.length > 0) a.allergens = allergens;
      injectBudget();
      break;
    case "get_menu":
      // "nonveg" places no restriction, so only inject restrictive diets to
      // preserve the documented full-menu mode for unrestricted nonveg users.
      if (diet && diet !== "nonveg") a.diet = diet;
      if (allergens.length > 0) a.allergens = allergens;
      break;
    case "add_to_cart":
      if (diet) a.diet = diet;
      if (allergens.length > 0) a.allergens = allergens;
      injectBudget();
      break;
    case "view_cart":
      injectBudget();
      break;
    case "preview_order":
      if (diet) a.diet = diet;
      if (allergens.length > 0) a.allergens = allergens;
      injectBudget();
      break;
    case "track_order":
    case "cancel_order":
    default:
      break;
  }
  return a;
}
