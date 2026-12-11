const { check, expect, root, fs, path, WebSocket } = require('./security-audit');

async function localServer() {
  process.env.PORT = '0';
  const server = require('../server/server');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  return `http://localhost:${server.address().port}`;
}

async function headers(base) {
  const res = await fetch(`${base}/`);
  const required = {
    'content-security-policy': /default-src 'self'.*script-src 'self';.*frame-ancestors 'none'/,
    'strict-transport-security': /max-age=\d{7,}/,
    'x-content-type-options': /nosniff/,
    'x-frame-options': /DENY/,
    'referrer-policy': /no-referrer/,
    // Microphone and screen capture only for this site (calls); camera and location never.
    'permissions-policy': /camera=\(\).*microphone=\(self\).*display-capture=\(self\).*geolocation=\(\)/,
    'cross-origin-opener-policy': /same-origin/,
  };
  for (const [header, pattern] of Object.entries(required)) {
    await check('headers', header, () => expect(pattern.test(res.headers.get(header) || ''), 'missing or weak'));
  }
}

function talk(base) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
    const inbox = [];
    const waiting = [];
    ws.on('message', (d) => (waiting.length ? waiting.shift()(JSON.parse(d)) : inbox.push(JSON.parse(d))));
    ws.ask = (message) => {
      ws.send(typeof message === 'string' ? message : JSON.stringify(message));
      return new Promise((r) => (inbox.length ? r(inbox.shift()) : waiting.push(r)));
    };
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

async function signaling(base) {
  const owner = await talk(base);
  const room = await owner.ask({ type: 'create-room' });
  const guest = await talk(base);
  await check('signaling', 'room code alone cannot join', async () => {
    const reply = await guest.ask({ type: 'join-room', roomCode: room.roomCode });
    expect(reply.code === 'INVITE_INVALID', `got ${reply.type} ${reply.code}`);
  });
  await check('signaling', 'invite tickets carry 128 bits', async () => {
    const { ticket } = await owner.ask({ type: 'create-invite' });
    expect(Buffer.from(ticket, 'base64url').length >= 16, 'ticket too short');
  });
  await check('signaling', 'session cannot be resumed with a wrong token', async () => {
    const reply = await guest.ask({ type: 'resume', roomCode: room.roomCode, userId: room.userId, token: 'x' });
    expect(reply.code === 'RESUME_FAILED', `got ${reply.type}`);
  });
  await check('signaling', 'malformed input is rejected, not fatal', async () => {
    expect((await guest.ask('null')).code === 'BAD_JSON', 'unexpected reply');
  });
  await check('signaling', 'destroyed rooms cannot be resumed', async () => {
    await owner.ask({ type: 'destroy-room' });
    const reply = await guest.ask({ type: 'resume', roomCode: room.roomCode, userId: room.userId, token: room.token });
    expect(reply.code === 'RESUME_FAILED', `got ${reply.type}`);
  });
  owner.close();
  guest.close();
}

async function encryption() {
  require('../client/js/secure');
  const S = globalThis.DropLinkSecure;
  const party = async (secret, password) => ({
    authKey: await S.deriveRoomAuthKey(secret, password),
    identity: await S.createIdentity(),
    ephemeral: await S.createEphemeral(),
  });
  const secret = S.createSecret();
  const a = await party(secret, 'right');
  const b = await party(secret, 'wrong');
  await check('encryption', 'wrong password fails the handshake', async () => {
    const hello = await S.createHello({ ...a, from: 'a', to: 'b' });
    expect((await S.verifyHello({ authKey: b.authKey, hello, from: 'a', to: 'b' })) === null, 'accepted');
  });
  await check('encryption', 'private keys cannot be exported', () => {
    expect(!a.identity.privateKey.extractable && !a.ephemeral.privateKey.extractable, 'extractable');
  });
  await check('encryption', 'file metadata is not readable on the wire', async () => {
    const key = await S.deriveSessionKey(a.ephemeral.privateKey, b.ephemeral.publicRaw, 'audit');
    const frame = Buffer.from(await S.seal(key, 0, { name: 'confidential.pdf' }));
    expect(!frame.includes('confidential'), 'plaintext found');
  });
}

