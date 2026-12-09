// 0.5.210 RED：makeCache 的 memory Map 是全仓唯一无界常驻容器（OOM 归因 b19/b21/b22 坐实）。
// 崩溃取证：两份 host crash（crash-2026-11-30T07-05 / T08-45）同为 JS 堆 OOM（GC 段逐字
// 3982.3 (4006.8) -> 3977.7 (4005.9) MB … allocation failure → FATAL: JavaScript heap out
// of memory），宿主顶 ~4GB。本插件实测驻留（probe.mjs，--expose-gc）：modelscope_catalog_v1
// 122.8MB + clawhub 目录 133.1MB + cat_other 38.1MB + cat_productivity 8.6MB ⇒ retainedDelta
// 295.8MB；且 get() 过期项永不删除、put() 无条件 set、无上限无淘汰。
// 修法＝内存侧字节预算：单键驻留上限 CACHE_RETAIN_ENTRY_BYTES=2MB（实测 >2MB 的键只有目录
// 级大值，parsecost.mjs：125.3MB 盘读+parse ~0.5s，不驻留只多付解析）+ 总预算
// CACHE_RETAIN_BYTES=16MB LRU 逐出 + 过期命中即 memory.delete。盘语义、get/put 表面、
// makeCache(dir) 单参调用形全部不变（installed-cache:236 逐字锚 index.js:362 不许动）。
import fs from 'node:fs';
import path from 'node:path';
import { safeTempDir } from '../src/home.js';
import { makeCache } from '../src/sources.js';

let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) { passed++; console.log('  OK ' + name); }
  else { failed++; REDS.push(name); console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + String(got).slice(0, 220))); }
}

const W = path.resolve(import.meta.dirname, '..');
const SR = fs.readFileSync(path.join(W, 'src/sources.js'), 'utf8');
const IX = fs.readFileSync(path.join(W, 'index.js'), 'utf8');

