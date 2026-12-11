#!/usr/bin/env node
/**
 * Security audit mode.
 *   npm run audit:security                       audit a local server
 *   npm run audit:security -- https://host.tld   audit a deployment
 * Exits non-zero if any check fails.
 */
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const root = path.join(__dirname, '..');
const results = [];

async function check(area, name, fn) {
  try {
    await fn();
    results.push({ ok: true });
    console.log(`PASS  [${area}] ${name}`);
  } catch (err) {
    results.push({ ok: false });
    console.log(`FAIL  [${area}] ${name}: ${err.message}`);
  }
}

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

module.exports = { check, expect, results, root, fs, path, WebSocket };

if (require.main === module) {
  require('./audit-checks')
    .run(process.argv[2])
    .then(() => {
      const failed = results.filter((r) => !r.ok).length;
      console.log(`\n${results.length - failed}/${results.length} checks passed`);
      process.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
