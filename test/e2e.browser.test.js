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
  if (process.env.BASE_URL) {
    // Requests to a remote host occasionally stall for 10-25 seconds; give them room.
    page.setDefaultNavigationTimeout(90000);
    page.setDefaultTimeout(60000);
    const goto = page.goto.bind(page);
    page.goto = (url, options) => goto(url, options).catch((err) => {
      if (!/net::ERR_/.test(err.message)) throw err;
      return goto(url, options); // one retry when the network drops the connection
    });
  }
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => /Content Security Policy/i.test(m.text()) && page.errors.push(m.text()));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript((name) => {
    if (!location.protocol.startsWith('http')) return; // e.g. Chrome's network error page
    if (name) localStorage.setItem('droplink:username', name);
    if (!localStorage.getItem('droplink:autoAccept')) localStorage.setItem('droplink:autoAccept', '1');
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
    const btn = bob.locator('.received-item', { hasText: name }).locator('.download-btn');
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
  const got = await download(alice, folderItem.locator('.zip-btn'));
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
    const btn = p.locator('.received-item', { hasText: 'mesh.bin' }).locator('.download-btn');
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

// ---- Transfer controls ------------------------------------------------------
const file = (name, buffer, mimeType = 'application/octet-stream') => ({ name, mimeType, buffer: Buffer.from(buffer) });
const row = (page, list, name) => page.locator(`#${list} .transfer-row`, { hasText: name }).first();
const received = (page, name) => page.locator('#receivedList .received-item', { hasText: name });

async function room(names) {
  const owner = await newPage(names[0]);
  const url = await createRoom(owner);
  const people = [owner];
  for (const name of names.slice(1)) {
    const page = await newPage(name);
    await page.goto(url);
    await connectedPeers(page, people.length + 1);
    people.push(page);
  }
  for (const page of people) await connectedPeers(page, people.length);
  return { url, people };
}

const closeAll = (people) => Promise.all(people.map((p) => p.context().close()));

test('receiver approves or rejects each incoming file', async () => {
  const { people: [a, b] } = await room(['Ann', 'Ben']);
  await b.uncheck('#autoAccept');
  await a.setInputFiles('#fileInput', file('wanted.txt', 'yes'));
  await a.setInputFiles('#fileInput', file('refused.txt', 'no'));
  await row(b, 'incomingList', 'wanted.txt').locator('text=Wants to send').waitFor();
  assert.strictEqual(await b.locator('#receivedList .received-item').count(), 0);
  await row(b, 'incomingList', 'refused.txt').locator('text=Reject').click();
  await row(a, 'outgoingList', 'refused.txt').locator('text=Rejected').waitFor();
  await b.locator('#incomingList .transfer-row', { hasText: 'wanted.txt' }).locator('button', { hasText: 'Accept' }).click();
  await received(b, 'wanted.txt').waitFor();
  await row(a, 'outgoingList', 'wanted.txt').locator('text=Done · verified').waitFor();
  assert.strictEqual(await received(b, 'refused').count(), 0);
  await closeAll([a, b]);
});

test('large file: pause, resume, verify; cancel keeps the peer connected', async () => {
  const { people: [a, b] } = await room(['Ann', 'Ben']);
  const make = (name) => a.evaluate((name) => {
    const bytes = new Uint8Array(60 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i / 4096;
    const data = new DataTransfer();
    data.items.add(new File([bytes], name));
    const input = document.getElementById('fileInput');
    input.files = data.files;
    input.dispatchEvent(new Event('change'));
  }, name);

  await make('big.bin');
  await row(b, 'incomingList', 'big.bin').locator('button', { hasText: 'Pause' }).click();
  await row(a, 'outgoingList', 'big.bin').locator('text=Paused').waitFor();
  await b.waitForTimeout(700);
  assert.strictEqual(await received(b, 'big.bin').count(), 0, 'nothing completes while paused');
  await row(b, 'incomingList', 'big.bin').locator('button', { hasText: 'Resume' }).click();
  await received(b, 'big.bin').waitFor({ timeout: 90000 });
  await row(a, 'outgoingList', 'big.bin').locator('text=Done · verified').waitFor();
  const got = await download(b, received(b, 'big.bin').locator('.download-btn'));
  assert.strictEqual(got.buf.length, 60 * 1024 * 1024);
  assert.strictEqual(got.buf[4096 * 7], 7);

  await make('stop.bin');
  await row(b, 'incomingList', 'stop.bin').waitFor(); // offered after hashing
  await row(a, 'outgoingList', 'stop.bin').locator('button', { hasText: 'Cancel' }).click();
  await row(b, 'incomingList', 'stop.bin').locator('text=Cancelled').waitFor();
  await a.setInputFiles('#fileInput', file('after.txt', 'still connected'));
  await received(b, 'after.txt').waitFor();
  await closeAll([a, b]);
});

test('send to chosen people only; duplicates, previews, folders and expiry', async () => {
  const { people: [a, b, c] } = await room(['Ann', 'Ben', 'Cat']);
  await a.locator('#recipients label', { hasText: 'Cat' }).locator('input').uncheck();
  await a.setInputFiles('#fileInput', file('only-ben.txt', 'private note', 'text/plain'));
  await received(b, 'only-ben.txt').waitFor();
  await c.waitForTimeout(500);
  assert.strictEqual(await c.locator('#incomingList .transfer-row').count(), 0);

  await a.setInputFiles('#fileInput', file('copy.txt', 'private note', 'text/plain'));
  await received(b, 'copy.txt').locator('text=duplicate of only-ben.txt').waitFor();

  await received(b, 'copy.txt').locator('.preview-btn').click();
  await b.locator('#previewBody pre', { hasText: 'private note' }).waitFor();
  await b.click('#previewClose');

  const dir = path.join(tmp, 'pick');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'k');
  fs.writeFileSync(path.join(dir, 'skip.txt'), 's');
  await a.setInputFiles('#folderInput', dir);
  const folder = b.locator('.received-item--folder', { hasText: 'pick' });
  await folder.locator('.folder-count', { hasText: '2 files' }).waitFor();
  await folder.locator('input[aria-label="Include skip.txt"]').uncheck();
  const zip = (await download(b, folder.locator('.zip-btn'))).buf.toString('latin1');
  assert.ok(zip.includes('pick/keep.txt') && !zip.includes('pick/skip.txt'));

  // Shorten the shortest option so the test does not wait five minutes.
  await b.evaluate(() => (document.querySelector('#keepSelect option[value="300"]').value = '1'));
  await b.selectOption('#keepSelect', '1');
  await b.waitForFunction(() => !document.querySelector('#receivedList .received-item'), null, { timeout: 10000 });
  await closeAll([a, b, c]);
});

// ---- Room controls ------------------------------------------------------------
test('permissions, chat switch, route label, kick and block', async () => {
  const { url, people: [a, b] } = await room(['Ann', 'Ben']);
  await a.locator('.badge', { hasText: 'direct' }).waitFor({ timeout: 15000 });

  await a.click('.manage-btn');
  await a.uncheck('[data-perm="send"]');
  await b.waitForFunction(() => document.getElementById('pickFilesBtn').disabled);
  await a.uncheck('[data-perm="chat"]');
  await b.waitForFunction(() => document.getElementById('chatInput').disabled);
  await a.check('[data-perm="chat"]');
  await a.check('[data-perm="invite"]');
  await b.locator('#invitePanel').waitFor({ state: 'visible' });
  assert.strictEqual(await b.locator('#ownerPanel').isVisible(), false);

  await a.uncheck('#chatToggle');
  for (const page of [a, b]) await page.waitForFunction(() => document.getElementById('chatInput').disabled);
  await a.check('#chatToggle');

  await a.click('.block-btn');
  await b.waitForURL(/index\.html/, { timeout: 15000 });
  await count(a, 1);
  await b.goto(url);
  await b.locator('#statusText', { hasText: /invalid|blocked/ }).waitFor();
  await closeAll([a, b]);
});

test('guest links, participant limit, room lifetime and a second room', async () => {
  const a = await newPage('Ann');
  const first = await createRoom(a);
  await a.check('#inviteGuest');
  const guestLink = await invitation(a, first);
  const g = await newPage('Gus');
  await g.goto(guestLink);
  await connectedPeers(g, 2);
  await a.locator('.badge', { hasText: 'guest' }).waitFor();
  assert.strictEqual(await g.evaluate(() => sessionStorage.getItem('droplink:session')), null);

  await a.selectOption('#maxSelect', '2');
  const late = await newPage('Lou');
  await late.goto(guestLink);
  await late.locator('#statusText', { hasText: 'full' }).waitFor();

  await a.selectOption('#lifetimeSelect', '1800');
  await g.locator('#roomExpiry', { hasText: 'Room closes at' }).waitFor();

  const [second] = await Promise.all([a.context().waitForEvent('page'), a.click('text=Open another room')]);
  await second.click('#createRoomBtn');
  await second.waitForFunction(() => document.getElementById('qrCode')?.dataset.invite);
  assert.notStrictEqual(await second.textContent('#roomCodeValue'), await a.textContent('#roomCodeValue'));
  assert.strictEqual(await a.textContent('#userCount'), '2');
  await closeAll([a, g, late]);
});

test('no page errors or CSP violations anywhere', () => {
  assert.deepStrictEqual(pages.flatMap((p) => p.errors), []);
});
