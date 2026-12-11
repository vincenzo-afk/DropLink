/**
 * files-ui.js
 * -----------
 * Everything on the room page to do with files: recipients, the incoming and
 * outgoing queues, received files and folders, previews and expiry.
 */
(function () {
  const MEMORY_LIMIT = 32 * 1024 * 1024; // larger files are streamed to disk
  const AUTO_ACCEPT_KEY = 'droplink:autoAccept';
  const PREVIEW = {
    image: /^image\/(png|jpeg|gif|webp|avif|bmp)$/,
    video: /^video\/(mp4|webm|ogg)$/,
    audio: /^audio\/(mpeg|ogg|wav|x-wav|mp4|webm|flac|aac)$/,
    pdf: /^application\/pdf$/,
    text: /^(text\/(plain|csv|markdown)|application\/json)$/,
  };
  const LABELS = {
    preparing: 'Preparing…', offered: 'Waiting for approval', paused: 'Paused', waiting: 'Waiting for connection',
    verifying: 'Verifying…', done: 'Done · verified', rejected: 'Rejected', cancelled: 'Cancelled', failed: 'Failed',
  };

  const $ = (id) => document.getElementById(id);
  const kindOf = (mime) => Object.keys(PREVIEW).find((key) => PREVIEW[key].test(mime.toLowerCase()));

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function button(label, onClick, className = 'link-btn') {
    const element = node('button', className, label);
    element.type = 'button';
    element.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick(e);
    });
    return element;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = node('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // ---- Where incoming bytes go -------------------------------------------------
  let tempDirectory = null;
  const diskFiles = new Set(); // removal functions for files streamed to disk

  async function getTempDirectory() {
    if (!tempDirectory) {
      const root = await navigator.storage.getDirectory();
      tempDirectory = await root.getDirectoryHandle('droplink-tmp', { create: true });
      // Remove leftovers from tabs that closed without cleaning up.
      for await (const name of tempDirectory.keys()) {
        if (Date.now() - Number(name.split('-')[0]) > 24 * 60 * 60 * 1000) {
          tempDirectory.removeEntry(name).catch(() => {});
        }
      }
    }
    return tempDirectory;
  }

  async function createSink(record) {
    const canStream = navigator.storage?.getDirectory && window.FileSystemFileHandle?.prototype.createWritable;
    if (record.size > MEMORY_LIMIT && canStream) {
      const directory = await getTempDirectory();
      const name = `${Date.now()}-${window.DropLinkSecure.createSecret()}`;
      const handle = await directory.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      const remove = async () => {
        diskFiles.delete(remove);
        await directory.removeEntry(name).catch(() => {});
      };
      diskFiles.add(remove);
      return {
        write: (bytes) => writable.write(bytes),
        close: async () => {
          await writable.close();
          return { blob: await handle.getFile(), dispose: remove };
        },
        abort: async () => {
          await writable.abort().catch(() => {});
          await remove();
        },
      };
    }
    let chunks = [];
    return {
      write: async (bytes) => chunks.push(bytes.slice()),
      close: async () => {
        const blob = new Blob(chunks);
        chunks = [];
        return { blob, dispose: () => {} };
      },
      abort: async () => (chunks = []),
    };
  }

  function create({ link, toast, getPeers, nameOf, maySend, canSend, roomCode }) {
    const received = new Set(); // { name, path, mime, hash, blob, element, dispose, urls, timer, bucket }
    const folders = new Map(); // `${peerId}::${top}` -> bucket
    const rows = new Map(); // record.key -> element
    const unchecked = new Set(); // recipients the user has deselected
    let incomingPaused = false;

    const autoAccept = $('autoAccept');
    autoAccept.checked = localStorage.getItem(AUTO_ACCEPT_KEY) === '1';

    const manager = new window.DropLinkTransfer.TransferManager({
      link,
      createSink,
      maySend,
      shouldAccept: () => autoAccept.checked && !incomingPaused,
      onChange: renderRow,
      onFile: addReceived,
    });
    const FINISHED = window.DropLinkTransfer.FINISHED;

    autoAccept.addEventListener('change', () => {
      localStorage.setItem(AUTO_ACCEPT_KEY, autoAccept.checked ? '1' : '0');
      if (autoAccept.checked) acceptAll();
    });

    // ---- recipients ----------------------------------------------------------
    function renderRecipients() {
      const host = $('recipients');
      const peers = getPeers();
      host.replaceChildren();
      host.hidden = peers.length < 2;
      if (host.hidden) return;
      host.append(node('span', '', 'Send to:'));
      peers.forEach(({ id, name }) => {
        const label = node('label', 'check');
        const box = node('input');
        box.type = 'checkbox';
        box.checked = !unchecked.has(id);
        box.addEventListener('change', () => (box.checked ? unchecked.delete(id) : unchecked.add(id)));
        label.append(box, document.createTextNode(name));
        host.append(label);
      });
    }

    // ---- sending ---------------------------------------------------------------
    async function send(items) {
      if (!canSend()) return toast('The owner has turned off file sending for you.', 'error');
      const peers = getPeers();
      if (!peers.length) return toast('No one is connected yet. Share an invitation first.', 'error');
      const targets = peers.map((p) => p.id).filter((id) => peers.length < 2 || !unchecked.has(id));
      if (!targets.length) return toast('Choose at least one recipient.', 'error');

      for (let { file, path } of items) {
        if ($('scrubToggle').checked) {
          try {
            ({ file, path } = await window.DropLinkPrivacy.scrub(file, path));
          } catch (err) {
            toast(`${err.message}. It was not sent.`, 'error');
            continue;
          }
        }
        manager.queue(file, path, targets).catch(() => toast(`Could not read ${file.name}`, 'error'));
      }
    }

    const sendFiles = (list) => send(Array.from(list, (file) => ({ file, path: file.webkitRelativePath || null })));

    /** Recursively gather { file, path } from a FileSystemEntry. */
    async function collectEntry(entry, prefix, out) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        out.push({ file, path: prefix ? path : null });
        return;
      }
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await collectEntry(child, path, out);
      }
    }

    // ---- queues ------------------------------------------------------------------
    function actions(r) {
      if (r.direction === 'in' && r.state === 'offered') {
        return [button('Accept', () => manager.accept(r.key)), button('Reject', () => manager.reject(r.key))];
      }
      const out = [];
      if (r.state === 'active') out.push(button('Pause', () => manager.setPaused(r.key, true)));
      if (r.state === 'paused' && r.pausedByMe) out.push(button('Resume', () => manager.setPaused(r.key, false)));
      if (r.direction === 'out' && ['offered', 'active', 'paused'].includes(r.state)) {
        out.push(button('Prioritize', () => manager.prioritize(r.key)));
      }
      if (!FINISHED.includes(r.state)) out.push(button('Cancel', () => manager.cancel(r.key)));
      return out;
    }

    function renderRow(r) {
      let row = rows.get(r.key);
      if (!row) {
        row = node('div', 'transfer-row');
        row.innerHTML = `
          <div class="transfer-row__info">
            <span class="transfer-row__name"></span><span class="transfer-row__stats"></span>
          </div>
          <div class="transfer-row__bar"><div class="transfer-row__fill"></div></div>
          <div class="transfer-row__meta"><span class="transfer-row__percent"></span><span class="transfer-row__actions"></span></div>`;
        rows.set(r.key, row);
        $(r.direction === 'in' ? 'incomingList' : 'outgoingList').prepend(row);
      }
      const label = r.path || r.name;
      const peer = `${r.direction === 'in' ? 'from' : 'to'} ${nameOf(r.peerId)}`;
      const name = row.querySelector('.transfer-row__name');
      name.textContent = label;
      name.title = `${label} (${peer})`;
      let percent = r.size ? Math.min(100, Math.round(((r.done || 0) / r.size) * 100)) : 0;
      if (r.state === 'done') percent = 100;
      row.querySelector('.transfer-row__stats').textContent = `${formatBytes(r.size)} · ${peer}`;
      row.querySelector('.transfer-row__fill').style.width = `${percent}%`;
      row.classList.toggle('transfer-row--done', r.state === 'done');

      let status = LABELS[r.state] || `${percent}% · ${formatBytes(r.speed)}/s`;
      if (r.direction === 'in' && r.state === 'offered') {
        const duplicate = findByHash(r.hash);
        status = duplicate ? `You already have this file (${duplicate.name})` : 'Wants to send you this';
      }
      if (r.priority && !FINISHED.includes(r.state)) status += ' · priority';
      row.querySelector('.transfer-row__percent').textContent = status;

      // Rebuild buttons only when they change, so clicks are never swallowed.
      const signature = `${r.state}|${Boolean(r.pausedByMe)}`;
      if (row.dataset.signature !== signature) {
        row.dataset.signature = signature;
        row.querySelector('.transfer-row__actions').replaceChildren(...actions(r));
      }
    }

    const records = (direction) => Array.from(manager.records.values()).filter((r) => r.direction === direction);

    function acceptAll() {
      if (incomingPaused) return;
      records('in').filter((r) => r.state === 'offered').forEach((r) => manager.accept(r.key));
    }
    $('acceptAllBtn').addEventListener('click', acceptAll);

    function pauseDirection(direction, on) {
      records(direction).forEach((r) => {
        if (r.state === 'active' || (r.state === 'paused' && r.pausedByMe)) manager.setPaused(r.key, on);
      });
    }
    $('pauseIncoming').addEventListener('change', (e) => {
      incomingPaused = e.target.checked;
      pauseDirection('in', incomingPaused);
    });
    $('pauseOutgoingBtn').addEventListener('click', (e) => {
      const pause = e.target.textContent === 'Pause all';
      pauseDirection('out', pause);
      e.target.textContent = pause ? 'Resume all' : 'Pause all';
    });

    // ---- received ---------------------------------------------------------------
    function findByHash(hash) {
      return hash && Array.from(received).find((item) => item.hash === hash);
    }

    function objectUrl(item) {
      // Only whitelisted, non-scriptable types ever become a document URL.
      const url = URL.createObjectURL(item.blob.slice(0, item.blob.size, item.mime.toLowerCase()));
      item.urls.push(url);
      return url;
    }

    function preview(item) {
      const kind = kindOf(item.mime);
      if (kind === 'pdf') return window.open(objectUrl(item), '_blank', 'noopener');
      const element = node({ image: 'img', video: 'video', audio: 'audio', text: 'pre' }[kind]);
      if (kind === 'text') item.blob.slice(0, 200000).text().then((text) => (element.textContent = text));
      else element.src = objectUrl(item);
      if (kind === 'video' || kind === 'audio') element.controls = true;
      if (kind === 'image') element.alt = item.name;
      $('previewBody').replaceChildren(element);
      $('previewTitle').textContent = item.name;
      $('previewModal').classList.add('is-open');
    }

    function closePreview() {
      $('previewModal').classList.remove('is-open');
      $('previewBody').replaceChildren();
    }
    $('previewClose').addEventListener('click', closePreview);
    document.addEventListener('keydown', (e) => e.key === 'Escape' && closePreview());

    function fileControls(item) {
      const out = [];
      if (kindOf(item.mime)) out.push(button('Preview', () => preview(item), 'link-btn preview-btn'));
      out.push(button('Download', () => downloadBlob(item.blob, item.name), 'btn btn--ghost btn--small download-btn'));
      return out;
    }

    function addReceived(record, blob, dispose) {
      const duplicate = findByHash(record.hash);
      const item = { name: record.name, path: record.path, mime: record.mime, hash: record.hash, blob, dispose, urls: [] };
      received.add(item);
      const size = formatBytes(record.size) + (duplicate ? ` · duplicate of ${duplicate.name}` : '');

      if (item.path && item.path.includes('/')) addToFolder(record.peerId, item, size);
      else {
        item.element = node('div', 'received-item');
        if (kindOf(item.mime) === 'image') {
          const thumb = node('img', 'received-item__thumb');
          thumb.alt = '';
          thumb.src = objectUrl(item);
          item.element.append(thumb);
        }
        const name = node('span', 'received-item__name', item.name);
        name.title = `SHA-256 ${item.hash}`;
        item.element.append(name, node('span', 'received-item__size', size), ...fileControls(item));
        $('receivedList').prepend(item.element);
      }
      scheduleExpiry(item);
      $('downloadAllBtn').hidden = received.size < 2;
      if (received.size >= 2) loadJsZip().catch(() => {});
      toast(`Received "${item.name}"`, 'success');
    }

    const countLabel = (n) => `${n} file${n === 1 ? '' : 's'}`;

    function addToFolder(peerId, item, size) {
      const top = item.path.split('/')[0];
      const key = `${peerId}::${top}`;
      let bucket = folders.get(key);
      if (!bucket) {
        loadJsZip().catch(() => {}); // fetch the zip library early so the button responds at once
        const element = node('div', 'received-item received-item--folder');
        const head = node('div', 'folder-head');
        const count = node('span', 'received-item__size folder-count');
        const list = node('div', 'folder-files');
        bucket = { key, element, count, list, items: new Set() };
        head.append(
          node('span', 'received-item__name', `📁 ${top}`),
          count,
          button('Download .zip', () => downloadFolder(bucket, top), 'btn btn--ghost btn--small zip-btn')
        );
        element.append(head, list);
        folders.set(key, bucket);
        $('receivedList').prepend(element);
      }
      item.inner = item.path.split('/').slice(1).join('/');
      item.element = node('div', 'folder-file');
      item.box = node('input');
      item.box.type = 'checkbox';
      item.box.checked = true;
      item.box.setAttribute('aria-label', `Include ${item.inner}`);
      const name = node('span', 'received-item__name', item.inner);
      name.title = `SHA-256 ${item.hash}`;
      item.element.append(item.box, name, node('span', 'received-item__size', size), ...fileControls(item));
      bucket.list.append(item.element);
      item.bucket = bucket;
      bucket.items.add(item);
      bucket.count.textContent = countLabel(bucket.items.size);
    }

    let zipLoading = null;
    function loadJsZip() {
      if (!zipLoading) {
        zipLoading = new Promise((resolve, reject) => {
          const script = node('script');
          script.src = 'vendor/jszip.min.js';
          script.onload = resolve;
          script.onerror = () => {
            zipLoading = null;
            script.remove();
            reject(new Error('jszip failed to load'));
          };
          document.head.appendChild(script);
        });
      }
      return zipLoading;
    }

    async function zipAndDownload(entries, filename) {
      try {
        await loadJsZip();
      } catch (err) {
        return toast('Zip library unavailable.', 'error');
      }
      const zip = new window.JSZip();
      const taken = new Set();
      entries.forEach(([path, blob]) => {
        let unique = path;
        for (let k = 1; taken.has(unique); k++) unique = path.replace(/(\.[^./]*)?$/, `-${k}$1`);
        taken.add(unique);
        zip.file(unique, blob);
      });
      downloadBlob(await zip.generateAsync({ type: 'blob' }), filename);
    }

    function downloadFolder(bucket, top) {
      const chosen = Array.from(bucket.items).filter((item) => item.box.checked);
      if (!chosen.length) return toast('Select at least one file.', 'error');
      zipAndDownload(chosen.map((item) => [`${top}/${item.inner}`, item.blob]), `${top}.zip`);
    }

    $('downloadAllBtn').addEventListener('click', () => {
      zipAndDownload(Array.from(received, (item) => [item.path || item.name, item.blob]), `droplink-${roomCode()}.zip`);
    });

    // ---- expiry -------------------------------------------------------------------
    function discard(item) {
      clearTimeout(item.timer);
      received.delete(item);
      item.urls.forEach((url) => URL.revokeObjectURL(url));
      item.element.remove();
      if (item.bucket) {
        item.bucket.items.delete(item);
        item.bucket.count.textContent = countLabel(item.bucket.items.size);
        if (!item.bucket.items.size) {
          item.bucket.element.remove();
          folders.delete(item.bucket.key);
        }
      }
      item.dispose();
      item.blob = null;
      $('downloadAllBtn').hidden = received.size < 2;
    }

    function scheduleExpiry(item) {
      clearTimeout(item.timer);
      const seconds = Number($('keepSelect').value);
      if (!seconds) return;
      item.timer = setTimeout(() => {
        closePreview();
        discard(item);
      }, seconds * 1000);
    }
    $('keepSelect').addEventListener('change', () => received.forEach(scheduleExpiry));

    // ---- pickers, drop and paste --------------------------------------------------
    const fileInput = $('fileInput');
    const folderInput = $('folderInput');
    const dropZone = $('dropZone');
    [['pickFilesBtn', fileInput], ['pickFolderBtn', folderInput]].forEach(([id, input]) => {
      $(id).addEventListener('click', (e) => {
        e.stopPropagation();
        input.click();
      });
    });
    [fileInput, folderInput].forEach((input) => {
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('change', () => {
        const picked = Array.from(input.files);
        input.value = '';
        sendFiles(picked);
      });
    });
    dropZone.addEventListener('click', () => fileInput.click());

    ['dragenter', 'dragover'].forEach((type) =>
      document.addEventListener(type, (e) => {
        if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dropZone.classList.add('is-dragging');
      })
    );
    document.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget) dropZone.classList.remove('is-dragging');
    });
    document.addEventListener('drop', async (e) => {
      dropZone.classList.remove('is-dragging');
      const data = e.dataTransfer;
      if (!data || !data.types.includes('Files')) return;
      e.preventDefault();
      // Entries must be grabbed before the first await.
      const entries = Array.from(data.items || [])
        .map((item) => (item.kind === 'file' && item.webkitGetAsEntry ? item.webkitGetAsEntry() : null))
        .filter(Boolean);
      if (!entries.some((entry) => entry.isDirectory)) return sendFiles(data.files);
      try {
        const collected = [];
        for (const entry of entries) await collectEntry(entry, '', collected);
        send(collected);
      } catch (err) {
        toast('Could not read the dropped folder.', 'error');
      }
    });

    document.addEventListener('paste', (e) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (!files.length) return;
      e.preventDefault();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      sendFiles(files.map((file) =>
        file.name === 'image.png' ? new File([file], `pasted-${stamp}.png`, { type: file.type }) : file
      ));
    });

    /** Release every received file, including those streamed to disk. */
    async function wipe() {
      Array.from(received).forEach(discard);
      manager.records.clear();
      await Promise.all(Array.from(diskFiles, (remove) => remove()));
    }

    return { manager, renderRecipients, wipe };
  }

  window.DropLinkFiles = { create };
})();
