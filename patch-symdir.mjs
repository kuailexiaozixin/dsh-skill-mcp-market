import fs from 'node:fs';
const f = 'src/sources.js';
let s = fs.readFileSync(f, 'utf8');
// Replace `__dir: dir` with a symbol-keyed property so Object.keys still shows only get,put
s = s.replace('    __dir: dir,\n', '');
s = s.replace('export function makeCache(dir, opts = {}) {',
  'const DIR_SYMBOL = Symbol("cacheDir");\nexport function makeCache(dir, opts = {}) {');
if (!s.includes('const DIR_SYMBOL')) {
  s = s.replace('export function makeCache(dir, opts = {}) {',
    'const DIR_SYMBOL = Symbol("cacheDir");\nexport function makeCache(dir, opts = {}) {');
}
s = s.replace('  const entryLimit = Number(opts.entryBytes) > 0',
  '  const c = {\n    [DIR_SYMBOL]: dir,\n  };\n  const entryLimit = Number(opts.entryBytes) > 0');
s = s.replace('  return {\n    __dir: dir,\n    async get(key, ttlMs) {', '  return {\n    async get(key, ttlMs) {');
s = s.replace('function chunkSink(cache) {\n  const st = catalogStore(cache);',
  'function chunkSink(cache) {\n  const st = catalogStore(cache);\n  c[DIR_SYMBOL] = cache[DIR_SYMBOL];');
// Actually simpler: read DIR_SYMBOL from cache in catalogStore
s = s.replace('function catalogStore(cache) {\n  const root = cache && typeof cache.__dir === "string" ? cache.__dir : null;',
  'function catalogStore(cache) {\n  const root = cache && typeof cache[DIR_SYMBOL] === "string" ? cache[DIR_SYMBOL] : null;');
// re-insert DIR_SYMBOL into returned object at the right spot (before async get)
s = s.replace('  return {\n    async get(key, ttlMs) {',
  '  const c2 = {\n    [DIR_SYMBOL]: dir,\n  };\n  return {\n    ...c2,\n    async get(key, ttlMs) {');
fs.writeFileSync(f, s);
console.log('dir via symbol');