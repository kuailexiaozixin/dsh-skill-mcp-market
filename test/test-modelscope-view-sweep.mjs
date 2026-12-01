// 0.5.219：视图补取腿（view sweep）+ 缺口不再谎称「只是新品」。
// 取证（只读真缓存 + 直连上游，绝不写缓存）：
//   D:\dsh-scratch\sk101\sk141.out ⇒ CATALOG rows=89074 / DECLARED_TOTAL=89234 / DEBT=160；
//     A 无 Query 默认序窗口 netNew=67、B GmtCreate 升序头部 netNew=17、C 36 个单字符 token 首页 netNew=24；
//     UNION_OF_THREE NEW_VS_CATALOG=108、STILL_MISSING=52。
//   D:\dsh-scratch\sk101\sk139.out ⇒ 升序净新增行年龄 2026-03-13..2026-11-05（是旧行，不是新品）
//     ⇒ 现话术「目录已取尽，差额是上游之后新上架的部分」在这 52 行上是谎报。
//   D:\dsh-scratch\sk101\sk140.out ⇒ Owner/Path/Namespace/Author/UserName 五参数被无视
//     （Query=owner 是分词全文匹配：erzat1986 声明 94 回 1000 行 mine=0）⇒ 没有 owner 精确轴可用。
import fs from 'node:fs';
import path from 'node:path';
import { makeCache } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';
import { pumpModelScopeCatalog, modelScopeCatalogStats, searchModelScope } from '../src/extra-sources.js';

let passed = 0, failed = 0;
const REDS = [];
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log('OK   ' + name); }
  else { failed += 1; REDS.push(name + ' [' + String(detail).slice(0, 160) + ']'); console.log('FAIL ' + name + ' [' + String(detail).slice(0, 160) + ']'); }
}
function soft(fn) { try { return fn(); } catch (e) { return { err: String(e && e.message || e), stack: String((e && e.stack) || '').split('\n').slice(0, 3).join(' | ') }; } }
function mkCache(tag) { return makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-msview-' + tag + '-'))); }

const PAGE = 1000;
const row = (owner, name, stamp, l1) => ({ Path: owner, Name: name, DisplayName: name, Description: '', Owner: owner, DownloadCount: 1, GmtCreate: stamp, GmtModify: stamp, L1: { ChineseName: l1 }, L2: null });

// 语料：base 全在词 ab 的默认序窗口里；三组「视图独有行」只出现在特定视图。
const BASE = [];
for (let i = 0; i < 1500; i++) BASE.push(row('o' + (i % 40), 'base' + i, 1700000000 + i, i % 3 ? '开发工具' : '监控'));
const A_ONLY = []; for (let i = 0; i < 3; i++) A_ONLY.push(row('oa', 'aonly' + i, 1760000000 + i, '监控'));
const B_ONLY = []; for (let i = 0; i < 4; i++) B_ONLY.push(row('ob', 'bonly' + i, 1720000000 + i, '媒体处理'));
const C_ONLY = []; for (let i = 0; i < 5; i++) C_ONLY.push(row('oc', 'c' + i, 1740000000 + i, 'Skills管理'));
const ALLIDS = new Set([...BASE, ...A_ONLY, ...B_ONLY, ...C_ONLY].map((r) => r.Path + '|' + r.Name));
const DECLARED = ALLIDS.size + 6; // 上游声明比可达视图还多 6 条：这部分任何腿都取不到，必须如实报缺口

// 视图路由（逐字按上游被理睬的参数形）：
//   body 有 Sort=GmtCreate ⇒ 升序视图 B（sk139 实测 asc 有效）
//   body 有 Query ⇒ 词表视图（ab 给 BASE；单字符 z 给 C_ONLY；其余词给空）
//   无 Query 无 Sort ⇒ 默认序窗口 A（BASE + A_ONLY，按页切）
function makeViewTransport(opts = {}) {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ q: body.Query || '', pg: body.PageNumber, size: body.PageSize, sort: body.Sort || '', order: body.Order || '' });
    if (opts.failView && body.Query === opts.failView) throw new Error('ModelScope HTTP 500');
    if (body.PageSize === 1) return { ok: true, json: async () => ({ Data: { SkillList: [BASE[0]], TotalCount: DECLARED } }) };
    let list = [];
    // TotalCount 的语义按上游实测分开（sk140/sk142）：**带 Query 的回包是该 query 自己的条数**，
    // 不是全集合数。夹具若一律回 DECLARED，就会把「视图页覆盖声明总数」这个真缺陷洗掉——
    // sk142 真机上正是 C 段单字符 token 的 788 把 declared 打没，gap 归零、话术回到谎称新品。
    let total = DECLARED;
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
// makeCache 自己写 {at,value} 信封，这里绝不能再包一层（包了 msLoadTable 会把 at 当词、value 当槽位）。
const seed = (cache, key, value) => cache.put(key, value);
const win = (cache) => ({ ab: { total: 1500, page: 3, done: true, censused: true, depth: 0, pagesDone: true } });

