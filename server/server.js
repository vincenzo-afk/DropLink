/**
 * server.js
 * ---------
 * Entry point. Boots an Express server for static assets plus a WebSocket
 * server for room + WebRTC signaling.
 *
 * IMPORTANT: this process never sees file contents. Files travel directly
 * between browsers over WebRTC DataChannels. The only bytes that pass
 * through here are room codes, invite tickets and WebRTC handshake data.
 */

const path = require('path');
const http = require('http');
const express = require('express');
const compression = require('compression');
const { WebSocketServer } = require('ws');

const { SECURITY_HEADERS } = require('./headers');
const { attachSignaling } = require('./signaling');
const { iceConfig } = require('./ice');

const PORT = process.env.PORT || 3000;
const CLIENT_DIR = path.join(__dirname, '..', 'client');

const app = express();
app.disable('x-powered-by');
app.use(compression());

app.use((req, res, next) => {
  res.set(SECURITY_HEADERS);
  next();
});
app.use(express.static(CLIENT_DIR));

// Friendly explicit routes (static middleware already covers these, but
// this keeps behavior obvious and deploy-target agnostic).
app.get('/', (req, res) => res.sendFile(path.join(CLIENT_DIR, 'index.html')));

// Browsers probe /favicon.ico automatically; point them at the real icon
// instead of returning a 404 (which shows up as console noise in every tab).
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(CLIENT_DIR, 'assets', 'favicon.ico')));
app.get('/room', (req, res) => res.sendFile(path.join(CLIENT_DIR, 'room.html')));

// Public ICE servers: STUN only. TURN credentials go to admitted room members over the socket.
app.get('/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(iceConfig(process.env, Date.now(), { includeTurn: false }));
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    rooms: storage.count(),
    sharedStore: storage.shared,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

const server = http.createServer(app);
// Signaling messages are tiny (SDP/ICE); cap frames to stop memory abuse.
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

const storage = attachSignaling(wss);

// On Vercel the platform takes the exported server; elsewhere we listen.
if (!process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`DropLink server listening on port ${PORT}`);
    console.log(`  → http://localhost:${PORT}`);
  });
}

module.exports = server;
module.exports.app = app;
module.exports.server = server;
