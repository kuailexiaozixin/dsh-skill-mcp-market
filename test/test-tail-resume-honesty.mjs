#!/usr/bin/env node
// test-tail-resume-honesty.mjs — 0.5.227「还在后台补取」假承诺判据（用户 m58803 之问）。
//
// 缺陷形（真机三探针 sk186/sk187/sk188 定案）：src/sources.js 的逐类取数在**问上游之前**就用
// 「本页零新增行」判「没翻到底」并落续取记号。但零新增有两种来路：
//   ① 上游确实还说有下一页却挤不出新行（真欠账）；
//   ② 这一类的行早被别的通路收过（跨类去重）且上游已经说没有下一页（零欠账）。
// 旧写法把 ② 也记成欠账 ⇒ 收口播「还在后台补取」，而后台泵醒来看到空表或 done 槽 ⇒ 无事可做
// ⇒ 用户等再久行数也不涨（真机：722 条就是窗外全部，记号表只剩一个 done 槽、行表文件不存在）。
// 本批锁的是：**承诺必须与真欠账同源** —— 只有上游还说「有下一页/页数没翻完」时才落记号、才许
// 说补取；已到尽头的类即便零新增也保持静默（谎报未完成与谎报完成同样是谎）。
import fs from 'node:fs';
import path from 'node:path';
import { safeTempDir } from '../src/home.js';
import { makeHarvestStore, makeCache, pumpTailResume } from '../src/sources.js';

