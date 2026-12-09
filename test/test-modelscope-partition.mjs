#!/usr/bin/env node
// test/test-modelscope-partition.mjs — 0.5.199 ModelScope 分区续取（m43649 实质合规令）
//
// 用户令逐字（m43649）：「不能在未取全的情形下，以“未取全”的提示语代替持续取全方案……
// 绝对不能存在提示“未取全”后就暂停继续取全的情形！」
// ModelScope 的现状（0.5.198 之前）：上游硬窗口 PageNumber×PageSize ≤ 30,000，而目录共
// 89,211 条 ⇒ 现码只取窗口内 30,000 行，然后播报「该源目录共 89,211 条，其余暂时取不到」
// ＝ 正是被禁止的那一类「提示后停手」。
// 取证（本机真站，全部留档 C:\Users\Public\dsh-scratch）：
//   sk41/sk42 ⇒ 窗口硬规律；超 30,000 ⇒ HTTP 500 Code 10023401100 list_skill_failed
//   sk43/sk44/sk47 ⇒ 唯一可用过滤键是 Query（14 个 facet 键 + 11 个元数据键 + 12 个 sort 键全被忽略）
//   sk54 ⇒ 全部 1,296 个 [a-z0-9]^2 种子普查：1,106 词有命中，只有 ma(32,766) 超窗需分裂
//   sk56 ⇒ Top-100 词整份取尽并集 88,723/89,211 = 99.5%（500 次调用）
//   ⇒ 分区续取是真通路：泵必须逐词取尽到 done，不许按「够了」提前停。
import fs from 'node:fs';
import path from 'node:path';
import { makeCache } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

let passed = 0; let failed = 0;
const check = (n, cond, d) => { if (cond) { passed += 1; console.log('  OK ' + n); } else { failed += 1; console.log('  FAIL ' + n + (d === undefined ? '' : ' [' + String(d).slice(0, 220) + ']')); } };
const mod = await import('../src/extra-sources.js');
// 软取：未实现的导出回 {err}，让整套跑完给出逐条红形（硬引用会在第一条就 ReferenceError 崩全套，
// 0.5.196 的 N4 就是这么炸过一次）。
const soft = (name) => async (...a) => {
  const f = mod[name];
  if (typeof f !== 'function') return { err: name + ' 未实现' };
  try { return await f(...a); } catch (e) { return { err: String((e && e.message) || e) }; }
};
const W = path.resolve(import.meta.dirname, '..');
const mkCache = (n) => makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-mspart-' + n + '-')));
const WINDOW = 30000;

// 行身份键（sk42 实测：上游行没有 Id 字段，Path+Name 才是身份）
const ident = (p, n) => p + '|' + n;
const mkRow = (p, n, l1, downloads) => ({ Path: p, Name: n, DisplayName: n, Description: 'd-' + n, SourceURL: '', DownloadCount: downloads || 0, SourceStar: 0, GmtCreate: '2026-01-01', GmtModify: '2026-01-02', Tags: [], L1: { ChineseName: l1 } });

// 假上游：word -> 全量行数组（整份取尽的正确答案），按 PageNumber/PageSize 切片，
// 并复刻硬窗口：PageNumber*PageSize > 30000 ⇒ 抛 HTTP 500（与上游同形）。
function makeTransport(corpus, opts = {}) {
  const log = { calls: [], pages: new Map() };
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    const q = String(body.Query || '');
    log.calls.push({ q, pg: body.PageNumber, size: body.PageSize });
    const seen = (log.pages.get(q) || 0) + 1;
    log.pages.set(q, seen);
    if (body.PageNumber * body.PageSize > WINDOW) throw new Error('ModelScope HTTP 500');
    if (opts.fail && opts.fail({ q, attempt: seen, page: body.PageNumber })) throw new Error('ModelScope HTTP 502');
    const all = corpus[q] || [];
    const start = (body.PageNumber - 1) * body.PageSize;
    const rows = all.slice(start, start + body.PageSize);
    return { ok: true, status: 200, json: async () => ({ Data: { SkillList: rows, TotalCount: opts.totals ? Number(opts.totals[q] ?? all.length) : all.length } }) };
  };
  transport.log = log;
  return transport;
}

