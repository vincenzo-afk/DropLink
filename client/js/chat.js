/**
 * chat.js
 * -------
 * The room's chat. Every message, edit, reaction and attachment travels over
 * the per-pair encrypted data channels (webrtc.js); the server never sees any
 * of it. Text is rendered with a small Markdown subset built from DOM nodes
 * and is never parsed as HTML, so nothing a peer sends can run as code.
 *
 * Wire messages (all inside the encrypted channel):
 *   chat-msg   {id, text, ts, replyTo?, ttl?, att?: {aid, name, mime, size, kind, parts}}
 *   chat-part  {aid, seq, data}        attachment bytes, base64, in order
 *   chat-edit  {id, text}              author only
 *   chat-del   {id}                    author only
 *   chat-react {id, emoji, on}
 */
(function (root) {
  const URL_PATTERN = /(https?:\/\/[^\s<]+[^\s<.,:;"')\]!?])/gi;
  const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🎉'];
  const MAX_TEXT = 4000;
  const MAX_ATTACHMENT = 16 * 1024 * 1024;
  const PART = 45000; // bytes per chat-part, ~60 KB as base64
  const INLINE_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const VOICE_TYPES = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'];
  // Limits on what another browser can make us hold, so a modified client cannot exhaust memory.
  const MAX_MESSAGES = 500; // oldest messages are dropped beyond this
  const MAX_PENDING_PER_PEER = 3; // attachments being received from one person at once
  const MAX_PENDING_BYTES = 64 * 1024 * 1024; // attachment bytes being received from everyone at once
  const RATE = { messages: 60, perMs: 10000 }; // messages, edits, reactions and deletions per person
  // Our own messages and reactions. A Symbol cannot collide with any peer id the server assigns.
  const SELF = Symbol('self');

  function formatTimestamp(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  const randomId = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function safeHref(url) {
    try {
      const parsed = new URL(url);
      return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href.replace(/\/$/, url.endsWith('/') ? '/' : '') : null;
    } catch {
      return null;
    }
  }

  function link(url, text) {
    const href = safeHref(url);
    if (!href) return document.createTextNode(text || url);
    const a = el('a', null, text || url);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  // ---- Markdown (subset) ---------------------------------------------------------
  const INLINE = new RegExp(
    [
      '(`[^`\\n]+`)', // code
      '(\\*\\*[^*\\n]+\\*\\*)', // bold
      '(~~[^~\\n]+~~)', // strike
      '((?<![\\w*])\\*[^*\\s][^*\\n]*\\*(?![\\w*])|(?<![\\w])_[^_\\s][^_\\n]*_(?![\\w]))', // italic
      '(\\[[^\\]\\n]+\\]\\(https?:\\/\\/[^\\s)]+\\))', // [text](url)
      URL_PATTERN.source, // bare url
    ].join('|'),
    'gi'
  );

  function inline(text) {
    const out = [];
    let last = 0;
    text.replace(INLINE, (match, code, bold, strike, italic, named, url, index) => {
      if (index > last) out.push(document.createTextNode(text.slice(last, index)));
      last = index + match.length;
      if (code) out.push(el('code', null, code.slice(1, -1)));
      else if (bold) out.push(wrap('strong', bold.slice(2, -2)));
      else if (strike) out.push(wrap('del', strike.slice(2, -2)));
      else if (italic) out.push(wrap('em', italic.slice(1, -1)));
      else if (named) {
        const [, label, href] = /^\[([^\]]+)\]\((.+)\)$/.exec(named);
        out.push(link(href, label));
      } else out.push(link(url));
      return match;
    });
    if (last < text.length) out.push(document.createTextNode(text.slice(last)));
    return out;
  }

  function wrap(tag, text) {
    const node = el(tag);
    node.append(...inline(text));
    return node;
  }

  /** Markdown subset to a DocumentFragment: fences, quotes, lists, inline marks. */
  function renderMarkdown(text) {
    const fragment = document.createDocumentFragment();
    const lines = text.split('\n');
    let i = 0;
    let paragraph = [];
    const flush = () => {
      if (!paragraph.length) return;
      fragment.append(...inline(paragraph.join('\n')));
      paragraph = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line)) {
        const end = lines.indexOf('```', i + 1);
        if (end > i) {
          flush();
          const pre = el('pre');
          pre.append(el('code', null, lines.slice(i + 1, end).join('\n')));
          fragment.append(pre);
          i = end + 1;
          continue;
        }
      }
      if (/^> /.test(line)) {
        flush();
        const quote = el('blockquote');
        const body = [];
        while (i < lines.length && /^> /.test(lines[i])) body.push(lines[i++].slice(2));
        quote.append(...inline(body.join('\n')));
        fragment.append(quote);
        continue;
      }
      if (/^[-*] \S/.test(line)) {
        flush();
        const list = el('ul');
        while (i < lines.length && /^[-*] \S/.test(lines[i])) {
          const item = el('li');
          item.append(...inline(lines[i++].slice(2)));
          list.append(item);
        }
        fragment.append(list);
        continue;
      }
      paragraph.push(line);
      i++;
    }
    flush();
    return fragment;
  }

  /** Local-only link details: computed from the URL itself, nothing is fetched. */
  function linkCard(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const card = el('div', 'chat-link-card');
    card.append(el('strong', null, parsed.hostname), el('span', null, `${parsed.pathname}${parsed.search}`.slice(0, 80)));
    const warnings = [];
    if (parsed.protocol === 'http:') warnings.push('not encrypted (http)');
    if (parsed.hostname.split('.').some((p) => p.startsWith('xn--'))) warnings.push('international characters in the address, check for look-alikes');
    if (/^\d+\.\d+\.\d+\.\d+$|^\[/.test(parsed.hostname)) warnings.push('raw IP address');
    if (parsed.username) warnings.push('contains a user name, a common phishing trick');
    if (warnings.length) card.append(el('span', 'chat-link-card__warn', `Caution: ${warnings.join('; ')}`));
    return card;
  }

  const toBase64 = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

  const kindOf = (mime) => (INLINE_IMAGES.includes(mime) ? 'image' : VOICE_TYPES.includes(mime) ? 'voice' : 'file');

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  // ---- Engine ------------------------------------------------------------------
  function create({ link: channel, selfName, nameOf, mayHear, canChat, toast, notify = () => {}, onRemote = () => {} }) {
    const $ = (id) => document.getElementById(id);
    const container = $('chatMessages');
    const input = $('chatInput');
    const settings = root.DropLinkSettings;
    const messages = new Map(); // id -> message
    const incoming = new Map(); // `${peerId}:${aid}` -> { parts, received, message }
    const recent = new Map(); // peerId -> timestamps of recent chat-msg
    let replyTo = null;
    let editing = null;

    function pendingBytes() {
      let total = 0;
      incoming.forEach((p) => (total += p.message.att.size));
      return total;
    }

    function dropIncoming(message) {
      if (message.att?.aid) incoming.delete(`${message.from}:${message.att.aid}`);
    }

    function rateLimited(peerId) {
      const now = Date.now();
      const times = (recent.get(peerId) || []).filter((t) => now - t < RATE.perMs);
      times.push(now);
      recent.set(peerId, times);
      return times.length > RATE.messages;
    }

    /** A one-line, plain-text excerpt for reply quotes. */
    const excerpt = (message, length) =>
      (message.deleted ? 'Message deleted' : message.text || message.att?.name || '').replace(/[*_`~>]/g, '').replace(/\s+/g, ' ').trim().slice(0, length);

    function authorName(message) {
      return message.from === SELF ? `${selfName} (you)` : message.name;
    }

    function scrollToEnd() {
      container.scrollTop = container.scrollHeight;
    }

    // ---- rendering ---------------------------------------------------------------
    function render(message) {
      const bubble = message.el || el('div');
      message.el = bubble;
      bubble.className = `chat-bubble ${message.from === SELF ? 'chat-bubble--local' : 'chat-bubble--remote'}${message.deleted ? ' is-deleted' : ''}`;
      bubble.dataset.id = message.id;
      bubble.tabIndex = 0;
      bubble.replaceChildren();

      const meta = el('div', 'chat-bubble__meta');
      meta.append(el('span', 'chat-bubble__author', authorName(message)), el('span', 'chat-bubble__time', formatTimestamp(message.ts)));
      if (message.edited && !message.deleted) meta.append(el('span', 'chat-bubble__edited', 'edited'));
      if (message.ttl && !message.deleted) meta.append(el('span', 'chat-bubble__ttl', `disappears after ${ttlLabel(message.ttl)}`));
      bubble.append(meta);

      if (message.deleted) {
        bubble.append(el('div', 'chat-bubble__body', 'Message deleted'));
        return bubble;
      }

      if (message.replyTo) {
        const original = messages.get(message.replyTo);
        const quote = el('button', 'chat-bubble__reply');
        quote.type = 'button';
        quote.textContent = original
          ? `↩ ${authorName(original)}: ${excerpt(original, 80)}`
          : '↩ an earlier message';
        if (original?.el) quote.addEventListener('click', () => original.el.focus());
        bubble.append(quote);
      }

      if (message.text) {
        const body = el('div', 'chat-bubble__body');
        body.setAttribute('translate', 'no');
        body.append(renderMarkdown(message.text));
        bubble.append(body);
        if (settings.get('linkDetails') && !settings.get('strict')) {
          const urls = message.text.match(URL_PATTERN) || [];
          urls.slice(0, 3).forEach((url) => {
            const card = linkCard(url);
            if (card) bubble.append(card);
          });
        }
      }

      if (message.att) bubble.append(renderAttachment(message));

      const counts = el('div', 'chat-reactions');
      message.reactions.forEach((who, emoji) => {
        if (!who.size) return;
        const chip = el('button', `chat-reaction${who.has(SELF) ? ' is-mine' : ''}`, `${emoji} ${who.size}`);
        chip.type = 'button';
        chip.setAttribute('aria-pressed', String(who.has(SELF)));
        chip.setAttribute('aria-label', `${emoji} reaction, ${who.size}`);
        chip.addEventListener('click', () => react(message, emoji));
        counts.append(chip);
      });
      if (counts.childElementCount) bubble.append(counts);

      bubble.append(actionsFor(message));
      return bubble;
    }

    function renderAttachment(message) {
      const { att } = message;
      const box = el('div', `chat-attachment chat-attachment--${att.kind}`);
      if (att.refused) {
        box.append(el('span', 'chat-attachment__pending', `${att.name} was not received: too many attachments at once.`));
        return box;
      }
      if (!att.blob) {
        const pct = att.parts ? Math.floor((100 * (att.received || 0)) / att.parts) : 0;
        box.append(el('span', 'chat-attachment__pending', `Receiving ${att.name} · ${pct}%`));
        return box;
      }
      att.url = att.url || URL.createObjectURL(att.blob);
      if (att.kind === 'image') {
        const img = el('img', 'chat-attachment__image');
        img.src = att.url;
        img.alt = att.name;
        img.loading = 'lazy';
        box.append(img);
      } else if (att.kind === 'voice') {
        const audio = el('audio');
        audio.controls = true;
        audio.src = att.url;
        audio.setAttribute('aria-label', `Voice message from ${authorName(message)}`);
        box.append(audio);
      } else {
        box.append(el('span', 'chat-attachment__name', `${att.name} · ${formatBytes(att.size)}`));
      }
      const save = el('a', 'link-btn chat-attachment__save', att.kind === 'voice' ? 'Save' : 'Download');
      save.href = att.url;
      save.download = att.name;
      box.append(save);
      return box;
    }

    function actionsFor(message) {
      const bar = el('div', 'chat-actions');
      const action = (label, fn, name) => {
        const b = el('button', `chat-action${name ? ` chat-action--${name}` : ''}`, label);
        b.type = 'button';
        b.addEventListener('click', fn);
        bar.append(b);
        return b;
      };
      const picker = el('div', 'chat-react-picker');
      picker.hidden = true;
      REACTIONS.forEach((emoji) => {
        const b = el('button', 'chat-react-option', emoji);
        b.type = 'button';
        b.setAttribute('aria-label', `React with ${emoji}`);
        b.addEventListener('click', () => {
          picker.hidden = true;
          react(message, emoji);
        });
        picker.append(b);
      });
      action('React', () => (picker.hidden = !picker.hidden), 'react').setAttribute('aria-haspopup', 'true');
      action('Reply', () => startReply(message), 'reply');
      if (message.from === SELF) {
        if (message.text && !message.att) action('Edit', () => startEdit(message), 'edit');
        action('Delete', () => remove(message), 'delete');
      }
      bar.append(picker);
      return bar;
    }

    function ttlLabel(seconds) {
      return seconds >= 3600 ? `${seconds / 3600} h` : seconds >= 60 ? `${seconds / 60} min` : `${seconds} s`;
    }

    function add(message) {
      message.reactions = message.reactions || new Map();
      messages.set(message.id, message);
      container.append(render(message));
      if (message.ttl) message.timer = setTimeout(() => expire(message), message.ttl * 1000);
      while (messages.size > MAX_MESSAGES) expire(messages.values().next().value);
      if ($('chatSearch')?.value.trim()) applySearch();
      scrollToEnd();
    }

    function expire(message) {
      forget(message);
      dropIncoming(message);
      message.el?.remove();
      messages.delete(message.id);
    }

    function forget(message) {
      clearTimeout(message.timer);
      if (message.att?.url) URL.revokeObjectURL(message.att.url);
      if (message.att) message.att.blob = null;
    }

    // ---- sending -----------------------------------------------------------------------
    function allowed() {
      if (!canChat()) {
        toast('Chat is turned off for you in this room.', 'error');
        return false;
      }
      if (!channel().getConnectedCount()) {
        toast('No one is connected yet — your message was not sent.', 'error');
        return false;
      }
      return true;
    }

    async function sendText(text) {
      if (!allowed()) return false;
      if (editing) {
        const message = editing;
        cancelCompose();
        if (text === message.text) return true;
        message.text = text;
        message.edited = true;
        render(message);
        channel().broadcast({ type: 'chat-edit', id: message.id, text });
        return true;
      }
      const ttl = Number($('chatTtl')?.value) || 0;
      const message = { id: randomId(), from: SELF, text, ts: Date.now(), replyTo, ttl };
      cancelCompose();
      add(message);
      channel().broadcast({ type: 'chat-msg', id: message.id, text, ts: message.ts, replyTo: message.replyTo, ttl });
      return true;
    }

    /** Attach a file (image, voice note or anything else up to 16 MB) to a message. */
    async function sendAttachment(file, kind = kindOf(file.type), text = '') {
      if (!allowed()) return;
      if (file.size > MAX_ATTACHMENT) {
        toast('Chat attachments are limited to 16 MB. Use “Choose files” for bigger files.', 'error');
        return;
      }
      if (kind === 'image' && settings.get('stripExif') && root.DropLinkPrivacy) {
        file = await root.DropLinkPrivacy.stripImageMetadata(file).catch(() => file);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parts = Math.max(1, Math.ceil(bytes.length / PART));
      const att = { aid: randomId(), name: file.name, mime: file.type || 'application/octet-stream', size: bytes.length, kind, parts };
      const ttl = Number($('chatTtl')?.value) || 0;
      const message = { id: randomId(), from: SELF, text, ts: Date.now(), replyTo, ttl, att: { ...att, blob: file, received: parts } };
      cancelCompose();
      add(message);
      const link = channel();
      const peers = Array.from(link.peers.entries()).filter(([, p]) => p.connected).map(([id]) => id);
      await link.broadcast({ type: 'chat-msg', id: message.id, text, ts: message.ts, replyTo: message.replyTo, ttl, att }, peers);
      for (let seq = 0; seq < parts; seq++) {
        const data = toBase64(bytes.subarray(seq * PART, (seq + 1) * PART));
        await Promise.all(peers.map((peerId) => link.sendPaced(peerId, { type: 'chat-part', aid: att.aid, seq, data })));
      }
    }

    function react(message, emoji) {
      if (!canChat()) return toast('Chat is turned off for you in this room.', 'error');
      const who = message.reactions.get(emoji) || new Set();
      const on = !who.has(SELF);
      if (on) who.add(SELF);
      else who.delete(SELF);
      message.reactions.set(emoji, who);
      render(message);
      channel().broadcast({ type: 'chat-react', id: message.id, emoji, on });
    }

    function remove(message) {
      forget(message);
      message.deleted = true;
      message.text = '';
      message.att = null;
      render(message);
      channel().broadcast({ type: 'chat-del', id: message.id });
    }

    // ---- compose state (reply / edit) -------------------------------------------------
    function showComposeBar(text) {
      $('replyText').textContent = text;
      $('replyBar').hidden = false;
      input.focus();
    }

    function startReply(message) {
      editing = null;
      replyTo = message.id;
      showComposeBar(`Replying to ${authorName(message)}: ${excerpt(message, 60)}`);
    }

    function startEdit(message) {
      replyTo = null;
      editing = message;
      input.value = message.text;
      showComposeBar('Editing your message');
    }

    function cancelCompose() {
      if (editing) input.value = '';
      replyTo = null;
      editing = null;
      $('replyBar').hidden = true;
    }

    // ---- receiving ---------------------------------------------------------------------
    function handle(peerId, username, msg) {
      // Permissions are enforced by every receiver, not just the sender's UI.
      if (!mayHear(peerId)) return;
      if (msg.type !== 'chat-part' && rateLimited(peerId)) return;
      const message = typeof msg.id === 'string' ? messages.get(msg.id) : null;
      switch (msg.type) {
        case 'chat-msg': {
          if (message || typeof msg.id !== 'string' || msg.id.length > 32) return;
          const text = String(msg.text || '').slice(0, MAX_TEXT);
          const ttl = Math.min(Math.max(Number(msg.ttl) || 0, 0), 86400);
          const next = { id: msg.id, from: peerId, name: username, text, ts: Date.now(), ttl, replyTo: typeof msg.replyTo === 'string' ? msg.replyTo : null };
          if (msg.att && typeof msg.att.aid === 'string') {
            const size = Math.min(Number(msg.att.size) || 0, MAX_ATTACHMENT);
            const parts = Math.max(1, Math.ceil(size / PART));
            const name = window.DropLinkTransfer ? window.DropLinkTransfer.sanitizeFileName(msg.att.name) : 'attachment';
            const mime = String(msg.att.mime || '').slice(0, 100);
            next.att = { aid: msg.att.aid, name, mime, size, kind: ['image', 'voice', 'file'].includes(msg.att.kind) ? msg.att.kind : 'file', parts, received: 0 };
            if (next.att.kind === 'image' && !INLINE_IMAGES.includes(mime)) next.att.kind = 'file';
            if (next.att.kind === 'voice' && !VOICE_TYPES.includes(mime)) next.att.kind = 'file';
            const fromPeer = Array.from(incoming.keys()).filter((k) => k.startsWith(`${peerId}:`)).length;
            if (fromPeer >= MAX_PENDING_PER_PEER || pendingBytes() + size > MAX_PENDING_BYTES || incoming.has(`${peerId}:${msg.att.aid}`)) {
              next.att.refused = true; // shown as "not received", never buffered
            } else incoming.set(`${peerId}:${msg.att.aid}`, { chunks: [], message: next });
          }
          add(next);
          onRemote();
          notify('message', username, text || (next.att ? `sent ${next.att.kind === 'voice' ? 'a voice message' : next.att.name}` : ''));
          break;
        }
        case 'chat-part': {
          const key = `${peerId}:${msg.aid}`;
          const pending = incoming.get(key);
          if (!pending || msg.seq !== pending.chunks.length || typeof msg.data !== 'string' || msg.data.length > Math.ceil(PART / 3) * 4) return;
          pending.chunks.push(fromBase64(String(msg.data)));
          const att = pending.message.att;
          att.received = pending.chunks.length;
          if (att.received >= att.parts) {
            incoming.delete(key);
            const blob = new Blob(pending.chunks, { type: att.kind === 'file' ? 'application/octet-stream' : att.mime });
            if (blob.size === att.size && !pending.message.deleted) att.blob = blob;
          }
          if (messages.has(pending.message.id) && (att.blob || att.received % 8 === 0)) render(pending.message);
          break;
        }
        case 'chat-edit':
          if (!message || message.from !== peerId || message.deleted) return;
          message.text = String(msg.text || '').slice(0, MAX_TEXT);
          message.edited = true;
          render(message);
          applySearch();
          break;
        case 'chat-del':
          if (!message || message.from !== peerId) return;
          forget(message);
          dropIncoming(message);
          message.deleted = true;
          message.text = '';
          message.att = null;
          render(message);
          break;
        case 'chat-react': {
          if (!message || !REACTIONS.includes(msg.emoji)) return;
          const who = message.reactions.get(msg.emoji) || new Set();
          if (msg.on) who.add(peerId);
          else who.delete(peerId);
          message.reactions.set(msg.emoji, who);
          render(message);
          break;
        }
        default:
          break;
      }
    }

    function peerLeft(peerId) {
      recent.delete(peerId);
      for (const key of incoming.keys()) if (key.startsWith(`${peerId}:`)) incoming.delete(key);
    }

    // ---- search ----------------------------------------------------------------------------
    function applySearch() {
      const field = $('chatSearch');
      const query = (field?.value || '').trim().toLowerCase();
      let hits = 0;
      messages.forEach((message) => {
        const haystack = `${message.text} ${message.att?.name || ''} ${authorName(message)}`.toLowerCase();
        const match = !query || haystack.includes(query);
        message.el.hidden = !match;
        if (match && query) hits++;
      });
      const count = $('chatSearchCount');
      if (count) count.textContent = query ? `${hits} match${hits === 1 ? '' : 'es'}` : '';
    }

    // ---- voice notes -------------------------------------------------------------------
    let recorder = null;
    let starting = false;
    async function toggleVoice() {
      const button = $('voiceBtn');
      if (recorder) {
        recorder.stop();
        return;
      }
      if (starting) return; // a second click while the microphone prompt is open
      if (!canChat()) return toast('Chat is turned off for you in this room.', 'error');
      let stream;
      starting = true;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        return toast('Microphone access was refused.', 'error');
      } finally {
        starting = false;
      }
      const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
      const chunks = [];
      recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      const started = Date.now();
      const tick = setInterval(() => {
        const s = Math.floor((Date.now() - started) / 1000);
        button.textContent = `Stop ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        if (s >= 300) recorder.stop(); // five minutes at most
      }, 250);
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.onstop = () => {
        clearInterval(tick);
        stream.getTracks().forEach((t) => t.stop());
        const mime = (recorder.mimeType || 'audio/webm').split(';')[0];
        recorder = null;
        button.textContent = 'Voice';
        button.setAttribute('aria-pressed', 'false');
        const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm';
        const blob = new Blob(chunks, { type: mime });
        if (blob.size) sendAttachment(new File([blob], `voice-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.${ext}`, { type: mime }), 'voice');
      };
      recorder.start(250);
      button.setAttribute('aria-pressed', 'true');
    }

    // ---- wiring ----------------------------------------------------------------------------
    $('chatForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value.trim().slice(0, MAX_TEXT);
      if (!text) return;
      input.value = ''; // clear at once so typing feels instant
      if (!(await sendText(text))) input.value = text;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        $('chatForm').requestSubmit();
      } else if (e.key === 'Escape' && !$('replyBar').hidden) {
        cancelCompose();
      } else if (e.key === 'ArrowUp' && !input.value) {
        const mine = Array.from(messages.values()).reverse().find((m) => m.from === SELF && m.text && !m.att && !m.deleted);
        if (mine) {
          e.preventDefault();
          startEdit(mine);
        }
      }
    });
    input.addEventListener('paste', (e) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      files.forEach((file) => sendAttachment(file));
    });
    $('replyCancel').addEventListener('click', cancelCompose);
    $('chatAttachBtn').addEventListener('click', () => $('chatFileInput').click());
    $('chatFileInput').addEventListener('change', (e) => {
      Array.from(e.target.files).forEach((file) => sendAttachment(file));
      e.target.value = '';
    });
    $('voiceBtn').addEventListener('click', toggleVoice);
    $('chatSearch').addEventListener('input', applySearch);
    $('chatSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.target.value = '';
        applySearch();
      }
    });
    settings.on('linkDetails', () => messages.forEach(render));
    settings.on('strict', () => messages.forEach(render));

    function system(text) {
      const node = el('div', 'chat-system-message', text);
      container.append(node);
      scrollToEnd();
    }

    function wipe() {
      messages.forEach(forget);
      messages.clear();
      incoming.clear();
      recent.clear();
      container.replaceChildren();
    }

    return { handle, peerLeft, system, wipe, sendText, sendAttachment, toggleVoice, focusSearch: () => $('chatSearch').focus() };
  }

  root.DropLinkChat = { create, renderMarkdown, formatTimestamp, REACTIONS };
})(window);
