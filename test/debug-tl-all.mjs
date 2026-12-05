import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeCache, skillsShCatalog, skillsShFullCatalogLocal, searchSkills } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log('OK   ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (detail ? ' [' + String(detail).slice(0, 300) + ']' : '')); }
}
const t0 = Date.now();

// S1 (hot: highlights seed)
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s1-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 48 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_home', seed);
  const r = await searchSkills({ query: '', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000 });
  const hint = String(r.hint || '');
  check('S1 browse hint 说清口径', /首页|目录清单|全库|逐仓库|站点目录/.test(hint) || hint === '', hint.slice(0, 260));
  console.log('  S1 done at', Date.now() - t0, 'ms');
}

// S1b (hot: full catalog seed)
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s1b-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 12000 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_full', seed);
  const r = await searchSkills({ query: '', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000 });
  const hints = Array.isArray(r.hints) ? r.hints.join(' | ') : String(r.hint || '');
  const total = r.total;
  check('S1b total > 10000', typeof total === 'number' && total > 10000, String(total));
  check('S1b hints 口径', /本机已取回|目录清单|全库|逐仓库|站点目录/.test(hints), hints.slice(0, 260));
  console.log('  S1b done at', Date.now() - t0, 'ms');
}

// S2 (hot: full catalog seed, query=test)
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s2-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 12000 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_full', seed);
  const r = await searchSkills({ query: 'test', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000 });
  const hint = String(r.hint || '');
  const total = r.total;
  check('S2 total !== 20000', total !== 20000, String(total));
  check('S2 窗口 hint', /200 ?条|逐仓库|补取|本机目录/.test(hint) || hint === '', hint.slice(0, 200));
  console.log('  S2 done at', Date.now() - t0, 'ms');
}

// S3 (static)
{
  const src = fs.readFileSync(path.join(HERE, '..', 'src', 'sources.js'), 'utf8').replace(/\r\n/g, '\n');
  check('S3 无冒充全库', !/全量目录（约 2 万条）/.test(src), '');
  let ok = true, offender = '';
  src.split('\n').forEach((line, i) => {
    if (!/约 2 万条/.test(line)) return;
    const ctx = src.split('\n').slice(Math.max(0, i - 2), Math.min(src.split('\n').length, i + 3)).join('\n');
    if (!/全库|目录清单|站点目录|上游自报/.test(ctx)) { ok = false; offender = line.slice(0, 120); }
  });
  check('S3 每处口径说明', ok, offender);
  check('S3 取全机制在场', /目录清单|逐仓库/.test(src), '');
  console.log('  S3 done at', Date.now() - t0, 'ms');
}

// S4 (hot: full catalog seed)
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s4-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 12000 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_full', seed);
  const local = await skillsShFullCatalogLocal(cache);
  check('S4 热路径 > 10000', Array.isArray(local) && local.length > 10000, String(local && local.length));
  console.log('  S4 done at', Date.now() - t0, 'ms');
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
console.log('TOTAL ' + (Date.now() - t0) + 'ms');
process.exitCode = failed ? 1 : 0;