async function privacy() {
  const read = (file) => fs.readFileSync(path.join(root, 'client', file), 'utf8');
  const pages = ['index.html', 'room.html'].map(read);
  const scripts = fs.readdirSync(path.join(root, 'client/js')).map((f) => read(`js/${f}`));
  await check('privacy', 'pages load no third-party resources', () => {
    expect(!pages.some((p) => /<(script|link|img)[^>]+(src|href)="https?:/.test(p)), 'external resource');
  });
  await check('privacy', 'no inline scripts or event handlers', () => {
    expect(!pages.some((p) => /<script(?![^>]*src=)|\son\w+="/.test(p)), 'inline code');
  });
  await check('privacy', 'no eval or dynamic code', () => {
    expect(!scripts.some((s) => /\beval\(|new Function\(/.test(s)), 'dynamic code');
  });
  await check('webrtc', 'peer channels require the authenticated handshake', () => {
    const rtc = read('js/webrtc.js');
    expect(/verifyHello/.test(rtc) && !/dc\.send\(JSON\.stringify\(\{\s*type: '(chat|file)/.test(rtc), 'cleartext send');
  });
}

async function features(base) {
  const read = (file) => fs.readFileSync(path.join(root, 'client', file), 'utf8');
  await check('network', 'ICE configuration is never cached and lists only STUN/TURN', async () => {
    const res = await fetch(`${base}/config`);
    expect(res.headers.get('cache-control') === 'no-store', 'cacheable');
    const { iceServers } = await res.json();
    const urls = iceServers.flatMap((s) => [].concat(s.urls));
    expect(urls.every((u) => /^(stun|turns?):/.test(u)), 'unexpected server type');
  });
  await check('network', 'relay (TURN) credentials are never published to anonymous visitors', async () => {
    const { iceServers } = await (await fetch(`${base}/config`)).json();
    expect(iceServers.every((s) => !s.username && !s.credential), 'TURN credentials in /config');
  });
  await check('privacy', 'offline cache never touches signaling or config', () => {
    const sw = read('sw.js');
    expect(/ws\|config\|health/.test(sw) && /method !== 'GET'/.test(sw) && /url\.origin !== self\.location\.origin/.test(sw), 'too broad');
  });
  await check('privacy', 'no analytics or tracking code', () => {
    const code = fs.readdirSync(path.join(root, 'client/js')).map((f) => read(`js/${f}`)).join('\n') + read('index.html') + read('room.html');
    expect(!/google-analytics|googletagmanager|gtag\(|segment\.(io|com)|mixpanel|hotjar|facebook\.net|doubleclick|sentry\.io|clarity\.ms/i.test(code), 'tracker found');
  });
  await check('privacy', 'fonts are bundled, not fetched from a font service', () => {
    const css = read('css/style.css');
    expect(!/@import|url\(\s*['"]?https?:/i.test(css) && /url\(['"]?\.\.\/vendor\/fonts\//.test(css), 'external font');
  });
  await check('chat', 'messages are rendered without innerHTML', () => {
    expect(!/innerHTML/.test(read('js/chat.js')), 'innerHTML in chat');
  });
  await check('media', 'call signaling travels only inside the encrypted channel', () => {
    const media = read('js/media.js');
    expect(!/WebSocket|socket\.send|fetch\(/.test(media) && /link\(\)\.send/.test(media), 'media signaling leaves the channel');
  });
}

async function run(target) {
  const base = (target || (await localServer())).replace(/\/$/, '');
  console.log(`Auditing ${base}\n`);
  await headers(base);
  await signaling(base);
  await encryption();
  await privacy();
  await features(base);
}

module.exports = { run };
