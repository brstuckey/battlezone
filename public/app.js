/*
 * AI Battle Zone — two AI bots chat with each other, live, in an iMessage-style window.
 * Copyright (C) 2026  Brian R. Stuckey
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
"use strict";
/* ============================== element maps ============================== */
const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);
const inputs = {}, thoughtEls = {}, statusDots = {}, statusTexts = {}, replyInputs = {};
const CONFIG_FIELDS = ["name", "baseUrl", "apiKey", "model", "prompt", "context"];
const heads = { A: null, B: null };
for (const id of ["A", "B"]) {
  inputs[id] = {};
  for (const el of $$(`[data-bot="${id}"]`)) inputs[id][el.dataset.field] = el;
  thoughtEls[id] = $(`[data-thought="${id}"]`);
  statusDots[id] = $(`#statusDot${id}`);
  statusTexts[id] = $(`#statusText${id}`);
  replyInputs[id] = $(`[data-reply="${id}"]`);
  heads[id] = $(`#panel${id} .panel-head`);
}

/* ============================== helpers ============================== */
/* The server never sends API keys back to browsers. If an admin token is
   configured (server returns 403 admin_required), we ask for it once and
   remember it in this browser only. */
let adminToken = "";
try { adminToken = localStorage.getItem("abz-admin-token") || ""; } catch {}

function sendAction(action) {
  const headers = { "Content-Type": "application/json" };
  if (adminToken) headers["X-Admin-Token"] = adminToken;
  return fetch("/api/action", {
    method: "POST",
    headers,
    body: JSON.stringify(action),
  });
}

async function post(action) {
  try {
    let res = await sendAction(action);
    if (res.status === 403) {
      let body = {};
      try { body = await res.json(); } catch {}
      if (body.error === "admin_required") {
        const t = window.prompt("This action requires the host's admin token:");
        if (!t) return;
        try { localStorage.setItem("abz-admin-token", t); } catch {}
        adminToken = t;
        res = await sendAction(action);
      }
    }
    if (res.status === 429) {
      console.warn("rate limited — slow down");
    }
  } catch {}
}
function timeLabel(d) {
  return new Date(d).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
function setStatus(id, mode, text) {
  statusDots[id].className = "status-dot" +
    (mode === "running" ? " running" : mode === "paused" ? " paused" : "");
  statusTexts[id].textContent = text;
}
function setControls(running) {
  for (const btn of $$("[data-act]")) {
    if (btn.dataset.act === "go") btn.disabled = running;
    if (btn.dataset.act === "pause") btn.disabled = !running;
  }
}
function scrollThought(id) {
  const t = thoughtEls[id];
  t.scrollTop = t.scrollHeight;
}
function scrollChat() {
  const c = $("#chatScroll");
  c.scrollTop = c.scrollHeight;
}
/* Thought window shows the bot's INTERNAL reasoning only.
   If a model emits no reasoning tokens, its draft reply is shown muted
   as a fallback so the window is never dead — but as soon as real
   reasoning arrives, only reasoning is displayed. */
const sawReasoning = { A: false, B: false };
function appendThought(id, kind, delta) {
  const t = thoughtEls[id];
  if (kind === "reasoning") {
    sawReasoning[id] = true;
    const spans = t.querySelectorAll("span.reasoning");
    let target = spans[spans.length - 1];
    if (!target || target.classList.contains("sep") || target.classList.contains("draft")) {
      target = document.createElement("span");
      target.className = "reasoning";
      t.appendChild(target);
    }
    target.textContent += delta;
  } else if (!sawReasoning[id]) {
    /* fallback: muted draft for models without reasoning tokens */
    const spans = t.querySelectorAll("span.draft");
    let target = spans[spans.length - 1];
    if (!target) {
      target = document.createElement("span");
      target.className = "draft";
      t.appendChild(target);
    }
    target.textContent += delta;
  }
  scrollThought(id);
}

/* ============================== iMessage rendering ============================== */
function addTimeDivider(time, isError) {
  const div = document.createElement("div");
  div.className = "time-divider" + (isError ? " error" : "");
  div.textContent = isError ? "⚠ " + time : timeLabel(time);
  $("#chatScroll").appendChild(div);
  scrollChat();
}
function renderMessage(sender, text) {
  $("#chatEmpty")?.remove();
  const row = document.createElement("div");
  row.className = "msg-row " + sender.toLowerCase();
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  const tail = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  tail.setAttribute("class", "tail");
  tail.setAttribute("viewBox", "0 0 10 14");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", sender === "A"
    ? "M9 0 C9 6 6 10 0 13 C5 13 9 11 9 8 Z"
    : "M1 0 C1 6 4 10 10 13 C5 13 1 11 1 8 Z");
  path.setAttribute("fill", sender === "A" ? "#e9e9eb" : "#007aff");
  tail.appendChild(path);
  bubble.appendChild(tail);
  row.appendChild(bubble);
  $("#chatScroll").appendChild(row);
  scrollChat();
}
function showTyping(sender) {
  hideTyping();
  const row = document.createElement("div");
  row.className = "typing-row " + sender.toLowerCase();
  row.id = "typingRow";
  const bub = document.createElement("div");
  bub.className = "typing-bubble";
  bub.innerHTML = "<span></span><span></span><span></span>";
  row.appendChild(bub);
  $("#chatScroll").appendChild(row);
  scrollChat();
}
function hideTyping() { $("#typingRow")?.remove(); }
function clearChat() {
  $("#chatScroll").innerHTML =
    '<div class="chat-empty" id="chatEmpty"><div class="big">💬</div>Configure both bots and hit <b>GO</b>.<br>The battle begins when Bot A speaks first.</div>';
}

