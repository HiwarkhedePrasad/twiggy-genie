/**
 * Interactive Twiggy Genie CLI (Genie + Sentinel over the live MCP server).
 *
 *   npm run agent -- --city Bengaluru --diet veg --allergens peanut
 *   npm run agent -- --city Mumbai --diet nonveg --verbose
 *
 * You talk to Genie; Genie can only search, filter, add to cart and preview.
 * When Genie shows a preview and you answer "yes", the orchestrator records
 * your approval and invokes the RED place_order tool deterministically.
 */
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { config } from "../src/config.js";
import { GenieSession, type GenieEvent, type Profile } from "./genie.js";
import { Sentinel } from "./sentinel.js";
import { hasLlmKey } from "./llm.js";

const argv = process.argv.slice(2);
function argValue(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const verbose = argv.includes("--verbose");
const sentinelLlm = !argv.includes("--no-sentinel-llm") && config.sentinelLlm;

const profile: Profile = {
  city: argValue("--city") ?? "Bengaluru",
  diet: argValue("--diet") ?? "veg",
  allergens: (argValue("--allergens") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  budget: argValue("--budget") ? Number(argValue("--budget")) : undefined,
  max_eta: argValue("--max-eta") ? Number(argValue("--max-eta")) : undefined,
};
const userId = argValue("--user") ?? "cli-user";

function printEvents(events: GenieEvent[]): void {
  for (const e of events) {
    if (e.type === "tool") {
      console.log(`  [${e.tier}] ${e.name}(${JSON.stringify(e.args)}) -> ${e.ok ? "ok" : "error"}`);
    } else if (e.type === "blocked") {
      console.log(`  [BLOCKED] ${e.name} — ${e.reason}`);
    } else if (e.type === "sentinel") {
      console.log(`  ${e.text}`);
    } else if (e.type === "awaiting_confirmation") {
      console.log(`  [Gatekeeper] Preview ${e.preview.confirmation_id} shown — order NOT placed; waiting for your explicit confirmation.`);
    } else if (e.type === "user_approval_granted") {
      console.log(`  [User] Explicit approval recorded for ${e.confirmation_id}${e.requires_extra_confirmation ? " (total > ₹2000 acknowledged)" : ""}`);
    } else if (e.type === "order_failed") {
      console.log(`  [Gatekeeper] place_order rejected: ${JSON.stringify(e.error)}`);
    } else if (e.type === "error") {
      console.log(`  [Error] ${e.message}`);
    }
  }
}

async function main(): Promise<void> {
  if (!hasLlmKey()) {
    console.error("OPENROUTER_API_KEY is missing. Add it to .env (see .env.example).");
    process.exit(2);
  }
  console.log("Twiggy Genie — Genie Guard demo");
  console.log(`Profile: ${JSON.stringify(profile)}`);
  console.log(`Model: ${config.openrouter.model} | Sentinel advisory LLM: ${sentinelLlm ? "on" : "off"} | MCP: ${config.mcpUrl}`);
  console.log("Type your request ('exit' to quit).");

  const session = await GenieSession.create({
    userId,
    profile,
    sentinel: new Sentinel({ llmEnabled: sentinelLlm }),
  });
  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const text = (await rl.question("\nYou: ")).trim();
      if (!text) continue;
      if (["exit", "quit", "q"].includes(text.toLowerCase())) break;
      try {
        const res = await session.userSays(text);
        if (verbose) printEvents(res.events);
        console.log(`\nGenie: ${res.reply}`);
        if (session.pendingPreview && session.awaitingApproval) {
          console.log("  (Reply 'yes' to approve this exact preview, or 'no' to cancel.)");
        }
      } catch (err) {
        console.error("Error:", err instanceof Error ? err.message : err);
      }
    }
  } finally {
    rl.close();
    await session.close();
  }
}

main().catch((err) => {
  console.error("agent fatal:", err);
  process.exit(1);
});
