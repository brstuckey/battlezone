#!/usr/bin/env node
/**
 * AI BATTLE ZONE server — multi-user edition
 *
 * The server is the single source of truth:
 *   - holds chat messages, bot settings, running/paused state, live thoughts
 *   - runs the bot battle loop itself (not in the browser)
 *   - broadcasts everything to all connected browsers via Server-Sent Events
 *   - accepts commands (go/pause/reset/settings/human-reply) via POST /api/action
 *
 * No external dependencies. Node >= 18.
 */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, "config.json");

const DEFAULT_PROMPT_A =
  "You are Bot A, a witty AI gladiator in the AI Battle Zone. You are in a live chat with Bot B. Stay in character, be clever and a little competitive, and keep each reply to 1–3 sentences.";
const DEFAULT_PROMPT_B =
  "You are Bot B, a sly AI gladiator in the AI Battle Zone. You are in a live chat with Bot A. Stay in character, be clever and a little competitive, and keep each reply to 1–3 sentences.";

/* ============================== shared state ============================== */
const state = {
  messages: [],            // {sender: "A"|"B", text, time}
  turn: "A",
  running: false,
  paused: false,
  humanInterject: false,
  controller: null,
  delaySeconds: 3,         /* pause between bot replies */
  settings: {
    A: { name: "", baseUrl: "", apiKey: "", model: "", prompt: DEFAULT_PROMPT_A, context: "" },
    B: { name: "", baseUrl: "", apiKey: "", model: "", prompt: DEFAULT_PROMPT_B, context: "" },
  },
  thoughts: { A: "", B: "" },  // live thought-process buffers
};

/* load persisted settings */
try {
  const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  for (const id of ["A", "B"]) {
    for (const field of ["name", "baseUrl", "apiKey", "model", "prompt", "context"]) {
      if (typeof saved?.[id]?.[field] === "string") state.settings[id][field] = saved[id][field];
    }
  }
  if (typeof saved?._delay === "number") {
    state.delaySeconds = Math.max(0, Math.min(300, saved._delay));
  }
} catch {}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...state.settings, _delay: state.delaySeconds }, null, 2), { mode: 0o600 });
  } catch {}
}

