// Copies the security headers from server/headers.js into vercel.json so
// both deployment targets send the same policy. Run: npm run sync:vercel
const fs = require('fs');
const path = require('path');
const { SECURITY_HEADERS } = require('../server/headers');

const file = path.join(__dirname, '..', 'vercel.json');
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
config.headers = [
  { source: '/(.*)', headers: Object.entries(SECURITY_HEADERS).map(([key, value]) => ({ key, value })) },
  { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
];
for (const route of ['/ws', '/health', '/config']) {
  if (!config.rewrites.some((r) => r.source === route)) config.rewrites.unshift({ source: route, destination: '/api/server' });
}
fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
console.log('vercel.json updated');