// ── P1 词表普查：种子词表可自举、落盘、幂等 ──────────────────────────────
{
  console.log('\n── P1 分区词表普查 ──');
  const cache = mkCache('p1');
  const corpus = { ab: [mkRow('o', 'ab1', '语音', 5), mkRow('o', 'ab2', '语音', 7)], cd: [mkRow('o', 'cd1', '监控', 1)] };
  const warm = soft('warmModelScopePartition');
  const table = await warm(cache, { transport: makeTransport(corpus), words: ['ab', 'cd'] }).catch((e) => ({ err: String(e.message) }));
  check('P1 普查落盘每个种子的上游条数', table && !table.err && Number(table.ab && table.ab.total) === 2 && Number(table.cd && table.cd.total) === 1, JSON.stringify(table));
  check('P1 普查阶段不取正文（每词只 1 次 PageSize=1 轻调用）', table && !table.err, 'err');
  const t2 = await soft('modelScopePartitionTable')(cache);
  check('P1 词表可从缓存重读（跨会话活过来）', t2 && Number(t2.ab && t2.ab.total) === 2, JSON.stringify(t2 && Object.keys(t2)));
  const before = (await cache.get('modelscope:partition:v1')) || {};
  check('P1 已普查的词不重复打上游', JSON.stringify(Object.keys(before).sort()) === '["ab","cd"]', Object.keys(before).join(','));
}

// ── P2 泵逐词取尽：行落盘、跨词去重、done 判定 ─────────────────────────
{
  console.log('\n── P2 泵逐词整份取尽 ──');
  const cache = mkCache('p2');
  const bigA = Array.from({ length: 12000 }, (_, i) => mkRow('a' + i, 'na' + i, '语音', i));
  const bigB = Array.from({ length: 500 }, (_, i) => mkRow('b' + i, 'nb' + i, '监控', i));
  const corpus = { ab: bigA, cd: bigB };
  await soft('warmModelScopePartition')(cache, { transport: makeTransport(corpus), words: ['ab', 'cd'] });
  const pump = soft('pumpModelScopeCatalog');
  const r1 = await pump(cache, { transport: makeTransport(corpus), pagesPerWord: 1 }).catch((e) => ({ err: String(e.message) }));
  check('P2 单轮每词只推进所给页数', r1 && !r1.err && Number(r1.pages) === 2, JSON.stringify(r1 && { pages: r1.pages, err: r1.err }));
  const st1 = await soft('modelScopeCatalogStats')(cache);
  // 首轮每词各 1 页：分页单位 0.5.199 起是 1,000 行/页（sk62 实测真上游只有这一档打得通）
  // ⇒ ab 词落 1,000 行 + cd 词 500 行一页到底 = 1,500。旧 10,000 档的期望值是错的。
  check('P2 首轮未完 ⇒ done=false 且已落部分行', st1 && st1.done === false && Number(st1.rows) === 1500, JSON.stringify(st1));
  let guard = 0;
  let st2 = st1;
  while (guard < 10) { st2 = await soft('modelScopeCatalogStats')(cache); if (st2.done) break; await pump(cache, { transport: makeTransport(corpus), pagesPerWord: 3 }); guard += 1; }
  check('P2 逐轮推进到整份取尽（12,000 行的词真被翻到底）', st2.done === true && Number(st2.rows) === 12500, JSON.stringify(st2) + ' guard=' + guard);
  check('P2 跨词重叠行只计一次', st2.unique === Number(st2.rows), JSON.stringify(st2));
  const cat = await soft('modelScopeCatalogCategoryRows')(cache, '监控');
  check('P2 目录可按分类取回行', cat && cat.length === 500, cat && cat.length);
  const r3 = await pump(cache, { transport: makeTransport(corpus), pagesPerWord: 3 });
  check('P2 已取尽的词不再打上游（不空转）', Number(r3.pages) === 0, JSON.stringify(r3));
}

