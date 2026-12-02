// 0.5.228 RED/GREEN：clawhub 目录 done=true 之后的「头部回扫腿」与话术诚实。
// 为什么必须做（真机取证 sk189/sk190/sk191，逐字入台账）：
//   sk190 —— 拿主目录存着的 cursor 续走：1 跳回空页、净新增 0；14 个分面各 3 跳 contigNew 全 0
//            ⇒ 游标确实到尽头。
//   sk191 —— 从头走（不带 cursor）6 页 297 行，NET_NEW=160，新行 ageDays=0（当天上架）；
//            分面头部同样全是新行（agents 36 行头里 14 新、automation 61 里 26、creative 89 里 16）。
//   ⇒ 新上架出现在 by_active_updated 的**头部**，不在尽头之后；而 extendClawHubCatalog 的
//     while (!state.done …) 在 done=true 后永不重走 ⇒ 目录冻结在 87,821，面板却播
//     「clawhub 这一面已全部取回 87,821 条」。调度令第 4 条：绝对不能以「已取全」的姿态停止取全。
// 族形约束：与 modelscope 0.5.212 追尾腿同规——间隔门、零新增即收敛、水位单独小键；
//   且回扫零新增时**不回写 90MB 目录件**（真机 sk189→sk190 实测 pumpedAt 每 30s 前进却一行没取，
//   就是那个无条件 put 造成的整档重写，本批顺手收掉）。
// 既有锁面（本批不可破）：
//   test-catalog-pump Test 5「已取完的目录再泵零请求」⇒ 首次观察到 done 只盖章不回扫；
//   Test 7 装载 TTL ≥ 7 天；Test 10 泵体必须复用 extendClawHubCatalog；
//   test-clawhub-hint Test 1 未完成面仍要落 pumpedAt、Test 4 done ⇒ /已全部取回/ 且 !/后台/、
//   Test 8 未 done 不许报取完；test-clawhub-category-vocab Test 9/10（走 searchClawHub，不涉泵）；
//   test-warm-budget Test 3 五条文本锁钉死 warmClawHubCatalog —— 本批不碰。
import fs from 'node:fs';
import path from 'node:path';
import { safeTempDir } from '../src/home.js';

let passed = 0, failed = 0;
function check(name, ok, got) {
  if (ok) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + got)); }
}

const es = await import('../src/extra-sources.js');
const MIN = 60000;

