# DropLink

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-P2P-blue.svg)](https://webrtc.org/)

**DropLink** is a decentralized, zero-storage peer-to-peer sharing platform. Files, folders, links, and chat messages move **directly between browsers** over an encrypted WebRTC connection. The server only facilitates the initial handshake and never sees, stores, or touches a single byte of your data.

## 🚀 Key Features

- 🔒 **Zero Storage** — Nothing is written to disk or a database, ever.
- 🤝 **True Peer-to-Peer** — Transfers use WebRTC DataChannels, bypassing upload/download servers.
- 🔐 **End-to-End Encrypted** — Every chunk and message is encrypted client-side with AES-256-GCM before leaving the browser.
- ⏳ **Ephemeral Rooms** — Rooms exist only in memory and expire automatically after inactivity.
- 🚫 **No Accounts, No Tracking** — Join with a simple room code or QR scan; no personal data required.
- 📁 **Folder Sharing** — Supports directory sharing with automatic client-side ZIP reconstruction.
- 📋 **Paste to Send** — Paste a screenshot or copied file to share it instantly.
- 🖼️ **Previews & Download All** — Image thumbnails, one-click ZIP of everything received, typing indicator.
- 🔁 **Resilient** — Signaling reconnects automatically without interrupting transfers; refreshing keeps you in the room.
- 🌓 **Adaptive UI** — Fully responsive, minimal interface with dark and light mode support.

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
- **P2P Mesh** (`client/`): Vanilla JavaScript implementation that establishes direct `RTCPeerConnection` between all peers in a room. Data is chunked (64KB) and encrypted using the Web Crypto API.

---

## 🛠️ Tech Stack

- **Frontend**: Vanilla JavaScript, HTML5, CSS3 (CSS Variables)
- **Backend**: Node.js, Express.js
- **Signaling**: WebSocket (`ws`)
- **Transport**: WebRTC `RTCDataChannel`
- **Security**: Web Crypto API (AES-256-GCM, PBKDF2)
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

**Connect a Redis store for production** (Vercel Marketplace → Upstash for Redis, free plan). Vercel can run several instances that do not share memory, so without Redis two people may occasionally fail to find the same room. DropLink uses Redis automatically when `REDIS_URL` or `KV_URL` is set. It holds only room codes, display names and handshake messages, which expire on their own; `/health` reports `sharedStore: true` when active.

---

## 🔒 Security Model

0. **Rate Limits**: Wrong room codes and link-preview requests are limited per client.
1. **Key Derivation**: A shared AES-256-GCM key is derived via PBKDF2 from the unique room code.
2. **Data Privacy**: The signaling server only tracks active WebSocket connections in an in-memory `Map`. It never receives file chunks or chat content.
3. **Room Expiry**: Empty rooms are purged from memory after 2 minutes (a grace period for page refreshes). Rooms that still have connected members are never purged; dead connections are dropped by a 30-second heartbeat.
4. **Hardening**: Signaling frames are capped at 64 KB, malformed messages are rejected without affecting other users, and the link-preview endpoint refuses loopback, private-network and cloud-metadata addresses (SSRF protection).
5. **Trust note**: The room key is derived from the room code, so anyone who knows the code, including the signaling server that issued it, could derive the key. Share codes only with people you intend to invite.

---

## 📂 Project Structure

```text
DropLink/
├── client/
│   ├── assets/        # Visual assets (logo, favicon)
│   ├── css/           # Styling (design tokens)
│   ├── js/            # Core logic (WebRTC, Crypto, Chat)
│   ├── index.html     # Landing page
│   └── room.html      # Room interface
├── server/
│   ├── roomManager.js # In-memory room management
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