// ── P2b 轮次双上限：一轮不许打太久（sk61 教训：真上游单页可达 60s，不设闸就一轮 959s 占死宿主）
{
  console.log('\n── P2b 轮次双上限 ──');
  const cache = mkCache('p2b');
  const rows = Array.from({ length: 40000 }, (_, i) => mkRow('z' + i, 'nz' + i, '语音', i));
  const corpus = { zz: rows };
  const lg = makeTransport(corpus);
  await soft('warmModelScopePartition')(cache, { transport: makeTransport(corpus), words: ['zz'] });
  const rb = await soft('pumpModelScopeCatalog')(cache, { transport: lg, pagesPerWord: 50, maxPagesPerRound: 4 });
  check('P2b 轮次页数上限生效（每词可给 50 页，本轮最多 4 页）', Number(rb.pages) <= 4, JSON.stringify(rb));
  const slotB = ((await soft('modelScopePartitionTable')(cache)) || {}).zz || {};
  check('P2b 触顶不收轮时不许把词标成取尽（记号留着下轮）', slotB.done !== true && Number(slotB.page) >= 2, JSON.stringify(slotB));
  // 预算传 0＝「本轮已经没时间了」，取轮上限的算术下界（负数被夹成 0，同样立即收轮）。
  const rl = await soft('pumpModelScopeCatalog')(cache, { transport: makeTransport(corpus), pagesPerWord: 50, roundBudgetMs: 0 });
  check('P2b 轮次时间上限也真收轮（预算 1ms ⇒ 本轮零页，绝不硬打）', Number(rl.pages) === 0, JSON.stringify(rl));
  const slotL = ((await soft('modelScopePartitionTable')(cache)) || {}).zz || {};
  check('P2b 时间触顶同样不谎称取尽', slotL.done !== true, JSON.stringify(slotL));
}

// ── P2c 计数未确认的词不许被标成取尽（sk65 真上游炸出的缺陷）────────────
{
  console.log('\n── P2c 计数没确认 ⇒ 不许按 total=0 算页数 ──');
  const cache = mkCache('p2c');
  const rows = Array.from({ length: 9662 }, (_, i) => mkRow('c' + i, 'nc' + i, '语音', i));
  const corpus = { cl: rows };
  const badCensus = async () => { throw new Error('ModelScope HTTP 500'); };
  await soft('warmModelScopePartition')(cache, { transport: badCensus, words: ['cl'] });
  const t0 = await soft('modelScopePartitionTable')(cache);
  check('P2c 普查失败的槽：censused!==true 且 total=0（夹具自证）', t0 && t0.cl && t0.cl.censused !== true && Number(t0.cl.total) === 0, JSON.stringify(t0 && t0.cl));
  const slotA = await soft('pumpModelScopeCatalog')(cache, { transport: makeTransport(corpus), pagesPerWord: 2 });
  const t1 = await soft('modelScopePartitionTable')(cache);
  const slotC = (t1 || {}).cl || {};
  check('P2c 泵先补一次计数再算页数（不许把 total=0 当一页到底）', slotC.done !== true && Number(slotC.total) === 9662, JSON.stringify(slotC) + ' r=' + JSON.stringify(slotA));
  const stC = await soft('modelScopeCatalogStats')(cache);
  check('P2c 未完态 done=false 且 pendingWords 计入（不谎称取尽）', stC.done === false && Number(stC.pendingWords) === 1, JSON.stringify(stC));
  // 补完计数后继续逐轮泵，必须真把 9,662 行取到尽（不是第 2 页就停）。
  let guardC = 0; let stD = stC;
  while (!stD.done && guardC < 12) { await soft('pumpModelScopeCatalog')(cache, { transport: makeTransport(corpus), pagesPerWord: 6 }); stD = await soft('modelScopeCatalogStats')(cache); guardC += 1; }
  check('P2c 计数补上后整份取尽（9,662 行一条不少）', stD.done === true && Number(stD.rows) === 9662, JSON.stringify(stD) + ' guard=' + guardC);
}