// 与生产 catKey 同形（键常量现读源码，判据不抄字面）。
const SRC = fs.readFileSync(new URL('../src/extra-sources.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const BASE_KEY = (/const CLAWHUB_CATALOG_KEY = "([^"]+)"/.exec(SRC) || [, ''])[1];
const FACE = BASE_KEY + ':cat:security';

// RED 期缺导出走命名空间守卫：具名调用会 TypeError 崩掉整套件＝没有红形（恒效教训 57）。
const hasHead = typeof es.refreshClawHubHead === 'function';
const hasStats = typeof es.clawhubRefreshStats === 'function';
const sweep = (...a) => (hasHead ? es.refreshClawHubHead(...a) : Promise.resolve({ swept: false, missingExport: true }));
const stats = (...a) => (hasStats ? es.clawhubRefreshStats(...a) : Promise.resolve(null));

function mkUpstream({ stopAt = Infinity, per = 50, idBase = 'h' } = {}) {
  const urls = [];
  const fetchJson = async (u) => {
    urls.push(u);
    const n = urls.length;
    return {
      items: Array.from({ length: per }, (_, k) => ({
        slug: `${idBase}${n}-${k}`, ownerHandle: 'o', displayName: 'D' + k, summary: '',
        categories: ['security'], topics: [], stats: { downloads: 10 },
        latestVersion: '1.0.0', updatedAt: 1, createdAt: 1,
      })),
      nextCursor: n >= stopAt ? '' : 'c' + n,
    };
  };
  return { urls, fetchJson };
}
// 头部全是「目录里没有的新品」（sk191 的真形）。
function mkHeadFresh({ pages = 2, per = 50, tag = 'fresh' } = {}) {
  const urls = [];
  const fetchJson = async (u) => {
    urls.push(u);
    const n = urls.length;
    return {
      items: Array.from({ length: per }, (_, k) => ({
        slug: `${tag}${n}-${k}`, ownerHandle: 'o', displayName: 'F', summary: '',
        categories: ['security'], topics: [], stats: { downloads: 1 }, latestVersion: '1.0.0', updatedAt: 1, createdAt: 1,
      })),
      nextCursor: n >= pages ? '' : 'x' + n,
    };
  };
  return { urls, fetchJson };
}
// 头部与目录完全同身份（sk190 的 contigNew=0 形）。
function mkHeadKnown({ pages = 3, per = 30 } = {}) {
  const urls = [];
  const fetchJson = async (u) => {
    urls.push(u);
    const n = urls.length;
    return {
      items: Array.from({ length: per }, (_, k) => ({
        slug: `h${((n - 1) % 2) + 1}-${k}`, ownerHandle: 'o', displayName: 'D', summary: '',
        categories: ['security'], topics: [], stats: { downloads: 1 }, latestVersion: '1.0.0', updatedAt: 1, createdAt: 1,
      })),
      nextCursor: 'c' + n,
    };
  };
  return { urls, fetchJson };
}

function mkStore(tag) {
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-chhead-' + tag + '-'));
  const raw = new Map();
  return {
    dir, raw,
    async get(key) { const h = raw.get(key); return h ? h.value : undefined; },
    async put(key, value) { raw.set(key, { value }); fs.writeFileSync(fileOf(dir, key), JSON.stringify({ at: Date.now(), value })); },
  };
}
const fileOf = (dir, key) => path.join(dir, key.replace(/[^A-Za-z0-9_.-]/g, '_') + '.json');
function readFile(store, key) {
  const f = fileOf(store.dir, key);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// 造一面「已到底」的目录：链两跳见底（60 行），done=true；泵随后盖排程章。
async function mkDoneFace(tag, per = 30) {
  const store = mkStore(tag);
  const up = mkUpstream({ stopAt: 2, per });
  await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up.fetchJson, rounds: 6 });
  return { store, face: store.raw.get(FACE).value, t0: Date.now() };
}
// 间隔到点的时钟（盖章之后 31 分钟）。
const later = (t0, m) => () => t0 + m * MIN;

console.log('');
console.log('H0 导出面齐备（缺了下面各组的红才有意义）');
check('refreshClawHubHead 已导出', hasHead, typeof es.refreshClawHubHead);
check('clawhubRefreshStats 已导出', hasStats, typeof es.clawhubRefreshStats);

console.log('');
console.log('H1 首次观察到 done：只盖章，绝不回扫（守 test-catalog-pump Test 5 零请求锁）');
{
  const { store, face } = await mkDoneFace('h1');
  check('链自报到底 done=true', face.done === true, 'done=' + face.done);
  check('目录 60 行', face.rows.length === 60, 'rows=' + face.rows.length);
  const up2 = mkUpstream();
  const r2 = await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up2.fetchJson, rounds: 6 });
  check('done 面首泵零上游请求', up2.urls.length === 0, 'calls=' + up2.urls.length);
  check('仍报 done', r2.done === true, String(r2.done));
  const wm = await stats(store, FACE);
  check('水位已建：记下盖章时刻但一轮没扫', wm && Number(wm.scheduledAt) > 0 && Number(wm.sweeps || 0) === 0, JSON.stringify(wm));
}

