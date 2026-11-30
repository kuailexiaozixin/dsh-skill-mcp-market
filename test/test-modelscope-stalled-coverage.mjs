// test-modelscope-stalled-coverage.mjs —— 0.5.211 modelscope 话术门「后台已取尽」支
// 真机坐实的缺陷（sk101e/sk101f，C:/Users/Public/dsh-scratch/sk101）：分区表 done=true
// （136 词全部窗口内取尽）之后，话术门只有「还在后台继续取」（仅 pending>0 时播）与
// 「其余暂时取不到」（终点断语）两档——done 之后那档根本不存在。于是真机每一页都播
// 「ModelScope 分类在已取回的 30,423 行里筛出（该源目录共 89,219 条，其余暂时取不到）」：
// 后台明明取尽了，却永远挂着「暂时取不到」的悬置。调度令（m50903 第4条）拒绝谎报——
// 「暂时取不到」在取尽态就是谎报（没有任何机制会再把它取到，除非等 30 天 TTL 重建）。
// 本套件锁：①排序态 done 且 rows<total ⇒ 如实「已取尽」形，禁止「还在后台」「取不到」；
// ②分类态同形；③取尽差额如实报数（N 行在手 vs 共 M 条）；④未完态「还在后台继续取」
// 照旧（P7b 护栏）；⑤rowsFull「已到齐」照旧；⑥无后台终点断语照旧（P7b:262 护栏）；
// ⑦零工程词；⑧源码形状锁（done 支在场、msBgDone 变量在场）。
import fs from 'node:fs';
import path from 'node:path';
import { makeCache } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

let passed = 0; let failed = 0;
const check = (n, cond, d) => { if (cond) { passed += 1; console.log('  OK ' + n); } else { failed += 1; console.log('  FAIL ' + n + (d === undefined ? '' : ' [' + String(d).slice(0, 220) + ']')); } };
const mod = await import('../src/extra-sources.js');
const mkCache = (n) => makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-msstall-' + n + '-')));
const ident = (p, n) => p + '|' + n;
const mkRow = (p, n, l1, downloads) => ({ Path: p, Name: n, DisplayName: n, Description: 'd-' + n, SourceURL: '', DownloadCount: downloads || 0, SourceStar: 0, GmtCreate: '2026-01-01', GmtModify: '2026-01-02', Tags: [], L1: { ChineseName: l1 } });
const WINDOW = 30000;

// 假上游（与 test-modelscope-partition.mjs 同形：硬窗 + totals 覆盖）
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

// 直写分区表：doneWords 全部取尽、pendingWords 里一个「有 total 未取」的活槽
// （槽形与 warmModelScopePartition 落盘逐字一致；msSlotDone 只看 done/split，
// pump :2187 的重开闸不影响本套件——我们不跑泵，只跑 searchModelScope 话术门）
async function seedTable(cache, doneCount, pendingCount) {
  const t = {};
  for (let i = 0; i < doneCount; i += 1) t['d' + i] = { total: 10 + i, page: 2, done: true, censused: true, depth: 0, lastAt: Date.now() };
  for (let i = 0; i < pendingCount; i += 1) t['p' + i] = { total: 5000, page: 1, done: false, censused: true, depth: 0, lastAt: Date.now() };
  await cache.put('modelscope:partition:v1', t);
  return t;
}
async function seedCatalog(cache, rows) {
  // cache.put 自己包 {at,value}，这里只交 value 本体（0.5.208 起反复踩过：多包一层
  // 会让 msLoadCatalog 读到 undefined，目录并入腿整个失效、话术假数）
  await cache.put('modelscope:catalog:v1', { rows });
}

const ENG = /Query|PageNumber|PageSize|窗口|30000|30,000|词表|分区|resume|TTL|缓存|泵/;

// ── S1 排序态：后台取尽但行仍少于上游 total ⇒ 如实「已取尽」，禁两种谎 =====
{
  console.log('\n── S1 排序态 done 支 ──');
  const cache = mkCache('s1');
  await seedTable(cache, 8, 0);
  const cat = []; for (let i = 0; i < 60; i += 1) cat.push(mkRow('c', 'sk' + i, '开发工具', i));
  await seedCatalog(cache, cat);
  const tr = makeTransport({ '': cat.slice(0, 20) }, { totals: { '': 90 } });
  const r = await mod.searchModelScope({ query: '', page: 1, pageSize: 24, cache, sort: 'downloadCount', transport: tr });
  check('S1 夹具自证：行少于 total 且后台已取尽', r.total === 90 && r.items.length < 90, JSON.stringify({ total: r.total, items: r.items.length }));
  check('S1 排序 done 话术如实报在手行数与目录总数', /已取尽/.test(r.hint || '') && /60/.test(r.hint || '') && /90/.test(r.hint || ''), r.hint);
  check('S1 排序 done 不许说「还在后台继续取」', !/还在后台|继续取|接着取/.test(r.hint || ''), r.hint);
  check('S1 排序 done 不许说「取不到」', !/取不到/.test(r.hint || ''), r.hint);
  check('S1 排序 done 零工程词', r.hint && !ENG.test(r.hint), r.hint);
}

