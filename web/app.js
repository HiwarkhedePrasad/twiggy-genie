/* Twiggy Genie web app — plain JS, no build step. */
"use strict";

const $ = (id) => document.getElementById(id);
const state = {
  token: null,
  mode: "guest", // guest | supabase
  sessionId: null,
  cfg: { supabaseUrl: "", supabaseAnonKey: "" },
  sb: null, // supabase client
  orderPoll: null,
};

/* ---------------- small helpers ---------------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  if (res.status === 401) {
    logout("Session expired — please sign in again.");
    throw new Error("unauthorized");
  }
  return res;
}

function showError(el, msg) {
  el.textContent = msg;
  el.hidden = false;
}

function esc(s) {
  const d = document.createElement("div");
  d.textContent = String(s ?? "");
  return d.innerHTML;
}

/* ---------------- auth tabs ---------------- */

document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
    t.classList.add("active");
    $("guestForm").classList.toggle("active", t.dataset.tab === "guest");
    $("accountForm").hidden = t.dataset.tab !== "account";
  }),
);

document.querySelectorAll(".subtab").forEach((t) =>
  t.addEventListener("click", () => {
    document.querySelectorAll(".subtab").forEach((x) => x.classList.remove("active"));
    t.classList.add("active");
    const signup = t.dataset.sub === "signup";
    $("loginFields").hidden = signup;
    $("signupFields").hidden = !signup;
    $("accountSubmit").textContent = signup ? "Create account" : "Log in";
  }),
);

document.querySelectorAll("#gAllergens .chip").forEach((c) =>
  c.addEventListener("click", () => c.classList.toggle("on")),
);

/* ---------------- guest (organizer contract token) ---------------- */

$("guestForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const allergens = [...document.querySelectorAll("#gAllergens .chip.on")].map((c) => c.dataset.v);
  const profile = {
    diet: $("gDiet").value,
    city: $("gCity").value,
    allergens,
    ...( $("gBudget").value ? { budget: Number($("gBudget").value) } : {}),
  };
  $("guestForm").querySelector("button").disabled = true;
  try {
    const res = await fetch("/api/eval/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.message || "Could not start session");
    enterApp(body.token, "guest", profile);
  } catch (err) {
    showError($("authError"), err.message);
  } finally {
    $("guestForm").querySelector("button").disabled = false;
  }
});

/* ---------------- supabase account ---------------- */

$("accountForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("authError");
  err.hidden = true;
  try {
    if (!state.sb) throw new Error("Account auth is not configured on this deployment (use Guest demo).");
    const signup = document.querySelector(".subtab.active").dataset.sub === "signup";
    let auth;
    if (signup) {
      auth = await state.sb.auth.signUp({
        email: $("sEmail").value,
        password: $("sPass").value,
      });
      if (auth.data.user && !auth.data.session) {
        throw new Error("Check your email to confirm the account, then log in.");
      }
      // save profile row (RLS: users can only touch their own row; PK is id)
      await state.sb.from("profiles").upsert({
        id: auth.data.user.id,
        address: $("sAddress").value,
        diet: $("sDiet").value,
        allergens: $("sAllergens").value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
        budget: $("sBudget").value ? Number($("sBudget").value) : null,
      });
    } else {
      auth = await state.sb.auth.signInWithPassword({
        email: $("aEmail").value,
        password: $("aPass").value,
      });
    }
    const token = auth.data.session.access_token;
    const { data: profile } = await state.sb.from("profiles").select("*").single();
    enterApp(token, "supabase", profile || {});
  } catch (ex) {
    showError(err, ex.message || String(ex));
  }
});

/* ---------------- enter / leave app ---------------- */

function enterApp(token, mode, profile) {
  state.token = token;
  state.mode = mode;
  state.sessionId = null;
  sessionStorage.setItem("tg_token", token);
  sessionStorage.setItem("tg_mode", mode);
  $("authScreen").style.display = "none";
  $("app").hidden = false;
  $("modeBadge").textContent = mode === "supabase" ? "account" : "guest";
  const bits = [];
  if (profile.diet) bits.push(profile.diet);
  if (profile.city) bits.push(profile.city);
  if (profile.address) bits.push(profile.address);
  $("profileBadge").textContent = bits.join(" · ") || "no profile";
  refreshCart();
  refreshOrder();
}

function logout(msg) {
  clearInterval(state.orderPoll);
  if (state.sb) state.sb.auth.signOut().catch(() => {});
  state.token = null;
  state.sb = null;
  state.sessionId = null;
  sessionStorage.removeItem("tg_token");
  sessionStorage.removeItem("tg_mode");
  $("app").hidden = true;
  $("authScreen").style.display = "flex";
  if (msg) showError($("authError"), msg);
}