console.log('');
console.log('H2 回扫：不带 cursor 从头走，把头部新品并进目录');
{
  const { store, face, t0 } = await mkDoneFace('h2');
  const before = face.rows.length;
  const tailCursor = face.cursor;
  const head = mkHeadFresh({ pages: 2, per: 50 });
  const r = await sweep(store, { category: 'security', fetchJson: head.fetchJson, rounds: 6, now: later(t0, 31) });
  check('确实打了头几跳', head.urls.length > 0, 'calls=' + head.urls.length);
  check('不带 cursor 从头打（首跳 URL 里没有 cursor 参数）', !/[?&]cursor=/.test(head.urls[0]), head.urls[0]);
  check('跳数受 rounds 预算', head.urls.length <= 6, 'calls=' + head.urls.length);
  const after = store.raw.get(FACE).value.rows.length;
  check('新品并进目录（行数增长）', after > before, before + ' -> ' + after);
  check('回报形状 {swept,hops,newRows,caughtUp}', r && r.swept === true && Number(r.hops) > 0 && Number(r.newRows) > 0 && typeof r.caughtUp === 'boolean', JSON.stringify(r));
  const wm2 = await stats(store, FACE);
  check('水位记下本轮扫过并计数', wm2 && Number(wm2.sweeps) >= 1 && Number(wm2.lastSweepAt) > 0, JSON.stringify(wm2));
  check('回扫后这一面仍报 done（尾部仍是尽头）', store.raw.get(FACE).value.done === true, '');
  check('回扫不污染已落盘的尾部游标（续链断点仍是盖章时那个值）', store.raw.get(FACE).value.cursor === tailCursor, tailCursor + ' -> ' + store.raw.get(FACE).value.cursor);
}

console.log('');
console.log('H3 去重忠实：头部全是已知行 ⇒ 零新增、收敛、目录不涨');
{
  const { store, face, t0 } = await mkDoneFace('h3');
  const before = face.rows.length;
  const known = mkHeadKnown({ pages: 3, per: 30 });
  const r = await sweep(store, { category: 'security', fetchJson: known.fetchJson, rounds: 6, now: later(t0, 31) });
  check('确实打了头几跳', known.urls.length >= 1, 'calls=' + known.urls.length);
  check('零新增即收敛 caughtUp=true', r && r.caughtUp === true, JSON.stringify(r));
  check('目录行数没涨', store.raw.get(FACE).value.rows.length === before, before + ' -> ' + store.raw.get(FACE).value.rows.length);
  check('收敛后不再继续烧上游（跳数 < rounds）', known.urls.length < 6, 'calls=' + known.urls.length);
}

console.log('');
console.log('H4 间隔门：刚扫过一轮内不再回扫；到点才再扫');
{
  const { store, t0 } = await mkDoneFace('h4');
  const head = mkHeadFresh({ pages: 2 });
  const r1 = await sweep(store, { category: 'security', fetchJson: head.fetchJson, rounds: 6, now: later(t0, 31) });
  const calls1 = head.urls.length;
  const r2 = await sweep(store, { category: 'security', fetchJson: head.fetchJson, rounds: 6, now: later(t0, 35) });
  check('第一轮真扫过（swept=true）', r1 && r1.swept === true, JSON.stringify(r1));
  check('间隔未到 ⇒ 第二次零上游请求', head.urls.length === calls1, 'calls ' + calls1 + ' -> ' + head.urls.length);
  check('第二次 swept=false 并沿用上一轮收敛态', r2 && r2.swept === false && typeof r2.caughtUp === 'boolean', JSON.stringify(r2));
  const r3 = await sweep(store, { category: 'security', fetchJson: head.fetchJson, rounds: 6, now: later(t0, 62) });
  check('超过间隔 ⇒ 再扫一轮（门是真间隔不是单次开关）', r3 && r3.swept === true && head.urls.length > calls1, JSON.stringify(r3) + ' calls=' + head.urls.length);
  const wm4 = await stats(store, FACE);
  check('轮次累加到 2', wm4 && Number(wm4.sweeps) === 2, JSON.stringify(wm4));
}

console.log('');
console.log('H5 未 done 的面绝不回扫（链还在续游标，头部重打是白烧上游）');
{
  const store = mkStore('h5');
  const up = mkUpstream(); // 永不收敛：done=false
  await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up.fetchJson, rounds: 3 });
  check('这一面确实没到底', store.raw.get(FACE).value.done === false, '');
  const head = mkHeadFresh({ pages: 2 });
  const r = await sweep(store, { category: 'security', fetchJson: head.fetchJson, rounds: 6, now: later(Date.now(), 31) });
  check('未 done ⇒ 不回扫、零请求', head.urls.length === 0, 'calls=' + head.urls.length);
  check('回报 swept=false', r && r.swept === false, JSON.stringify(r));
  const wm = await stats(store, FACE);
  check('未 done 不盖排程章', wm === null, JSON.stringify(wm));
}

