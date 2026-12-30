#!/usr/bin/env node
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
/**
 * AI BATTLE ZONE server — multi-user edition (hardened)
 *
 * The server is the single source of truth:
 *   - holds chat messages, bot settings, running/paused state, live thoughts
 *   - runs the bot battle loop itself (not in the browser)
 *   - broadcasts everything to all connected browsers via Server-Sent Events
 *   - accepts commands (go/pause/reset/settings/human-reply) via POST /api/action
 *
 * Security model (public deployment):
 *   - API keys never leave the server (masked in snapshots/broadcasts)
 *   - static serving is an explicit allowlist (no config.json / .git exposure)
 *   - bot base URLs are SSRF-guarded: http/https only, public IPs only
 *     (private/LAN endpoints allowed only with ALLOW_PRIVATE_BOT_ENDPOINTS),
 *     resolved IP is pinned for the actual request, upstream bodies never
 *     echoed to clients
 *   - destructive actions (reset / delete sessions) require an admin token
 *     when ADMIN_TOKEN is set; same-origin checks block cross-site abuse
 *   - bounds + per-IP rate limits on everything anonymous users can touch
 *
 * No external dependencies. Node >= 18.
 */
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const net = require("net");
const dns = require("dns").promises;
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, "config.json");
/* When set, destructive actions require this token (X-Admin-Token header).
   When unset, those actions are open to everyone (old behavior). */
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "").trim();
/* When set (1/true/yes/on), the operator opts in to allowing bot endpoints on
   private/LAN networks — e.g. a local Ollama or a Tailscale mesh peer.
   Loopback, RFC1918 private, and CGNAT 100.64/10 become allowed, plus
   localhost/.local hostnames. Cloud metadata (link-local), .internal,
   multicast, and reserved ranges stay blocked regardless. For trusted,
   self-hosted deployments only — leave unset on public instances. */
const ALLOW_PRIVATE_ENDPOINTS = /^(1|true|yes|on)$/i.test(
  String(process.env.ALLOW_PRIVATE_BOT_ENDPOINTS || "").trim()
);

/* ============================== limits ============================== */
const MAX_BODY = 1_000_000;          /* max request body bytes */
const FIELD_LIMITS = {               /* max length per settings field */
  name: 100, baseUrl: 2048, apiKey: 512, model: 200, prompt: 20_000, context: 20_000,
};
const HUMAN_REPLY_MAX = 4_000;       /* max chars per human interjection */
const MAX_MESSAGES = 500;            /* max messages per session */
const THOUGHT_CAP = 200_000;         /* max chars kept per thought buffer */
const MAX_RESPONSE_BYTES = 4_000_000;/* max bytes streamed per bot call */
const MAX_SSE_TOTAL = 100;           /* max concurrent SSE clients */
const MAX_SSE_PER_IP = 3;            /* max concurrent SSE clients per IP */
const ACTION_RATE_PER_MIN = 60;      /* max /api/action calls per IP per min */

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
    for (const field of Object.keys(FIELD_LIMITS)) {
      if (typeof saved?.[id]?.[field] === "string") {
        state.settings[id][field] = saved[id][field].slice(0, FIELD_LIMITS[field]);
      }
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

/* ============================== SSRF guard ============================== */
/* Returns true only for globally routable addresses. Blocks private,
   loopback, link-local (incl. cloud metadata 169.254.169.254), CGNAT,
   multicast and other reserved ranges. */
function isPublicIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;
  if (a === 0) return false;                                    // 0.0.0.0/8
  if (a === 10) return false;                                   // 10.0.0.0/8
  if (a === 127) return false;                                  // loopback
  if (a === 172 && b >= 16 && b <= 31) return false;            // 172.16.0.0/12
  if (a === 192 && b === 168) return false;                     // 192.168.0.0/16
  if (a === 169 && b === 254) return false;                     // link-local + metadata
  if (a === 100 && b >= 64 && b <= 127) return false;           // CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return false;        // 198.18.0.0/15 benchmarking
  if (a === 192 && b === 0) return false;                       // 192.0.0.0/24
  if (a === 198 && b === 51) return false;                      // documentation range
  if (a >= 224) return false;                                   // multicast + reserved
  return true;
}
function isPublicIPv6(ip) {
  const l = ip.toLowerCase();
  if (l === "::" || l === "::1") return false;                  // unspecified / loopback
  if (/^0:0:0:0:0:0:0:1$/.test(l)) return false;
  if (/^fe[89ab][0-9a-f]:/.test(l) || /^fe[89ab]$/.test(l)) return false; // link-local
  if (/^f[cd]/.test(l)) return false;                           // unique local fc00::/7
  if (/^ff/.test(l)) return false;                              // multicast
  if (l.startsWith("::ffff:")) {                                // IPv4-mapped
    const v4 = l.slice(7);
    return net.isIP(v4) === 4 ? isPublicIPv4(v4) : false;
  }
  if (/^64:ff9b:/.test(l)) {                                    // NAT64 — only trust explicit public v4
    const tail = l.split(":").pop();
    return net.isIP(tail) === 4 ? isPublicIPv4(tail) : false;
  }
  return true;
}
function isPublicIP(ip) {
  if (net.isIP(ip) === 4) return isPublicIPv4(ip);
  if (net.isIP(ip) === 6) return isPublicIPv6(ip);
  return false;
}

