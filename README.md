<div align="center">

<img src="client/assets/logo.svg" alt="" width="72" height="72">

# DropLink

**Private, peer-to-peer sharing in the browser.** Files, folders, chat, voice messages, calls and screen shares go straight from one browser to another, end-to-end encrypted. The server only introduces the browsers and never sees your content.

[![CI](https://github.com/vincenzo-afk/DropLink/actions/workflows/ci.yml/badge.svg)](https://github.com/vincenzo-afk/DropLink/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-P2P-blue.svg)](https://webrtc.org/)

**[Open DropLink →](https://droplink-black.vercel.app)**

</div>

---

## Contents

- [Why DropLink](#why-droplink)
- [Features](#features)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Security model](#security-model)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Testing](#testing)
- [Project structure](#project-structure)
- [Contributing](#contributing)
- [License](#license)

## Why DropLink

- **Nothing is stored on a server.** Content travels over WebRTC data channels between browsers. Rooms live in memory, or in Redis with short expiry times, and disappear on their own.
- **End-to-end encrypted.** Every frame is sealed with AES-256-GCM under keys that only the two browsers hold. The signaling server is treated as untrusted.
- **No accounts and no tracking.** You join with an invitation link or a QR code. The page loads nothing from other sites: no analytics, no external fonts and no CDN scripts.
- **Nothing to install.** It works in any modern browser and can be installed as an app.

## Features

### Transfers

- Send files and whole folders (folders arrive as a ZIP built in your browser), or paste screenshots and copied files.
- Choose the recipients of each file. Each person can accept or reject an incoming file, or turn on auto-accept.
- Pause, resume, cancel and reorder transfers without dropping the connection.
- **Integrity:** every file is checked with SHA-256 after transfer, and duplicates are flagged. Failed or interrupted transfers are retried automatically, resuming where possible.
- **Large files** are streamed into disk-backed browser storage rather than memory. The limit is the receiver's free browser storage.
- Previews of images, PDF, video and audio. Folders can be partly downloaded, and everything received can be downloaded at once.
- Received files can be discarded automatically after 5 minutes, 30 minutes or 1 hour.

### Chat and calls

- Markdown: `**bold**`, `_italic_`, `` `code` ``, code blocks, quotes, lists and links. Messages are built from DOM nodes and never parsed as HTML.
- Reply, react, edit and delete. Edits are marked, and only the author can change or delete a message.
- Search (Ctrl+K) and disappearing messages (1 minute, 10 minutes or 1 hour).
- Images inline, other attachments up to 16 MB, and voice messages up to 5 minutes.
- **Audio calls and screen sharing** for everyone in the room. Call setup runs inside the encrypted data channel instead of through the server, so the call's keys are verified end to end.

### Rooms and permissions

- The owner can lock the room, approve each new device, turn chat off, cap participants (2 to 16), set the room to expire, or destroy it.
- Per-person permissions to send files, send messages and invite others. Kick or block people.
- Invitation links can expire after 10 minutes, 1 hour or 24 hours, and can be single-use. Guest links admit someone without saving room credentials in their browser.
- Optional room password, plus a safety number to verify each person.

### Connectivity

- **TURN relay support**, with static or short-lived credentials. If a direct connection fails, the next attempt goes through the relay.
- **Recovery:** a link that drops after a network change or sleep is rebuilt within seconds, and transfers continue.
- **Diagnostics** (Alt+N): for each person, the path type (local, direct or relayed), IPv4 or IPv6, round-trip time, bandwidth and packet loss. Also a "Test this network" check and plain-language reasons when a connection fails.
- **Adaptive sending:** chunk size and send window follow each link's measured bandwidth and latency.
- **Offline queue:** files for someone who leaves are held in the tab's memory for a time you choose. When that person returns, you confirm before they are resent.

### Privacy tools

- **Privacy dashboard** (Alt+P) shows what leaves the browser and why, and lists every network request the page made, flagging anything from another site. It also audits local storage, cookies, IndexedDB and the offline cache, with buttons to clear them.
- **Strict mode** uses no third-party servers (STUN only if it is on the same domain) and turns off link details.
- **Metadata warnings** before sending: GPS location, camera details, document authors and editing history. Photo metadata can be removed with one click or automatically.
- **Link details** are computed from the address alone and never fetched. They warn about plain http, look-alike domains, raw IP addresses and embedded user names.
- **Cleanup on leaving** always removes temporary files and session data. It can also remove your saved name and settings.

### Everyday use

- Keyboard shortcuts (press `?`), a review tray before sending (preview, rename, see warnings) and warnings for executable files.
- Session-only transfer history.
- Save to a chosen folder (Chromium browsers). Name clashes become `name (1).ext`.
- Phone layout with Files, Chat and People tabs, and a Share button that hands received files to other apps.
- Installable app (PWA). Only the app itself is cached, never your files or messages.
- Per-event notifications and sounds, accent colour, density and text size, dark and light themes.
- Accessibility: skip links, focus kept inside dialogs, live regions, labelled controls and reduced motion.
- Available in English, Español, Français, Deutsch and हिन्दी.

## Quick start

Requires **Node.js 20 or later**.

```bash
git clone https://github.com/vincenzo-afk/DropLink.git
cd DropLink
npm install
npm start          # http://localhost:3000
npm run dev        # restarts on file changes
```

Open the address in two tabs or on two devices on the same network, create a room in one and open the invitation in the other. Calls, clipboard access and installation need a secure origin: `localhost` is enough for testing, and HTTPS is required anywhere else.

## How it works

```mermaid
graph LR
    subgraph Browsers
    A[Browser A]
    B[Browser B]
    end
    S[Signaling server<br/>Node.js + ws]
    A <-->|WebSocket: room tickets, SDP, ICE| S
    B <-->|WebSocket: room tickets, SDP, ICE| S
    A <==>|WebRTC data channel<br/>AES-256-GCM| B
```

1. The room creator shares a link of the form `…/room.html#r=CODE&k=SECRET&t=TICKET`. Everything after `#` stays in the browser and is never sent to any server. The browser later presents the ticket to the server to join, and the server stores only its hash.
2. Both browsers connect to the signaling server, which checks the invitation ticket and relays the WebRTC handshake.
3. Each pair of browsers runs an ephemeral ECDH key exchange, signed with ECDSA and bound to the invitation secret (and the room password, if one is set). The pair derives AES-GCM keys with HKDF.
4. From then on, files, chat and call setup travel only over the encrypted data channel. Audio and screen shares use a separate media connection whose DTLS fingerprints are confirmed over that channel.

| Part | Technology |
|---|---|
| Client | Vanilla JavaScript, HTML and CSS, with no build step |
| Server | Node.js, Express, `ws` |
| Crypto | Web Crypto: ECDH, ECDSA, HKDF, HMAC, PBKDF2, AES-256-GCM |
| Storage | In memory, or Redis when several instances run |
| Bundled libraries | [qrcodejs](https://github.com/davidshimjs/qrcodejs), [JSZip](https://stuk.github.io/jszip/) |

## Security model

The signaling server sees room codes, random device ids, invitation ticket hashes and WebRTC handshake data. It never receives encryption secrets, passwords, display names, file names or any content.

| Protection | How it works |
|---|---|
| Invitations | A 128-bit secret lives in the link fragment. A separate 128-bit ticket admits you, and the server stores only its hash. |
| Room password | Stretched with PBKDF2 and mixed into the handshake. With a wrong password, the browsers share nothing. |
| Forward secrecy | Ephemeral, non-exportable ECDH keys for each pair. Keys rotate on demand and whenever someone leaves. |
| Verification | Compare the 20-digit safety number shown for each person. |
| Access control | Device approval, room lock, kick, block, and room destruction that wipes every browser. |
| Browser hardening | Strict Content Security Policy, HSTS, cross-origin isolation headers and a minimal Permissions Policy. |
| Untrusted peers | Every message from another browser is size-checked and type-checked. Chat is rendered without HTML, and attachments are downloaded rather than opened inline. |

**Known limits.** No browser-based encryption can protect against the host itself:

- **The host serves the code.** A compromised host could ship altered JavaScript.
- **IP addresses.** Peer-to-peer connections reveal your IP address to the others in the room and to the STUN server. Strict mode, your own STUN server or TURN-only setups reduce this.
- **No TURN on the public site.** The public deployment has no TURN relay, so some restrictive networks cannot connect.
- **Calls are a mesh.** Each person sends audio to everyone else, which suits small groups.
- **Permissions, message deletion and expiry** are enforced by the other people's DropLink pages. A modified client or a screenshot can get around them.
- **The offline queue matches people by display name**, which is why resending needs your confirmation.
- **Blocking identifies a browser, not a person.**
- **No independent audit.** DropLink has not had an independent security review.

Run the built-in checks against a local server or a deployment:

```bash
npm run audit:security
npm run audit:security -- https://your-site.example
```

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Configuration

| Variable | Purpose |
|---|---|
| `PORT` | Port to listen on (default `3000`) |
| `REDIS_URL` / `KV_URL` | Shared room store, needed when more than one instance runs |
| `STUN_URLS` | Comma-separated STUN servers (default: Google). `none` turns STUN off |
| `TURN_URLS` | Comma-separated TURN servers, e.g. `turn:turn.example.com:3478,turns:turn.example.com:443?transport=tcp` |
| `TURN_USERNAME`, `TURN_CREDENTIAL` | Static TURN credentials |
| `TURN_SECRET`, `TURN_TTL` | Shared secret for short-lived TURN credentials (coturn `use-auth-secret`), and their lifetime in seconds (default 3600) |

`GET /config` serves the STUN list to anyone, and is never cached. TURN credentials are sent only over the signaling socket to people admitted to a room, and are renewed before they expire.

## Deployment

### Docker

```bash
docker compose up -d                                   # DropLink on port 3000

TURN_HOST=turn.example.com TURN_EXTERNAL_IP=203.0.113.10 TURN_SECRET=$(openssl rand -hex 32) \
  docker compose --profile turn up -d                  # plus a coturn relay
```

Put it behind HTTPS. With your own TURN server and `STUN_URLS=none`, the browsers contact only your servers.

The relay is locked down:
- Credentials go only to browsers admitted to a room, and they expire after `TURN_TTL` seconds (default 1 hour).
- It refuses to reach private, loopback and link-local addresses (including cloud metadata) and the host itself.
- Per-user and total quotas limit how much it can be used.

### Vercel

Import the repository in Vercel, or run `vercel --prod`. [vercel.json](vercel.json) serves `client/` as static files and runs signaling as a Node function.

Connect a Redis store (Vercel Marketplace → Upstash for Redis). Vercel can run several instances that do not share memory, so without Redis two people may occasionally fail to find the same room. Redis holds only room codes, random ids, ticket hashes and handshake messages, all of which expire. `/health` reports `sharedStore: true` when Redis is in use.

The security headers are defined once in [server/headers.js](server/headers.js). After changing them, run `npm run sync:vercel` to regenerate `vercel.json`.

## Testing

```bash
npm test                 # server, rooms, signaling, ICE config, transfer engine and crypto
npm run test:e2e         # real multi-browser tests: files, chat, calls, screen sharing, privacy, PWA
npm run audit:security   # security headers, CSP, endpoints and code checks
```

The browser tests need a local Chrome or Edge, or a path in `CHROME_PATH`. Set `BASE_URL` to test a deployment instead of a local server. CI runs all three suites on every push.

## Project structure

```text
DropLink/
├── api/server.js          # Vercel function entry
├── client/
│   ├── index.html         # Landing page
│   ├── room.html          # Room interface
│   ├── sw.js              # Offline app shell
│   ├── css/style.css      # Design tokens and components
│   └── js/
│       ├── secure.js      # Key exchange and frame encryption
│       ├── webrtc.js      # Peer connections, diagnostics, adaptive sending
│       ├── transfer.js    # Chunked, resumable, verified transfers
│       ├── files-ui.js    # Sending, receiving, review tray, offline queue
│       ├── chat.js        # Chat, attachments, voice messages
│       ├── media.js       # Calls and screen sharing
│       ├── netdiag.js     # Connection diagnostics
│       ├── privacy*.js    # Metadata checks, privacy dashboard, cleanup
│       ├── ux.js          # Dialogs, shortcuts, notifications, PWA
│       ├── i18n.js        # Translations
│       └── room.js        # Room page controller
├── server/
│   ├── server.js          # Express app and endpoints
│   ├── signaling.js       # WebSocket signaling
│   ├── rooms.js           # Invitations, approval, lock, permissions
│   ├── storage.js         # Memory or Redis backend
│   ├── headers.js         # Security headers
│   └── ice.js             # STUN/TURN configuration
├── scripts/               # Security audit, Vercel header sync
├── test/                  # Unit, integration and browser tests
├── Dockerfile, docker-compose.yml
└── vercel.json
```

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first. In short: fork the repository, create a branch, keep `npm test`, `npm run test:e2e` and `npm run audit:security` passing, and open a pull request.

## License

[MIT](LICENSE)
