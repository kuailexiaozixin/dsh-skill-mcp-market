import fs from 'node:fs';
const f = 'src/extra-sources.js';
let s = fs.readFileSync(f, 'utf8');
const start = s.indexOf('async function clawhubCatalogRows(cache) {');
if (start < 0) { console.log('not found'); } else {
  let depth = 0; let i = s.indexOf('{', start); let end = -1;
  for (let k = i; k < s.length; k += 1) {
    if (s[k] === '{') depth += 1;
    else if (s[k] === '}') { depth -= 1; if (depth === 0) { end = k + 1; break; } }
  }
  const fn = [
    'async function clawhubCatalogRows(cache) {',
    '  if (!cache) return [];',
    '  // 两种历史形态都要认：整表对象 {rows,cursor,done}（旧写者/测试预置）与分片数组（0.5.307）。',
    '  const raw = await cache.get(CLAWHUB_CATALOG_KEY, 7 * 24 * 3600 * 1000).catch(() => undefined);',
    '  if (raw && Array.isArray(raw.rows)) return raw.rows;',
    '  const chunked = await getChunked(cache, CLAWHUB_CATALOG_KEY, 7 * 24 * 3600 * 1000).catch(() => undefined);',
    '  return Array.isArray(chunked) ? chunked : [];',
    '}',
  ].join('\n');
  s = s.slice(0, start) + fn + s.slice(end);
  fs.writeFileSync(f, s);
  console.log('clawhubCatalogRows dual-shape');
}