/* --- private/LAN opt-in (ALLOW_PRIVATE_BOT_ENDPOINTS) --------------------
   Ranges allowed only when the operator opts in: loopback, RFC1918 private,
   and CGNAT 100.64/10 (used by Tailscale/mesh VPNs). Link-local (incl. cloud
   metadata 169.254.169.254), multicast, and reserved ranges are NEVER
   allowed, even with the opt-in. */
function isPrivateLanIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;
  if (a === 10) return true;                                   // 10.0.0.0/8
  if (a === 127) return true;                                  // loopback
  if (a === 172 && b >= 16 && b <= 31) return true;            // 172.16.0.0/12
  if (a === 192 && b === 168) return true;                     // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true;           // CGNAT 100.64.0.0/10
  return false;
}
function isPrivateLanIPv6(ip) {
  const l = ip.toLowerCase();
  if (l === "::1" || /^0:0:0:0:0:0:0:1$/.test(l)) return true; // loopback
  if (/^f[cd]/.test(l)) return true;                           // unique local fc00::/7
  if (l.startsWith("::ffff:")) {                               // IPv4-mapped
    const v4 = l.slice(7);
    return net.isIP(v4) === 4 ? isPrivateLanIPv4(v4) : false;
  }
  return false;
}
/* An endpoint IP is allowed if it is globally routable, or the operator has
   opted in and it is a private/LAN range (loopback, RFC1918, CGNAT). */
function isAllowedIP(ip) {
  if (net.isIP(ip) === 4) return isPublicIPv4(ip) || (ALLOW_PRIVATE_ENDPOINTS && isPrivateLanIPv4(ip));
  if (net.isIP(ip) === 6) return isPublicIPv6(ip) || (ALLOW_PRIVATE_ENDPOINTS && isPrivateLanIPv6(ip));
  return false;
}
function isBlockedHostname(host) {
  const hl = host.toLowerCase();
  /* Cloud-internal hostnames are always blocked. */
  if (hl === "metadata.google.internal" || hl.endsWith(".metadata.google.internal")) return true;
  if (hl.endsWith(".internal")) return true;
  /* localhost / .localhost / .local are allowed only with the opt-in. */
  if (hl === "localhost" || hl.endsWith(".localhost")) return !ALLOW_PRIVATE_ENDPOINTS;
  if (hl.endsWith(".local")) return !ALLOW_PRIVATE_ENDPOINTS;
  return false;
}

/* Validate a user-supplied base URL and resolve it to a pinned IP.
   Rejects non-http(s) schemes, blocked hostnames, and any resolution that
   includes a disallowed address (blocks metadata endpoints + rebinding).
   With ALLOW_PRIVATE_BOT_ENDPOINTS, private/LAN addresses are allowed. */
async function resolvePublicEndpoint(baseUrl) {
  let u;
  try { u = new URL(baseUrl); } catch { throw new Error("Bot endpoint: invalid Base URL."); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Bot endpoint: only http and https URLs are allowed.");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedHostname(host)) throw new Error("Bot endpoint: this host is not allowed.");
  let ip;
  if (net.isIP(host)) {
    if (!isAllowedIP(host)) throw new Error("Bot endpoint: this host is not allowed.");
    ip = host;
  } else {
    let records;
    try { records = await dns.lookup(host, { all: true }); }
    catch { throw new Error("Bot endpoint: could not resolve this host."); }
    if (!records.length) throw new Error("Bot endpoint: could not resolve this host.");
    if (!records.every(r => isAllowedIP(r.address))) {
      throw new Error("Bot endpoint: this host is not allowed.");
    }
    ip = records[0].address;
  }
  return { u, ip };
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

/* archived transcripts are static HTML — nothing may execute in them */
const ARCHIVE_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
};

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
const sseByIp = new Map();

function send(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
}
function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}
function broadcastStatus() {
  broadcast("status", { running: state.running, paused: state.paused, turn: state.turn });
}

