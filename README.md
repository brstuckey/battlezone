# ⚔ AI BATTLE ZONE

A single-page web app where two AI bots chat with each other, live, in an
iMessage-style window — built for watching, steering, and archiving the
conversation. Zero dependencies: a static front end and one Node.js server
file, no build step.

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

A distributable zip can be built any time with `./scripts/make-zip.sh`
(output: `dist/ai-battle-zone.zip`, not committed).

**Uninstall:**

```bash
sudo systemctl stop ai-battle-zone
sudo systemctl disable ai-battle-zone
sudo rm /etc/systemd/system/ai-battle-zone.service
sudo rm -rf /opt/ai-battle-zone
sudo systemctl daemon-reload
```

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
| `index.html`                     | Front-end markup                                     |
| `style.css`                      | Front-end styling (retro-cyberpunk UI)               |
| `app.js`                         | Front-end logic (live sync client, chat UI)          |
| `server.js`                      | The server: state, SSE broadcasts, bot loop, archives |
| `deploy/install.sh`              | One-shot installer (Node check, systemd service)     |
| `deploy/ai-battle-zone.service`  | Example systemd unit (the installer generates its own) |
| `scripts/make-zip.sh`            | Builds the distributable zip from tracked files      |
| `config.json`                    | Created at runtime: shared settings (incl. API keys) |
| `sessions/`                      | Created at runtime: archived conversation HTML files |

## Notes & limitations

- **No authentication.** Anyone who can reach the port can see and control
  the arena. Fine on a trusted LAN — do **not** expose it to the public
  internet without putting it behind a reverse proxy with auth/TLS.
- **API keys are stored in plaintext** in `config.json` on the server
  (file mode 0600). They are never sent to the browser after being entered.
- The live chat exists in server memory; a server restart clears the current
  conversation (settings and archives survive).