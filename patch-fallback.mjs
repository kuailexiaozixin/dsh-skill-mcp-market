import fs from 'node:fs';
const f = 'src/sources.js';
const lines = fs.readFileSync(f, 'utf8').split('\n');
const i = lines.findIndex((l) => l.includes('export async function getChunked(cache, baseKey, ttlMs) {'));
if (i < 0) { console.log('not found'); } else {
  // find the closing '}' of this function (first line that is exactly '}' after i)
  let end = -1;
  for (let k = i + 1; k < lines.length; k += 1) {
    if (lines[k].trim() === '}') { end = k; break; }
  }
  const body = [
    'export async function getChunked(cache, baseKey, ttlMs) {',
    '  if (!cache) return null;',
    '  const sink = chunkSink(cache);',
    '  const chunkKeys = await sink.get(`${baseKey}:keys`, ttlMs).catch(() => undefined);',
    '  const pick = new Map();',
    '  const rowKey = (r) => (r && typeof r === "object" ? String(r.key || r.id || r.identifier || r.slug || JSON.stringify(r)) : String(r));',
    '  // 先 raw 整表（旧写者/测试用 cache.put(baseKey) 直接写整表），后分片；分片优先不覆盖。',
    '  const raw = await cache.get(baseKey, ttlMs).catch(() => undefined);',
    '  if (Array.isArray(raw)) for (const r of raw) if (!pick.has(rowKey(r))) pick.set(rowKey(r), r);',
    '  if (Array.isArray(chunkKeys) && chunkKeys.length) {',
    '    for (const k of chunkKeys) {',
    '      const part = await sink.get(k, ttlMs).catch(() => undefined);',
    '      if (Array.isArray(part)) for (const r of part) if (!pick.has(rowKey(r))) pick.set(rowKey(r), r);',
    '    }',
    '  }',
    '  return pick.size ? [...pick.values()] : null;',
    '}',
  ];
  lines.splice(i, end - i + 1, ...body);
  fs.writeFileSync(f, lines.join('\n'));
  console.log('getChunked rewritten');
}