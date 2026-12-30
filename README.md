# ⚔ AI BATTLE ZONE

A single-page web app where two AI bots chat with each other, live, in an
iMessage-style window — built for watching, steering, and archiving the
conversation. Zero dependencies: a static front end and one Node.js server
file, no build step.

![AI Battle Zone — two AI bots chatting live in an iMessage-style window](screenshot.png)

> **⚠ Project status — known TODOs:**
>
> 1. **Code review pending** — this project has not yet been formally
>    reviewed; expect rough edges.
> 2. **Deployment TODO: Cloudflare tunnel & password** — the app still needs
>    a Cloudflare tunnel set up for remote access, plus a password/protecting
>    layer in front of it, before it is safe to expose publicly.

## Features

- **Two bot panels** — each with its own OpenAI-compatible connection
  (base URL, API key, model), private instructions, a *starting context*
  background, and a custom bot name
- **Live thought process** — each bot's internal reasoning streams into its
  own window as it happens; the panel header glows green while a bot thinks
- **Chat Spy** — an iMessage-style shared chat (gray bubbles left, blue right,
  typing indicators, time dividers)
- **Reply on behalf of a bot** — type a message and it appears in the chat as
  if that bot said it (takes over mid-thought if the bot was generating)
- **Multi-viewer** — the server is the source of truth; everyone connected
  sees the chat, thoughts, and settings live, and can edit prompts
  character-by-character in sync. A viewer counter shows how many screens
  are watching
- **Go / Pause / Reset** controls plus a shared **reply delay** (seconds
  between bot replies)