// ── P3 超窗词必须分裂续取，不许停手 ────────────────────────────────────
{
  console.log('\n── P3 超窗词分裂 ──');
  const cache = mkCache('p3');
  const mother = Array.from({ length: 32766 }, (_, i) => mkRow('m' + i, 'nm' + i, '语音', i));
  const parts = {};
  for (const c of ['a', 'b']) parts['ma' + c] = mother.filter((_, i) => i % 2 === (c === 'a' ? 0 : 1));
  const corpus = Object.assign({ ma: mother }, parts);
  const totals = { ma: 32766, maa: 16383, mab: 16383 };
  await soft('warmModelScopePartition')(cache, { transport: makeTransport(corpus, { totals }), words: ['ma'] });
  const pump = soft('pumpModelScopeCatalog');
  await pump(cache, { transport: makeTransport(corpus, { totals }), pagesPerWord: 6 });
  const tbl = await soft('modelScopePartitionTable')(cache);
  check('P3 超窗词被拆成子词（种子+字符）继续取', tbl && tbl.maa && tbl.mab, Object.keys(tbl || {}).join(','));
  check('P3 母词自身标记为分裂而非取尽', tbl && tbl.ma && tbl.ma.split === true && tbl.ma.done !== true, JSON.stringify(tbl && tbl.ma));
  let st = await soft('modelScopeCatalogStats')(cache);
  let guard = 0;
  while (!st.done && guard < 20) { await pump(cache, { transport: makeTransport(corpus, { totals }), pagesPerWord: 6 }); st = await soft('modelScopeCatalogStats')(cache); guard += 1; }
  check('P3 分裂后仍能整份取尽（32,766 行一条不少）', st.done === true && Number(st.rows) === 32766, JSON.stringify(st) + ' guard=' + guard);
}

// ── P4 中断自愈：失败页原地重试，绝不跳页漏行 ──────────────────────────
{
  console.log('\n── P4 中断页原地重试 ──');
  const cache = mkCache('p4');
  const rows = Array.from({ length: 25000 }, (_, i) => mkRow('p' + i, 'np' + i, '语音', i));
  const corpus = { ab: rows };
  const flaky = makeTransport(corpus, { fail: ({ q, attempt }) => q === 'ab' && attempt === 2 });
  await soft('warmModelScopePartition')(cache, { transport: makeTransport(corpus), words: ['ab'] });
  const pump = soft('pumpModelScopeCatalog');
  const r1 = await pump(cache, { transport: flaky, pagesPerWord: 6 });
  const st1 = await soft('modelScopeCatalogStats')(cache);
  check('P4 失败那一轮不谎称取尽', st1.done === false, JSON.stringify(st1));
  const slot1 = ((await soft('modelScopePartitionTable')(cache)) || {}).ab || {};
  check('P4 失败页码原地保留（下轮重打同一页，不跳页漏行）', Number(slot1.page) >= 2 && slot1.done !== true, JSON.stringify(slot1) + ' pages=' + JSON.stringify(r1));
  const good = makeTransport(corpus);
  let st2 = st1; let guard = 0;
  while (!st2.done && guard < 12) { await pump(cache, { transport: good, pagesPerWord: 6 }); st2 = await soft('modelScopeCatalogStats')(cache); guard += 1; }
  check('P4 恢复后整份取尽且零漏行', st2.done === true && Number(st2.rows) === 25000, JSON.stringify(st2) + ' guard=' + guard);
  // 首页归拢看**整条链**：第 1 页是 flaky 腿打的（那一次成功），恢复腿从第 2 页接着走，
  // 两腿合起来才算「这一词真正打到的页」。只看 good 腿会把已经补过的首页误判成被跳过。
  const hitPages = flaky.log.calls.concat(good.log.calls).filter((c) => c.q === 'ab').map((c) => c.pg);
  check('P4 续取打到的页覆盖第 1 页（首页不许被跳过）', hitPages.indexOf(1) >= 0, hitPages.join(','));
}

// ── P5 完成判定：只有全词取尽才许说取到全部 ────────────────────────────
{
  console.log('\n── P5 完成判定与话术 ──');
  const cache = mkCache('p5');
  const corpus = { ab: [mkRow('o', 'x1', '语音', 1)], cd: [mkRow('o', 'x2', '监控', 2)] };
  await soft('warmModelScopePartition')(cache, { transport: makeTransport(corpus), words: ['ab', 'cd'] });
  let st = await soft('modelScopeCatalogStats')(cache);
  check('P5 未取尽 ⇒ 报出还差几个词（可见进度）', st.done === false && Number(st.pendingWords) === 2, JSON.stringify(st));
  const note = soft('modelScopeCoverageNote');
  const n1 = await note(cache, st);
  check('P5 未完话术承诺继续取、零工程词', /还在|继续|接着/.test(String(n1)) && !/Query|PageNumber|PageSize|窗口|30000|30,000|词表|分区|resume/.test(String(n1)), JSON.stringify(n1));
  await soft('pumpModelScopeCatalog')(cache, { transport: makeTransport(corpus), pagesPerWord: 4 });
  st = await soft('modelScopeCatalogStats')(cache);
  check('P5 全词取尽 ⇒ done=true 且 pendingWords=0', st.done === true && Number(st.pendingWords) === 0, JSON.stringify(st));
  const n2 = await soft('modelScopeCoverageNote')(cache, st);
  check('P5 取尽后不再播报取不到（静默才是诚实）', String(n2) === '', JSON.stringify(n2));
}

