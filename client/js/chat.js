/**
 * chat.js
 * -------
 * Pure UI layer for the room's text chat. All messages are already
 * plaintext by the time they reach this file — encryption/decryption
 * happens in webrtc.js via crypto.js. This module just renders bubbles,
 * timestamps. Links are clickable but never fetched: a preview service
 * would learn every URL shared in the room.
 */

const URL_PATTERN = /(https?:\/\/[^\s<]+[^\s<.,:;"')\]!?])/gi;

function formatTimestamp(ms) {
  const date = new Date(ms);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

/** Turn plain text into HTML with bare URLs converted to clickable links. */
function linkifyText(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(URL_PATTERN, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
}

/**
 * Appends a message bubble to the chat container.
 * @param {HTMLElement} container
 * @param {{username: string, text: string, timestamp: number, isLocal: boolean}} msg
 */
function renderMessage(container, msg) {
  const bubble = document.createElement('div');
  bubble.className = `chat-bubble ${msg.isLocal ? 'chat-bubble--local' : 'chat-bubble--remote'}`;

  const meta = document.createElement('div');
  meta.className = 'chat-bubble__meta';
  meta.innerHTML = `<span class="chat-bubble__author">${escapeHtml(msg.username)}</span>
    <span class="chat-bubble__time">${formatTimestamp(msg.timestamp)}</span>`;

  const body = document.createElement('div');
  body.className = 'chat-bubble__body';
  body.innerHTML = linkifyText(msg.text);

  bubble.appendChild(meta);
  bubble.appendChild(body);
  container.appendChild(bubble);
  container.scrollTop = container.scrollHeight;

  return bubble;
}

function renderSystemMessage(container, text) {
  const el = document.createElement('div');
  el.className = 'chat-system-message';
  el.textContent = text;
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
}

window.DropLinkChat = { renderMessage, renderSystemMessage, formatTimestamp };
