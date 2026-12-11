/**
 * server.js
 * ---------
 * Entry point. Boots an Express server for static assets plus a WebSocket
 * server for room + WebRTC signaling.
 *
 * IMPORTANT: this process never sees file contents. Files travel directly
 * between browsers over WebRTC DataChannels. The only bytes that pass
 * through here are room codes, usernames, and WebRTC handshake metadata.
 */

const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const dns = require('dns');
const net = require('net');
const express = require('express');
const compression = require('compression');
const { WebSocketServer } = require('ws');

const roomManager = require('./roomManager');
const { attachSignaling } = require('./signaling');

const PORT = process.env.PORT || 3000;
const CLIENT_DIR = path.join(__dirname, '..', 'client');

// Addresses the link-preview fetcher must never reach (SSRF protection):
// loopback, private LANs, link-local (incl. cloud metadata 169.254.169.254),
// CGNAT, multicast/reserved, and their IPv6 equivalents.
const BLOCKED = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 3],
].forEach(([a, p]) => BLOCKED.addSubnet(a, p, 'ipv4'));
[['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]
  .forEach(([a, p]) => BLOCKED.addSubnet(a, p, 'ipv6'));

function isBlockedAddress(address, family) {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (v4mapped) return BLOCKED.check(v4mapped[1], 'ipv4');
  return BLOCKED.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

// DNS lookup used for the actual connection: rejects blocked addresses at
// connect time, so DNS-rebinding tricks can't slip past a pre-check.
function safeLookup(hostname, options, callback) {
  // Node may ask for one address or (with autoSelectFamily) for all of them.
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => isBlockedAddress(a.address, a.family))) {
      return callback(new Error('BLOCKED_ADDRESS'));
    }
    if (options && options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

const app = express();

// Small per-client budget so the preview fetcher can't be used as a proxy.
const previewHits = new Map();
function previewAllowed(address) {
  const now = Date.now();
  if (previewHits.size > 5000) previewHits.clear();
  const entry = previewHits.get(address);
  if (!entry || entry.resetAt < now) {
    previewHits.set(address, { count: 1, resetAt: now + 60000 });
    return true;
  }
  return ++entry.count <= 30;
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.disable('x-powered-by');
app.use(compression());
app.use(express.static(CLIENT_DIR));

// Friendly explicit routes (static middleware already covers these, but
// this keeps behavior obvious and deploy-target agnostic).
app.get('/', (req, res) => res.sendFile(path.join(CLIENT_DIR, 'index.html')));

// Browsers probe /favicon.ico automatically; point them at the real icon
// instead of returning a 404 (which shows up as console noise in every tab).
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(CLIENT_DIR, 'assets', 'favicon.ico')));
app.get('/room', (req, res) => res.sendFile(path.join(CLIENT_DIR, 'room.html')));

app.get('/health', async (req, res) => {
  const stats = await store.stats();
  res.json({
    status: 'ok',
    ...stats,
    sharedStore: store.shared,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

/**
 * GET /api/preview?url=<encoded url>
 *
 * Best-effort link preview for the chat "link sharing" feature. Fetches
 * the page's <title> only -- nothing is stored, nothing is cached, and
 * failures are silent (the client just shows the raw link).
 */
app.get('/api/preview', (req, res) => {
  const address = (process.env.VERCEL && req.headers['x-real-ip']) || req.socket.remoteAddress;
  if (!previewAllowed(address)) return res.status(429).json({ error: 'RATE_LIMITED' });
  const raw = req.query.url;
  let target;
  try {
    target = new URL(raw);
    if (!['http:', 'https:'].includes(target.protocol)) throw new Error('bad protocol');
    if (target.username || target.password) throw new Error('credentials in url');
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isBlockedAddress(host, net.isIP(host))) throw new Error('blocked');
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_URL' });
  }

  const client = target.protocol === 'https:' ? https : http;
  const request = client.get(
    target,
    { timeout: 4000, lookup: safeLookup, headers: { 'User-Agent': 'DropLink-LinkPreview/1.0' } },
    (upstream) => {
      let body = '';
      let bytes = 0;
      const MAX_BYTES = 100 * 1024; // don't read more than 100KB looking for a <title>

      upstream.on('data', (chunk) => {
        bytes += chunk.length;
        body += chunk.toString('utf8');
        if (bytes > MAX_BYTES) upstream.destroy();
      });

      upstream.on('end', () => {
        if (res.headersSent) return;
        const match = body.match(/<title[^>]*>([^<]*)<\/title>/i);
        const title = match ? match[1].trim().slice(0, 200) : null;
        res.json({ url: target.href, title });
      });

      upstream.on('close', () => {
        if (!res.headersSent) {
          const match = body.match(/<title[^>]*>([^<]*)<\/title>/i);
          const title = match ? match[1].trim().slice(0, 200) : null;
          res.json({ url: target.href, title });
        }
      });
    }
  );

  request.on('timeout', () => request.destroy());
  request.on('error', () => {
    if (!res.headersSent) res.json({ url: target.href, title: null });
  });
});

const server = http.createServer(app);
// Signaling messages are tiny (SDP/ICE); cap frames to stop memory abuse.
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

const store = attachSignaling(wss);
roomManager.startCleanupSweep().unref();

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
