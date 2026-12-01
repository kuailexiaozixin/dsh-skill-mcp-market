// 0.5.223：视图腿的「声明值轻探测」失败时，绝不许写成「已扫完、无缺口」。
// 取证（真缓存只读，绝不写、不打上游）：
//   D:\dsh-scratch\sk101\sk166.log ⇒ CATALOG rows=89075、上游声明 89,219+，
//     而水位文件 modelscope_coverage_v1.json = {"at":1796138112835,"step":0,"views":{},
//     "declared":0,"swept":true,"steady":true} ⇒ declared 为 0 却自称扫完并转 steady。
//   现码 src/extra-sources.js:2371-2380：轻探测 msFetchPage({query:"",pageSize:1}) 抛错时
//   catch 静默 ⇒ declared 留 0 ⇒ `declared > catalog.length` 为假 ⇒ 走 else 支
//   cache.put(MS_COV_KEY, {... swept:true, steady:true})。一次探测失败＝永久关死视图腿
//   （steady 把重扫间隔拉到 MS_COV_STEADY_MS=7 天，且每轮都重写 at 把时钟续满）。
//   这既是谎报（无缺口），也是「提示之后暂停继续取全」的另一种形。
import fs from 'node:fs';
import path from 'node:path';
import { makeCache } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';
import { pumpModelScopeCatalog, modelScopeCatalogStats } from '../src/extra-sources.js';

let passed = 0, failed = 0;
const REDS = [];
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log('OK   ' + name); }
  else { failed += 1; REDS.push(name + ' [' + String(detail).slice(0, 160) + ']'); console.log('FAIL ' + name + ' [' + String(detail).slice(0, 160) + ']'); }
}
function mkCache(tag) { return makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-msprobe-' + tag + '-'))); }

const PAGE = 1000;
const DECLARED = 1518; // 上游声明：比目录可取回的 1512 多 6 条（那 6 条任何视图都到不了）
const row = (owner, name, stamp, l1) => ({ Path: owner, Name: name, DisplayName: name, Description: '', Owner: owner, DownloadCount: 1, GmtCreate: stamp, GmtModify: stamp, L1: { ChineseName: l1 }, L2: null });
const BASE = [];
for (let i = 0; i < 1500; i++) BASE.push(row('o' + (i % 40), 'base' + i, 1700000000 + i, i % 3 ? '开发工具' : '监控'));
const A_ONLY = []; for (let i = 0; i < 3; i++) A_ONLY.push(row('oa', 'aonly' + i, 1760000000 + i, '监控'));
const B_ONLY = []; for (let i = 0; i < 4; i++) B_ONLY.push(row('ob', 'bonly' + i, 1720000000 + i, '媒体处理'));
const C_ONLY = []; for (let i = 0; i < 5; i++) C_ONLY.push(row('oc', 'c' + i, 1740000000 + i, 'Skills管理'));

// 与 test-modelscope-view-sweep.mjs 同一套视图语义；opts 控制失败注入。
//   probeThrows   —— 只让「无 Query 的 PageSize=1 轻探测」抛（真机上就是这一发抖了）
//   probeTotal    —— 轻探测回的声明值（默认 DECLARED）；给 0 形＝上游真回 0（合法无缺口判据另测）
function makeTransport(opts = {}) {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ q: body.Query || '', pg: body.PageNumber, size: body.PageSize, sort: body.Sort || '', order: body.Order || '' });
    if (body.PageSize === 1 && !(body.Query || '')) {
      if (opts.probeThrows) throw new Error('ModelScope HTTP 500');
      return { ok: true, json: async () => ({ Data: { SkillList: [BASE[0]], TotalCount: opts.probeTotal === undefined ? DECLARED : opts.probeTotal } }) };
    }
    if (opts.failView && body.Query === opts.failView) throw new Error('ModelScope HTTP 500');
    let list = [];
    let total = opts.probeThrows ? DECLARED : (opts.probeTotal === undefined ? DECLARED : opts.probeTotal);
    if (body.Sort === 'GmtCreate' && body.Order === 'asc') {
      const ascAll = [...BASE, ...A_ONLY, ...B_ONLY, ...C_ONLY].slice().sort((a, b) => a.GmtCreate - b.GmtCreate);
      list = ascAll.slice((body.PageNumber - 1) * body.PageSize, (body.PageNumber - 1) * body.PageSize + body.PageSize);
    } else if (body.Query) {
      if (body.Query === 'ab') { list = body.PageNumber === 1 ? BASE.slice(0, body.PageSize) : []; total = BASE.length; }
      else if (body.Query === 'z') { list = body.PageNumber === 1 ? C_ONLY.slice(0, body.PageSize) : []; total = C_ONLY.length; }
      else { list = []; total = 0; }
    } else {
      const aAll = [...BASE, ...A_ONLY];
      list = aAll.slice((body.PageNumber - 1) * body.PageSize, (body.PageNumber - 1) * body.PageSize + body.PageSize);
    }
    return { ok: true, json: async () => ({ Data: { SkillList: list, TotalCount: total } }) };
  };
  transport.calls = calls;
  return transport;
}

