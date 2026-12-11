// Browser end-to-end tests: two real Chrome sessions talk over WebRTC.
// Run: npm run test:e2e   (needs a local Chrome or Edge; set CHROME_PATH to override)
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const executablePath = CANDIDATES.find((p) => fs.existsSync(p));

process.env.PORT = '0';
process.env.RESUME_GRACE_MS = '1500';
let server, base, browser, alice, bob, code;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droplink-e2e-'));

before(async () => {
  assert.ok(executablePath, 'No Chrome/Edge found; set CHROME_PATH');
  ({ server } = require('../server/server'));
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  base = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({
    executablePath,
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const newPage = async () => {
    const ctx = await browser.newContext({ acceptDownloads: true });
    const p = await ctx.newPage();
    p.errors = [];
    p.on('pageerror', (e) => p.errors.push(e.message));
    // Record signaling sockets so a test can cut one.
    await p.addInitScript(() => {
      window.__sockets = [];
      window.WebSocket = class extends WebSocket {
        constructor(...args) { super(...args); window.__sockets.push(this); }
      };
    });
    return p;
  };
  alice = await newPage();
  bob = await newPage();
});

after(async () => {
  if (browser) await browser.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(0), 50).unref();
});

async function connectedPeers(page, n) {
  await page.waitForFunction((n) => document.querySelectorAll('.user-item__dot--connected').length === n, n, { timeout: 20000 });
}

async function download(page, locator) {
  const [dl] = await Promise.all([page.waitForEvent('download'), locator.click()]);
  return { name: dl.suggestedFilename(), buf: fs.readFileSync(await dl.path()) };
}

test('create and join a room, peers connect over WebRTC', async () => {
  await alice.goto(`${base}/`);
  await alice.fill('#usernameInput', 'Alice');
  await alice.click('#createRoomBtn');
  await alice.waitForFunction(() => /^DL-[A-Z0-9]{5}$/.test(document.getElementById('roomCodeValue').textContent));
  code = await alice.textContent('#roomCodeValue');
  assert.ok(await alice.$('#qrCode canvas, #qrCode img'), 'QR code rendered');

  await bob.goto(`${base}/`);
  await bob.fill('#usernameInput', 'Bob');
  await bob.click('#joinRoomBtn');
  await bob.fill('#joinCodeInput', code.slice(3).toLowerCase());
  await bob.press('#joinCodeInput', 'Enter');
  await bob.waitForURL(/room\.html/);

  await connectedPeers(alice, 2);
  await connectedPeers(bob, 2);
  assert.match(await alice.textContent('#userList'), /Bob/);
});

test('chat is delivered and HTML is not executed', async () => {
  const evil = '<img src=x onerror="window.__pwned=1"> hi https://example.com';
  await alice.fill('#chatInput', evil);
  await alice.press('#chatInput', 'Enter');
  await bob.waitForSelector('.chat-bubble--remote');
  const body = await bob.textContent('.chat-bubble--remote .chat-bubble__body');
  assert.strictEqual(body, evil);
  assert.strictEqual(await bob.evaluate(() => window.__pwned), undefined);
  assert.strictEqual(await bob.$$eval('.chat-bubble--remote img', (n) => n.length), 0);
  assert.strictEqual(await bob.getAttribute('.chat-bubble--remote a', 'href'), 'https://example.com');
});

test('file transfer is byte-identical (several sizes)', async () => {
  for (const size of [0, 1, 16 * 1024, 16 * 1024 + 7, 3 * 1024 * 1024 + 123]) {
    const buf = crypto.randomBytes(size);
    const name = `f${size}.bin`;
    await alice.setInputFiles('#fileInput', { name, mimeType: 'application/octet-stream', buffer: buf });
    const btn = bob.locator('.received-item', { hasText: name }).locator('button');
    await btn.waitFor({ timeout: 30000 });
    const got = await download(bob, btn);
    assert.strictEqual(got.name, name);
    assert.strictEqual(got.buf.length, size, `size mismatch for ${name}`);
    assert.strictEqual(sha(got.buf), sha(buf), `hash mismatch for ${name}`);
  }
});

test('folder transfer is reconstructed into a ZIP', async () => {
  const dir = path.join(tmp, 'myfolder');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'bravo');
  await bob.setInputFiles('#folderInput', dir);
  const folderItem = alice.locator('.received-item--folder', { hasText: 'myfolder' });
  await folderItem.locator('.folder-count', { hasText: '2 files' }).waitFor({ timeout: 20000 });
  const got = await download(alice, folderItem.locator('button'));
  assert.strictEqual(got.name, 'myfolder.zip');
  assert.strictEqual(got.buf.subarray(0, 2).toString(), 'PK');
  const s = got.buf.toString('latin1');
  assert.ok(s.includes('myfolder/a.txt') && s.includes('myfolder/sub/b.txt'), 'zip entries present');
});

