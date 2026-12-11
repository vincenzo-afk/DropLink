/**
 * ice.js
 * ------
 * ICE server list handed to browsers. STUN finds public addresses; TURN
 * relays traffic when no direct path exists (strict NATs, corporate
 * firewalls). A TURN relay only ever carries DTLS-encrypted bytes.
 *
 * Environment:
 *   STUN_URLS        comma-separated, default Google's public STUN servers
 *                    ("none" disables STUN entirely)
 *   TURN_URLS        comma-separated, e.g. turn:turn.example.com:3478,turns:turn.example.com:443?transport=tcp
 *   TURN_USERNAME / TURN_CREDENTIAL   static credentials, or
 *   TURN_SECRET      shared secret (coturn "use-auth-secret") for short-lived credentials
 *   TURN_TTL         lifetime of generated credentials in seconds (default 1 hour)
 *
 * TURN credentials are only given to browsers admitted to a room, over the
 * signaling socket (see signaling.js). The public /config endpoint serves STUN
 * only, so the relay cannot be used by anyone who merely loads the site.
 */
const crypto = require('crypto');

const DEFAULT_STUN = 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';

const list = (value) =>
  String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function iceConfig(env = process.env, now = Date.now(), { includeTurn = true } = {}) {
  const iceServers = [];
  const stun = env.STUN_URLS === 'none' ? [] : list(env.STUN_URLS || DEFAULT_STUN);
  if (stun.length) iceServers.push({ urls: stun });

  const turn = list(env.TURN_URLS);
  const turnConfigured = turn.length > 0 && Boolean(env.TURN_SECRET || (env.TURN_USERNAME && env.TURN_CREDENTIAL));
  if (!includeTurn) return { iceServers, turn: false, relay: turnConfigured };
  if (turn.length) {
    if (env.TURN_SECRET) {
      const ttl = Math.min(Math.max(Number(env.TURN_TTL) || 3600, 300), 24 * 3600);
      const username = `${Math.floor(now / 1000) + ttl}:droplink`;
      const credential = crypto.createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
      iceServers.push({ urls: turn, username, credential });
    } else if (env.TURN_USERNAME && env.TURN_CREDENTIAL) {
      iceServers.push({ urls: turn, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
    }
  }
  const withTurn = iceServers.some((s) => s.username);
  return { iceServers, turn: withTurn, relay: withTurn };
}

module.exports = { iceConfig };
