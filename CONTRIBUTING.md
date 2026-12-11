# Contributing to DropLink

Thanks for helping. Bug fixes, features, translations and documentation improvements are all welcome.

## Getting set up

```bash
git clone https://github.com/<you>/DropLink.git
cd DropLink
npm install
npm run dev      # http://localhost:3000, restarts on changes
```

The browser tests need Chrome or Edge installed. If yours is somewhere unusual, set `CHROME_PATH`.

## Before opening a pull request

Run all three suites. CI runs them too.

```bash
npm test
npm run test:e2e
npm run audit:security
```

## Ground rules

These keep DropLink private and safe:

- **The server must never see content.** Files, chat, names and call setup go only over the encrypted data channel. Do not add server endpoints that receive them.
- **No third-party requests.** No CDN scripts, web fonts, analytics or remote images. Bundle what you need under `client/`.
- **No HTML from other people.** Build the DOM with `textContent` and `createElement`. Never use `innerHTML` with data from other people. The audit checks for this.
- **Treat every peer message as hostile.** Check types, lengths and ids, and cap sizes before buffering anything.
- **Security headers live in one place.** Change [server/headers.js](server/headers.js), then run `npm run sync:vercel` to update `vercel.json`.
- **No build step.** The client is plain JavaScript, HTML and CSS served as-is.

## Style

- Small, focused commits, with messages that describe what changed and why.
- Match the surrounding code: 2-space indentation, `const` by default, no external frameworks.
- Put user-facing text in English, and add it to the dictionaries in [client/js/i18n.js](client/js/i18n.js) when practical.

## Reporting bugs

Open an issue with steps to reproduce, the browser and version, and what you expected. For security problems, follow [SECURITY.md](SECURITY.md) instead.
