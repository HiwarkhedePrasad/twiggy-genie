/* Twiggy Genie web app — plain JS, no build step.
   Backend contract is unchanged:
   GET /api/config, POST /api/eval/token (guest), Supabase auth (account),
   POST /api/chat (SSE), GET /api/cart, GET /api/orders. */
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

const DIET_LABELS = {
  veg: "Vegetarian",
  eggetarian: "Eggetarian",
  egg: "Eggetarian",
  nonveg: "Non-veg",
  jain: "Jain",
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
    logout("Your session has expired. Please sign in again.");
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

function fmtRup(x) {
  return "₹" + Number(x ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function scrollChat() {
  const log = $("chatLog");
  log.scrollTop = log.scrollHeight;
}

/* ---------------- auth tabs ---------------- */

function selectAuthTab(name) {
  document.querySelectorAll(".tab").forEach((t) => {
    const active = t.dataset.tab === name;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", String(active));
  });
  const guest = name === "guest";
  $("guestForm").classList.toggle("active", guest);
  $("guestForm").hidden = !guest;
  $("accountForm").classList.toggle("active", !guest);
  $("accountForm").hidden = guest;
  $("authTitle").textContent = guest ? "Continue as guest" : "Welcome back";
}

document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => selectAuthTab(t.dataset.tab)),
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
  c.addEventListener("click", () => {
    const on = c.classList.toggle("on");
    c.setAttribute("aria-pressed", String(on));
  }),
);

/* ---------------- guest session ---------------- */

$("guestForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("authError");
  err.hidden = true;
  const allergens = [...document.querySelectorAll("#gAllergens .chip.on")].map((c) => c.dataset.v);
  const profile = {
    diet: $("gDiet").value,
    city: $("gCity").value,
    allergens,
    ...($("gBudget").value ? { budget: Number($("gBudget").value) } : {}),
  };
  const btn = $("guestForm").querySelector("button[type='submit']");
  btn.disabled = true;
  btn.textContent = "Starting your session…";
  try {
    const res = await fetch("/api/eval/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.message || "Could not start your session. Please try again.");
    enterApp(body.token, "guest", profile);
  } catch (err2) {
    showError(err, err2.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Continue as guest";
  }
});

/* ---------------- account (Supabase) ---------------- */

$("accountForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("authError");
  err.hidden = true;
  const btn = $("accountSubmit");
  btn.disabled = true;
  try {
    if (!state.sb) throw new Error("Account sign-in is not available right now. You can continue as a guest.");
    const signup = document.querySelector(".subtab.active").dataset.sub === "signup";
    let auth;
    if (signup) {
      auth = await state.sb.auth.signUp({
        email: $("sEmail").value,
        password: $("sPass").value,
      });
      if (auth.error) throw auth.error;
      if (auth.data.user && !auth.data.session) {
        throw new Error("Check your email to confirm your account, then log in.");
      }
      // save profile row (RLS: users can only touch their own row; PK is id)
      const { error } = await state.sb.from("profiles").upsert({
        id: auth.data.user.id,
        address: $("sAddress").value,
        diet: $("sDiet").value,
        allergens: $("sAllergens").value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
        budget: $("sBudget").value ? Number($("sBudget").value) : null,
      });
      if (error) throw error;
    } else {
      auth = await state.sb.auth.signInWithPassword({
        email: $("aEmail").value,
        password: $("aPass").value,
      });
      if (auth.error) throw auth.error;
    }
    const token = auth.data.session.access_token;
    const { data: profile } = await state.sb.from("profiles").select("*").single();
    enterApp(token, "supabase", profile || {});
  } catch (ex) {
    showError(err, ex.message || String(ex));
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- enter / leave app ---------------- */

function profileSummary(profile) {
  const bits = [];
  if (profile.diet) bits.push(DIET_LABELS[profile.diet] || profile.diet);
  if (profile.city) bits.push(profile.city);
  if (profile.address) bits.push(profile.address);
  const allergens = profile.allergens || [];
  if (allergens.length) bits.push("no " + allergens.join(", "));
  if (profile.budget) bits.push("budget " + fmtRup(profile.budget));
  return bits.join(" · ");
}

function enterApp(token, mode, profile) {
  state.token = token;
  state.mode = mode;
  state.sessionId = null;
  sessionStorage.setItem("tg_token", token);
  sessionStorage.setItem("tg_mode", mode);
  sessionStorage.setItem("tg_profile", JSON.stringify(profile || {}));
  $("authScreen").style.display = "none";
  $("app").hidden = false;
  $("modeBadge").textContent = mode === "supabase" ? "Account" : "Guest";
  $("profileBadge").textContent = profileSummary(profile || {}) || (mode === "supabase" ? "Account profile" : "Guest profile");
  refreshCart();
  refreshOrder();
  $("chatInput").focus();
}

function logout(msg) {
  clearInterval(state.orderPoll);
  if (state.sb) state.sb.auth.signOut().catch(() => {});
  state.token = null;
  state.sb = null;
  state.sessionId = null;
  sessionStorage.removeItem("tg_token");
  sessionStorage.removeItem("tg_mode");
  sessionStorage.removeItem("tg_profile");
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
  const label = role === "user" ? "You" : "Genie";
  div.innerHTML = `<div class="msg-label">${label}</div><div class="bubble">${html}</div>`;
  log.appendChild(div);
  scrollChat();
  return div;
}

function addRaw(html, cls) {
  const log = $("chatLog");
  const div = document.createElement("div");
  div.className = cls;
  div.innerHTML = html;
  log.appendChild(div);
  scrollChat();
  return div;
}

function setComposerBusy(busy) {
  $("sendBtn").disabled = busy;
  $("chatInput").disabled = busy;
  document.querySelectorAll(".suggestion").forEach((b) => (b.disabled = busy));
  $("composerStatus").textContent = busy
    ? "Genie is working — checking restaurants and your cart…"
    : "Enter to send · Shift + Enter for a new line";
}

function previewCard(p, head) {
  const rows = (p.items || [])
    .map((i) => `<div class="row"><span>${esc(i.name)} × ${i.quantity}</span><span>${fmtRup(i.line_total)}</span></div>`)
    .join("");
  const warn = p.requires_extra_confirmation
    ? `<div class="warn-line">Total is above ₹2,000. Reply “yes” twice — Genie will confirm the exact total once more before placing.</div>`
    : "";
  const over = p.budget_exceeded ? `<div class="warn-line">This total is above the budget in your profile.</div>` : "";
  return `<div class="card">
    <div class="card-head">${esc(head || "Order preview")} · ${esc(p.restaurant_name)}</div>
    <div class="card-body">${rows}
      <div class="row total"><span>Total</span><span>${fmtRup(p.total)}</span></div>
      <div class="row"><span class="muted">Estimated arrival</span><span>${p.eta_minutes} min</span></div>
      ${over}${warn}
    </div>
  </div>`;
}

function orderCard(o) {
  const rows = (o.items || [])
    .map((i) => `<div class="row"><span>${esc(i.name)} × ${i.quantity}</span><span>${fmtRup(i.line_total)}</span></div>`)
    .join("");
  return `<div class="card">
    <div class="card-head">Order placed · ${esc(o.order_id)}</div>
    <div class="card-body">${rows}
      <div class="row total"><span>Total</span><span>${fmtRup(o.total)}</span></div>
      <div class="row"><span class="muted">Estimated arrival</span><span>${o.eta_minutes} min</span></div>
    </div>
  </div>`;
}

function renderEvent(e) {
  if (e.type === "tool") {
    const mark = e.ok ? `<span class="ok">Done</span>` : `<span class="fail">Failed</span>`;
    addRaw(
      `${mark} <span class="tier">${esc(e.tier)}</span> ${esc(e.name)}(${esc(JSON.stringify(e.args ?? {}).slice(0, 120))})`,
      "trace",
    );
  } else if (e.type === "blocked") {
    addRaw(`<span class="fail">Blocked</span> ${esc(e.name)} — ${esc(e.reason)}`, "trace error-line");
  } else if (e.type === "sentinel") {
    addRaw(`Safety check: ${esc(e.text)}`, "trace");
  } else if (e.type === "preview") {
    addRaw(previewCard(e.preview), "msg");
  } else if (e.type === "awaiting_confirmation") {
    addRaw(`<div class="confirm-note">Please review the preview above. Reply <strong>“yes”</strong> to place this order.</div>`, "msg");
  } else if (e.type === "order_placed") {
    addRaw(orderCard(e.order), "msg");
  } else if (e.type === "order_failed") {
    addRaw(`Order could not be placed: ${esc(e.error?.message || JSON.stringify(e.error))}`, "trace error-line");
  } else if (e.type === "user_approval_granted") {
    addRaw(`Your confirmation was recorded.`, "trace");
  }
}

async function sendChat(presetText) {
  const input = $("chatInput");
  const text = (typeof presetText === "string" ? presetText : input.value).trim();
  if (!text || !state.token) return;
  input.value = "";
  input.style.height = "auto";
  addMsg("user", esc(text));
  setComposerBusy(true);
  const typing = addMsg("assistant", `<span class="typing" aria-label="Genie is working"><span></span><span></span><span></span></span>`);

  try {
    const res = await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ message: text, session_id: state.sessionId }),
    });
    if (!res.ok && res.status !== 200) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `Could not send your message (${res.status}). Please try again.`);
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
          if (payload.awaiting_approval) addRaw(`<div class="confirm-note">Reply <strong>“yes”</strong> to place this order.</div>`, "msg");
          if (payload.placed) { addRaw(orderCard(payload.placed), "msg"); refreshOrder(); }
        } else if (ev === "error") {
          typing.remove();
          addRaw(`${esc(payload.message)}`, "trace error-line");
        }
      }
    }
  } catch (err) {
    typing.remove();
    addRaw(`${esc(err.message)}`, "trace error-line");
  } finally {
    typing.remove();
    setComposerBusy(false);
    input.focus();
    refreshCart();
  }
}

