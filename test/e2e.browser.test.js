// Browser end-to-end tests: two real Chrome sessions talk over WebRTC.
// Set BASE_URL to test a deployment. Run: npm run test:e2e   (needs a local Chrome or Edge; set CHROME_PATH to override)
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
let server, base, browser, alice, bob, link;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droplink-e2e-'));
const pages = [];

async function newPage(name) {
  const context = await browser.newContext({ acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => /Content Security Policy/i.test(m.text()) && page.errors.push(m.text()));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript((name) => {
    if (name) localStorage.setItem('droplink:username', name);
    // Record signaling sockets and everything sent to the server.
    window.__sockets = [];
    window.__sent = [];
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); window.__sockets.push(this); }
      send(data) { window.__sent.push(data); super.send(data); }
    };
  }, name);
  pages.push(page);
  return page;
}

before(async () => {
  assert.ok(executablePath, 'No Chrome/Edge found; set CHROME_PATH');
  if (process.env.BASE_URL) {
    base = process.env.BASE_URL.replace(/\/$/, '');
  } else {
    server = require('../server/server');
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    base = `http://localhost:${server.address().port}`;
  }
  browser = await chromium.launch({ executablePath, args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  alice = await newPage('Alice');
  bob = await newPage('Bob');
});

after(async () => {
  if (browser) await browser.close();
  if (server) server.close();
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

/** The invitation currently shown as a QR code to the owner. */
async function invitation(owner, previous) {
  await owner.waitForFunction((p) => {
    const url = document.getElementById('qrCode')?.dataset.invite;
    return url && url !== p;
  }, previous || null);
  return owner.getAttribute('#qrCode', 'data-invite');
}

async function createRoom(page, password = '') {
  await page.goto(`${base}/`);
  await page.fill('#passwordInput', password);
  await page.click('#createRoomBtn');
  return invitation(page);
}

const count = (page, n) =>
  page.waitForFunction((n) => document.getElementById('userCount').textContent === String(n), n, { timeout: 20000 });

test('create a room and join it with an invitation link', async () => {
  link = await createRoom(alice);
  assert.match(link, /room\.html#r=DL-\w{5}&k=[\w-]{22}&t=[\w-]{22}$/);
  await bob.goto(`${base}/`);
  await bob.click('#joinRoomBtn');
  await bob.fill('#joinLinkInput', link);
  await bob.press('#joinLinkInput', 'Enter');
  await connectedPeers(alice, 2);
  await connectedPeers(bob, 2);
  assert.match(await alice.textContent('#userList'), /Bob/);
  assert.strictEqual(new URL(bob.url()).hash, '', 'secret removed from the address bar');
});

test('the server never receives the secret, names or password', async () => {
  const secret = new URLSearchParams(link.split('#')[1]).get('k');
  const sent = (await Promise.all([alice, bob].map((p) => p.evaluate(() => window.__sent.join('\n'))))).join('\n');
  assert.ok(sent.includes('join-room'));
  for (const forbidden of [secret, 'Alice', 'Bob']) assert.ok(!sent.includes(forbidden), `server saw ${forbidden}`);
});

test('both peers see the same safety number', async () => {
  const numbers = [];
  for (const page of [alice, bob]) {
    await page.click('.verify-btn');
    numbers.push(await page.textContent('.safety code'));
    await page.click('.safety .link-btn');
    await page.locator('.verify-btn.is-verified').waitFor();
  }
  assert.strictEqual(numbers[0], numbers[1]);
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
  assert.strictEqual(await bob.$$eval('.chat-link-preview', (n) => n.length), 0);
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

test('keys rotate and traffic keeps flowing', async () => {
  await alice.click('#rotateBtn');
  for (const page of [alice, bob]) await page.waitForSelector('body[data-key-epoch="1"]');
  for (const [from, to, text] of [[alice, bob, 'after rotation A'], [bob, alice, 'after rotation B']]) {
    await from.fill('#chatInput', text);
    await from.press('#chatInput', 'Enter');
    await to.locator('.chat-bubble--remote', { hasText: text }).waitFor();
  }
});

test('hiding file names renames outgoing files', async () => {
  await alice.check('#scrubToggle');
  await alice.setInputFiles('#fileInput', { name: 'salary-2026.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  await bob.locator('.received-item', { hasText: /file-\d+\.txt/ }).waitFor();
  assert.doesNotMatch(await bob.textContent('#receivedList'), /salary/);
  await alice.uncheck('#scrubToggle');
});

test('three-peer mesh: everyone connects and a file reaches all peers', async () => {
  const carol = await newPage('Carol');
  await carol.goto(link);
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
  await carol.context().close();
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
  // Closing takes longer across the internet: wait for the replacement socket.
  await bob.waitForFunction(() => window.__sockets.length === 2 && window.__sockets[1].readyState === 1, null, { timeout: 30000 });
  await bob.locator('#statusText', { hasText: /^Connected$/ }).waitFor();
  await bob.waitForTimeout(2200); // past the resume grace period
  assert.strictEqual(await alice.textContent('#userCount'), '2');
  await bob.fill('#chatInput', 'still here');
  await bob.press('#chatInput', 'Enter');
  await alice.locator('.chat-bubble--remote', { hasText: 'still here' }).waitFor();
  assert.strictEqual(await bob.evaluate(() => window.__sockets.length), 2);
});

test('refreshing the page rejoins the same room', async () => {
  const code = await alice.textContent('#roomCodeValue');
  await bob.reload();
  await connectedPeers(alice, 2);
  await connectedPeers(bob, 2);
  assert.strictEqual(await bob.textContent('#roomCodeValue'), code);
});

test('a locked room refuses new devices', async () => {
  await alice.check('#lockToggle');
  const dave = await newPage('Dave');
  await dave.goto(link);
  await dave.locator('#statusText', { hasText: 'locked' }).waitFor();
  await alice.uncheck('#lockToggle');
  await count(alice, 2);
});

test('one-time links work once', async () => {
  const before = await alice.getAttribute('#qrCode', 'data-invite');
  await alice.check('#inviteOnce');
  const once = await invitation(alice, before);
  const first = await newPage('Erin');
  await first.goto(once);
  await connectedPeers(first, 3);
  const second = await newPage('Frank');
  await second.goto(once);
  await second.locator('#statusText', { hasText: 'already used' }).waitFor();
  await first.click('#leaveRoomBtn');
  await count(alice, 2);
  await alice.uncheck('#inviteOnce');
});

test('approval: nothing connects until the owner accepts', async () => {
  const before = await alice.getAttribute('#qrCode', 'data-invite');
  await alice.check('#approvalToggle');
  await alice.click('#newInviteBtn');
  const gated = await invitation(alice, before);
  const gina = await newPage('Gina');
  await gina.goto(gated);
  await gina.locator('#statusText', { hasText: 'Waiting for approval' }).waitFor();
  await alice.locator('#requestList', { hasText: 'Gina wants to join' }).waitFor();
  assert.strictEqual(await gina.locator('.user-item').count(), 0);
  await alice.click('#requestList >> text=Approve');
  await connectedPeers(gina, 3);
  await gina.click('#leaveRoomBtn');
  await count(alice, 2);
  await alice.uncheck('#approvalToggle');
});

test('destroying the room ejects everyone and wipes the session', async () => {
  await alice.click('#destroyBtn');
  await bob.waitForURL(/index\.html/, { timeout: 10000 });
  await alice.waitForURL(/index\.html/);
  assert.strictEqual(await bob.evaluate(() => sessionStorage.getItem('droplink:session')), null);
});

test('password rooms: wrong password shares nothing, right one connects', async () => {
  const protectedLink = await createRoom(alice, 'correct horse');
  const wrong = await newPage('Mallory');
  await wrong.goto(protectedLink);
  await wrong.fill('#gatePassword', 'battery staple');
  await wrong.press('#gatePassword', 'Enter');
  await alice.locator('.toast', { hasText: 'failed verification' }).first().waitFor({ timeout: 20000 });
  assert.strictEqual(await alice.locator('.verify-btn').count(), 0);
  await wrong.context().close();
  await count(alice, 1);

  await bob.goto(protectedLink);
  await bob.fill('#gatePassword', 'correct horse');
  await bob.press('#gatePassword', 'Enter');
  await connectedPeers(bob, 2);
});

test('no page errors or CSP violations anywhere', () => {
  assert.deepStrictEqual(pages.flatMap((p) => p.errors), []);
});