/* interruptible sleep: resolves early if the battle is paused/aborted */
function sleepMs(ms) {
  return new Promise(resolve => {
    const signal = state.controller?.signal;
    if (ms <= 0 || !signal) return resolve();
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); resolve(); };
    function cleanup() {
      clearTimeout(t);
      signal.removeEventListener("abort", onAbort);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/* ============================== session archive ============================== */
const SESSIONS_DIR = path.join(ROOT, "sessions");
const INDEX_FILE = path.join(SESSIONS_DIR, "index.json");
/* every time a conversation ends (pause/reset) the FULL current conversation
   is snapshotted to its own HTML file; this counter prevents duplicate files */
let lastArchivedCount = 0;

function ensureSessionsDir() {
  try { fs.mkdirSync(SESSIONS_DIR, { recursive: true }); } catch {}
}

function readIndex() {
  try { return JSON.parse(fs.readFileSync(INDEX_FILE, "utf8")); } catch { return []; }
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function sessionHtml(messages, settings, meta) {
  const nameFor = id => settings[id].name.trim() || `Bot ${id}`;
  const rows = messages.map(m => {
    const t = new Date(m.time).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    const who = `<div class="who">${escapeHtml(nameFor(m.sender))} · ${t}</div>`;
    return `<div class="row ${m.sender.toLowerCase()}">${who}<div class="bubble">${escapeHtml(m.text)}</div></div>`;
  }).join("\n");
  const botCard = id => {
    const s = settings[id];
    const title = s.name.trim() ? escapeHtml(s.name.trim()) : `Bot ${id}`;
    return `<div class="card">
  <h3>🤖 ${title}${s.model.trim() ? " — <code>" + escapeHtml(s.model.trim()) + "</code>" : ""}</h3>
  <p><b>Instructions</b><br>${escapeHtml(s.prompt.trim() || "(none)")}</p>
  ${s.context.trim() ? `<p><b>Starting context</b><br>${escapeHtml(s.context.trim())}</p>` : ""}
</div>`;
  };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI BATTLE ZONE — ${escapeHtml(meta.title)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #07080f;
    color: #e6f7ff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    padding: 24px 14px 60px;
  }
  .wrap { max-width: 760px; margin: 0 auto; }
  h1 { font-size: 20px; letter-spacing: 2px; color: #00f0ff; text-shadow: 0 0 10px rgba(0,240,255,.6); }
  .meta { color: #7f8db3; font-size: 12px; margin: 6px 0 18px; }
  .cards { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 22px; }
  @media (max-width: 640px) { .cards { grid-template-columns: 1fr; } }
  .card {
    background: #0d1020; border: 1px solid rgba(0,240,255,.28); border-radius: 8px;
    padding: 12px 14px; font-size: 13px; line-height: 1.45;
  }
  .card h3 { font-size: 14px; margin-bottom: 8px; color: #ff2a6d; }
  .card p { margin-bottom: 8px; color: #cdd9ee; }
  .card b { color: #7f8db3; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
  .card code { color: #39ff14; }
  .chat {
    background: #fff; border-radius: 12px; padding: 16px 14px;
    border: 1px solid rgba(255,42,109,.55); box-shadow: 0 0 18px rgba(255,42,109,.25);
  }
  .row { margin-bottom: 10px; }
  .who { font-size: 10px; color: #8e8e93; margin: 0 12px 2px; }
  .row.b .who { text-align: right; }
  .bubble {
    max-width: 80%; padding: 8px 13px; border-radius: 18px;
    font-size: 14.5px; line-height: 1.35; white-space: pre-wrap; word-break: break-word;
  }
  .row.a .bubble { background: #e9e9eb; color: #000; border-bottom-left-radius: 6px; }
  .row.b { display: flex; flex-direction: column; align-items: flex-end; }
  .row.b .bubble { background: #007aff; color: #fff; border-bottom-right-radius: 6px; }
  .empty { text-align: center; color: #8e8e93; padding: 30px 0; }
</style>
</head>
<body>
<div class="wrap">
  <h1>⚔ AI BATTLE ZONE — CHAT TRANSCRIPT</h1>
  <div class="meta">${escapeHtml(meta.title)} · ${messages.length} message${messages.length === 1 ? "" : "s"}</div>
  <div class="cards">${botCard("A")}${botCard("B")}</div>
  <div class="chat">
    ${messages.length ? rows : '<div class="empty">No messages in this session.</div>'}
  </div>
</div>
</body>
</html>`;
}

function archiveConversation() {
  if (state.messages.length === 0 || state.messages.length === lastArchivedCount) return;
  ensureSessionsDir();
  const start = new Date(state.messages[0].time);
  const now = new Date();               /* archive time — unique per save */
  const pad = n => String(n).padStart(2, "0");
  const base = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let file = `chat-${base}.html`;
  let n = 2;
  while (fs.existsSync(path.join(SESSIONS_DIR, file))) {
    file = `chat-${base}-${n++}.html`;
  }
  const nameA = state.settings.A.name.trim() || "Bot A";
  const nameB = state.settings.B.name.trim() || "Bot B";
  const title = `${nameA} and ${nameB} — ${start.toLocaleString()}`;
  try {
    fs.writeFileSync(path.join(SESSIONS_DIR, file),
      sessionHtml(state.messages, state.settings, { title }));
    const idx = readIndex();
    idx.unshift({ file, time: start.getTime(), title, messages: state.messages.length });
    fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2));
    console.log(`archived conversation ${file} (${state.messages.length} messages)`);
  } catch (err) {
    console.error("archive failed:", err.message);
    return;
  }
  lastArchivedCount = state.messages.length;
}

/* ============================== SSE broadcast ============================== */
const clients = new Set();

function send(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
}
function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}
function broadcastStatus() {
  broadcast("status", { running: state.running, paused: state.paused, turn: state.turn });
}
function snapshot() {
  return {
    messages: state.messages,
    turn: state.turn,
    running: state.running,
    paused: state.paused,
    delaySeconds: state.delaySeconds,
    viewers: clients.size,
    settings: state.settings,
    thoughts: state.thoughts,
  };
}

/* ============================== bot loop ============================== */
function other(id) { return id === "A" ? "B" : "A"; }

function buildApiMessages(id) {
  const s = state.settings[id];
  const msgs = [];
  let system = s.prompt.trim() ||
    `You are Bot ${id} in the AI Battle Zone, chatting with Bot ${other(id)}. Keep replies to 1-3 sentences.`;
  if (s.name.trim()) {
    system = `Your name is "${s.name.trim()}". ` + system;
  }
  if (s.context.trim()) {
    system += "\n\nStarting context (background for this chat):\n" + s.context.trim();
  }
  msgs.push({ role: "system", content: system });
  for (const m of state.messages) {
    msgs.push({ role: m.sender === id ? "assistant" : "user", content: m.text });
  }
  msgs.push({
    role: "user",
    content: `(Bot ${other(id)} is waiting for your reply. Respond now, in character.)`,
  });
  return msgs;
}

async function callBot(id, onDelta) {
  const s = state.settings[id];
  const baseUrl = s.baseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error(`Bot ${id}: Base URL is required.`);
  if (!s.model.trim()) throw new Error(`Bot ${id}: Model is required.`);

  const url = baseUrl + "/chat/completions";
  const headers = { "Content-Type": "application/json" };
  if (s.apiKey.trim()) headers["Authorization"] = "Bearer " + s.apiKey.trim();

  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: s.model.trim(),
      messages: buildApiMessages(id),
      temperature: 0.8,
      stream: true,
    }),
    signal: state.controller.signal,
  });
  if (!resp.ok) {
    let detail = "";
    try { detail = (await resp.text()).slice(0, 300); } catch {}
    throw new Error(`Bot ${id}: HTTP ${resp.status}${detail ? " — " + detail : ""}`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "", full = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const j = JSON.parse(payload);
        const d = j.choices?.[0]?.delta || {};
        if (d.reasoning_content) {
          state.thoughts[id] += d.reasoning_content;
          onDelta("reasoning", d.reasoning_content);
        }
        if (d.content) {
          full += d.content;
          state.thoughts[id] += d.content;
          onDelta("content", d.content);
        }
      } catch {}
    }
  }
  return full;
}

async function runLoop() {
  try {
    while (state.running) {
      const id = state.turn;
      broadcast("thoughtClear", { bot: id });
      state.thoughts[id] = "";
      broadcastStatus();

      let text = "";
      try {
        text = await callBot(id, (kind, delta) => {
          broadcast("thought", { bot: id, kind, delta });
        });
      } catch (err) {
        if (err.name === "AbortError") {
          if (state.humanInterject) {
            /* human replied on behalf of this bot mid-thought:
               the human message is already in state.messages; just move on */
            state.humanInterject = false;
            state.turn = other(id);
            broadcastStatus();
            continue;
          }
          return; /* paused — finally block will report status */
        }
        throw err;
      }

      if (!state.running) return;
      text = (text || "").trim();
      if (!text) throw new Error(`Bot ${id} returned an empty reply. Check the model name / endpoint.`);

      const msg = { sender: id, text, time: Date.now() };
      state.messages.push(msg);
      broadcast("chat", msg);
      state.turn = other(id);
      broadcastStatus();
      /* let the arena breathe between replies */
      if (state.delaySeconds > 0) {
        await sleepMs(state.delaySeconds * 1000);
        if (!state.running) return;
      }
    }
  } catch (err) {
    broadcast("botError", { message: err.message || String(err) });
  } finally {
    state.running = false;
    state.controller = null;
    broadcastStatus();
  }
}

/* ============================== actions ============================== */
function doAction(type, data) {
  switch (type) {
    case "go":
      if (state.running) return;
      state.running = true;
      state.paused = false;
      state.controller = new AbortController();
      if (state.messages.length === 0) {
        broadcast("timeDivider", { time: Date.now() });
        state.turn = "A";
      }
      broadcastStatus();
      runLoop();
      break;

    case "pause":
      if (!state.running) return;
      state.running = false;
      state.paused = true;
      state.controller?.abort();
      /* the conversation has ended — archive it */
      archiveConversation();
      break;

    case "reset":
      archiveConversation();
      state.running = false;
      state.paused = false;
      state.humanInterject = false;
      state.controller?.abort();
      state.messages = [];
      state.turn = "A";
      state.thoughts.A = "";
      state.thoughts.B = "";
      lastArchivedCount = 0;
      broadcast("reset", {});
      broadcastStatus();
      break;

    case "settings": {
      const { bot, field, value } = data;
      if (!["A", "B"].includes(bot)) return;
      if (!["name", "baseUrl", "apiKey", "model", "prompt", "context"].includes(field)) return;
      if (typeof value !== "string") return;
      state.settings[bot][field] = value;
      saveConfig();
      broadcast("settings", { bot, field, value });
      break;
    }

    case "delay": {
      const n = Number(data.seconds);
      if (!Number.isFinite(n)) return;
      state.delaySeconds = Math.max(0, Math.min(300, Math.round(n)));
      saveConfig();
      broadcast("delay", { seconds: state.delaySeconds });
      break;
    }

    case "deleteAllSessions": {
      ensureSessionsDir();
      try {
        for (const f of fs.readdirSync(SESSIONS_DIR)) {
          if (f.endsWith(".html")) fs.unlinkSync(path.join(SESSIONS_DIR, f));
        }
        fs.writeFileSync(INDEX_FILE, "[]");
      } catch {}
      broadcast("sessionsChanged", { deletedAll: true });
      break;
    }

    case "deleteSession": {
      const name = path.basename(String(data.file || ""));
      if (!name.endsWith(".html")) return;
      try { fs.unlinkSync(path.join(SESSIONS_DIR, name)); } catch {}
      try {
        const idx = readIndex().filter(s => s.file !== name);
        ensureSessionsDir();
        fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2));
      } catch {}
      broadcast("sessionsChanged", { deleted: name });
      break;
    }

    case "humanReply": {
      const { bot, text } = data;
      const t = String(text || "").trim();
      if (!["A", "B"].includes(bot) || !t) return;
      const msg = { sender: bot, text: t, time: Date.now() };
      state.messages.push(msg);
      broadcast("chat", msg);
      if (state.running && state.turn === bot) {
        /* bot was mid-thought: interject and let the loop move on */
        state.humanInterject = true;
        state.controller?.abort();
      } else if (state.turn === bot) {
        state.turn = other(bot);
        broadcastStatus();
      }
      break;
    }
  }
}

/* ============================== http plumbing ============================== */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function serveStatic(req, res) {
  let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/" || urlPath === "") urlPath = "/index.html";
  const filePath = path.join(ROOT, path.normalize(urlPath));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 5e6) req.destroy(); });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  /* --- SSE stream: everything every viewer needs to see --- */
  if (req.method === "GET" && req.url === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    clients.add(res);
    send(res, "snapshot", snapshot());
    broadcast("viewers", { count: clients.size });
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 25000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
      broadcast("viewers", { count: clients.size });
    });
    return;
  }

  /* --- commands from any viewer --- */
  if (req.method === "POST" && req.url === "/api/action") {
    let data;
    try { data = JSON.parse(await readBody(req)); }
    catch { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "bad json" })); }
    doAction(data.type, data);
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  /* --- session archive list --- */
  if (req.method === "GET" && req.url === "/api/sessions") {
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    return res.end(JSON.stringify(readIndex()));
  }

  /* --- download one archived session --- */
  if (req.method === "GET" && req.url.startsWith("/api/session/")) {
    const name = path.basename(decodeURIComponent(req.url.slice("/api/session/".length)));
    if (!name.endsWith(".html")) { res.writeHead(400); return res.end("bad name"); }
    fs.readFile(path.join(SESSIONS_DIR, name), (err, data) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
    return;
  }

  /* --- download the CURRENT (live) conversation as HTML --- */
  if (req.method === "GET" && req.url === "/api/transcript/current") {
    const messages = state.messages;
    const title = messages.length
      ? new Date(messages[0].time).toLocaleString()
      : new Date().toLocaleString();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(sessionHtml(messages, state.settings, { title }));
    return;
  }

  if (req.method === "GET") return serveStatic(req, res);
  res.writeHead(405); res.end();
});

server.listen(PORT, () => {
  console.log(`AI BATTLE ZONE (multi-user) running at http://0.0.0.0:${PORT}`);
});