console.log('');
console.log('H6 水位单独小键；done 面不再无条件回写 90MB 目录件');
{
  const { store, t0 } = await mkDoneFace('h6');
  const faceBefore = readFile(store, FACE);
  const known = mkHeadKnown({ pages: 2, per: 30 });
  await sweep(store, { category: 'security', fetchJson: known.fetchJson, rounds: 6, now: later(t0, 31) });
  const wmRaw = readFile(store, 'clawhub:refresh:v1');
  check('水位是独立小键（clawhub:refresh:v1）', wmRaw && wmRaw.value && wmRaw.value[FACE] && Number(wmRaw.value[FACE].lastSweepAt) > 0, JSON.stringify(wmRaw && wmRaw.value));
  check('水位件体积远小于目录件（<8KB）', fs.existsSync(fileOf(store.dir, 'clawhub:refresh:v1')) && fs.statSync(fileOf(store.dir, 'clawhub:refresh:v1')).size < 8192, String(fs.statSync(fileOf(store.dir, 'clawhub:refresh:v1')).size));
  const known2 = mkHeadKnown({ pages: 2, per: 30 });
  await sweep(store, { category: 'security', fetchJson: known2.fetchJson, rounds: 6, now: later(t0, 62) });
  const faceAfter = readFile(store, FACE);
  check('零新增回扫不回写目录件（at 不变）', faceBefore && faceAfter && faceBefore.at === faceAfter.at, faceBefore && faceAfter ? faceBefore.at + ' -> ' + faceAfter.at : 'missing');
  // 再泵一轮 done 面：进度件也不该被 pumpedAt 戳重写（旧形每 30s 整档重写 90MB）。
  const up3 = mkUpstream({ stopAt: 2, per: 30 });
  await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up3.fetchJson, rounds: 6, now: later(t0, 62) });
  const faceAfter2 = readFile(store, FACE);
  check('done 面再泵不回写进度件（pumpedAt 无条件 put 已收掉）', faceAfter2 && faceAfter2.at === faceBefore.at, faceAfter2 ? faceBefore.at + ' -> ' + faceAfter2.at : 'missing');
  const nonDone = mkStore('h6b');
  await es.pumpClawHubCatalog(nonDone, { category: 'security', fetchJson: mkUpstream().fetchJson, rounds: 2 });
  check('未完成面仍落 pumpedAt（守 test-clawhub-hint Test 1）', Number(nonDone.raw.get(FACE).value.pumpedAt) > 0, JSON.stringify(nonDone.raw.get(FACE).value.pumpedAt));
}

console.log('');
console.log('H7 话术诚实：done 且回扫在跑 ⇒ 明说新品会继续补进来；没在跑 ⇒ 绝不承诺');
{
  const { store, t0 } = await mkDoneFace('h7');
  await sweep(store, { category: 'security', fetchJson: mkHeadFresh({ pages: 1 }).fetchJson, rounds: 6, now: later(t0, 31) });
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, category: 'security', fetchJson: mkUpstream({ stopAt: 1 }).fetchJson });
  const hint = String(r.hint || '');
  check('仍报「已全部取回」（既有锁面不破）', /已全部取回/.test(hint), hint);
  check('回扫在跑 ⇒ 明说新上架会继续补进来', /新上架|会继续补/.test(hint), hint);
  check('不许出现「后台」（守 test-clawhub-hint Test 4）', !/后台/.test(hint), hint);
  const st = store.raw.get(FACE).value;
  st.pumpedAt = Date.now() - 10 * MIN;
  const wm = await stats(store, FACE);
  if (wm) wm.lastSweepAt = Date.now() - 7 * 24 * MIN;
  // 页码必须换：searchClawHub 自己有一层 5 分钟结果缓存，同参数第二次调用拿到的是
  // 第一轮的 hint 原文（那是正确行为，不是承诺没收回）。
  const r2 = await es.searchClawHub({ query: '', page: 2, pageSize: 24, cache: store, category: 'security', fetchJson: mkUpstream({ stopAt: 1 }).fetchJson });
  const hint2 = String(r2.hint || '');
  check('回扫没在跑 ⇒ 不说会继续补（承诺必须与凭据同源）', !/新上架|会继续补/.test(hint2), hint2);
  check('回扫没在跑 ⇒ 仍如实报已取回数', /已全部取回/.test(hint2) && /\d/.test(hint2), hint2);
}