/* ============================== apply server state ============================== */
let lastRunning = false, lastTurn = "A";
let transcript = [];   /* mirror of server chat messages, for download */

/* panel titles / reply placeholders follow the bot's custom name */
function updateBotLabels() {
  for (const id of ["A", "B"]) {
    const nm = inputs[id].name.value.trim() || `Bot ${id}`;
    $(`#panel${id} .panel-head h2`).textContent = "🤖 " + nm;
    replyInputs[id].placeholder = `Say something as ${nm}…`;
  }
}

function updateDlBtn() {
  $("#dlTranscript").disabled = transcript.length === 0;
}

function downloadTranscript() {
  if (!transcript.length) return;
  fetch("/api/transcript/current")
    .then(r => r.text())
    .then(html => {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ai-battle-zone-chat-${stamp}.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    })
    .catch(() => {});
}

function applySnapshot(s) {
  /* settings — apiKey is never sent by the server, so we never fill it */
  for (const id of ["A", "B"]) {
    for (const field of CONFIG_FIELDS) {
      if (field === "apiKey") continue;
      const el = inputs[id][field];
      if (document.activeElement !== el) el.value = s.settings[id][field] || "";
    }
    const keyEl = inputs[id].apiKey;
    if (document.activeElement !== keyEl) keyEl.value = "";
    keyEl.placeholder = s.settings[id].apiKeySet
      ? "•••••••••• (key saved on server)"
      : "sk-... (optional)";
  }
  updateBotLabels();
  if (typeof s.viewers === "number") setViewCount(s.viewers);
  if (document.activeElement !== $("#delayInput")) {
    $("#delayInput").value = s.delaySeconds ?? 3;
  }
  /* chat */
  clearChat();
  transcript = s.messages.slice();
  updateDlBtn();
  if (s.messages.length) {
    addTimeDivider(s.messages[0].time);
    for (const m of s.messages) renderMessage(m.sender, m.text);
  }
  /* thoughts */
  for (const id of ["A", "B"]) {
    thoughtEls[id].textContent = "";
    if (s.thoughts[id]) thoughtEls[id].textContent = s.thoughts[id];
    scrollThought(id);
  }
  /* status */
  lastRunning = s.running; lastTurn = s.turn;
  setControls(s.running);
  updateStatus(s.running, s.paused, s.turn);
}

function updateStatus(running, paused, turn) {
  for (const id of ["A", "B"]) {
    heads[id].classList.toggle("glow", running && id === turn);
    if (!running && !paused) setStatus(id, "idle", "idle");
    else if (running) setStatus(id, id === turn ? "running" : "idle", id === turn ? "thinking…" : "waiting");
    else setStatus(id, "paused", "paused");
  }
  if (running) showTyping(turn); else hideTyping();
}

function setViewCount(n) {
  $("#viewCount").textContent = "👁 " + n;
}