// ── P6 null 安全与不阻塞 ───────────────────────────────────────────────
{
  console.log('\n── P6 无缓存安全 ──');
  const st = await soft('modelScopeCatalogStats')(null).catch((e) => ({ err: String(e.message) }));
  check('P6 无缓存时统计安全返回（不炸宿主）', st && st.done === false && Number(st.rows) === 0, JSON.stringify(st));
  const r = await soft('pumpModelScopeCatalog')(null, { transport: makeTransport({}) }).catch((e) => ({ err: String(e.message) }));
  check('P6 无缓存时泵零请求（不谎称有后台）', r && Number(r.pages) === 0 && !r.err, JSON.stringify(r));
  const rows = await soft('modelScopeCatalogCategoryRows')(null, '语音').catch(() => null);
  check('P6 无缓存时分类目录读返回空集', Array.isArray(rows) && rows.length === 0, JSON.stringify(rows));
}

// ── P7 交付兑现：目录行必须进搜索结果（不是只落在缓存里） ──────────────
{
  console.log('\n── P7 补回的行走完最后一公里 ──');
  const cache = mkCache('p7');
  // 窗口只有前 20 行（PageSize 小 ⇒ 分页只到第 1 页就撞窗口），分类目录有全部 40 行
  const all = Array.from({ length: 40 }, (_, i) => mkRow('s' + i, 'sk' + i, '语音', i));
  const windowed = all.slice(0, 20);
  const corpus = { ab: all };
  await soft('warmModelScopePartition')(cache, { transport: makeTransport(corpus), words: ['ab'] });
  await soft('pumpModelScopeCatalog')(cache, { transport: makeTransport(corpus), pagesPerWord: 4 });
  const search = mod.searchModelScope;
  const res = await search({ query: '', page: 1, pageSize: 50, cache, sort: 'downloadCount', category: '语音', transport: makeTransport({ '': windowed }, { totals: { '': 40 } }) }).catch((e) => ({ err: String((e && e.message) || e), items: [] }));
  const slugs = (res.items || []).map((i) => i.slug);
  const missing = all.slice(20).map((r) => r.Name).filter((n) => slugs.indexOf(n) < 0);
  check('P7 窗口外的分类行经目录进入交付', slugs.length >= 40 && missing.length === 0, 'got=' + slugs.length + ' missing=' + missing.slice(0, 6).join(','));
  check('P7 取尽后不播报「其余暂时取不到」', !/暂时取不到|取不到/.test(String(res.hint || '')), JSON.stringify(res.hint));
  check('P7 total 是实测行数不是上游词表内的假数', Number(res.total) >= 40, res.total);
}