/* Settings as seen by browsers: the API key is NEVER included — only a
   boolean saying whether one is configured. */
function publicSettings() {
  const out = {};
  for (const id of ["A", "B"]) {
    const s = state.settings[id];
    out[id] = {
      name: s.name,
      baseUrl: s.baseUrl,
      model: s.model,
      prompt: s.prompt,
      context: s.context,
      apiKeySet: s.apiKey.trim().length > 0,
    };
  }
  return out;
}

function snapshot() {
  return {
    messages: state.messages,
    turn: state.turn,
    running: state.running,
    paused: state.paused,
    delaySeconds: state.delaySeconds,
    viewers: clients.size,
    settings: publicSettings(),
    thoughts: state.thoughts,
  };
}

/* ============================== bot loop ============================== */
function other(id) { return id === "A" ? "B" : "A"; }

function appendThought(id, text) {
  state.thoughts[id] += text;
  if (state.thoughts[id].length > THOUGHT_CAP) {
    state.thoughts[id] = state.thoughts[id].slice(-Math.floor(THOUGHT_CAP / 2));
  }
}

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

/* Streams one bot completion from its OpenAI-compatible endpoint.
   SSRF-guarded (see resolvePublicEndpoint), size/time bounded, and the
   upstream body is never surfaced to clients — errors are generic. */
async function callBot(id, onDelta) {
  const s = state.settings[id];
  const baseUrl = s.baseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error(`Bot ${id}: Base URL is required.`);
  if (!s.model.trim()) throw new Error(`Bot ${id}: Model is required.`);

  const { u, ip } = await resolvePublicEndpoint(baseUrl);
  const basePath = u.pathname.replace(/\/+$/, "");
  const apiPath = basePath + "/chat/completions" + (u.search || "");
  const transport = u.protocol === "https:" ? https : http;
  const port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);

  const headers = { "Content-Type": "application/json", "Accept": "text/event-stream" };
  if (s.apiKey.trim()) headers["Authorization"] = "Bearer " + s.apiKey.trim();

  const payload = JSON.stringify({
    model: s.model.trim(),
    messages: buildApiMessages(id),
    temperature: 0.8,
    stream: true,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    const outer = state.controller?.signal;
    const ctl = new AbortController();
    let headerTimer = null, idleTimer = null;

    const onOuterAbort = () => ctl.abort();
    if (outer) {
      if (outer.aborted) ctl.abort();
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(headerTimer);
      clearTimeout(idleTimer);
      if (outer) outer.removeEventListener("abort", onOuterAbort);
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err); else resolve(val);
    };

    /* no response headers within 60s → give up */
    headerTimer = setTimeout(() => {
      ctl.abort();
      finish(new Error(`Bot ${id}: endpoint did not respond within 60s`));
    }, 60_000);

    const req = transport.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port,
      path: apiPath,
      method: "POST",
      headers,
      signal: ctl.signal,
      /* pin the pre-validated IP so DNS cannot rebind between check and connect */
      lookup: (hostname, opts, cb) => {
        if (typeof opts === "function") { cb = opts; opts = {}; }
        const entry = { address: ip, family: net.isIP(ip) };
        if (opts && opts.all) cb(null, [entry]);
        else cb(null, entry.address, entry.family);
      },
    }, resp => {
      clearTimeout(headerTimer);
      const status = resp.statusCode || 0;
      if (status < 200 || status >= 300) {
        /* never read or forward the upstream body — it may contain secrets */
        resp.destroy();
        finish(new Error(`Bot ${id}: endpoint returned HTTP ${status}`));
        return;
      }
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          req.destroy();
          finish(new Error(`Bot ${id}: endpoint went silent for 120s`));
        }, 120_000);
      };
      resetIdle();
      let buf = "", full = "", total = 0;
      resp.on("data", chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy();
          finish(new Error(`Bot ${id}: endpoint streamed too much data`));
          return;
        }
        resetIdle();
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          try {
            const j = JSON.parse(data);
            const d = j.choices?.[0]?.delta || {};
            if (d.reasoning_content) {
              appendThought(id, d.reasoning_content);
              onDelta("reasoning", d.reasoning_content);
            }
            if (d.content) {
              full += d.content;
              appendThought(id, d.content);
              onDelta("content", d.content);
            }
          } catch {}
        }
      });
      resp.on("end", () => { clearTimeout(idleTimer); finish(null, full); });
      resp.on("error", err => finish(err));
    });
    req.on("error", err => {
      clearTimeout(headerTimer);
      if (err.name === "AbortError") finish(err);
      else finish(new Error(`Bot ${id}: could not reach endpoint`));
    });
    req.write(payload);
    req.end();
  });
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
      if (state.messages.length >= MAX_MESSAGES) {
        throw new Error(`Session limit reached (${MAX_MESSAGES} messages). RESET to start a new battle.`);
      }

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
/* Actions that destroy state and therefore require the admin token
   (when one is configured). */
