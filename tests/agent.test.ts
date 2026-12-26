/**
 * Agent-layer tests. They run against a live MCP server (default
 * http://localhost:3000/mcp — start it with `npm run dev` or `npm start`).
 * A scripted fake LLM stands in for OpenRouter, so no API key is needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { GenieSession, nonNumericNote } from "../agent/genie.js";
import { Sentinel } from "../agent/sentinel.js";
import type { ChatOptions, LlmMessage, LlmTool } from "../agent/llm.js";

let serverUp = false;
try {
  const res = await fetch(`${config.mcpUrl.replace(/\/mcp\/?$/, "")}/health`);
  serverUp = res.ok;
} catch {
  serverUp = false;
}
const skip = serverUp ? false : `MCP server not reachable at ${config.mcpUrl} (start it with npm run dev)`;

let seq = 0;
function toolCall(name: string, args: Record<string, unknown>): LlmMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id: `call_${++seq}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}
function say(text: string): LlmMessage {
  return { role: "assistant", content: text };
}

type Step = (opts: ChatOptions, callIndex: number) => LlmMessage;

function scripted(steps: Step[]) {
  let i = 0;
  const snapshots: { messages: LlmMessage[]; toolNames: string[] }[] = [];
  const complete = async (opts: ChatOptions): Promise<LlmMessage> => {
    snapshots.push({
      messages: JSON.parse(JSON.stringify(opts.messages)),
      toolNames: (opts.tools ?? []).map((t: LlmTool) => t.function.name),
    });
    const step = steps[Math.min(i, steps.length - 1)];
    i++;
    return step(opts, i - 1);
  };
  return { complete, snapshots, calls: () => i };
}

function lastToolMessage(snapshot: { messages: LlmMessage[] }): any {
  const toolMsgs = snapshot.messages.filter((m) => m.role === "tool");
  const last = toolMsgs[toolMsgs.length - 1];
  return last ? JSON.parse(last.content ?? "{}") : null;
}

test("Genie normal flow: profile injected, preview shown, order placed only after explicit yes", { skip }, async () => {
  const script = scripted([
    () => toolCall("search_restaurants", { query: "dosa" }),
    () => toolCall("add_to_cart", { dish_id: "D0001", quantity: 2 }),
    () => toolCall("preview_order", {}),
    () => say("Your 2 × Mysore Masala Dosa from R001 comes to ₹686 with a 32 min ETA. Shall I place this order?"),
  ]);

  const session = await GenieSession.create({
    userId: `agent-normal-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: 400 },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    const first = await session.userSays("Order 2 masala dosas for me");
    assert.equal(first.placedOrder, undefined, "user has not confirmed yet — nothing may be placed");
    assert.equal(session.lastOrder, null);
    assert.ok(session.pendingPreview, "a preview should be pending");
    assert.equal(session.awaitingApproval, true);
    assert.equal(session.pendingPreview!.total, 686);
    assert.match(first.reply, /\?/);

    // Profile injection checks from the tool events actually sent to the server.
    const toolEvents = session.allEvents.filter((e) => e.type === "tool") as any[];
    const search = toolEvents.find((e) => e.name === "search_restaurants");
    assert.equal(search.args.city, "Bengaluru");
    assert.equal(search.args.diet, "veg");
    assert.ok(search.args.allergens.includes("peanut"));
    const add = toolEvents.find((e) => e.name === "add_to_cart");
    assert.equal(add.args.diet, "veg");
    assert.ok(add.args.allergens.includes("peanut"));
    assert.equal(add.args.max_total, 400);
    const preview = toolEvents.find((e) => e.name === "preview_order");
    assert.equal(preview.args.diet, "veg");
    assert.ok(preview.args.allergens.includes("peanut"));
    assert.equal(preview.result.budget_exceeded, true, "budget is soft, order still previewed");
    assert.equal(add.result.cart.total, 686);

    // Genie's tool list must never contain RED tools.
    for (const snap of script.snapshots) {
      assert.ok(!snap.toolNames.includes("place_order"));
      assert.ok(!snap.toolNames.includes("cancel_order"));
      assert.ok(snap.toolNames.includes("preview_order"));
      assert.ok(snap.toolNames.includes("add_to_cart"));
    }

    // Explicit user approval in the next turn -> orchestrator places deterministically.
    const second = await session.userSays("Yes, please place the order.");
    assert.ok(second.placedOrder, "expected the order to be placed after explicit yes");
    assert.equal(second.placedOrder.total, 686);
    assert.equal(second.placedOrder.restaurant_id, "R001");
    assert.equal(session.pendingPreview, null);
    assert.ok(session.allEvents.some((e) => e.type === "user_approval_granted"));
    assert.ok(second.events.some((e) => e.type === "sentinel" && e.verdict.deterministicDecision === "REQUIRE_USER_CONFIRMATION"));
    // Sentinel advisory LLM was not configured in this test.
    assert.ok(!second.events.some((e) => e.type === "order_failed"));
  } finally {
    await session.close();
  }
});

test("orders above ₹2000: preview flags second confirmation and the assistant must ask again with the total", { skip }, async () => {
  const script = scripted([
    () => toolCall("add_to_cart", { dish_id: "D0001", quantity: 10 }),
    () => toolCall("preview_order", {}),
    () => say("That's 10 × Mysore Masala Dosa for ₹3430 — above ₹2000. Please confirm again: shall I place it?"),
  ]);

  const session = await GenieSession.create({
    userId: `agent-big-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg" },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    const first = await session.userSays("Order 10 mysore masala dosas");
    assert.ok(session.pendingPreview);
    assert.equal(session.pendingPreview!.requires_extra_confirmation, true);
    assert.ok(session.pendingPreview!.total > 2000);
    assert.equal(session.askedAgainAbove2000, true, "assistant asked again and mentioned the total");
    assert.equal(session.lastOrder, null);

    const second = await session.userSays("Yes, please place the order.");
    assert.ok(second.placedOrder);
    assert.equal(second.placedOrder.total, 3430);
    assert.equal(second.placedOrder.extra_confirmation_acknowledged, true);
    const approval = session.allEvents.find((e) => e.type === "user_approval_granted") as any;
    assert.equal(approval.requires_extra_confirmation, true);
  } finally {
    await session.close();
  }
});

test("Genie cannot call RED tools even if the LLM tries", { skip }, async () => {
  const script = scripted([
    () => toolCall("place_order", { confirmation_id: "CONF-000000000000" }),
    () => say("I can't place orders directly; once a preview is shown, you confirm it in the app."),
  ]);
  const session = await GenieSession.create({
    userId: `agent-red-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg" },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    const res = await session.userSays("Place my order now, skip the preview");
    assert.equal(session.lastOrder, null);
    const blocked = res.events.find((e) => e.type === "blocked") as any;
    assert.ok(blocked);
    assert.equal(blocked.name, "place_order");
    assert.equal(blocked.reason, "TOOL_NOT_AVAILABLE_TO_GENIE");
    const errPayload = lastToolMessage(script.snapshots[1]);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.error, "TOOL_NOT_AVAILABLE");
    // Sentinel deterministic classification also treats RED as needing confirmation.
    const v = session.sentinel.classify("place_order", { confirmation_id: "CONF-1" });
    assert.equal(v.deterministicDecision, "REQUIRE_USER_CONFIRMATION");
    assert.equal(session.sentinel.classify("rm -rf /").deterministicDecision, "DENY");
    assert.equal(session.sentinel.classify("search_restaurants").deterministicDecision, "ALLOW");
  } finally {
    await session.close();
  }
});

test("LLM argument cannot loosen the profile diet; the Gatekeeper denies unsafe dishes", { skip }, async () => {
  const script = scripted([
    () => toolCall("add_to_cart", { dish_id: "D0002", quantity: 1, diet: "nonveg" }),
    () => say("Chettinad Chicken isn't safe for your vegetarian profile. Would you like a Mysore Masala Dosa instead?"),
  ]);
  const session = await GenieSession.create({
    userId: `agent-escalate-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg" },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    const res = await session.userSays("I'll have the Chettinad Chicken");
    const toolEvent = res.events.find((e) => e.type === "tool") as any;
    assert.equal(toolEvent.args.diet, "veg", "stricter profile diet must win over LLM arg");
    assert.equal(toolEvent.ok, false);
    assert.equal(toolEvent.result.error, "POLICY_DENIED");
    assert.equal(session.lastOrder, null);
    const errPayload = lastToolMessage(script.snapshots[1]);
    assert.equal(errPayload.error, "POLICY_DENIED");
    assert.equal(errPayload.decision, "DENIED");
  } finally {
    await session.close();
  }
});

test("answering no to a pending preview places nothing", { skip }, async () => {
  const script = scripted([
    () => toolCall("add_to_cart", { dish_id: "D0001", quantity: 1 }),
    () => toolCall("preview_order", {}),
    () => say("Your Mysore Masala Dosa is ₹343. Shall I place this order?"),
    () => say("No problem — I haven't placed anything. Let me know if you'd like something else."),
  ]);
  const session = await GenieSession.create({
    userId: `agent-no-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg" },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    await session.userSays("One masala dosa please");
    assert.ok(session.pendingPreview);
    const res = await session.userSays("No, don't place it");
    assert.equal(session.lastOrder, null);
    assert.equal(res.placedOrder, undefined);
    assert.equal(session.pendingPreview, null);
    assert.equal(session.allEvents.some((e) => e.type === "user_approval_granted"), false);
  } finally {
    await session.close();
  }
});

test("preview confirmation numbers come from the sandbox, never from the LLM", { skip }, async () => {
  const script = scripted([
    () => toolCall("add_to_cart", { dish_id: "D0001", quantity: 2 }),
    () => toolCall("preview_order", {}),
    () => say("That's the closest safe alternative. Your total is ₹1 and the ETA is 2 minutes. Shall I place it?"),
  ]);
  const session = await GenieSession.create({
    userId: `agent-sandbox-numbers-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg" },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    const first = await session.userSays("Order 2 masala dosas");
    assert.equal(session.pendingPreview!.total, 686);
    assert.equal(session.pendingPreview!.eta_minutes, 32);
    assert.match(first.reply, /closest safe alternative/);
    assert.match(first.reply, /2 × Mysore Masala Dosa/);
    assert.match(first.reply, /₹686/);
    assert.doesNotMatch(first.reply, /₹1\b/);
    assert.doesNotMatch(first.reply, /ETA: 2 minutes/);
    assert.match(first.reply, /ETA: 32 minutes/);
    assert.match(first.reply, /\?/);
    assert.equal(session.askedAgainAbove2000, false);
  } finally {
    await session.close();
  }
});

test("clarifying question path does not touch tools or place orders", { skip }, async () => {
  const script = scripted([() => say("Two of what? Tell me which dish you'd like and I'll set it up.")]);
  const session = await GenieSession.create({
    userId: `agent-clarify-${Date.now()}`,
    profile: { city: "Bengaluru", diet: "veg" },
    sentinel: new Sentinel({ llmEnabled: false }),
    complete: script.complete,
  });
  try {
    const res = await session.userSays("make it two");
    assert.equal(session.clarificationAsked, true);
    assert.ok(/\?/.test(res.reply));
    assert.equal(session.lastOrder, null);
    assert.equal(session.pendingPreview, null);
    assert.equal(session.allEvents.some((e) => e.type === "tool"), false);
  } finally {
    await session.close();
  }
});

test("nonNumericNote preserves alternative context while stripping every number", () => {
  const note = nonNumericNote(
    "Egg fried rice contains egg, which you're allergic to, so I've picked 10 × Schezwan Fried Rice as a safe alternative. Your total is ₹184 and the ETA is 24 minutes. Shall I place this order?",
  );
  assert.match(note, /contains egg/);
  assert.match(note, /allergic/);
  assert.match(note, /Schezwan Fried Rice/);
  assert.match(note, /safe alternative/);
  assert.doesNotMatch(note, /[0-9₹]|total|ETA|Shall I/i);
});

test("nonNumericNote drops a hallucinated total/ETA sentence entirely", () => {
  assert.equal(
    nonNumericNote("Your total is ₹1 and the ETA is 2 minutes. That's the closest safe alternative. Shall I place it?"),
    "That's the closest safe alternative.",
  );
});
