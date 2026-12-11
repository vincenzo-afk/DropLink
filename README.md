# DropLink

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-P2P-blue.svg)](https://webrtc.org/)

**DropLink** is a decentralized, zero-storage peer-to-peer sharing platform. Files, folders, links, and chat messages move **directly between browsers** over an encrypted WebRTC connection. The server only facilitates the initial handshake and never sees or stores your files or messages.

## 🚀 Key Features

- 🔒 **Zero Storage** — The server stores no files or messages. Large received files are buffered in the receiver's own browser storage until discarded.
- 🤝 **True Peer-to-Peer** — Transfers use WebRTC DataChannels, bypassing upload/download servers.
- 🔐 **End-to-End Encrypted** — Every frame is encrypted with AES-256-GCM using keys only the two browsers hold.
- ⏳ **Ephemeral Rooms** — Rooms exist only in memory and expire automatically after inactivity.
- 🚫 **No Accounts, No Tracking** — Join with an invitation link or QR scan; no personal data required.
- 📁 **Folder Sharing** — Supports directory sharing with automatic client-side ZIP reconstruction.
- 📋 **Paste to Send** — Paste a screenshot or copied file to share it instantly.
- 🖼️ **Previews & Download All** — Image thumbnails, one-click ZIP of everything received, typing indicator.
- 🔁 **Resilient** — Signaling reconnects automatically without interrupting transfers; refreshing keeps you in the room.
- 🌓 **Adaptive UI** — Fully responsive, minimal interface with dark and light mode support.

---

## 📤 Transfers

- **Choose recipients** for each file, instead of always sending to everyone.
- **Accept or reject** each incoming file, or turn on auto-accept.
- **Pause, resume, cancel and prioritize** without disconnecting. Incoming and outgoing queues are independent.
- **Verified**: SHA-256 is checked after every transfer, and files you already received are marked as duplicates.
- **Automatic retry** after a failed check or a dropped connection, resuming where possible.
- **Large files** are streamed to disk-backed browser storage rather than held in memory. The practical limit is the receiver's free browser quota.
- **Previews** for images, PDF, video and audio.
- **Folders**: download only the files you tick, as a ZIP.
- **Expiry**: discard received files after 5 minutes, 30 minutes or 1 hour.

## 👥 Room Controls

- The **owner** can lock the room, require approval, switch chat off, cap participants (2 to 16, default 8), set the room to expire, or destroy it.
- **Per-person permissions** to send files, send messages and invite others.
- **Guest links** admit someone without saving room credentials in their browser.
- **Kick** removes a person. **Block** also revokes their invitation and refuses that browser.
- **Private by default**: a room code alone cannot join a room; an invitation is required.
- **Several rooms** at once, one per browser tab.
- Each participant shows whether the connection is direct or relayed.

---

## 🏗️ Architecture

```mermaid
graph LR
    subgraph Browsers
    A[Browser A]
    B[Browser B]
    end
    
    S[Signaling Server<br/>Node.js + ws]
    
    A <-->|WebSocket: SDP/ICE| S
    B <-->|WebSocket: SDP/ICE| S
    
    A <==>|WebRTC DataChannel<br/>Direct & Encrypted| B
```

- **Signaling Server** (`server/`): A lightweight Express + WebSocket (`ws`) service that manages room codes and relays WebRTC handshake signals (SDP/ICE).
- **P2P Mesh** (`client/`): Vanilla JavaScript implementation that establishes direct `RTCPeerConnection` between all peers in a room. Data is chunked (16KB to 256KB, adapting to the link) and encrypted with per-pair session keys.

---

## 🛠️ Tech Stack

- **Frontend**: Vanilla JavaScript, HTML5, CSS3 (CSS Variables)
- **Backend**: Node.js, Express.js
- **Signaling**: WebSocket (`ws`)
- **Transport**: WebRTC `RTCDataChannel`
- **Security**: Web Crypto API (ECDH, ECDSA, HKDF, HMAC, PBKDF2, AES-256-GCM)
- **Hosting**: Vercel (static client + one Node function), optional Redis
- **Utilities**: [qrcodejs](https://github.com/davidshimjs/qrcodejs), [JSZip](https://stuk.github.io/jszip/)

---

## 📦 Installation

### Prerequisites
- **Node.js** ≥ 18.0.0
- **npm** (comes with Node.js)

### Setup
```bash
# Clone the repository
git clone https://github.com/vincenzo-afk/DropLink.git

# Navigate to the project directory
cd DropLink

# Install dependencies
npm install
```

---

## 🚦 Getting Started

### Local Development
To start the server in production mode:
```bash
npm start
```

For development with automatic restarts on file changes:
```bash
npm run dev
```

The application will be available at `http://localhost:3000`. To test P2P functionality, open the URL in two different browser tabs or devices.

### Running Tests
```bash
npm test          # server, signaling, security and crypto tests
npm run test:e2e  # real two/three-browser WebRTC tests (needs local Chrome or Edge; override with CHROME_PATH)
```

### Environment Variables
- `PORT`: Override the default port (3000).
  ```bash
  PORT=8080 npm start
  ```

---

## ☁️ Deploying to Vercel

Import the repository in Vercel (or run `vercel --prod`). [vercel.json](vercel.json) serves `client/` as static files and runs signaling as a Node function.

**Connect a Redis store for production** (Vercel Marketplace → Upstash for Redis, free plan). Vercel can run several instances that do not share memory, so without Redis two people may occasionally fail to find the same room. DropLink uses Redis automatically when `REDIS_URL` or `KV_URL` is set. It holds only room codes, random ids, ticket hashes and handshake messages, which expire on their own; `/health` reports `sharedStore: true` when active.

---

## 🔒 Security Model

The signaling server is treated as untrusted. It sees room codes, random device ids, invite tickets and WebRTC handshake data. It never receives encryption secrets, passwords, display names, file names or content.

| Protection | How it works |
|---|---|
| Invitations | A 128-bit secret lives after `#` in the link and is never sent to the server. A separate 128-bit ticket admits you; the server stores only its hash. |
| Expiry and one-time links | The owner picks 10 minutes, 1 hour or 24 hours, and may make a link single-use. |
| Room password | Stretched with PBKDF2 and mixed into the handshake. A wrong password means nothing is shared. |
| Forward secrecy | Each pair of browsers runs an ephemeral ECDH exchange; private keys are not exportable or kept. |
| Key rotation | On demand, and whenever someone leaves. |
| Peer verification | Compare the 20-digit safety number shown for each person. |
| Device approval and lock | The owner can admit devices one by one, or stop all new joins. |
| Room destruction | Tickets and sessions are deleted at once and every browser is wiped. |
| Privacy options | Hide file names and strip photo metadata (sends files without folder structure); clear copied links after 60 seconds. |
| Browser hardening | Strict Content Security Policy, HSTS and isolation headers; no third-party requests for scripts or fonts; no link previews. |

### Limits to know about
- **Trust in the website itself.** The server delivers the JavaScript, so a compromised host could ship altered code. Browser-based encryption cannot remove that.
- **IP addresses.** Peer-to-peer connections reveal your IP address to the others in the room, and the STUN servers (Google) see it too.
- **Passwords** are checked between browsers, not by the server. Someone holding the link could try to guess a weak password.
- **No relay (TURN)**, so some restrictive networks cannot connect, and connections will show as direct.
- **Send and chat permissions** are enforced by the receiving browsers, because the server never sees that traffic.
- **Blocking** identifies a browser, not a person. Clearing site data or using another device gets past it, though the revoked invitation stays unusable.
- This has not had an independent security review.

### Security audit mode
```bash
npm run audit:security                          # local server
npm run audit:security -- https://your-site     # a deployment
```

---

## 📂 Project Structure

```text
DropLink/
├── client/
│   ├── assets/        # Visual assets (logo, favicon)
│   ├── css/           # Styling (design tokens)
│   ├── js/            # WebRTC, encryption, transfers, chat, room UI
│   ├── index.html     # Landing page
│   └── room.html      # Room interface
├── server/
│   ├── rooms.js       # Room rules: invites, approval, lock
│   ├── storage.js     # Memory or Redis backend
│   ├── headers.js     # Security headers
│   ├── signaling.js   # WebSocket signaling logic
│   └── server.js      # Express server entry point
├── package.json       # Project metadata & dependencies
└── LICENSE            # MIT License
```

---

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the Project
2. Create your Feature Branch (`git checkout -b feature/AmazingFeature`)
3. Commit your Changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the Branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

---

## 📜 License

Distributed under the MIT License. See `LICENSE` for more information.

---

## 🌟 Acknowledgments

- Inspired by the need for simple, private file sharing.
- Built with vanilla technologies for maximum performance and compatibility.
