import fs from 'node:fs';
const f = 'src/lobehub-market.js';
const L = fs.readFileSync(f, 'utf8').split('\n');
const i = L.findIndex((l) => l.includes('await putChunked(cache, LOBEHUB_MCP_CATALOG_KEY, [...byId.values()]'));
if (i < 0) { console.log('anchor missing'); process.exit(1); }
const j = i + 1;
console.log('rewriting lines', i + 1, 'to', j + 1);
const EOL = L[i].endsWith('\r') ? '\r' : '';
// print context first
for (let k = Math.max(0, i - 4); k <= j + 3; k += 1) console.log((k + 1) + ': ' + L[k]);
