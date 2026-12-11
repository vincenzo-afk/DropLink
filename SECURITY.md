# Security Policy

DropLink's purpose is to keep people's files and messages private, so security reports are very welcome.

## Supported versions

Only the latest commit on `main` and the public deployment at https://droplink-black.vercel.app receive fixes.

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Instead, use GitHub's private reporting:

1. Go to the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the issue, how to reproduce it, and what an attacker could gain.

You should receive a reply within 7 days. Once a fix is released, you are welcome to publish your findings, and you will be credited unless you prefer not to be.

## What counts

In scope:

- Anything that lets the signaling server, a network observer or a non-member read or change files, messages, calls or keys.
- Bypassing invitations, room passwords, device approval, the room lock, blocking or per-person permissions.
- Cross-site scripting or HTML injection through names, chat messages, Markdown, link details, file names or attachments.
- A malicious peer crashing other browsers, exhausting their memory or storage, or making them save files somewhere unexpected.
- Weaknesses in the Content Security Policy or the other security headers.

Out of scope, as described in the README's known limits:

- A compromised host serving altered JavaScript.
- Peers and STUN servers seeing your IP address.
- Modified clients that ignore requests to delete or expire messages.
- Denial of service against the public Vercel deployment by volume alone.

## Checking a deployment yourself

```bash
npm run audit:security -- https://your-site.example
```

This checks the security headers, the Content Security Policy, the endpoints and the client code for known risky patterns.