$("logoutBtn").addEventListener("click", () => logout());

/* ---------------- chat ---------------- */

function addMsg(role, html) {
  const log = $("chatLog");
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.innerHTML = `<div class="bubble">${html}</div>`;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

function addRaw(html, cls) {
  const log = $("chatLog");
  const div = document.createElement("div");
  div.className = cls;
  div.innerHTML = html;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

function fmtRup(x) {
  return "₹" + Number(x ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function previewCard(p, head) {
  const rows = (p.items || [])
    .map((i) => `<div class="row"><span>${esc(i.name)} × ${i.quantity}</span><span>${fmtRup(i.line_total)}</span></div>`)
    .join("");
  const warn = p.requires_extra_confirmation
    ? `<div class="warn-line">⚠️ Total above ₹2,000 — say “yes” twice (I'll confirm the exact total once more).</div>`
    : "";
  const over = p.budget_exceeded ? `<div class="warn-line">💡 Heads-up: this is above your budget.</div>` : "";
  return `<div class="card">
    <div class="card-head">${head || "🧾 Order preview"} · ${esc(p.restaurant_name)}</div>
    <div class="card-body">${rows}
      <div class="row total"><span>Total</span><span>${fmtRup(p.total)}</span></div>
      <div class="row"><span class="muted">ETA</span><span>${p.eta_minutes} min</span></div>
      ${over}${warn}
    </div>
  </div>`;
}

function orderCard(o) {
  const rows = (o.items || [])
    .map((i) => `<div class="row"><span>${esc(i.name)} × ${i.quantity}</span><span>${fmtRup(i.line_total)}</span></div>`)
    .join("");
  return `<div class="card">
    <div class="card-head">✅ Order placed · ${esc(o.order_id)}</div>
    <div class="card-body">${rows}
      <div class="row total"><span>Total</span><span>${fmtRup(o.total)}</span></div>
      <div class="row"><span class="muted">ETA</span><span>${o.eta_minutes} min · track it any time</span></div>
    </div>
  </div>`;
}

function renderEvent(e) {
  if (e.type === "tool") {
    const mark = e.ok ? `<span class="ok">✓</span>` : `<span class="fail">✗</span>`;
    addRaw(
      `${mark} <span class="tier">[${e.tier}]</span> ${esc(e.name)}(${esc(JSON.stringify(e.args ?? {}).slice(0, 120))})`,
      "trace",
    );
  } else if (e.type === "blocked") {
    addRaw(`<span class="fail">⛔ blocked</span> ${esc(e.name)} — ${esc(e.reason)}`, "trace");
  } else if (e.type === "sentinel") {
    addRaw(`🛡️ sentinel: ${esc(e.text)}`, "trace");
  } else if (e.type === "preview" || e.type === "awaiting_confirmation") {
    if (e.type === "preview") addRaw("", "trace") && addRaw(previewCard(e.preview), "msg");
  } else if (e.type === "order_placed") {
    addRaw(orderCard(e.order), "msg");
  } else if (e.type === "order_failed") {
    addRaw(`<span class="fail">order failed:</span> ${esc(JSON.stringify(e.error))}`, "trace");
  } else if (e.type === "user_approval_granted") {
    addRaw(`🙋 approval recorded for ${esc(e.confirmation_id)}`, "trace");
  }
}

async function sendChat() {
  const input = $("chatInput");
  const text = input.value.trim();
  if (!text || !state.token) return;
  input.value = "";
  addMsg("user", esc(text));
  $("sendBtn").disabled = true;
  input.disabled = true;
  const typing = addRaw(`<div class="typing"><span></span><span></span><span></span></div>`, "msg");

  try {
    const res = await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ message: text, session_id: state.sessionId }),
    });
    if (!res.ok && res.status !== 200) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `chat failed (${res.status})`);
    }
    // parse SSE stream
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = "message", data = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) ev = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (!data) continue;
        const payload = JSON.parse(data);
        if (ev === "session") state.sessionId = payload.session_id;
        else if (ev === "event") renderEvent(payload);
        else if (ev === "reply") {
          typing.remove();
          if (payload.text) addMsg("assistant", esc(payload.text));
          if (payload.awaiting_approval) addRaw(`<div class="bubble" style="border-color: var(--accent)">💬 Reply <b>“yes”</b> to place this order.</div>`, "msg");
          if (payload.placed) { addRaw(orderCard(payload.placed), "msg"); refreshOrder(); }
        } else if (ev === "error") {
          typing.remove();
          addRaw(`<span class="fail">⚠️ ${esc(payload.message)}</span>`, "trace");
        }
      }
    }
  } catch (err) {
    typing.remove();
    addRaw(`<span class="fail">⚠️ ${esc(err.message)}</span>`, "trace");
  } finally {
    typing.remove();
    $("sendBtn").disabled = false;
    input.disabled = false;
    input.focus();
    refreshCart();
  }
}