async function boot(tag, opts = {}) {
  const cache = mkCache(tag);
  const table = win();
  await seed(cache, 'modelscope:partition:v1', table);
  // 目录先只装词表取回的行 ⇒ 视图独有行全是欠账
  await seed(cache, 'modelscope:catalog:v1', { rows: BASE.map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true }); // 让追尾腿走间隔门静默
  const tr = makeViewTransport(opts);
  return { cache, tr };
}

console.log('── S1 视图腿真补行 ──');
{
  const { cache, tr } = await boot('s1');
  const r = await pumpModelScopeCatalog(cache, { transport: tr, pagesPerWord: 4, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const st0 = await modelScopeCatalogStats(cache);
  check('S1 单轮视图步数有上限且真打视图', r.covPages > 0 && r.covPages <= 8, JSON.stringify(r));
  check('S1 窗口/升序视图的行当轮就并进目录', Number(st0.rows) >= 1500 + 7, JSON.stringify({ rows: st0.rows }));
  check('S1 返回值带视图腿记账字段', typeof r.covPages === 'number' && typeof r.covNew === 'number' && typeof r.covSwept === 'boolean', JSON.stringify(r));
  check('S1 pages 语义不变（视图页不混进词表页）', r.pages === 0, JSON.stringify(r));
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('S1 视图水位单独落盘', cov && typeof cov.at === 'number' && cov.step > 0, JSON.stringify(cov));
  const t2 = await cache.get('modelscope:partition:v1', 10 * 60 * 1000);
  check('S1 水位不进分区表（分区表键仍只有词）', Object.keys(t2).join(',') === 'ab', Object.keys(t2).join(','));
  let swept = r.covSwept, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const st = await modelScopeCatalogStats(cache);
  check('S1 扫完后三视图独有的行一条不少', Number(st.rows) === 1500 + 12, JSON.stringify({ rows: st.rows, guard }));
}

console.log('\n── S2 每轮有步数上限、游标跨轮推进 ──');
{
  const { cache, tr } = await boot('s2');
  const a = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  check('S2 单轮视图步数不超过上限 8', a.covPages <= 8 && a.covPages > 0, JSON.stringify({ covPages: a.covPages }));
  let swept = a.covSwept, rounds = 1;
  while (!swept && rounds < 20) {
    const rr = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
    swept = rr.covSwept; rounds += 1;
  }
  check('S2 多轮能扫完整个视图计划', swept === true, JSON.stringify({ rounds, swept }));
  check('S2 扫完轮数与步数上限自洽（窗口/升序早收 + 36 个单字符 token ÷ 8）', rounds >= 4 && rounds <= 8, 'rounds=' + rounds);
}

console.log('\n── S3 完成前后不重烧上游 ──');
{
  const { cache, tr } = await boot('s3');
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const before = tr.calls.length;
  const again = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  check('S3 扫完且未到重扫间隔时静默（零视图请求）', tr.calls.length === before && again.covPages === 0, JSON.stringify({ delta: tr.calls.length - before, covPages: again.covPages }));
}

console.log('\n── S4 视图独行的分类可达性 ──');
{
  const { cache, tr } = await boot('s4');
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const callsBefore = tr.calls.length;
  const media = await searchModelScope({ query: '', category: '媒体处理', page: 1, pageSize: 24, cache, transport: tr });
  check('S4 只出现在升序视图的行能被分类命中', media.total === 4, JSON.stringify({ total: media.total }));
  const skills = await searchModelScope({ query: '', category: 'Skills管理', page: 1, pageSize: 24, cache, transport: tr });
  check('S4 只出现在单字符 token 视图的行能被分类命中', skills.total === 5, JSON.stringify({ total: skills.total }));
  const after = tr.calls.slice(callsBefore);
  check('S4 分类查询不再重打窗口页（快路只允许 PageSize=1 轻探测）', after.every((c) => c.size === 1) && after.length <= 2, JSON.stringify(after.slice(0, 6)));
}

console.log('\n── S5 视图步失败不谎称扫完、下轮重试 ──');
{
  const { cache, tr } = await boot('s5', { failView: 'z' });
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const st = await modelScopeCatalogStats(cache);
  check('S5 失败视图不写完成态（轮数上限内扫不完）', swept !== true, 'swept=' + swept + ' rounds=' + guard);
  check('S5 缺口如实计入 stats.gap', Number(st.gap) > 0, JSON.stringify(st));
}

console.log('\n── S6 缺口话术（不许谎称差额只是新品）──');
{
  const { cache, tr } = await boot('s6');
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const st = await modelScopeCatalogStats(cache);
  check('S6 扫完后 rows 仍少于声明 ⇒ stats 暴露缺口', st.done === true && Number(st.rows) < DECLARED && Number(st.gap) === DECLARED - Number(st.rows), JSON.stringify(st));
  const h = await searchModelScope({ query: '', category: '监控', page: 1, pageSize: 24, cache, transport: tr });
  const hint = String(h.hint || '');
  check('S6 缺口话术给出差额条数', /\d/.test(hint) && hint.includes('还差'), hint.slice(0, 140));
  check('S6 缺口话术不许称「已取尽」', !/已取尽/.test(hint), hint.slice(0, 140));
  check('S6 缺口话术不许把差额归因成新上架', !/新上架/.test(hint), hint.slice(0, 140));
  check('S6 缺口话术不许用「暂时取不到」的逃避断语', !/暂时取不到/.test(hint), hint.slice(0, 140));
}

console.log('\n── S7 词未取尽时不越权扫视图 ──');
{
  const cache = mkCache('s7');
  await seed(cache, 'modelscope:partition:v1', { ab: { total: 60000, page: 1, done: false, censused: true, depth: 0 }, z: { total: 5, page: 1, done: false, censused: true, depth: 0 } });
  await seed(cache, 'modelscope:catalog:v1', { rows: BASE.slice(0, 100), savedAt: Date.now() });
  const tr = makeViewTransport();
  const r = await pumpModelScopeCatalog(cache, { transport: tr, pagesPerWord: 2, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  check('S7 词表还在取时视图腿不动', r.pages > 0 && r.covPages === 0 && r.covNew === 0, JSON.stringify(r));
}

console.log('\n── S9 没有水位文件时不许当成扫完 ──');
{
  // 老缓存（视图腿从没跑过）与「跑过但没扫完」是两件事：前者必须沿用 0.5.211 钉死的 done 诚实支，
  // 绝不能在第二轮补取凭空出现时把话术改成「还在后台继续取」（stalled-coverage S1/S2 抓过这形）。
  const { cache, tr } = await boot('s9');
  const st = await modelScopeCatalogStats(cache);
  check('S9 无水位文件时 swept 为未知而非已扫完', st.swept === null, JSON.stringify(st));
  const h = await searchModelScope({ query: '', category: '监控', page: 1, pageSize: 24, cache, transport: tr });
  const hint = String(h.hint || '');
  check('S9 无水位时 done 话术保持既有诚实支', /已取尽/.test(hint) && !/还在后台/.test(hint), hint.slice(0, 140));
}

console.log('\n── S10 整轮零新增转 steady（不天天重烧 96 个视图）──');
{
  const cache = mkCache('s10');
  await seed(cache, 'modelscope:partition:v1', win());
  // 目录已含全部可取回行，但上游声明更高（那批到不了的残余）⇒ 视图腿会整轮跑完且零新增
  await seed(cache, 'modelscope:catalog:v1', { rows: [...BASE, ...A_ONLY, ...B_ONLY, ...C_ONLY].map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  const tr = makeViewTransport();
  let swept = false, guard = 0;
  while (!swept && guard < 20) { swept = (await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 })).covSwept; guard += 1; }
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('S10 扫完且零新增时水位转 steady', swept === true && cov && cov.steady === true, JSON.stringify({ swept, cov }));
}

console.log('\n── S11 已到声明值时不空扫 96 个视图 ──');
{
  // 目录行数已等于上游声明值 ⇒ 视图腿唯一的动作是一次 PageSize=1 轻探测，然后直接写 steady。
  // 少了这条判据，「有没有已知缺口」这个闸门可以随便拆掉而测试全绿（白烧上游 96 个整页请求）。
  const cache = mkCache('s11');
  await seed(cache, 'modelscope:partition:v1', win());
  const fill = [];
  for (let i = 0; i < DECLARED - ALLIDS.size; i++) fill.push(row('ofill', 'fill' + i, 1700000000 + i, '其他'));
  await seed(cache, 'modelscope:catalog:v1', { rows: [...BASE, ...A_ONLY, ...B_ONLY, ...C_ONLY, ...fill].map((r) => ({ ...r })), savedAt: Date.now() });
  await seed(cache, 'modelscope:tail:v1', { lastAt: Date.now() + 10 * 60 * 1000, pages: 1, new: 0, caughtUp: true });
  const tr = makeViewTransport();
  const r = await pumpModelScopeCatalog(cache, { transport: tr, maxPagesPerRound: 40, roundBudgetMs: 120000 });
  const bigCalls = tr.calls.filter((c) => c.size === 1000);
  check('S11 无已知缺口时一个视图整页都不打', bigCalls.length === 0 && r.covPages === 0, JSON.stringify({ big: bigCalls.length, covPages: r.covPages }));
  check('S11 无缺口时直接判扫完', r.covSwept === true, JSON.stringify(r));
  const cov = await cache.get('modelscope:coverage:v1', 10 * 60 * 1000);
  check('S11 无缺口时水位记 steady（下轮起连轻探测都省节奏）', cov && cov.swept === true && cov.steady === true, JSON.stringify(cov));
}

console.log('\n── S8 源码形状与登记 ──');
{
  const SRC = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'extra-sources.js'), 'utf8');
  check('S8 视图水位键常量在场', /const MS_COV_KEY = "modelscope:coverage:v1";/.test(SRC), 'missing');
  check('S8 每轮步数上限常量在场', /const MS_COV_PAGES_PER_ROUND = 8;/.test(SRC), 'missing');
  check('S8 视图步骤表在场', /function msCoverageSteps\(\)/.test(SRC), 'missing');
  check('S8 msFetchPage 支持升序出参且保留倒序字面', /Order: "asc"/.test(SRC) && /Sort: "GmtCreate", Order: "desc"/.test(SRC), 'missing');
  check('S8 stats 暴露 swept 与 gap', /out\.swept =/.test(SRC) && /out\.gap =/.test(SRC), 'missing');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  check('本套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-modelscope-view-sweep.mjs'), 'not hooked');
}

if (REDS.length) console.log('RED| ' + REDS.join(' | '));
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