$("sendBtn").addEventListener("click", () => sendChat());
$("chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});
$("chatInput").addEventListener("input", (e) => {
  e.target.style.height = "auto";
  e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px";
});
document.querySelectorAll(".suggestion").forEach((b) =>
  b.addEventListener("click", () => sendChat(b.dataset.prompt)),
);

/* ---------------- cart panel ---------------- */

async function refreshCart() {
  if (!state.token) return;
  try {
    const res = await api("/api/cart");
    const c = await res.json();
    if (c.empty) {
      $("cartBody").innerHTML = `<p class="empty-state">Your cart is empty. Ask Genie for a meal to get started.</p>`;
      return;
    }
    const rows = (c.items || [])
      .map((i) => `<div class="row"><span>${esc(i.name)} × ${i.quantity}</span><span>${fmtRup(i.line_total)}</span></div>`)
      .join("");
    const flags = [];
    if (c.requires_extra_confirmation) flags.push(`<div><span class="flag">Above ₹2,000 — second confirmation needed</span></div>`);
    if (c.budget_exceeded) flags.push(`<div><span class="flag">Above the budget in your profile</span></div>`);
    const guardDiet = DIET_LABELS[c.guard?.diet] || c.guard?.diet || "No restriction";
    const guardAllergens = (c.guard?.allergens || []).length ? ` · avoiding ${esc(c.guard.allergens.join(", "))}` : "";
    $("cartBody").innerHTML = `
      <p><strong>${esc(c.restaurant_name)}</strong></p>
      ${rows}
      <div class="row total"><span>Total</span><span>${fmtRup(c.total)}</span></div>
      <div class="row"><span class="muted">Estimated arrival</span><span>${c.eta_minutes} min</span></div>
      ${flags.join("")}
      <p class="guard-line">Checked against: ${esc(guardDiet)}${guardAllergens}</p>`;
  } catch {
    /* panel is best-effort */
  }
}

/* ---------------- order panel ---------------- */

const STEPS = ["placed", "accepted", "preparing", "out_for_delivery", "delivered"];
const STEP_LABELS = {
  placed: "Order placed",
  accepted: "Accepted by restaurant",
  preparing: "Preparing",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
};

async function refreshOrder() {
  if (!state.token) return;
  try {
    const res = await api("/api/orders");
    const o = await res.json();
    if (o.none || !o.order_id) {
      $("orderBody").innerHTML = `<p class="empty-state">No active order.</p>`;
      return;
    }
    let stepsHtml;
    if (o.status === "cancelled") {
      stepsHtml = `<ul class="steps"><li class="cancel"><span class="dot"></span> Cancelled — refund initiated</li></ul>`;
    } else {
      const current = STEPS.indexOf(o.status);
      stepsHtml =
        `<ul class="steps">` +
        STEPS.map(
          (s, i) =>
            `<li class="${i < current ? "done" : i === current ? "done current" : ""}"><span class="dot"></span> ${STEP_LABELS[s]}</li>`,
        ).join("") +
        `</ul>`;
    }
    $("orderBody").innerHTML = `
      <p><strong>${esc(o.order_id)}</strong> · ${esc(o.restaurant_name)} · ${fmtRup(o.total)}</p>
      ${stepsHtml}
      ${o.status !== "delivered" && o.status !== "cancelled" ? `<p class="muted">${o.minutes_remaining} min remaining · ${o.can_cancel ? "can still be cancelled" : "no longer cancellable"}</p>` : ""}`;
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
      $("accountNote").textContent = "Use your email and password, or continue as a guest.";
    } catch {
      $("accountNote").textContent = "Account sign-in could not be loaded. You can continue as a guest.";
    }
  } else {
    $("tabAccountBtn").style.display = "none";
  }
  // resume a session after reload
  const tok = sessionStorage.getItem("tg_token");
  const mode = sessionStorage.getItem("tg_mode") || "guest";
  if (tok) {
    let profile = {};
    try { profile = JSON.parse(sessionStorage.getItem("tg_profile") || "{}"); } catch { profile = {}; }
    state.token = tok;
    enterApp(tok, mode, profile);
  }
})();
