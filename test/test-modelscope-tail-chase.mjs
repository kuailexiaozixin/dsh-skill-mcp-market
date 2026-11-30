// 0.5.212 modelscope 取尽后的「新品追尾腿」（sk102 真上游取证定形）
// 取证逐字（C:\Users\Public\dsh-scratch\sk101\sk102.out，job pwsh-5fa53b59477648b1）：
//   T2 descTotal=89219 defaultTotal=89219 headSame=false      ⇒ 倒序是同一集合的另一视图
//   T3 descP1 n=1000 missingInCatalog=9 newestStamp=1796033769 catalogMax=1795946352
//                                                          ⇒ 新品只在创建时间倒序头部
//   T5 p2/p3/p4 newToCatalog=0/1/0                          ⇒ 每轮取 1–2 页即收敛
//   T1 desc p30 => ERR HTTP 500                             ⇒ 倒序同样受 30,000 硬窗，只取头部
//   T4 q=ma descTotal=32767 descIsDescOrder=true            ⇒ Query 与 Sort 同时被理睬
// 词已取尽时泵的词循环整轮空转（msSlotDone 全 continue），所以这条腿必须跑在词循环之外，
// 否则真机 done=true 的目录永远不再增长 —— 那正是 m43649 第 4 条禁的「提示后停手」。
import fs from 'node:fs';
import path from 'node:path';
import { makeCache } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

let passed = 0, failed = 0;
const REDS = [];
function check(name, ok, why) {
  if (ok) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; REDS.push(name + ' :: ' + why); console.log('  FAIL ' + name + ' :: ' + why); }
}
const mod = await import('../src/extra-sources.js');
const soft = (name) => {
  if (typeof mod[name] !== 'function') { check(name + ' 已导出', false, 'missing export'); return () => ({ __missing: true }); }
  return mod[name];
};
let n = 0;
const mkCache = () => makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-mstail-' + (++n) + '-')));
const WINDOW = 30000;
const ident = (r) => String(r.Path || '') + '|' + String(r.Name || '');
const mkRow = (p, name, l1, stamp) => ({ Path: p, Name: name, DisplayName: name, Description: 'd-' + name, SourceURL: '', DownloadCount: 0, SourceStar: 0, GmtCreate: stamp || 1700000000, GmtModify: 1700000001, Tags: [], L1: { ChineseName: l1 } });

// 假上游：Sort 在场＝创建时间倒序视图（词尾追尾腿），否则＝该词默认序。
// 复刻硬窗（PageNumber*PageSize>30000 ⇒ HTTP 500），并记录每次请求供「不许翻到 p31」的锁。
function makeSplitTransport(corpus, opts = {}) {
  const log = { calls: [], tailCalls: [] };
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    const q = String(body.Query || '');
    const desc = Boolean(body.Sort);
    const key = desc ? '#newest' : q;
    (desc ? log.tailCalls : log.calls).push({ q, pg: body.PageNumber, size: body.PageSize, sort: body.Sort || '' });
    if (body.PageNumber * body.PageSize > WINDOW) throw new Error('ModelScope HTTP 500');
    if (opts.tailFail && desc) throw new Error('ModelScope HTTP 502');
    const all = corpus[key] || [];
    const start = (body.PageNumber - 1) * body.PageSize;
    const rows = all.slice(start, start + body.PageSize);
    return { ok: true, status: 200, json: async () => ({ Data: { SkillList: rows, TotalCount: opts.totals ? Number(opts.totals[key] ?? all.length) : all.length } }) };
  };
  transport.log = log;
  return transport;
}

// ── T1 取尽后仍追新品：新品并进目录，stats 行数增长 ─────────────────────
console.log('\n── T1 词已取尽仍追新品 ──');
{
  const cache = mkCache();
  const words = Array.from({ length: 500 }, (_, i) => mkRow('a' + i, 'na' + i, '开发工具', 1700000000 + i));
  const fresh = Array.from({ length: 9 }, (_, i) => mkRow('new' + i, 'nn' + i, '开发工具', 1796033769 - i));
  const corpus = { ab: words, '#newest': fresh };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  let guard = 0;
  let st = null;
  while (guard < 10) { st = await soft('modelScopeCatalogStats')(cache); if (st.done) break; await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  check('T1 夹具自证：词已整份取尽（done=true、500 行在手）', st.done === true && Number(st.rows) === 500, JSON.stringify(st));
  const before = Number(st.rows);
  const t = makeSplitTransport(corpus);
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: t });
  check('T1 取尽后本轮真打了追尾腿（tailPages>=1）', Number(r && r.tailPages) >= 1, JSON.stringify(r));
  const st2 = await soft('modelScopeCatalogStats')(cache);
  check('T1 新品被并进目录（+9 行）', Number(st2.rows) === before + 9, JSON.stringify({ before, after: st2.rows, ret: r }));
  check('T1 追尾腿不打默认序整份重取（词循环不空转）', t.log.calls.filter((c) => c.size === 1000).length === 0, JSON.stringify(t.log.calls));
}