function mkCacheDir() {
  return fs.mkdtempSync(path.join(safeTempDir(), 'cacheb-'));
}
// 清理不容错：被变异摘掉写盘腿时文件本就不存在，rmSync 会抛穿整套件（崩溃≠判据红）。
function drop(file) {
  try { fs.rmSync(file); } catch { /* 没写出来正是被测行为 */ }
}
function fileFor(dir, key) {
  return path.join(dir, `${key.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

console.log('');
console.log('Test 1: 表面与默认预算常量');
{
  const dir = mkCacheDir();
  const c = makeCache(dir);
  // 0.5.307：cache 对象加了 __dir 字段（供分片目录定位 catalogs 专用目录，宿主不再清理成果）。
// 契约从「只有 get,put」放宽为「公开 API 只有 get,put；__dir 是内部定位字段」。
check('表面公开 API 仍只有 get,put（__dir 是内部定位字段）',
  Object.keys(c).filter((k) => k !== '__dir').join(',') === 'get,put', Object.keys(c).join(','));
  check('CACHE_RETAIN_ENTRY_BYTES 常量在场（2MB）', /const CACHE_RETAIN_ENTRY_BYTES = 2 \* 1024 \* 1024;/.test(SR), SR.match(/const CACHE_RETAIN_ENTRY_BYTES[^;]*;/) ? SR.match(/const CACHE_RETAIN_ENTRY_BYTES[^;]*;/)[0] : '(无该常量)');
  check('CACHE_RETAIN_BYTES 常量在场（16MB）', /const CACHE_RETAIN_BYTES = 16 \* 1024 \* 1024;/.test(SR), SR.match(/const CACHE_RETAIN_BYTES[^;]*;/) ? SR.match(/const CACHE_RETAIN_BYTES[^;]*;/)[0] : '(无该常量)');
  check('index.js 装配行逐字未动（installed-cache:236 锚）', IX.includes('  const marketCache = makeCache(join(dirname(settingsPath()), "cache"));'), '锚行缺失');
}

console.log('');
console.log('Test 2: 小值驻留（既有语义，必须原样保住）');
await (async () => {
  const dir = mkCacheDir();
  const c = makeCache(dir);
  await c.put('small', { rows: [1] });
  drop(fileFor(dir, 'small'));
  const a = await c.get('small', 60000);
  check('小值 put 后删盘仍可 get（驻留）', a && a.rows && a.rows.length === 1, JSON.stringify(a));
  if (a) a.rows.push(2);
  const b = await c.get('small', 60000);
  check('驻留值不是快照：就地增行第二次 get 可见（extendClawHubCatalog:306 等靠它）', b && b.rows.length === 2, JSON.stringify(b));
})();

console.log('');
console.log('Test 3: 超单键预算的大值：返回值完整，但不驻留');
await (async () => {
  const dir = mkCacheDir();
  const c = makeCache(dir, { entryBytes: 1000 });
  await c.put('big', { rows: 'x'.repeat(2000) });
  const a = await c.get('big', 60000);
  check('put 腿：大值仍返回完整值（不驻留≠丢数据）', a && a.rows.length === 2000, a ? 'len=' + a.rows.length : 'undefined');
  drop(fileFor(dir, 'big'));
  const b = await c.get('big', 60000);
  check('put 腿：大值不驻留（旧形会把 125MB 目录永久留在宿主堆里）', b === undefined, JSON.stringify(b && 'RETAINED'));

  const dir2 = mkCacheDir();
  const c2 = makeCache(dir2, { entryBytes: 1000 });
  await c2.put('big2', { rows: 'y'.repeat(2000) });
  const first = await c2.get('big2', 60000);
  check('盘读腿：大值 get 仍完整', first && first.rows.length === 2000, first ? 'len=' + first.rows.length : 'undefined');
  drop(fileFor(dir2, 'big2'));
  const second = await c2.get('big2', 60000);
  check('盘读腿：大值不回填驻留', second === undefined, JSON.stringify(second && 'RETAINED'));
  const dir3 = mkCacheDir();
  const c3 = makeCache(dir3, { entryBytes: 1000 });
  await c3.put('big3', { rows: 'z'.repeat(3000) });
  const onDisk = JSON.parse(fs.readFileSync(fileFor(dir3, 'big3'), 'utf8'));
  check('不驻留也照样落盘（盘语义不变，行为锁）', onDisk && onDisk.value && onDisk.value.rows.length === 3000 && typeof onDisk.at === 'number', onDisk ? JSON.stringify(Object.keys(onDisk)) : '(盘上无文件)');
})();

console.log('');
console.log('Test 4: 过期不复活（行为保持守卫——新实现 delete 内存项后必须与旧形一致）');
await (async () => {
  const dir = mkCacheDir();
  const c = makeCache(dir);
  await c.put('k', { v: 1 });
  drop(fileFor(dir, 'k'));
  const g = await c.get('k', 0);
  check('ttl=0 且盘无文件：过期 get 交 undefined', g === undefined, JSON.stringify(g));
  const h = await c.get('k', 0);
  check('过期项不会被重新回填驻留（第二次仍交不出）', h === undefined, JSON.stringify(h));
})();

console.log('');
console.log('Test 5: 总预算超限按 LRU 逐出最旧');
await (async () => {
  const dir = mkCacheDir();
  const c = makeCache(dir, { retainBytes: 300, entryBytes: 100000 });
  await c.put('k1', { p: 'a'.repeat(110) });
  await c.put('k2', { p: 'b'.repeat(110) });
  await c.put('k3', { p: 'c'.repeat(110) });
  await c.put('k4', { p: 'd'.repeat(110) });
  for (const k of ['k1', 'k2', 'k3', 'k4']) drop(fileFor(dir, k));
  const v3 = await c.get('k3', 60000);
  const v4 = await c.get('k4', 60000);
  const v1 = await c.get('k1', 60000);
  const v2 = await c.get('k2', 60000);
  check('预算内最新两条驻留', Boolean(v3 && v4 && v3.p[0] === 'c' && v4.p[0] === 'd'), JSON.stringify([v3 && 'k3', v4 && 'k4']));
  check('超预算的最旧两条已逐出', v1 === undefined && v2 === undefined, JSON.stringify([v1 && 'k1留', v2 && 'k2留']));
})();

console.log('');
console.log('Test 5b: 逐出按“最久未使用”而非“最早插入”（get 命中必须刷新位次）');
await (async () => {
  const dir = mkCacheDir();
  // 预算按实际序列化字节标定：容得下两条、容不下三条
  const one = JSON.stringify({ at: Date.now(), value: { p: 'a'.repeat(110) } }).length;
  const c = makeCache(dir, { retainBytes: one * 2 + 8, entryBytes: 100000 });
  await c.put('u1', { p: 'a'.repeat(110) });
  await c.put('u2', { p: 'b'.repeat(110) });
  const r1 = await c.get('u1', 60000);
  check('预算容两条（前提自证：u1 命中驻留）', Boolean(r1), JSON.stringify(r1 && 'u1留'));
  await c.put('u3', { p: 'c'.repeat(110) });
  for (const k of ['u1', 'u2', 'u3']) drop(fileFor(dir, k));
  const again1 = await c.get('u1', 60000);
  const again2 = await c.get('u2', 60000);
  const again3 = await c.get('u3', 60000);
  check('刚用过的 u1 与新写入的 u3 都驻留', Boolean(again1 && again3), JSON.stringify([again1 && 'u1留', again3 && 'u3留']));
  check('最久未使用的 u2 被逐出（旧形按插入序会误逐 u1）', again2 === undefined, JSON.stringify(again2 && 'u2留'));
})();

console.log('');
console.log('Test 5c: 过期项腾出的预算必须真的还回来（旧形让它永久占位）');
await (async () => {
  const dir = mkCacheDir();
  const one = JSON.stringify({ at: Date.now(), value: { p: 'a'.repeat(110) } }).length;
  const c = makeCache(dir, { retainBytes: one * 2 + 8, entryBytes: 100000 });
  await c.put('a1', { p: 'a'.repeat(110) });
  await c.put('a2', { p: 'b'.repeat(110) });
  const gone = await c.get('a2', -1); // 过期的是最新那条：腾位后预算应只剩 a1
  // 恒效：判「必然过期」不能用 ttl=0。CI run 46423659669 逐字红形＝
  // `FAIL 过期 get 交 undefined（前提） :: {"p":"bbbb…"}`——put 与 get 落在同一毫秒时
  // 盘腿的 `Date.now() - stored.at > 0` 为 false（差值恰为 0），值被当成仍新鲜返回。
  // 本地跑得慢跨了毫秒所以绿，这是时间竞态不是生产缺陷。ttl=-1 让两条腿在任何
  // 时钟差值（含 0）下都稳定判过期。
  check('过期 get 交 undefined（前提）', gone === undefined, JSON.stringify(gone));
  await c.put('a3', { p: 'c'.repeat(110) });
  for (const k of ['a1', 'a2', 'a3']) drop(fileFor(dir, k));
  const g1 = await c.get('a1', 60000);
  const g3 = await c.get('a3', 60000);
  check('过期项不占预算：a1 与 a3 都还在（旧形会让过期项挤掉活条目）', Boolean(g1 && g3), JSON.stringify([g1 && 'a1留', g3 && 'a3留']));
})();

console.log('');
console.log('Test 6: 实例之间预算与内存互不影响');
await (async () => {
  const dA = mkCacheDir();
  const dB = mkCacheDir();
  const cA = makeCache(dA, { entryBytes: 100 });
  const cB = makeCache(dB);
  await cB.put('shared', { v: 9 });
  const cross = await cA.get('shared', 60000);
  check('A 实例读不到 B 实例的驻留', cross === undefined, JSON.stringify(cross));
  await cA.put('own', { p: 'z'.repeat(200) });
  drop(fileFor(dB, 'shared'));
  const b = await cB.get('shared', 60000);
  check('B 的默认预算不受 A 的小预算牵连', b && b.v === 9, JSON.stringify(b));
})();

console.log('');
console.log('Test 7: 默认预算对真实大键形状生效（2MB 线）');
await (async () => {
  const dir = mkCacheDir();
  const c = makeCache(dir);
  await c.put('catalog', { rows: 'q'.repeat(2 * 1024 * 1024 + 1000) });
  drop(fileFor(dir, 'catalog'));
  const big = await c.get('catalog', 60000);
  check('超 2MB 的目录值不驻留（实测 125.3MB/85.2MB/27.6MB/6.1MB 四个键全在此线之上）', big === undefined, big ? 'RETAINED len=' + big.rows.length : 'ok');
  await c.put('page', { rows: 'w'.repeat(1024 * 1024) });
  drop(fileFor(dir, 'page'));
  const mid = await c.get('page', 60000);
  check('1MB 级页集照常驻留（1-2MB 桶 6 个键不受影响）', mid && mid.rows.length === 1024 * 1024, mid ? 'len=' + mid.rows.length : 'undefined');
})();

console.log('');
console.log('Test 8: 源码形状锁（淘汰必须真实发生在 get/put 两条腿）');
{
  const at = SR.indexOf('export function makeCache');
  const body = at < 0 ? '' : SR.slice(at, at + 2600);
  check('makeCache 收第二参 opts 且默认空对象（29 套件单参调用不破）', /export function makeCache\(dir, opts = \{\}\)/.test(SR), SR.match(/export function makeCache\([^)]*\)/) ? SR.match(/export function makeCache\([^)]*\)/)[0] : '(无)');
  check('过期命中即 memory.delete（旧形永不清过期项）', /memory\.delete\(/.test(body), '(makeCache 体内无 delete)');
  check('驻留判定按序列化字节（JSON.stringify(entry) 在场）', /JSON\.stringify\(entry\)/.test(body), '(无)');
  check('盘读腿按 text 长度判驻留（不重复 stringify）', /const text = await readFile\(file, "utf8"\)/.test(body), '(无)');
  check('逐出走 Map 迭代序（keys().next()）', /memory\.keys\(\)\.next\(\)/.test(body), '(无)');
  check('put 仍写盘（不驻留也落盘，盘语义不变）', /const text = JSON\.stringify\(entry\);/.test(body) && /await writeFile\(file, text, "utf8"\)/.test(body), '(无)');
}

// 末行必须是裸「N passed, M failed」：gate-verdict.mjs 的 summary 正则是
// /\n(\d+) passed, (\d+) failed…\s*$/，带前缀（本套件首版写成
// "cache-memory-budget: 30 passed, 0 failed"）不匹配 ⇒ CI 判 NO-SUMMARY 红灯
// （run 46417046900 实测，本地直跑却全绿——只有走 run-gate 才暴露）。
// RED 明细必须排在 summary 之前：summary 之后不能再有任何行。
if (REDS.length) console.log('RED| ' + REDS.join(' | '));
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