// ── S2 分类态：真机 30,423/89,219 形 ⇒ 同支，本类实测保留 =================
{
  console.log('\n── S2 分类态 done 支 ──');
  const cache = mkCache('s2');
  await seedTable(cache, 8, 0);
  const cat = []; for (let i = 0; i < 40; i += 1) cat.push(mkRow('c', 'doc' + i, '开发工具', i));
  for (let i = 0; i < 60; i += 1) cat.push(mkRow('c', 'other' + i, '市场推广', i));
  await seedCatalog(cache, cat);
  const tr = makeTransport({ '': cat.slice(0, 10) }, { totals: { '': 89219 } });
  const r = await mod.searchModelScope({ query: '', page: 1, pageSize: 24, cache, category: '开发工具', transport: tr });
  check('S2 夹具自证：本类实测=40 行（该类全量）', r.total === 40 && r.items.length === 24, JSON.stringify({ total: r.total, items: r.items.length }));
  check('S2 分类 done 话术如实：已取尽 + 共 89,219 + 本类实测', /已取尽/.test(r.hint || '') && /89219|89,219/.test(r.hint || '') && /本类实测\s*40/.test(r.hint || ''), r.hint);
  check('S2 分类 done 不许说「还在后台继续取」', !/还在后台|继续取|接着取/.test(r.hint || ''), r.hint);
  check('S2 分类 done 不许说「取不到」', !/取不到/.test(r.hint || ''), r.hint);
  check('S2 分类 done 零工程词', r.hint && !ENG.test(r.hint), r.hint);
}

// ── S3 未完态：pending>0 ⇒ 「还在后台继续取」照旧（P7b 护栏不得破）========
{
  console.log('\n── S3 未完态回归 ──');
  const cache = mkCache('s3');
  await seedTable(cache, 8, 2);
  const cat = []; for (let i = 0; i < 60; i += 1) cat.push(mkRow('c', 'sk' + i, '开发工具', i));
  await seedCatalog(cache, cat);
  const tr = makeTransport({ '': cat.slice(0, 20) }, { totals: { '': 90 } });
  const r = await mod.searchModelScope({ query: '', page: 1, pageSize: 24, cache, sort: 'downloadCount', transport: tr });
  check('S3 pending>0 仍播「还在后台继续取」', /还在后台继续取/.test(r.hint || ''), r.hint);
  check('S3 pending>0 不说「已取尽」', !/已取尽/.test(r.hint || ''), r.hint);
}

// ── S4 rowsFull 已到齐形照旧（msRowsFull 优先于 done 支）===================
{
  console.log('\n── S4 rowsFull 回归 ──');
  const cache = mkCache('s4');
  await seedTable(cache, 8, 0);
  const cat = []; for (let i = 0; i < 90; i += 1) cat.push(mkRow('c', 'sk' + i, '开发工具', i));
  await seedCatalog(cache, cat);
  const tr = makeTransport({ '': cat.slice(0, 90) }, { totals: { '': 90 } });
  const r = await mod.searchModelScope({ query: '', page: 1, pageSize: 24, cache, sort: 'downloadCount', transport: tr });
  // 行够 total 时整个话术块不进（:2545 的进支条件是 total > rows.length）——「不谎报」＝
  // 要么播「已到齐」要么干脆不播；这里锁的是绝不播两种谎。
  check('S4 rows>=total 不播 done 差额形', !r.hint || /已到齐|已取齐/.test(r.hint), r.hint);
  check('S4 行够 total 零谎报词', !/取不到|还在后台|已取尽/.test(r.hint || ''), r.hint);
}

// ── S5 无后台终点断语照旧（P7b:262 护栏）==================================
{
  console.log('\n── S5 无后台回归 ──');
  const cat = []; for (let i = 0; i < 40; i += 1) cat.push(mkRow('c', 'doc' + i, '开发工具', i));
  const tr = makeTransport({ '': cat.slice(0, 10) }, { totals: { '': 89219 } });
  const r = await mod.searchModelScope({ query: '', page: 1, pageSize: 24, cache: undefined, category: '开发工具', transport: tr });
  check('S5 无缓存仍播「取不到」+「已取回的」', /取不到/.test(r.hint || '') && /已取回的/.test(r.hint || ''), r.hint);
  check('S5 无缓存不许播「已取尽」', !/已取尽/.test(r.hint || ''), r.hint);
}

// ── S6 源码形状锁（话术门两支都有 done 支）================================
{
  console.log('\n── S6 源码形状 ──');
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../src/extra-sources.js'), 'utf8');
  check('S6 msBgDone 变量在场', /msBgDone/.test(src), '');
  const depthBranch = /msBgDone[\s\S]{0,400}已取尽/.test(src);
  const catBranch = /msBgDone[\s\S]{0,900}已取尽[\s\S]{0,400}本类实测/.test(src) || /已取尽[\s\S]{0,200}本类实测/.test(src);
  check('S6 排序话术有 done 支（msBgDone→已取尽）', depthBranch, 'no');
  check('S6 分类话术有 done 支（保留本类实测）', catBranch, 'no');
}

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