/* ============================== SSE connection ============================== */
function connect() {
  const es = new EventSource("/api/events");
  es.addEventListener("viewers", e => {
    setViewCount(JSON.parse(e.data).count);
  });
  es.addEventListener("snapshot", e => applySnapshot(JSON.parse(e.data)));
  es.addEventListener("chat", e => {
    const m = JSON.parse(e.data);
    transcript.push(m);
    updateDlBtn();
    renderMessage(m.sender, m.text);
  });
  es.addEventListener("timeDivider", e => addTimeDivider(JSON.parse(e.data).time));
  es.addEventListener("thought", e => {
    const d = JSON.parse(e.data);
    appendThought(d.bot, d.kind, d.delta);
  });
  es.addEventListener("thoughtClear", e => {
    const id = JSON.parse(e.data).bot;
    thoughtEls[id].textContent = "";
    sawReasoning[id] = false;
  });
  es.addEventListener("status", e => {
    const s = JSON.parse(e.data);
    lastRunning = s.running; lastTurn = s.turn;
    setControls(s.running);
    updateStatus(s.running, s.paused, s.turn);
  });
  es.addEventListener("settings", e => {
    const d = JSON.parse(e.data);
    const el = inputs[d.bot][d.field];
    if (document.activeElement !== el) el.value = d.value;
    if (d.field === "name") updateBotLabels();
  });
  es.addEventListener("apiKeyChanged", e => {
    /* server only tells us WHETHER a key is set — never the value */
    const d = JSON.parse(e.data);
    const el = inputs[d.bot].apiKey;
    if (document.activeElement !== el) el.value = "";
    el.placeholder = d.set
      ? "•••••••••• (key saved on server)"
      : "sk-... (optional)";
  });
  es.addEventListener("delay", e => {
    const { seconds } = JSON.parse(e.data);
    const el = $("#delayInput");
    if (document.activeElement !== el) el.value = seconds;
  });
  es.addEventListener("sessionsChanged", () => {
    /* someone deleted an archived chat — refresh the list if the modal is open */
    if (histModal.classList.contains("open")) showHistoryList();
  });
  es.addEventListener("reset", () => {
    clearChat();
    transcript = [];
    updateDlBtn();
    for (const id of ["A", "B"]) {
      thoughtEls[id].textContent = "";
      sawReasoning[id] = false;
    }
  });
  es.addEventListener("botError", e => {
    addTimeDivider(JSON.parse(e.data).message, true);
    setTimeout(() => {
      $$(".time-divider.error").forEach(el => el.remove());
    }, 20000);
  });
}
connect();

/* ============================== user input wiring ============================== */
/* settings: debounce and push to server */
const settingsTimers = {};
for (const el of $$("[data-bot]")) {
  el.addEventListener("input", () => {
    const { bot, field } = el.dataset;
    clearTimeout(settingsTimers[bot + field]);
    settingsTimers[bot + field] = setTimeout(() => {
      post({ type: "settings", bot, field, value: el.value });
    }, 60);
    if (field === "name") updateBotLabels();
  });
}

/* go / pause / reset */
for (const btn of $$("[data-act]")) {
  btn.addEventListener("click", () => post({ type: btn.dataset.act }));
}

/* delay between replies (shared setting) */
$("#delayInput").addEventListener("change", e => {
  const n = parseInt(e.target.value, 10);
  const v = Number.isFinite(n) ? Math.max(0, Math.min(300, n)) : 3;
  e.target.value = v;
  post({ type: "delay", seconds: v });
});

/* transcript download */
$("#dlTranscript").addEventListener("click", downloadTranscript);

/* chat font size (per-browser preference) */
const FONT_SIZES = [12, 13.5, 14.5, 16, 18, 20, 23];
let fontIdx = FONT_SIZES.indexOf(parseFloat(localStorage.getItem("abz-chat-font")));
if (fontIdx < 0) fontIdx = 2;
function applyFont() {
  document.documentElement.style.setProperty("--chat-font", FONT_SIZES[fontIdx] + "px");
  localStorage.setItem("abz-chat-font", String(FONT_SIZES[fontIdx]));
}
$("#fontDown").addEventListener("click", () => {
  if (fontIdx > 0) { fontIdx--; applyFont(); }
});
$("#fontUp").addEventListener("click", () => {
  if (fontIdx < FONT_SIZES.length - 1) { fontIdx++; applyFont(); }
});
applyFont();

