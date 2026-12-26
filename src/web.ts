/**
 * Genie web app backend.
 *
 * - POST /api/chat   — SSE stream of one Genie turn (tool trace + reply) for a
 *                      browser session. Genie runs server-side over the same
 *                      MCP tools, as the bearer-token user.
 * - GET  /api/cart   — live cart for the token's user (cart panel).
 * - GET  /api/orders — latest order + simulator status (order panel).
 * - GET  /api/config — publishable frontend config (Supabase URL + anon key).
 * - GET  /           — static web app from web/ (plain HTML/CSS/JS).
 *
 * The browser authenticates with the same bearer tokens as /mcp:
 * a Supabase JWT (sign up / log in) or an eval token (guest demo).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { config } from "./config.js";
import type { Runtime } from "./runtime.js";
import type { AuthContext } from "./auth.js";
import { GenieSession, type Profile } from "../agent/genie.js";

const SESSION_TTL_MS = 30 * 60 * 1000;

interface ChatSession {
  genie: GenieSession;
  lastSeen: number;
}

export function bearerTokenOf(req: express.Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return match ? match[1] : null;
}

function profileOf(auth: AuthContext): Profile {
  const p = auth.profile;
  return {
    city: p.city,
    diet: p.diet,
    allergens: [...(p.allergens ?? [])],
    budget: p.budgetPaise !== undefined ? p.budgetPaise / 100 : undefined,
    max_eta: p.maxEtaMinutes,
  };
}

export function registerWeb(
  app: express.Express,
  runtime: Runtime,
  authenticate: (req: express.Request) => Promise<AuthContext | null>,
): void {
  const chatSessions = new Map<string, ChatSession>();

  function sweep(now = Date.now()): void {
    for (const [sid, s] of chatSessions) {
      if (now - s.lastSeen > SESSION_TTL_MS) {
        chatSessions.delete(sid);
        void s.genie.close().catch(() => {});
      }
    }
  }

  app.get("/api/config", (_req, res) => {
    res.json({
      supabaseUrl: process.env.SUPABASE_URL ?? "",
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? "",
      model: config.openrouter.model,
      orderTimeScale: config.orderTimeScale,
    });
  });

  /* ---------------- SSE chat ---------------- */

  app.post("/api/chat", async (req, res) => {
    sweep();
    const auth = await authenticate(req);
    if (!auth) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sign in or start a guest session first." });
      return;
    }
    const token = bearerTokenOf(req);
    if (!token) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) {
      res.status(400).json({ error: "INVALID_MESSAGE", message: "message is required." });
      return;
    }
    const sid = typeof body.session_id === "string" && body.session_id.trim() ? body.session_id.trim() : crypto.randomUUID();

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("session", { session_id: sid });

    let session = chatSessions.get(sid);
    if (!session) {
      try {
        const genie = await GenieSession.create({
          userId: `web-${sid.slice(0, 8)}`,
          profile: profileOf(auth),
          mcpToken: token,
        });
        session = { genie, lastSeen: Date.now() };
        chatSessions.set(sid, session);
      } catch (err) {
        send("error", { message: `Could not start Genie: ${err instanceof Error ? err.message : String(err)}` });
        send("done", {});
        res.end();
        return;
      }
    } else {
      session.lastSeen = Date.now();
    }
    // Always bind the event stream to THIS request's response (sessions live
    // across turns; the previous response object is closed).
    session.genie.onEvent = (e) => send("event", e);

    try {
      const result = await session.genie.userSays(message);
      send("reply", {
        text: result.reply,
        preview: result.preview ?? null,
        awaiting_approval: result.awaitingApproval,
        placed: result.placedOrder ?? null,
      });
    } catch (err) {
      send("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      send("done", { session_id: sid });
      res.end();
    }
  });

  /* ---------------- cart + order panels ---------------- */

  app.get("/api/cart", async (req, res) => {
    const auth = await authenticate(req);
    if (!auth) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    const args: Record<string, unknown> = { user_id: auth.userId };
    if (auth.profile.budgetPaise !== undefined) args.max_total = auth.profile.budgetPaise / 100;
    const cart = await runtime.gatekeeper.viewCart(args);
    res.json(cart);
  });

  app.get("/api/orders", async (req, res) => {
    const auth = await authenticate(req);
    if (!auth) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    try {
      const order = await runtime.gatekeeper.trackOrder({ user_id: auth.userId });
      res.json(order);
    } catch {
      res.json({ ok: true, none: true });
    }
  });

  /* ---------------- static web app ---------------- */

  const webDir = path.join(config.root, "web");
  app.get("/", (_req, res) => {
    const index = path.join(webDir, "index.html");
    if (fs.existsSync(index)) res.sendFile(index);
    else res.json({ name: "Twiggy Genie MCP", note: "web app not built" });
  });
  if (fs.existsSync(webDir)) {
    app.use(express.static(webDir));
  }
}