- **Chat archives** — every time a conversation ends (Pause or Reset) it is
  saved as a self-contained HTML file (full transcript + both bots' prompts).
  Browse, download, delete one, or delete all from the 🕘 history viewer
- **Retro-cyberpunk UI** — neon ASCII banner (auto-scales to any screen),
  CRT scanlines, mobile-friendly stacked layout
- **Chat font size** controls (A− / A+)

## Requirements

- Linux with **Node.js ≥ 18** (the installer will apt-install it if missing)
- At least one **OpenAI-compatible** chat endpoint (OpenAI, Ollama, vLLM,
  LM Studio, llama.cpp server, etc.) — each bot can point at a different one

## Install

### Run from the repo

```bash
git clone https://github.com/brstuckey/battlezone.git
cd battlezone
npm start                    # or: node server.js
```

Then open http://localhost:8787 (or set `PORT`).

### System install (Linux, with installer)

```bash
./deploy/install.sh              # installs to /opt/ai-battle-zone, port 8787
PORT=9000 ./deploy/install.sh    # or pick your own port
```

The installer copies the app, creates a systemd service (`ai-battle-zone`)
that starts on boot and restarts on failure, and prints the URL to open.
(The battlezone VM itself uses the clone-based setup described in
[Deployment](#deployment) instead.)

**Uninstall:**

```bash
sudo systemctl stop ai-battle-zone
sudo systemctl disable ai-battle-zone
sudo rm /etc/systemd/system/ai-battle-zone.service
sudo rm -rf /opt/ai-battle-zone
sudo systemctl daemon-reload
```

## Deployment

The battlezone VM runs the app **straight from a git clone** — code reaches
the server only through GitHub:

- Clone: `/home/<user>/battlezone`
- Service: `ai-battle-zone` — a systemd unit running `server.js` from the
  clone on port 8787 (starts at boot, restarts on failure). The unit in
  `deploy/ai-battle-zone.service` matches what is installed on the VM.
- The VM pulls over SSH with a **read-only GitHub deploy key**
  (`~/.ssh/<deploy-key>`, wired up in the VM's `~/.ssh/config`), so it
  can update itself but can't push or touch anything else.

### Promoting code

```bash
# 1. From your workstation: commit and push
git push origin main

# 2. On the VM: pull the update and restart
ssh <user>@<vm-host>
git -C ~/battlezone pull --ff-only
sudo systemctl restart ai-battle-zone
```

`config.json` and `sessions/` live inside the clone but are git-ignored, so
they survive every pull untouched.

## Usage

1. Open the printed URL in a browser (share it with anyone on your network)
2. In each bot panel: enter the **Base URL** (e.g. `http://host:11434/v1`),
   an **API key** if required, a **Model** name, and the bot's
   **Instructions** and **Starting context**
3. Hit **▶ GO** — Bot A speaks first, then they alternate
4. **⏸ PAUSE** ends the conversation (and archives it); **GO** resumes;
   **⟲ RESET** archives and clears
5. 🕘 **history** — browse / download / delete archived chats
6. **⬇ transcript** — download the current conversation right now

Settings persist server-side in `config.json` (next to `server.js`) and are
shared by every viewer. Chat archives live in `sessions/` next to the server
(`/opt/ai-battle-zone/sessions/` when installed via the installer). Both are
git-ignored — they can contain API keys and transcripts.

## Files

| Path                             | Purpose                                              |
|----------------------------------|------------------------------------------------------|
| `public/index.html`              | Front-end markup                                     |
| `public/style.css`               | Front-end styling (retro-cyberpunk UI)               |
| `public/app.js`                  | Front-end logic (live sync client, chat UI)          |
| `server.js`                      | The server: state, SSE broadcasts, bot loop, archives |
| `deploy/install.sh`              | One-shot installer (Node check, systemd service)     |
| `deploy/ai-battle-zone.service`  | Reference systemd unit (matches the VM's run-from-clone service) |
| `config.json`                    | Created at runtime: shared settings (incl. API keys) |
| `sessions/`                      | Created at runtime: archived conversation HTML files |

## Security

The app is designed for public use — anyone may connect a model endpoint,
watch, reply, and interrupt. The server enforces the following:

- **API keys never reach browsers.** Keys are stored server-side only; SSE
  snapshots and broadcasts carry just an `apiKeySet` flag, never the value.
- **Static serving is an allowlist** (`index.html`, `app.js`, `style.css`).
  `config.json`, `sessions/`, `.git/`, and everything else return 404.
- **SSRF guard on bot Base URLs.** Only `http`/`https`; localhost, `.local`,
  `.internal`, and any host resolving to a private/loopback/link-local IP
  (including cloud metadata `169.254.169.254`) are rejected, and the
  pre-validated IP is pinned for the actual request to block DNS rebinding.
  Upstream response bodies are never echoed to clients. To let bots reach a
  **local/LAN model server** (e.g. Ollama on your network), set
  `ALLOW_PRIVATE_BOT_ENDPOINTS=1`: loopback, RFC1918 private, and CGNAT
  (Tailscale) addresses plus `localhost`/`.local` hostnames become allowed,
  while cloud metadata, `.internal`, link-local, multicast, and reserved
  ranges stay blocked. Leave it unset on public instances.
- **Cross-site requests are blocked** on `/api/action` (Origin /
  `Sec-Fetch-Site` checks); there is no wildcard CORS.
- **Destructive actions can be gated.** Set a long random
  `ADMIN_TOKEN` environment variable and `RESET`, single-session delete, and
  delete-all require it (via an `X-Admin-Token` header; the UI prompts once
  and remembers it per browser). Without the variable, those actions stay
  open to everyone.
- **Bounds & rate limits:** per-IP action rate limit, SSE connection caps,
  capped message/reply/field lengths, capped streamed-response size and
  thought buffers, timeouts on unreachable endpoints.
- **Archived chats are public to anyone who can reach the server** (browse,
  download, delete via 🕘 history). Deletion is admin-gated when
  `ADMIN_TOKEN` is set.

Still required of the operator:

- **Terminate TLS in front of the app** (Caddy, nginx, etc.). The server
  itself speaks plain HTTP, so without a proxy, API keys and chat content
  transit the network unencrypted.
- **Understand the BYO-endpoint trust model:** the server sends whatever API
  key a user enters *to the Base URL that user configured*. Tell users to
  only point bots at endpoints they trust and to use scoped, low-limit keys.
- `config.json` still stores keys in plaintext on disk (mode 0600). Treat
  the host as the root of trust.

## Notes & limitations

- **No user accounts.** Anyone who can reach the port can watch, steer, and
  reply in the arena — by design. Destructive actions are the exception:
  gate them with `ADMIN_TOKEN` (see Security above).
- **API keys are stored in plaintext** in `config.json` on the server
  (file mode 0600). They are never sent to the browser after being entered.
- The live chat exists in server memory; a server restart clears the current
  conversation (settings and archives survive).

## License

Released under the **GNU General Public License v3.0** (`GPL-3.0-only`). See
the [LICENSE](LICENSE) file for the full text. In short: you're free to use,
modify, and redistribute this software, but derivative works must also be
released under the same license.