console.log('');
console.log('H7b 只盖了排程章、一次都没真扫过（lastSweepAt=0）⇒ 绝不承诺会继续补');
{
  // 这就是泵第一次看见 done 的那一面：章盖上了，回扫还没到点。此时说「新上架的会
  // 继续补进来」是凭空许诺——把凭据判据从「>0」放宽成「>=0」必须被这条抓到。
  const { store } = await mkDoneFace('h7b');
  const wm = await stats(store, FACE);
  check('排程章已盖且 lastSweepAt 为 0', wm && Number(wm.scheduledAt) > 0 && Number(wm.lastSweepAt) === 0, JSON.stringify(wm));
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, category: 'security', fetchJson: mkUpstream({ stopAt: 1 }).fetchJson });
  const hint = String(r.hint || '');
  check('从未真扫过 ⇒ 不说会继续补', !/新上架|会继续补/.test(hint), hint);
  check('仍如实报已取回数', /已全部取回 60 条/.test(hint), hint);
}

console.log('');
console.log('H8 源码锁与登记');
{
  const bodyOf = (sig) => { const s = SRC.indexOf(sig); if (s < 0) return ''; return SRC.slice(s, SRC.indexOf('\n}', s) + 2); };
  check('回扫腿导出', SRC.includes('export async function refreshClawHubHead('), '');
  check('水位查询导出', /export (async function|function) clawhubRefreshStats\(/.test(SRC), '');
  check('间隔/跳数常量在场', /const CLAWHUB_REFRESH_INTERVAL_MS = /.test(SRC) && /const CLAWHUB_REFRESH_ROUNDS = /.test(SRC), '');
  check('水位独立键常量在场', /const CLAWHUB_REFRESH_KEY = "clawhub:refresh:v1"/.test(SRC), '');
  const pumpBody = bodyOf('export async function pumpClawHubCatalog(');
  check('泵在 done 面上接回扫腿', /refreshClawHubHead\(/.test(pumpBody), '');
  check('泵仍复用同一份链实现（不许第二份爬取代码）', /extendClawHubCatalog\(/.test(pumpBody), '');
  check('链实现有从头分支（headSweep）', /headSweep/.test(bodyOf('async function extendClawHubCatalog(')), '');
  check('从头分支游标另起且不污染落盘游标', /chainCursor = headSweep \? null/.test(bodyOf('async function extendClawHubCatalog(')) && /next === chainCursor/.test(bodyOf('async function extendClawHubCatalog(')), '');
  check('落盘受改动守卫（零改动不整档重写）', /const changed =/.test(bodyOf('async function extendClawHubCatalog(')) && /if \(cache && changed\)/.test(bodyOf('async function extendClawHubCatalog(')), '');
  check('done 面不再无条件写 pumpedAt（活动戳只对未到底的面有意义）', /if \(store\.put && st\.done !== true\) \{ st\.pumpedAt = Date\.now\(\);/.test(pumpBody), '');
  check('键拼法只此一份（clawhubFaceKey 被四处复用）', (SRC.match(/clawhubFaceKey\(/g) || []).length >= 4, String((SRC.match(/clawhubFaceKey\(/g) || []).length));
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  check('新套件已登记进 CI 门', /test-clawhub-head-refresh\.mjs/.test(pkg.scripts['test:chain'] || ''), '');
  check('判据数不少于 40', passed + failed >= 40, String(passed + failed));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