const win = () => ({ ab: { total: 1500, page: 3, done: true, censused: true, depth: 0, pagesDone: true } });
const seed = (cache, key, value) => cache.put(key, value);

async function boot(tag, opts = {}) {
  const cache = mkCache(tag);
  await seed(cache, 'modelscope:partition:v1', win());
  await seed(cache, 'modelscope:catalog:v1', { rows: BASE.map((r) => ({ ...r })), savedAt: Date.now() });
  // 追尾腿走间隔门静默，本套件只管视图腿
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  const tr = makeTransport(opts);
  return { cache, tr };
}
const probeCalls = (tr) => tr.calls.filter((c) => c.size === 1 && !c.q && !c.sort);

console.log('── P1 探测失败不许写成「已扫完」 ──');
{
  const { cache, tr } = await boot('p1', { probeThrows: true });
  const r = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const st = await modelScopeCatalogStats(cache);
  check('P1 探测失败轮不宣称扫完', r.covSwept !== true, JSON.stringify(r));
  check('P1 探测失败轮不补任何视图行', r.covNew === 0, JSON.stringify(r));
  check('P1 失败后 stats.swept 为未知（等同从没测过）', st.swept === null, JSON.stringify(st));
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('P1 失败轮绝不写水位文件', !cov, JSON.stringify(cov));
}

console.log('\n── P2 失败不留 7 天死锁：下一轮必须重探 ──');
{
  const { cache, tr } = await boot('p2', { probeThrows: true });
  await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const before = tr.calls.length;
  const again = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  check('P2 第二轮仍重新轻探测（未被 steady 关死）', probeCalls(tr).length >= 2 && tr.calls.length > before, JSON.stringify({ probes: probeCalls(tr).length, delta: tr.calls.length - before, again }));
  // 网络恢复后必须真扫起来
  const tr2 = makeTransport();
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr2, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const st = await modelScopeCatalogStats(cache);
  check('P2 探测恢复后视图腿真把欠账补进目录', swept === true && Number(st.rows) === 1500 + 12, JSON.stringify({ swept, rows: st.rows, guard }));
  check('P2 恢复后 stats 记下真实声明值与缺口', Number(st.declared) === DECLARED && Number(st.gap) === DECLARED - 1512, JSON.stringify(st));
}