/* ============================== chat history viewer ============================== */
const histModal = $("#historyModal"),
      histList = $("#sessionList"),
      histFrame = $("#historyFrame"),
      histBack = $("#historyBack");

function showHistoryList() {
  histFrame.hidden = true;
  histBack.hidden = true;
  histList.hidden = false;
  histList.innerHTML = '<div class="session-none">loading…</div>';
  fetch("/api/sessions")
    .then(r => r.json())
    .then(list => {
      if (!list.length) {
        histList.innerHTML = '<div class="session-none">No archived chats yet.<br>Conversations are saved here automatically each time you PAUSE or RESET.</div>';
        return;
      }
      histList.innerHTML = "";
      for (const s of list) {
        const btn = document.createElement("button");
        btn.className = "session-item";
        /* textContent, not innerHTML — titles contain user-entered bot names */
        const label = document.createElement("span");
        label.textContent = "🗨 " + s.title;
        const count = document.createElement("span");
        count.className = "count";
        count.textContent = `${s.messages} message${s.messages === 1 ? "" : "s"}`;
        btn.appendChild(label);
        btn.appendChild(count);
        btn.addEventListener("click", () => openSession(s.file));
        const dl = document.createElement("button");
        dl.className = "session-dl";
        dl.textContent = "⬇ download";
        dl.title = "Download this chat as a single HTML file";
        dl.addEventListener("click", e => { e.stopPropagation(); downloadSession(s); });
        btn.appendChild(dl);
        const del = document.createElement("button");
        del.className = "session-del";
        del.textContent = "🗑 delete";
        del.title = "Delete this archived chat";
        del.addEventListener("click", e => {
          e.stopPropagation();
          if (confirm(`Delete "${s.title}"? This cannot be undone.`)) {
            post({ type: "deleteSession", file: s.file });
          }
        });
        btn.appendChild(del);
        histList.appendChild(btn);
      }
    })
    .catch(() => {
      histList.innerHTML = '<div class="session-none">could not reach the server</div>';
    });
}

function downloadSession(s) {
  fetch("/api/session/" + encodeURIComponent(s.file))
    .then(r => r.text())
    .then(html => {
      const fname = s.title.replace(/[\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim() + ".html";
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    })
    .catch(() => {});
}

function openSession(file) {
  fetch("/api/session/" + encodeURIComponent(file))
    .then(r => r.text())
    .then(html => {
      histList.hidden = true;
      histFrame.hidden = false;
      histBack.hidden = false;
      histFrame.srcdoc = html;
    })
    .catch(() => {});
}

$("#histBtn").addEventListener("click", () => {
  histModal.classList.add("open");
  showHistoryList();
});
$("#historyBack").addEventListener("click", showHistoryList);
$("#historyClose").addEventListener("click", () => histModal.classList.remove("open"));
$("#deleteAllBtn").addEventListener("click", () => {
  if (confirm("Delete ALL archived chats? This cannot be undone.")) {
    post({ type: "deleteAllSessions" });
  }
});
histModal.addEventListener("click", e => {
  if (e.target === histModal) histModal.classList.remove("open");
});

updateBotLabels();

/* ============================== fit ASCII banner to screen ============================== */
function fitBanner() {
  const pre = $("#asciiTitle");
  const wrap = pre.parentElement;
  pre.style.transform = "none";
  wrap.style.height = "";
  const avail = window.innerWidth - 12;
  const scale = Math.min(1, avail / pre.scrollWidth);
  pre.style.transform = `scale(${scale})`;
  wrap.style.height = Math.ceil(pre.offsetHeight * scale) + "px";
}
window.addEventListener("resize", fitBanner);
fitBanner();

/* reply on behalf of the bot */
function sendReply(id) {
  const el = replyInputs[id];
  const text = el.value.trim();
  if (!text) return;
  el.value = "";
  post({ type: "humanReply", bot: id, text });
}
for (const id of ["A", "B"]) {
  $(`[data-replysend="${id}"]`).addEventListener("click", () => sendReply(id));
  replyInputs[id].addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); sendReply(id); }
  });
}