// ── T2 收敛：某页零新行 ⇒ 立刻停，不再多打一页 ─────────────────────────
console.log('\n── T2 零新行即收敛 ──');
{
  const cache = mkCache();
  // 倒序头部全是已知行（整页 1000 行无一新增）⇒ 追尾腿必须一页就收，不许照翻上限烧上游。
  const words = Array.from({ length: 1000 }, (_, i) => mkRow('a' + i, 'na' + i, '监控', 1700000000 + i));
  const corpus = { ab: words, '#newest': words.slice() };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  let guard = 0;
  let st = null;
  while (guard < 10) { st = await soft('modelScopeCatalogStats')(cache); if (st.done) break; await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  const t = makeSplitTransport(corpus);
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: t });
  check('T2 首轮追尾只打 1 页（该页全是已知行）', Number(r && r.tailPages) === 1, JSON.stringify(r) + ' tailCalls=' + t.log.tailCalls.length);
  check('T2 零新行 ⇒ tailCaughtUp=true', r && r.tailCaughtUp === true, JSON.stringify(r));
  check('T2 追尾腿请求的都是第 1 页且带 Sort', t.log.tailCalls.every((c) => c.pg === 1 && c.sort === 'GmtCreate'), JSON.stringify(t.log.tailCalls));
}

// ── T3 头部页有新行 ⇒ 继续追第 2 页（上限内）──────────────────────────
console.log('\n── T3 有新行则续追 ──');
{
  const cache = mkCache();
  const words = Array.from({ length: 200 }, (_, i) => mkRow('a' + i, 'na' + i, '科研工具', 1700000000 + i));
  const page1 = Array.from({ length: 1000 }, (_, i) => mkRow('p1-' + i, 'x' + i, '科研工具', 1796000000 + i));
  const page2 = Array.from({ length: 1000 }, (_, i) => mkRow('p2-' + i, 'y' + i, '科研工具', 1795000000 + i));
  const corpus = { ab: words, '#newest': page1.concat(page2) };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  let guard = 0;
  let st = null;
  while (guard < 10) { st = await soft('modelScopeCatalogStats')(cache); if (st.done) break; await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  const t = makeSplitTransport(corpus);
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: t });
  check('T3 第 1 页有新行 ⇒ 续打第 2 页', Number(r && r.tailPages) === 2, JSON.stringify(r) + ' calls=' + JSON.stringify(t.log.tailCalls));
  check('T3 续追把两页新品都并进目录', (await soft('modelScopeCatalogStats')(cache)).rows === 200 + 2000, JSON.stringify(await soft('modelScopeCatalogStats')(cache)));
  check('T3 追尾页数不超上限（永不请求 p3 之后）', t.log.tailCalls.every((c) => c.pg <= 2), JSON.stringify(t.log.tailCalls.map((c) => c.pg)));
}

// ── T4 跨页去重：同一行出现两次只计一次 ────────────────────────────────
console.log('\n── T4 追尾去重 ──');
{
  const cache = mkCache();
  const dup = [mkRow('d1', 'dup', '其他', 1796000000), mkRow('d2', 'dup2', '其他', 1796000001)];
  const corpus = { ab: [mkRow('a1', 'w1', '其他', 1700000000)], '#newest': dup.concat(dup) };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 });
  await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus) });
  const st = await soft('modelScopeCatalogStats')(cache);
  check('T4 unique===rows（追尾腿不塞重复行）', Number(st.unique) === Number(st.rows), JSON.stringify(st));
  check('T4 目录含该新品', (await soft('modelScopeCatalogCategoryRows')(cache, '其他')).some((r) => ident(r) === 'd1|dup'), 'missing');
}

// ── T5 追尾失败：不谎称、不丢行、不算取尽 ─────────────────────────────
console.log('\n── T5 追尾腿失败 ──');
{
  const cache = mkCache();
  const words = Array.from({ length: 400 }, (_, i) => mkRow('a' + i, 'na' + i, '前端开发', 1700000000 + i));
  const corpus = { ab: words, '#newest': Array.from({ length: 50 }, (_, i) => mkRow('n' + i, 'nn' + i, '前端开发', 1796000000 + i)) };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  let guard = 0;
  let st = null;
  while (guard < 10) { st = await soft('modelScopeCatalogStats')(cache); if (st.done) break; await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus, { tailFail: true }) });
  check('T5 追尾失败不谎称已收敛', r && r.tailCaughtUp !== true, JSON.stringify(r));
  const st2 = await soft('modelScopeCatalogStats')(cache);
  check('T5 失败不丢已取回的 400 行', Number(st2.rows) === 400, JSON.stringify(st2));
  check('T5 失败后下一轮仍继续追（绝不因失败停手）', (await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus) })).tailPages >= 1, 'no retry');
}