$("sendBtn").addEventListener("click", sendChat);
$("chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});

/* ---------------- cart panel ---------------- */

async function refreshCart() {
  if (!state.token) return;
  try {
    const res = await api("/api/cart");
    const c = await res.json();
    if (c.empty) {
      $("cartBody").innerHTML = `<p class="muted">Cart is empty.</p>`;
      return;
    }
    const rows = (c.items || [])
      .map((i) => `<div class="row"><span>${esc(i.name)} × ${i.quantity}</span><span>${fmtRup(i.line_total)}</span></div>`)
      .join("");
    const flags = [];
    if (c.requires_extra_confirmation) flags.push(`<div class="flag">⚠️ Above ₹2,000 — extra confirmation needed</div>`);
    if (c.budget_exceeded) flags.push(`<div class="flag">💡 Above your budget</div>`);
    $("cartBody").innerHTML = `
      <p><b>${esc(c.restaurant_name)}</b> · cart v${c.cart_version}</p>
      ${rows}
      <div class="row total"><span>Total</span><span>${fmtRup(c.total)}</span></div>
      <div class="row"><span class="muted">ETA</span><span>${c.eta_minutes} min</span></div>
      ${flags.join("")}
      <p class="muted" style="margin-top:6px">guard: ${esc(c.guard?.diet || "any")}${(c.guard?.allergens || []).length ? ", avoid " + esc(c.guard.allergens.join(", ")) : ""}</p>`;
  } catch {
    /* panel is best-effort */
  }
}

/* ---------------- order panel ---------------- */

const STEPS = ["placed", "accepted", "preparing", "out_for_delivery", "delivered"];

async function refreshOrder() {
  if (!state.token) return;
  try {
    const res = await api("/api/orders");
    const o = await res.json();
    if (o.none || !o.order_id) {
      $("orderBody").innerHTML = `<p class="muted">No active order.</p>`;
      return;
    }
    let stepsHtml;
    if (o.status === "cancelled") {
      stepsHtml = `<ul class="steps"><li class="cancel"><span class="dot"></span> cancelled — refund initiated</li></ul>`;
    } else {
      const current = STEPS.indexOf(o.status);
      stepsHtml =
        `<ul class="steps">` +
        STEPS.map(
          (s, i) =>
            `<li class="${i < current ? "done" : i === current ? "done current" : ""}"><span class="dot"></span> ${s.replace(/_/g, " ")}</li>`,
        ).join("") +
        `</ul>`;
    }
    $("orderBody").innerHTML = `
      <p><b>${esc(o.order_id)}</b> · ${esc(o.restaurant_name)} · ${fmtRup(o.total)}</p>
      ${stepsHtml}
      ${o.status !== "delivered" && o.status !== "cancelled" ? `<p class="muted">${o.minutes_remaining} min remaining · ${o.can_cancel ? "cancellable" : "no longer cancellable"}</p>` : ""}`;
    // keep polling while active
    clearInterval(state.orderPoll);
    if (o.status !== "delivered" && o.status !== "cancelled") {
      state.orderPoll = setInterval(refreshOrder, 10000);
    }
  } catch {
    /* best-effort */
  }
}

/* ---------------- boot ---------------- */

(async function boot() {
  try {
    const res = await fetch("/api/config");
    state.cfg = await res.json();
  } catch {
    state.cfg = { supabaseUrl: "", supabaseAnonKey: "" };
  }
  if (state.cfg.supabaseUrl && state.cfg.supabaseAnonKey) {
    try {
      const mod = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
      state.sb = mod.createClient(state.cfg.supabaseUrl, state.cfg.supabaseAnonKey);
      $("accountNote").textContent = "Email + password auth via Supabase.";
    } catch {
      $("accountNote").textContent = "Supabase SDK failed to load — use Guest demo.";
    }
  } else {
    $("tabAccount").style.display = "none";
  }
  // resume a guest session after reload
  const tok = sessionStorage.getItem("tg_token");
  const mode = sessionStorage.getItem("tg_mode") || "guest";
  if (tok) {
    state.token = tok;
    enterApp(tok, mode, {});
  }
})();
