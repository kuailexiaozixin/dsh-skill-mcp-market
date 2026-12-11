const https = require('node:https');
const get = (u, hdrs) => new Promise((res) => {
  const r = https.request(u, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', accept: 'text/html,application/json', ...(hdrs || {}) }, timeout: 25000 }, (x) => {
    let d = '';
    x.on('data', (c) => { d += c; });
    x.on('end', () => res({ s: x.statusCode, d }));
  });
  r.on('error', (e) => res({ s: -1, d: String(e.message) }));
  r.end();
});
(async () => {
  const urls = [
    'https://lobehub.com/sitemap.xml',
    'https://lobehub.com/zh/skills',
    'https://market.lobehub.com/api/v1/skills/categories',
    'https://lobehub.com/api/skills/count',
  ];
  for (const u of urls) {
    const r = await get(u);
    const n = (r.d.match(/[0-9]{2,3},[0-9]{3}/) || [])[0];
    console.log(u.padEnd(46), 'status=' + r.s, 'len=' + r.d.length, n ? 'num=' + n : '');
    if (r.s === 200 && r.d.length < 20000) console.log('  body:', r.d.slice(0, 300).replace(/\s+/g, ' '));
  }
})();