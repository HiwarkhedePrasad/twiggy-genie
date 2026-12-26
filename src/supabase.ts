/**
 * Supabase auth bridge.
 *
 * The web app signs users up / logs them in with Supabase (email + password)
 * and sends the resulting JWT as the same `Authorization: Bearer` token used
 * by eval tokens. Since we do not ship the project's JWT secret to the app
 * server, tokens are verified by Supabase's own auth endpoint
 * (`GET /auth/v1/user`) and the profile row is read via PostgREST with RLS.
 *
 * Verified tokens + profiles are cached briefly to keep MCP calls fast.
 */
import type { AuthContext } from "./auth.js";
import type { UserProfile } from "./store.js";

const CACHE_TTL_MS = 60_000;

const authCache = new Map<string, { ctx: AuthContext | null; at: number }>();

export function supabaseConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
}

export function isSupabaseJwt(token: string): boolean {
  return token.startsWith("eyJ") && token.split(".").length === 3;
}

function headersFor(token: string): Record<string, string> {
  return {
    apikey: process.env.SUPABASE_ANON_KEY ?? "",
    Authorization: `Bearer ${token}`,
  };
}

/**
 * Resolve a Supabase JWT to theTwiggy AuthContext (user id + profile), or
 * null if the token is invalid / Supabase is not configured.
 */
export async function resolveSupabaseAuth(token: string): Promise<AuthContext | null> {
  if (!supabaseConfigured() || !isSupabaseJwt(token)) return null;
  const hit = authCache.get(token);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.ctx;

  let ctx: AuthContext | null = null;
  try {
    const base = process.env.SUPABASE_URL as string;
    const res = await fetch(`${base}/auth/v1/user`, { headers: headersFor(token) });
    if (res.ok) {
      const user = (await res.json()) as { id?: string; email?: string };
      if (user && typeof user.id === "string" && user.id) {
        const profile = await loadProfile(base, token, user.id);
        const userId = `su-${user.id}`;
        ctx = {
          userId,
          profile: {
            diet: profile.diet,
            allergens: profile.allergens,
            city: profile.city,
            budgetPaise: profile.budgetPaise,
            address: profile.address ?? (user.email ? `for ${user.email}` : undefined),
          },
        };
      }
    }
  } catch {
    ctx = null; // network failure → reject (fail closed)
  }
  authCache.set(token, { ctx, at: Date.now() });
  return ctx;
}

async function loadProfile(base: string, token: string, userId: string): Promise<UserProfile> {
  try {
    const res = await fetch(
      `${base}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=diet,allergens,city,budget,address`,
      { headers: headersFor(token) },
    );
    if (!res.ok) return { allergens: [] };
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return { allergens: [] };
    return {
      diet: typeof row.diet === "string" ? row.diet : undefined,
      allergens: Array.isArray(row.allergens) ? row.allergens.map(String) : [],
      city: typeof row.city === "string" && row.city ? row.city : undefined,
      budgetPaise:
        row.budget != null && Number.isFinite(Number(row.budget))
          ? Math.round(Number(row.budget) * 100)
          : undefined,
      address: typeof row.address === "string" ? row.address : undefined,
    };
  } catch {
    return { allergens: [] };
  }
}