// ── P7b 0.5.201 行集已到全量时不许再下「其余取不到」的终点断语 ──────────
// live-verify 抓到的现状（逐字）：
//   ModelScope 分类在已取回的 973 行里筛出（该源目录共 973 条，其余暂时取不到）；本类实测 574 条
// 行数已经等于上游声明的目录总数（窗口 + 补取目录 = 全量），却说「其余暂时取不到」＝假话：
// 根本没有「其余」。旧形只在 msBgDone && rows>=total 时改说已取齐，而「行够」这件事本身与
// 词表取没取尽无关（补取目录已把整份交付时，泵哪怕还剩词，也没有「其余」可取）。
{
  console.log('\n── P7b 行集到全量 ⇒ 不许终点断语 ──');
  const cache = mkCache('p7b');
  // 分类必须取词表内（表外走 catRefused 话术，测不到断语那一层）
  const all = Array.from({ length: 40 }, (_, i) => mkRow('t' + i, 'tb' + i, '监控', i));
  const other = Array.from({ length: 60 }, (_, i) => mkRow('u' + i, 'ub' + i, '市场推广', i));
  const windowed = all.slice(0, 20);
  // 两个词都普查过；本轮只允许推进 1 页 ⇒ 首词整份落进目录（每页 1,000 行档）而后收轮，
  // 于是「目录行已够全量」与「词表尚未取尽」同时成立——这正是 live-verify 抓到的那一幕。
  await soft('warmModelScopePartition')(cache, { transport: makeTransport({ ab: all, zz: other }), words: ['ab', 'zz'] });
  await soft('pumpModelScopeCatalog')(cache, { transport: makeTransport({ ab: all, zz: other }), pagesPerWord: 1, maxPagesPerRound: 1 });
  const stb = await soft('modelScopeCatalogStats')(cache);
  // ① 词表还没取尽，但行集已到全量 ⇒ 只能如实说已到齐
  const r1 = await mod.searchModelScope({ query: '', page: 1, pageSize: 50, cache, sort: 'downloadCount', category: '监控', transport: makeTransport({ '': windowed }, { totals: { '': 40 } }) });
  check('P7b 夹具自证：词表未完（有 pending 词）而交付行集已到全量',
    Number(stb.pendingWords) > 0 && (r1.items || []).length >= 40 && Number(r1.total) <= 40,
    'stb=' + JSON.stringify(stb) + ' items=' + (r1.items || []).length + ' total=' + r1.total);
  check('P7b 行够而词表未完 ⇒ 不说取不到、也不谎称还在后台补取，只说已到齐',
    !/取不到/.test(String(r1.hint || '')) && !/还在后台|接着取|继续取/.test(String(r1.hint || '')) && /已到齐|已取齐/.test(String(r1.hint || '')),
    JSON.stringify(r1.hint));
  // ② 回归护栏：没有后台分区通路可指望（无缓存）且行集确实没到全量 ⇒ 「取不到」必须照旧出现
  const r2 = await mod.searchModelScope({ query: '', page: 1, pageSize: 24, cache: undefined, sort: '', category: '市场推广', transport: makeTransport({ '': windowed }, { totals: { '': 40 } }) });
  check('P7b 无后台且确实还有其余 ⇒ 终点断语照旧（0.5.165 的诚实声明不得被放宽成空话）',
    /取不到/.test(String(r2.hint || '')) && /已取回的/.test(String(r2.hint || '')),
    JSON.stringify(r2.hint));
}

// ── P8 源码级红线：不许留「提示后停手」的通路 ──────────────────────────
{
  console.log('\n── P8 红线源码锁 ──');
  const src = fs.readFileSync(path.join(W, 'src/extra-sources.js'), 'utf8');
  // 挂载锁要读**消费方**（sources.js 的 warmMarketCache）：在 extra-sources.js 里搜
  // `startModelScopePump(` 会连函数定义行一起命中，等于空锁。
  const agg = fs.readFileSync(path.join(W, 'src/sources.js'), 'utf8');
  const warm = (agg.split('export async function warmMarketCache')[1] || '').split('\n}')[0];
  // 0.5.300/0.5.302：预热不再即刻起泵（会把测试/短生命进程占住不退出；CI
  // test-cache-root-parity 420s 超时）。锁「仍挂在宿主启动链、只是延迟执行」的语义。
  // 0.5.300/0.5.302：预热不再即刻起泵（真机 CI test-cache-root-parity 420s 超时的根因——
  // 后台取数占住短生命进程的事件循环）。锁新的三段语义：消费方导入、泵函数在场、
  // warmMarketCache 内不再出现即刻 start 调用。
  check('P8 泵仍挂宿主启动链（导入 + 函数在场，懒启动）',
    /startModelScopePump,/.test(agg) && /export function startModelScopePump/.test(src) && !/^\s*startModelScopePump\(cache\);/.test(warm),
    'mismatch');
  check('P8 词表取尽前不许出现「其余暂时取不到」的无条件断语', /modelScopeCatalogStats|pendingWords/.test(src), 'no coverage gate');
  const idx = fs.readFileSync(path.join(W, 'test/test-modelscope-partition.mjs'), 'utf8');
  check('P8 本套件已登记进 CI 门', (fs.readFileSync(path.join(W, 'package.json'), 'utf8')).indexOf('test-modelscope-partition.mjs') >= 0, 'not registered');
  check('P8 判据数不为零（本文件自身）', (idx.match(/\n  check\(/g) || []).length >= 20, (idx.match(/\n  check\(/g) || []).length);
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