// ── T6 间隔门 + 幂等：一轮追过就不在间隔内重打 ────────────────────────
console.log('\n── T6 间隔与幂等 ──');
{
  const cache = mkCache();
  const words = Array.from({ length: 250 }, (_, i) => mkRow('a' + i, 'na' + i, '其他', 1700000000 + i));
  const fresh = Array.from({ length: 12 }, (_, i) => mkRow('n' + i, 'nn' + i, '其他', 1796000000 + i));
  const corpus = { ab: words, '#newest': fresh };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  let guard = 0;
  let st = null;
  while (guard < 10) { st = await soft('modelScopeCatalogStats')(cache); if (st.done) break; await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus) });
  const st1 = await soft('modelScopeCatalogStats')(cache);
  check('T6 首轮追尾把 12 行新品并入', Number(st1.rows) === 262, JSON.stringify(st1));
  const t2 = makeSplitTransport(corpus);
  await soft('pumpModelScopeCatalog')(cache, { transport: t2 });
  check('T6 间隔内不重打上游（不空转烧上游）', t2.log.tailCalls.length === 0, JSON.stringify(t2.log.tailCalls));
  // 把水位推到间隔之外 ⇒ 必须再打（持续取全，不许永久停手）
  const tl = await cache.get('modelscope:tail:v1', 90 * 24 * 3600 * 1000);
  check('T6 追尾水位单独落盘且不进分区表（done 不被污染）', Boolean(tl) && Number(tl.lastAt) > 0, JSON.stringify(tl));
  await cache.put('modelscope:tail:v1', Object.assign({}, tl, { lastAt: Date.now() - 3600 * 1000 }));
  const t3 = makeSplitTransport(corpus);
  const r3 = await soft('pumpModelScopeCatalog')(cache, { transport: t3 });
  check('T6 间隔过后仍会再追（永不因「已收敛」停手）', Number(r3.tailPages) >= 1, JSON.stringify(r3));
  const st3 = await soft('modelScopeCatalogStats')(cache);
  check('T6 再追不重复计同一新品（幂等）', Number(st3.rows) === 262, JSON.stringify(st3));
  const stTbl = await soft('modelScopePartitionTable')(cache);
  check('T6 分区表未被塞非词键（否则会污染 done 判定）', Object.keys(stTbl).join(',') === 'ab', Object.keys(stTbl).join(','));
}

// ── T7 轮次预算保护：词把预算吃光时本轮不打追尾 ────────────────────────
console.log('\n── T7 轮次预算 ──');
{
  const cache = mkCache();
  const big = Array.from({ length: 12000 }, (_, i) => mkRow('a' + i, 'na' + i, '代码质检', 1700000000 + i));
  const corpus = { ab: big, '#newest': [mkRow('n1', 'nn1', '代码质检', 1796000000)] };
  await soft('warmModelScopePartition')(cache, { transport: makeSplitTransport(corpus), words: ['ab'] });
  const t = makeSplitTransport(corpus);
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: t, pagesPerWord: 2, maxPagesPerRound: 2 });
  check('T7 本轮 2 页全给词 ⇒ 追尾腿不越权', Number(r.tailPages) === 0, JSON.stringify(r) + ' tail=' + t.log.tailCalls.length);
  const r2 = await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 2, maxPagesPerRound: 2 });
  check('T7 词仍未取尽时预算有余也不误标 done', (await soft('modelScopeCatalogStats')(cache)).done === false, 'premature done');
  let guard = 0;
  let st = null;
  while (guard < 20) { st = await soft('modelScopeCatalogStats')(cache); if (st.done) break; await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  check('T7 词取尽后追尾腿才补新品（12,011 行）', Number(st.rows) === 12000, JSON.stringify(st) + ' guard=' + guard);
  const r3 = await soft('pumpModelScopeCatalog')(cache, { transport: makeSplitTransport(corpus) });
  check('T7 取尽后下一轮补进那 1 行新品', Number(r3.tailPages) >= 1 && (await soft('modelScopeCatalogStats')(cache)).rows === 12001, JSON.stringify(r3));
}

// ── T8 形状锁（生产码形状，别家等价实现不误伤）──────────────────────
console.log('\n── T8 源码形状 ──');
{
  const SRC = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'extra-sources.js'), 'utf8');
  check('T8 追尾水位键常量在场', /const MS_TAIL_KEY = "modelscope:tail:v1";/.test(SRC), '(无该常量)');
  check('T8 间隔常量在场（默认 15 分钟）', /const MS_TAIL_INTERVAL_MS = 15 \* 60 \* 1000;/.test(SRC), '(无该常量)');
  check('T8 每轮追尾页数上限在场', /const MS_TAIL_PAGES_PER_ROUND = 2;/.test(SRC), '(无该常量)');
  check('T8 msFetchPage 收 sort 入参并带 Sort/Order 出参', /sort = ""/.test(SRC) && /Sort: "GmtCreate", Order: "desc"/.test(SRC), '(无该形)');
  check('T8 泵返回值带 tailPages/tailNew', /return \{ pages, rows: newRows, tailPages, tailNew/.test(SRC), '(返回值缺字段)');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  check('本套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-modelscope-tail-chase.mjs'), 'not hooked');
}

if (REDS.length) console.log('RED| ' + REDS.join(' | '));
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