const ADMIN_ACTIONS = new Set(["reset", "deleteAllSessions", "deleteSession"]);

function adminOk(req) {
  if (!ADMIN_TOKEN) return true;
  const supplied = req.headers["x-admin-token"];
  if (typeof supplied !== "string") return false;
  const a = crypto.createHash("sha256").update(supplied).digest();
  const b = crypto.createHash("sha256").update(ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

/* Returns undefined on success, or an error string / "admin_required". */
function doAction(type, data, isAdmin) {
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
      if (ADMIN_TOKEN && !isAdmin) return "admin_required";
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
      if (!["A", "B"].includes(bot)) return "unknown bot";
      if (!Object.prototype.hasOwnProperty.call(FIELD_LIMITS, field)) return "unknown field";
      if (typeof value !== "string") return "value must be a string";
      if (value.length > FIELD_LIMITS[field]) {
        return `${field} is too long (max ${FIELD_LIMITS[field]} characters)`;
      }
      state.settings[bot][field] = value;
      saveConfig();
      if (field === "apiKey") {
        /* the key itself is never broadcast — only whether one is set */
        broadcast("apiKeyChanged", { bot, set: value.trim().length > 0 });
      } else {
        broadcast("settings", { bot, field, value });
      }
      break;
    }

    case "delay": {
      const n = Number(data.seconds);
      if (!Number.isFinite(n)) return "seconds must be a number";
      state.delaySeconds = Math.max(0, Math.min(300, Math.round(n)));
      saveConfig();
      broadcast("delay", { seconds: state.delaySeconds });
      break;
    }

    case "deleteAllSessions": {
      if (ADMIN_TOKEN && !isAdmin) return "admin_required";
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
      if (ADMIN_TOKEN && !isAdmin) return "admin_required";
      const name = path.basename(String(data.file || ""));
      if (!name.endsWith(".html")) return "bad name";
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
      if (!["A", "B"].includes(bot)) return "unknown bot";
      if (!t) return "empty reply";
      if (t.length > HUMAN_REPLY_MAX) {
        return `reply is too long (max ${HUMAN_REPLY_MAX} characters)`;
      }
      if (state.messages.length >= MAX_MESSAGES) {
        return `session is full (${MAX_MESSAGES} messages) — RESET to start a new battle`;
      }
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

    default:
      return "unknown action";
  }
}

/* ============================== rate limiting ============================== */
const actionBuckets = new Map(); /* ip -> {count, resetAt} */
function rateLimited(ip) {
  const now = Date.now();
  let b = actionBuckets.get(ip);
  if (!b || now > b.resetAt) {
    b = { count: 0, resetAt: now + 60_000 };
    actionBuckets.set(ip, b);
  }
  b.count++;
  if (actionBuckets.size > 10_000) {
    for (const [k, v] of actionBuckets) {
      if (now > v.resetAt) actionBuckets.delete(k);
    }
  }
  return b.count > ACTION_RATE_PER_MIN;
}
function clientIp(req) {
  return req.socket.remoteAddress || "unknown";
}

/* ============================== http plumbing ============================== */
/* Front-end files live in public/. Only these paths are ever served from
   disk. Everything else 404s — config.json, sessions/, .git/, and any other
   file stay private. */
const STATIC_FILES = new Set(["/index.html", "/app.js", "/style.css"]);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function sendJson(res, status, obj, extraHeaders) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...BASE_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  } catch {
    res.writeHead(400, BASE_HEADERS); return res.end("Bad request");
  }
  if (urlPath === "/" || urlPath === "") urlPath = "/index.html";
  if (!STATIC_FILES.has(urlPath)) {
    res.writeHead(404, BASE_HEADERS); return res.end("Not found");
  }
  const headers = { ...BASE_HEADERS, "Content-Type": MIME[path.extname(urlPath)] || "application/octet-stream" };
  if (urlPath === "/index.html") headers["Content-Security-Policy"] = PAGE_CSP;
  fs.readFile(path.join(ROOT, "public", urlPath), (err, data) => {
    if (err) { res.writeHead(404, BASE_HEADERS); return res.end("Not found"); }
    res.writeHead(200, headers);
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", c => {
      body += c;
      if (body.length > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/* Block cross-site requests (drive-by pages). Non-browser clients without
   an Origin header are allowed — they can't be used for CSRF anyway. */
function sameOrigin(req) {
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = req.headers.origin;
  if (origin) {
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  /* --- SSE stream: everything every viewer needs to see --- */
  if (req.method === "GET" && req.url === "/api/events") {
    const ip = clientIp(req);
    const current = sseByIp.get(ip) || 0;
    if (clients.size >= MAX_SSE_TOTAL || current >= MAX_SSE_PER_IP) {
      res.writeHead(503, BASE_HEADERS);
      return res.end("too many connections");
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "Connection": "keep-alive",
      ...BASE_HEADERS,
    });
    clients.add(res);
    sseByIp.set(ip, current + 1);
    send(res, "snapshot", snapshot());
    broadcast("viewers", { count: clients.size });
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 25000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
      const n = (sseByIp.get(ip) || 1) - 1;
      if (n <= 0) sseByIp.delete(ip); else sseByIp.set(ip, n);
      broadcast("viewers", { count: clients.size });
    });
    return;
  }

  /* --- commands from any viewer --- */
  if (req.method === "POST" && req.url === "/api/action") {
    if (!sameOrigin(req)) {
      return sendJson(res, 403, { error: "cross-site requests are not allowed" });
    }
    if (rateLimited(clientIp(req))) {
      return sendJson(res, 429, { error: "rate limit exceeded — slow down" });
    }
    let data;
    try { data = JSON.parse(await readBody(req)); }
    catch (err) {
      const status = err.message === "body too large" ? 413 : 400;
      return sendJson(res, status, { error: err.message === "body too large" ? "body too large" : "bad json" });
    }
    if (!data || typeof data !== "object" || typeof data.type !== "string") {
      return sendJson(res, 400, { error: "bad request" });
    }
    const isAdmin = adminOk(req);
    const err = doAction(data.type, data, isAdmin);
    if (err === "admin_required") {
      return sendJson(res, 403, { error: "admin_required" });
    }
    if (err) return sendJson(res, 400, { error: err });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...BASE_HEADERS });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  /* --- session archive list --- */
  if (req.method === "GET" && req.url === "/api/sessions") {
    return sendJson(res, 200, readIndex());
  }

  /* --- download one archived session --- */
  if (req.method === "GET" && req.url.startsWith("/api/session/")) {
    let name;
    try { name = path.basename(decodeURIComponent(req.url.slice("/api/session/".length))); }
    catch { res.writeHead(400, BASE_HEADERS); return res.end("bad name"); }
    if (!name.endsWith(".html")) { res.writeHead(400, BASE_HEADERS); return res.end("bad name"); }
    fs.readFile(path.join(SESSIONS_DIR, name), (err, data) => {
      if (err) { res.writeHead(404, { ...BASE_HEADERS, ...ARCHIVE_HEADERS }); return res.end("not found"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...BASE_HEADERS, ...ARCHIVE_HEADERS });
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
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      ...BASE_HEADERS,
      ...ARCHIVE_HEADERS,
    });
    res.end(sessionHtml(messages, state.settings, { title }));
    return;
  }

  if (req.method === "GET") return serveStatic(req, res);
  res.writeHead(405, BASE_HEADERS); res.end();
});

server.listen(PORT, () => {
  console.log(`AI BATTLE ZONE (multi-user) running at http://0.0.0.0:${PORT}`);
  console.log(ADMIN_TOKEN
    ? "admin mode: RESET and session deletion require the admin token"
    : "WARNING: no ADMIN_TOKEN set — destructive actions are open to everyone");
  if (ALLOW_PRIVATE_ENDPOINTS) {
    console.log("NOTE: ALLOW_PRIVATE_BOT_ENDPOINTS is set — bot endpoints may use private/LAN addresses");
  }
});