const W = path.resolve(import.meta.dirname, '..');
let passed = 0, failed = 0;
const check = (n, c, d) => { if (c) { passed++; console.log('  OK ' + n); } else { failed++; console.log('  FAIL ' + n + (d ? '  [' + String(d).slice(0, 220) + ']' : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkItem = (src, i, cat) => ({ slug: src + '-' + i, name: src + '-' + i, source: src, installs: i, category: cat || '' });

const mkCache = (n) => makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-tailhonest-' + n + '-')));
const drain = async (store, first, rounds) => {
  let fin = first;
  for (let i = 0; i < rounds && !fin.done; i++) {
    await sleep(10);
    const q = store.poll(first.id);
    if (!q) break;
    fin = q;
  }
  return { fin };
};

// 续取记号表键与生产同源：从源码里抠出常量字面，避免测试与实现各抄一份。
const srcText = fs.readFileSync(path.join(W, 'src', 'sources.js'), 'utf8').replace(/\r\n/g, '\n');
const keyOf = (name) => {
  const m = new RegExp('const ' + name + ' = "([^"]+)"').exec(srcText);
  return m ? m[1] : '';
};
const RESUME_TABLE_KEY = keyOf('TAIL_RESUME_KEY');
check('T0 续取记号表键能从源码取到（判据不靠抄常量）', /^[A-Za-z0-9:._-]+$/.test(RESUME_TABLE_KEY), RESUME_TABLE_KEY);

// ── T1 假承诺主案（真机 document-processing 形的确定性复刻）──
// 同一批行挂在两个类下：tail 池并发 1 按 tailCategories 顺序跑，先跑的类把行收进 seen，
// 后跑的类一页都挤不出新行 —— 而上游对两类都明说「没有下一页」。零新增 ≠ 欠账。
// 扇出默认页刻意返回不属于合并集合的行，免得与 tail 抢时序（否则判据会因竞态假绿）。
{
  const c = mkCache('t1');
  const store = makeHarvestStore({ ttlMs: 30000, maxSessions: 4 });
  const sharedRows = () => [mkItem('clawhub', 1, 'other'), mkItem('clawhub', 2, 'other')];
  const callsByCat = {};
  const first = await store.start({
    query: '', source: 'clawhub', category: '', page: 1, pageSize: 5, cache: c,
    tailCategories: ['other', 'shared'], tailConcurrency: 1,
    handlers: {
      clawhub: async (opts) => {
        if (!opts.category) {
          return { source: 'clawhub', items: [mkItem('clawhub', 999, 'unrelated')], total: 1, hasMore: false };
        }
        callsByCat[opts.category] = (callsByCat[opts.category] || 0) + 1;
        // 两类上游都只给同一批行、都说明到此为止 —— 真机那 722 条就是这么凑出来的。
        return { source: 'clawhub', items: sharedRows(), total: 2, hasMore: false, facetUsed: opts.category };
      },
    },
  });
  const run = await drain(store, first, 200);
  const hint = String((run.fin.meta || {}).hints || []);
  const table = (await c.get(RESUME_TABLE_KEY, 1e12)) || {};
  const t = (run.fin.meta || {}).tail || {};
  check('T1 夹具确实造出了跨类零新增（后到的类只问一页）', callsByCat.other === 1 && callsByCat.shared === 1, JSON.stringify(callsByCat));
  check('T1 零新增但上游已到尽头的类：不落续取记号（记号＝欠账凭据，不许凭空造）', table['clawhub::shared'] === undefined, JSON.stringify(table));
  check('T1 该情形绝不播「还在后台补取」（假承诺＝本批缺陷本体）', hint.indexOf('还在后台补取') < 0, hint);
  check('T1 该情形也不播「未取全」（一行不少，静默才是诚实）', hint.indexOf('未取全') < 0, hint);
  check('T1 六字段计数不谎：两类都算取到、无失败', t.categoriesFetched === 2 && t.categoriesFailed === 0, JSON.stringify(t));
  const finalRows = run.fin.rows || [];
  check('T1 行集不重不漏：同一批行只算一次', finalRows.filter((r) => r.slug === 'clawhub-1').length === 1, JSON.stringify(finalRows.map((r) => r.slug)));
}

// ── T2 真欠账必须照旧落记号并承诺补取（修法不许把这条一起砍掉）──
{
  const c = mkCache('t2');
  const store = makeHarvestStore({ ttlMs: 30000, maxSessions: 4 });
  let calls = 0;
  const first = await store.start({
    query: '', source: 'clawhub', category: '', page: 1, pageSize: 1, cache: c,
    tailCategories: ['stall'], tailConcurrency: 1,
    handlers: {
      clawhub: async (opts) => {
        if (!opts.category) return { source: 'clawhub', items: [mkItem('clawhub', 90, 'unrelated')], total: 1, hasMore: false };
        calls += 1;
        // 永远只挤同一行（重复页），但上游坚持说还有下一页 —— 这就是必须后台接着取的形。
        return { source: 'clawhub', items: [mkItem('clawhub', 7, 'stall')], total: 4000, hasMore: true, facetUsed: opts.category };
      },
    },
  });
  const run = await drain(store, first, 200);
  const hint = String((run.fin.meta || {}).hints || []);
  const table = (await c.get(RESUME_TABLE_KEY, 1e12)) || {};
  const slot = table['clawhub::stall'] || {};
  check('T2 上游说有下一页却挤不出新行：确实只试两页就交本轮', calls === 2, 'calls=' + calls);
  check('T2 真欠账必须落续取记号', slot.done === false && Number(slot.page) >= 2, JSON.stringify(slot));
  check('T2 真欠账要承诺补取（不许退化成终点断语）', hint.indexOf('还在后台补取') >= 0 && hint.indexOf('未取全') < 0, hint);
}

// ── T3 取数失败的类照旧落记号，并由后台泵真补回（除恶务尽不许断链）──
{
  const c = mkCache('t3');
  const store = makeHarvestStore({ ttlMs: 30000, maxSessions: 4 });
  let boom = true;
  const handler = async (opts) => {
    if (!opts.category) return { source: 'clawhub', items: [mkItem('clawhub', 91, 'unrelated')], total: 1, hasMore: false };
    if (boom) throw new Error('fetch failed');
    return { source: 'clawhub', items: [mkItem('clawhub', 4, 'broken'), mkItem('clawhub', 5, 'broken')], total: 2, hasMore: false, facetUsed: opts.category };
  };
  const first = await store.start({
    query: '', source: 'clawhub', category: '', page: 1, pageSize: 2, cache: c,
    tailCategories: ['broken'], tailConcurrency: 1,
    handlers: { clawhub: handler },
  });
  const run = await drain(store, first, 200);
  const hint = String((run.fin.meta || {}).hints || []);
  const table = (await c.get(RESUME_TABLE_KEY, 1e12)) || {};
  check('T3 首页取数失败也落记号（0.5.197 口径不许退）', Boolean(table['clawhub::broken']) && table['clawhub::broken'].done === false, JSON.stringify(table));
  check('T3 有记号就承诺补取，不说成终点', hint.indexOf('还在后台补取') >= 0 && hint.indexOf('未取全') < 0, hint);
  boom = false;
  const pumped = await pumpTailResume(c, { handlers: { clawhub: handler }, pagesPerRound: 3 });
  check('T3 后台泵真把这一类补回（记号不是终点）', pumped.rows >= 2, JSON.stringify(pumped));
  const table2 = (await c.get(RESUME_TABLE_KEY, 1e12)) || {};
  check('T3 补到底后记号 done=true 留痕', Boolean(table2['clawhub::broken']) && table2['clawhub::broken'].done === true, JSON.stringify(table2));
  const first2 = await store.start({
    query: '', source: 'clawhub', category: '', page: 1, pageSize: 2, cache: c,
    tailCategories: ['broken'], tailConcurrency: 1,
    handlers: { clawhub: handler },
  });
  const run2 = await drain(store, first2, 200);
  const hint2 = String((run2.fin.meta || {}).hints || []);
  check('T3 补完之后再取数不再播补取（到底了就静默）', hint2.indexOf('还在后台补取') < 0 && hint2.indexOf('未取全') < 0, hint2);
}

// ── T4 上游用 totalPages 说到此为止（hasMore 仍 true）⇒ 页数翻完即静默，不落记号 ──
{
  const c = mkCache('t4');
  const store = makeHarvestStore({ ttlMs: 30000, maxSessions: 4 });
  let calls = 0;
  const first = await store.start({
    query: '', source: 'clawhub', category: '', page: 1, pageSize: 1, cache: c,
    tailCategories: ['paged'], tailConcurrency: 1,
    handlers: {
      clawhub: async (opts) => {
        if (!opts.category) return { source: 'clawhub', items: [mkItem('clawhub', 92, 'unrelated')], total: 1, hasMore: false };
        calls += 1;
        return { source: 'clawhub', items: [mkItem('clawhub', 100 + calls, 'paged')], total: 2, hasMore: true, totalPages: 1, facetUsed: opts.category };
      },
    },
  });
  const run = await drain(store, first, 200);
  const hint = String((run.fin.meta || {}).hints || []);
  const table = (await c.get(RESUME_TABLE_KEY, 1e12)) || {};
  check('T4 页数翻完即收（不多打上游）', calls === 1, 'calls=' + calls);
  check('T4 页数翻完不落记号、不承诺补取', table['clawhub::paged'] === undefined && hint.indexOf('还在后台补取') < 0, JSON.stringify(table) + ' ' + hint);
}

// ── T6 没有缓存就没有后台：真欠账也不许对外承诺补取（记号不落、话不说）──
{
  const store = makeHarvestStore({ ttlMs: 30000, maxSessions: 4 });
  const first = await store.start({
    query: '', source: 'clawhub', category: '', page: 1, pageSize: 1, cache: null,
    tailCategories: ['nostore'], tailConcurrency: 1,
    handlers: {
      clawhub: async (opts) => {
        if (!opts.category) return { source: 'clawhub', items: [mkItem('clawhub', 93, 'unrelated')], total: 1, hasMore: false };
        return { source: 'clawhub', items: [mkItem('clawhub', 8, 'nostore')], total: 4000, hasMore: true, facetUsed: opts.category };
      },
    },
  });
  const run = await drain(store, first, 200);
  const hint = String((run.fin.meta || {}).hints || []);
  check('T6 cache=null 的真欠账不许播补取（承诺必须有兑现方）', hint.indexOf('还在后台补取') < 0, hint);
}

// ── T5 静态锁：落记号之前必须先问过上游「还有没有下一页」──
{
  const i = srcText.indexOf('const fetchTailCategory = async (slug) => {');
  const j = srcText.indexOf('const tailPool = (async () => {', i);
  const seg = i >= 0 && j > i ? srcText.slice(i, j) : '';
  const zero = seg.indexOf('if (pageLanded === 0)');
  const doneDef = seg.indexOf('const upstreamDone =');
  check('T5 判据体取到（fetchTailCategory 整段）', zero >= 0, 'zero=' + zero);
  check('T5 到尽头判定提成具名条件（不再散在两个 break 里）', doneDef >= 0, '');
  check('T5 具名条件同时认 hasMore 与 totalPages 两形（漏一形就还是谎）', /const upstreamDone = [\s\S]{0,160}hasMore[\s\S]{0,160}totalPages/.test(seg), '');
  check('T5 零新增支必须先判上游是否已到尽头（顺序锁：先问上游再落记号）', doneDef >= 0 && doneDef < zero, 'doneDef=' + doneDef + ' zero=' + zero);
  check('T5 零新增支带上「上游还没到尽头」的条件', /if \(pageLanded === 0\)[\s\S]{0,160}if \(!upstreamDone\)/.test(seg), '');
  check('T5 注释点名跨类去重这一形（防止后人再把零新增等同于欠账）', /跨类|已收过|去重/.test(seg), '');
}

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