test('three-peer mesh: everyone connects and a file reaches all peers', async () => {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const carol = await ctx.newPage();
  carol.errors = [];
  carol.on('pageerror', (e) => carol.errors.push(e.message));
  await carol.goto(`${base}/room.html?action=join&code=${code}&username=Carol`);
  for (const p of [alice, bob, carol]) await connectedPeers(p, 3);

  const buf = crypto.randomBytes(512 * 1024);
  await carol.setInputFiles('#fileInput', { name: 'mesh.bin', mimeType: 'application/octet-stream', buffer: buf });
  for (const p of [alice, bob]) {
    const btn = p.locator('.received-item', { hasText: 'mesh.bin' }).locator('button');
    await btn.waitFor({ timeout: 30000 });
    assert.strictEqual(sha((await download(p, btn)).buf), sha(buf));
  }
  // Chat author label comes from signaling, shown on both receivers.
  await carol.fill('#chatInput', 'hello from carol');
  await carol.press('#chatInput', 'Enter');
  for (const p of [alice, bob]) {
    await p.locator('.chat-bubble--remote', { hasText: 'hello from carol' }).locator('.chat-bubble__author', { hasText: 'Carol' }).waitFor();
  }
  assert.deepStrictEqual(carol.errors, []);
  await ctx.close();
  await alice.waitForFunction(() => document.getElementById('userCount').textContent === '2', null, { timeout: 10000 });
});

test('typing indicator, paste to send, image preview and download all', async () => {
  await bob.type('#chatInput', 'hm');
  await alice.locator('#typingIndicator', { hasText: 'Bob is typing' }).waitFor();
  await bob.fill('#chatInput', '');
  await bob.evaluate(() => {
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([png], 'image.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await alice.locator('.received-item', { hasText: 'pasted-' }).locator('img.received-item__thumb').waitFor();
  const got = await download(alice, alice.locator('#downloadAllBtn'));
  assert.match(got.name, /^droplink-DL-\w{5}\.zip$/);
  assert.ok(got.buf.includes('pasted-'));
});

test('signaling reconnects without dropping the peer-to-peer link', async () => {
  await bob.evaluate(() => window.__sockets.at(-1).close());
  await bob.locator('#statusText', { hasText: /^Connected$/ }).waitFor();
  await bob.waitForTimeout(2200); // past the resume grace period
  assert.strictEqual(await alice.textContent('#userCount'), '2');
  await bob.fill('#chatInput', 'still here');
  await bob.press('#chatInput', 'Enter');
  await alice.locator('.chat-bubble--remote', { hasText: 'still here' }).waitFor();
  assert.strictEqual(await bob.evaluate(() => window.__sockets.length), 2);
});

test('refreshing the page returns to the same room', async () => {
  await alice.reload();
  await alice.waitForFunction((c) => document.getElementById('roomCodeValue').textContent === c, code);
  await connectedPeers(alice, 2);
  await connectedPeers(bob, 2);
});

test('leaving updates the other peer', async () => {
  await bob.click('#leaveRoomBtn');
  await alice.waitForFunction(() => document.getElementById('userCount').textContent === '1', null, { timeout: 10000 });
});

test('no uncaught page errors', () => {
  assert.deepStrictEqual([...alice.errors, ...bob.errors], []);
});