console.log('\n── P3 合法「无缺口」仍可判扫完（守卫不得误伤） ──');
{
  const cache = mkCache('p3');
  await seed(cache, 'modelscope:partition:v1', win());
  const fill = [];
  for (let i = 0; i < DECLARED - 1512; i++) fill.push(row('ofill', 'fill' + i, 1700000000 + i, '其他'));
  await seed(cache, 'modelscope:catalog:v1', { rows: [...BASE, ...A_ONLY, ...B_ONLY, ...C_ONLY, ...fill].map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  const tr = makeTransport();
  const r = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const big = tr.calls.filter((c) => c.size === 1000);
  check('P3 探测成功且已到声明值 ⇒ 一个视图整页都不打', r.covSwept === true && big.length === 0 && r.covPages === 0, JSON.stringify({ covSwept: r.covSwept, big: big.length, covPages: r.covPages }));
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('P3 合法无缺口才写 swept/steady', cov && cov.swept === true && cov.steady === true && Number(cov.declared) === DECLARED, JSON.stringify(cov));
  check('P3 无缺口结论必须带 probed 凭据（否则下一轮无法自证测过）', cov && cov.probed === true, JSON.stringify(cov));
}

console.log('\n── P4 上游真回 0（不是说谎）时也不许谎称扫完 ──');
{
  // probeTotal=0：上游对空 Query 的 PageSize=1 回 TotalCount=0（sk108 实测 mai 词有这形）。
  // 拿 0 当「声明值已到」＝把 89,075 行目录之外的东西判为不存在；必须按「没测到」处理。
  const { cache, tr } = await boot('p4', { probeTotal: 0 });
  const r = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('P4 声明值 0 不写 swept:true', r.covSwept !== true && !(cov && cov.swept === true), JSON.stringify({ r, cov }));
  const st = await modelScopeCatalogStats(cache);
  check('P4 声明值 0 时 swept 为未知', st.swept === null, JSON.stringify(st));
}

console.log('\n── P5 已有正确水位时，抖动的一轮不得覆盖续命 ──');
{
  const cache = mkCache('p5');
  await seed(cache, 'modelscope:partition:v1', win());
  await seed(cache, 'modelscope:catalog:v1', { rows: [...BASE, ...A_ONLY, ...B_ONLY, ...C_ONLY].map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  const good = makeTransport();
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: good, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const covBefore = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  const stBefore = await modelScopeCatalogStats(cache);
  // 水位已 swept ⇒ 间隔门内本来一个请求都不打；把 at 推到门外，逼出一轮失败的探测
  await cache.put('modelscope:coverage:v1', { ...covBefore, at: Date.now() - 8 * 24 * 60 * 60 * 1000 });
  const bad = makeTransport({ probeThrows: true });
  await pumpModelScopeCatalog(cache, { transport: bad, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const covAfter = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('P5 失败轮不抹掉已测得的 declared', covAfter && Number(covAfter.declared) === Number(covBefore.declared), JSON.stringify({ before: covBefore, after: covAfter }));
  check('P5 失败轮不把水位降成 declared:0', covAfter && Number(covAfter.declared) > 0, JSON.stringify(covAfter));
  const stAfter = await modelScopeCatalogStats(cache);
  // 重扫进行中 swept 回到 false 是诚实形；这里只要求「缺口口径不丢」
  check('P5 失败轮后 gap 口径不丢', Number(stAfter.gap) === Number(stBefore.gap) && Number(stAfter.declared) === Number(stBefore.declared), JSON.stringify({ before: stBefore, after: stAfter }));
  check('P5 旧码写坏的 swept:true/declared:0 水位不再被间隔门沿用', /cov0\.probed === true/.test(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'extra-sources.js'), 'utf8')), 'gate still trusts unprobed watermark');
}

console.log('\n── P7 历史半截水位（无 probed 字段）扫完后必须能静默 ──');
{
  // 0.5.219 遗留的水位形：step 在中途、swept:false、没有 probed。它必须被认作「真测过」
  // （declared 是正的），扫完后回到间隔门静默；否则视图腿每轮都重烧 96 个整页请求。
  const cache = mkCache('p7');
  await seed(cache, 'modelscope:partition:v1', win());
  await seed(cache, 'modelscope:catalog:v1', { rows: BASE.map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  await seed(cache, 'modelscope:coverage:v1', { at: Date.now() - 8 * 24 * 60 * 60 * 1000, step: 2, views: {}, declared: DECLARED, swept: false });
  const tr = makeTransport();
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('P7 半截水位续扫到完并补回欠账', swept === true && Number((await modelScopeCatalogStats(cache)).rows) === 1500 + 12, JSON.stringify({ swept, guard }));
  check('P7 扫完的水位补上 probed 凭据', cov && cov.probed === true && cov.swept === true, JSON.stringify(cov));
  const before = tr.calls.length;
  const again = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  check('P7 扫完后下一轮走间隔门静默（零视图请求）', tr.calls.length === before && again.covPages === 0, JSON.stringify({ delta: tr.calls.length - before, again }));
}

console.log('\n── P8 真机 sk166 那形坏水位必须被自愈，不能被沿用 ──');
{
  // 盘上现存的 {declared:0, swept:true, steady:true}（无 probed）＝旧码一次抖动写坏的结论态。
  // 新码必须：不沿用它的静默 ⇒ 重新轻探测 ⇒ 测到真声明值后把欠账扫回来。
  const cache = mkCache('p8');
  await seed(cache, 'modelscope:partition:v1', win());
  await seed(cache, 'modelscope:catalog:v1', { rows: BASE.map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  await seed(cache, 'modelscope:coverage:v1', { at: Date.now(), step: 0, views: {}, declared: 0, swept: true, steady: true });
  const tr = makeTransport();
  const r = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  check('P8 坏水位不被当成间隔门内的既有结论（本轮真打请求）', probeCalls(tr).length >= 1 && r.covPages > 0, JSON.stringify({ probes: probeCalls(tr).length, covPages: r.covPages, r }));
  let swept = r.covSwept, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const st = await modelScopeCatalogStats(cache);
  check('P8 自愈后欠账真补进目录', swept === true && Number(st.rows) === 1500 + 12, JSON.stringify({ swept, rows: st.rows, guard }));
  check('P8 自愈后缺口口径归位', Number(st.declared) === DECLARED && Number(st.gap) === DECLARED - 1512, JSON.stringify(st));
}

console.log('\n── P6 源码形状锁 ──');
{
  const SRC = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'extra-sources.js'), 'utf8');
  const s = SRC.indexOf('export async function pumpModelScopeCatalog');
  const e = SRC.indexOf('\nexport async function modelScopePartitionTable');
  const seg = s >= 0 && e > s ? SRC.slice(s, e) : '';
  check('P6 泵体在场', seg.length > 0, 'missing');
  check('P6 轻探测的 catch 不再静默落空值（记 probed 标志）', /probed/.test(seg), 'no probed flag');
  check('P6 写 swept:true 处必须与「测到过」同判', /swept:\s*true/.test(seg) && /probed/.test(seg), JSON.stringify(seg.slice(0, 0)));
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  check('本套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-modelscope-probe-honesty.mjs'), 'not hooked');
  check('P6 判据数不少于 14', passed + failed >= 14, 'checks=' + (passed + failed));
}

if (REDS.length) console.log('RED| ' + REDS.join(' | '));
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
