#!/usr/bin/env node
// test-paging-deterministic.mjs — 聚合层分页契约的确定性测试（全部注入 handler，零网络）。
//
// 为什么要这个套件（用户 2026-11-22 指出）：test-paging 把断言绑在真实上游上，
// trusttools 一超时它就『门里红、单跑绿』——这种门禁既制造假红，也会掩盖下一次
// 真回归。真实上游可达性应归为信息性探针，契约本身必须能用注入的 handler 复现。
// 定位过程中探针抓到一个真代码缺陷（同一提交修掉）：整源失败时聚合层报 pages=1
// —— 一次抓取失败宣称『目录只有 1 页』；而同一视图 p2 成功时又报 pages=undefined，
// 一个情况两种口径。
import { makeCache, searchSkills } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0, failed = 0;
const check = (n, c, d) => { if (c) { passed++; console.log('  OK ' + n); } else { failed++; console.log('  FAIL ' + n + (d ? '  ' + String(d).slice(0, 140) : '')); } };
const dir = fs.mkdtempSync(path.join(safeTempDir(), 'pdet-'));
const cache = makeCache(dir);
const rows = (p, n) => Array.from({ length: n || 12 }, (u, i) => ({ id: 'x' + p + '-' + i, slug: 'x' + p + '-' + i, name: 'x' + p + '-' + i }));

console.log('');
console.log('Test 1: 单源整取失败（degraded）→ pages/total/hasMore 必须都是未知');
{
  const h = { flaky: async () => { throw new Error('上游超时'); } };
  const r = await searchSkills({ query: '', source: 'flaky', page: 1, pageSize: 12, cache, handlers: h, budgetMs: 3000 });
  console.log('   形态: items=' + r.items.length + ' total=' + String(r.total) + ' pages=' + String(r.pages) + ' hasMore=' + String(r.hasMore) + ' degraded=' + (r.degraded || []).length);
  check('条目为空', r.items.length === 0);
  check('degraded 记录了这次失败', (r.degraded || []).length === 1);
  check('pages 未知：一次失败不得谎称「共 1 页」', r.pages === undefined, 'got ' + String(r.pages));
  check('total 未知：失败不等于空目录', r.total === undefined, 'got ' + String(r.total));
  check('hasMore 未知：不得宣称已到底', r.hasMore === undefined, 'got ' + String(r.hasMore));
}

console.log('');
console.log('Test 2: p1 失败 p2 有货（门内实测的 trusttools 形态）→ 同一视图口径必须一致');
{
  const h = { flaky: async (o) => { if (o.page === 1) throw new Error('上游超时'); return { items: rows(2), total: undefined, hasMore: true }; } };
  const p1 = await searchSkills({ query: '', source: 'flaky', page: 1, pageSize: 12, cache, handlers: h, budgetMs: 3000 });
  const p2 = await searchSkills({ query: '', source: 'flaky', page: 2, pageSize: 12, cache, handlers: h, budgetMs: 3000 });
  console.log('   p1.pages=' + String(p1.pages) + ' | p2.items=' + p2.items.length + ' p2.pages=' + String(p2.pages));
  check('两页 pages 同口径（不得 1 对 undefined）', p1.pages === p2.pages, String(p1.pages) + ' vs ' + String(p2.pages));
  check('p2 正常返回条目（未知不代表取数坏）', p2.items.length === 12);
}

console.log('');
console.log('Test 3: 反向边界——取数成功时必须照报数字（未知不得吞掉一切）');
{
  const h = { ok: async (o) => ({ items: rows(o.page), total: 96, hasMore: o.page * 12 < 96 }) };
  const r = await searchSkills({ query: '', source: 'ok', page: 1, pageSize: 12, cache, handlers: h, budgetMs: 3000 });
  check('pages 是数字且等于 ceil(96/12)', typeof r.pages === 'number' && r.pages === 8, String(r.pages));
  check('total 如实', r.total === 96, String(r.total));
  check('hasMore 如实', r.hasMore === true, String(r.hasMore));
}

console.log('');
console.log('Test 4: 多源聚合部分失败 → 保留现行口径（好的源照报，坏的列进 degraded）');
{
  const h = {
    good: async (o) => ({ items: rows(o.page), total: 48, hasMore: o.page * 12 < 48 }),
    bad: async () => { throw new Error('上游超时'); },
  };
  const r = await searchSkills({ query: '', source: 'all', page: 1, pageSize: 12, cache, handlers: h, budgetMs: 3000 });
  check('成功源的条目仍在', r.items.length === 12, String(r.items.length));
  check('degraded 列出坏源', (r.degraded || []).some((d) => d.source === 'bad'), JSON.stringify((r.degraded || []).map((d) => d.source)));
  check('聚合 pages 仍为数字（既有聚合语义不变）', typeof r.pages === 'number', String(r.pages));
}

console.log('');
console.log('Test 5: skills.sh 搜索的 total 只能来自证据，不能来自页码');
{
  // 实测 2026-11-22：skills.sh /api/search 的 count 恒等于本次返回行数
  // （limit=10/24/30/60 → count=10/24/30/60），且单次硬顶 200
  // （q=test/code/pdf 在 limit=500 下也回 200 行；q=agent 回 144 行）。
  // 旧实现把这两个数当总数：同一个 q=agent 翻到第 8 页时报「共约 312 个」。
  const capSrc = fs.readFileSync(new URL('../src/sources.js', import.meta.url), 'utf8');
  const capHit = /const SKILLS_SH_WINDOW_CAP = (\d+)/.exec(capSrc);
  check('窗口顶常量存在（拿掉它这条修复就失去依据）', capHit !== null);
  const CAP = capHit ? Number(capHit[1]) : -1;
  check('窗口顶等于实测的 200', CAP === 200, 'got ' + CAP);
  check('count 不再参与总数（Math.max(Number(data.count) 已消失）',
    !capSrc.includes('Math.max(Number(data.count)'), '仍有 count 参与 total 的算式');
  check('页码反推算式已从 skills.sh 段消失',
    !capSrc.includes('(p - 1) * size + rows.length'), '仍用 (p-1)*size+rows.length');

  const mkRows = (n) => Array.from({ length: n }, (u, i) => ({
    id: 'r' + i, skillId: 'r' + i, name: 'r' + i, source: 'acme/skills', installs: 5000 - i,
  }));
  let upstreamRows = 0;
  const asked = [];
  const realFetch = globalThis.fetch;
  try {
    // 只替 skills.sh 搜索接口；描述补全走 jsdelivr/raw，一律 404（权威缺失，不产生等待）。
    globalThis.fetch = async (url) => {
      const u = String(url);
      const m = /www\.skills\.sh\/api\/search\?q=([^&]*)&limit=(\d+)/.exec(u);
      if (!m) return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
      const want = Number(m[2]);
      asked.push(want);
      const n = Math.min(want, upstreamRows);
      const body = JSON.stringify({ skills: mkRows(n), count: n });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    };
    const run = async (q, page, rows) => {
      upstreamRows = rows;
      asked.length = 0;
      const r = await searchSkills({ query: q, source: 'skills.sh', page, pageSize: 24, cache, budgetMs: 5000 });
      return { r, limit: asked[0] };
    };
    // ① 上游只要给得比请求少，就是集合见底（0.5.202 起一次取整份窗口 ⇒ 第一页就能拿到精确总数）。
    //    旧判据锁的是「每页按页码换 limit 多要一条探针」——sk77 实测上游换了 limit 会**重排同一集合**
    //    （前缀不稳定），那正是跨页重复/漏行的正身，所以这条锁随修法一起改写。
    {
      const a = await run('leadcase1', 1, 30);
      check('一次取整份窗口（不再按页码换 limit）', a.limit === CAP, 'limit=' + a.limit);
      check('给不满窗口 ⇒ 第 1 页就有下一页', a.r.hasMore === true, String(a.r.hasMore));
      check('返回 30 < 窗口 200 ⇒ 30 是实测精确总数（不是探针猜的）', a.r.total === 30, 'total=' + a.r.total);
      const b = await run('leadcase1', 2, 30);
      check('同一集合换页总数不变', b.r.total === 30, 'total=' + b.r.total);
      check('第二页只给剩下的 6 条', b.r.items.length === 6, 'items=' + b.r.items.length);
    }
    // ② 恰好 size*p 条：旧实现按 rows>=depth 认定还有下一页并报 depth+1。
    {
      const a = await run('leadcase2', 6, 144);
      check('探针那条取不到 ⇒ 总数就是 144（不是 145）', a.r.total === 144, 'total=' + a.r.total);
      check('第 6 页是最后一页', a.r.hasMore === false, String(a.r.hasMore));
    }
    // ③ 还有更多：上游没有总数 ⇒ 只能报未知，绝不能报 size*p+1。
    {
      const a = await run('leadcase3', 2, 1000);
      check('有下一页时 total 未知（不报 49）', a.r.total === undefined, 'total=' + a.r.total);
      check('有下一页时 hasMore 为真', a.r.hasMore === true, String(a.r.hasMore));
      const b = await run('leadcase3', 8, 1000);
      check('深翻页仍不报数（不报 312）', b.r.total === undefined, 'total=' + b.r.total);
    }
    // ④ 撞上游硬顶：取不到更多，也数不清，必须写明原因。
    {
      const a = await run('leadcase4', 9, 5000);
      check('撞顶时 total 未知（不报 201）', a.r.total === undefined, 'total=' + a.r.total);
      check('撞顶时不再许诺下一页', a.r.hasMore === false, String(a.r.hasMore));
      // 聚合层收集为 hints 数组（src/sources.js:742，client.js:815/:845 读复数），单数 hint 只存在于单源返回。
      check('撞顶把原因写进 hints（聚合层字段名是复数）',
        Array.isArray(a.r.hints) && a.r.hints.some((h) => String(h).includes(String(CAP))), JSON.stringify(a.r.hints));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log('');
console.log('Test 6: skills.sh 撞硬顶必须接上自家全量目录继续给（m43649：不许「报不出来」就停手）');
{
  // sk75 实测（2026-11-30，真上游）：/api/search 撞 200 硬顶时，同一词在 sitemap 全量目录
  // （约 2 万条，browseSkillsSh 已在用它取全）里的名字命中 review 376 / code 1015 / test 458，
  // 而 pdf 只有 40 —— **两集合互有独有行**（上游是分词搜索式，目录是 owner/slug 子串）。
  // 所以正确修法是把目录命中**并进**上游那 200 行继续交付，不是替换、更不是停手报不出来。
  const capSrc = fs.readFileSync(new URL('../src/sources.js', import.meta.url), 'utf8');
  const keyHit = /const SKILLS_SH_CATALOG_KEY = "([^"]+)"/.exec(capSrc);
  check('全量目录缓存键存在于源码（补取通路的名字）', keyHit !== null);
  const CAT_KEY = keyHit ? keyHit[1] : 'skills_sh_catalog_missing';

  const cache6 = makeCache(path.join(dir, 'pdet6'));
  let upstreamRows = 0;
  let upPrefix = 'r';
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      const m = /www\.skills\.sh\/api\/search\?q=([^&]*)&limit=(\d+)/.exec(u);
      if (!m) return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
      const n = Math.min(Number(m[2]), upstreamRows);
      const mkUp = (len) => Array.from({ length: len }, (x, i) => ({
        id: upPrefix + i, skillId: upPrefix + i, name: upPrefix + i, source: 'acme/skills', installs: 9000 - i,
      }));
      const body = JSON.stringify({ skills: mkUp(n).slice(0, n), count: n });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    };
    const run6 = async (q, page, rows) => {
      upstreamRows = rows;
      return searchSkills({ query: q, source: 'skills.sh', page, pageSize: 24, cache: cache6, budgetMs: 5000 });
    };
    // 夹具自证：上游 5000 行 ⇒ 本次只被允许看到 200（硬顶），第 9 页是撞顶页
    {
      const a = await run6('leadzero', 9, 5000);
      check('夹具自证：没目录时撞顶仍是旧口径（total 未知、不许诺下一页）',
        a.total === undefined && a.hasMore === false, 'total=' + String(a.total) + ' hasMore=' + String(a.hasMore));
    }
    // 目录到手：200 条上游之外的名字命中必须接上，翻页能一直走到收口
    const cat = Array.from({ length: 200 }, (u, i) => ({ owner: 'acme/skills', slug: 'lead6-' + i }));
    await cache6.put(CAT_KEY, cat);
    {
      const a = await run6('lead6', 9, 5000);
      check('第 9 页取满一屏（目录命中接在硬顶之后，不再 8 条就断）', a.items.length === 24, 'items=' + a.items.length);
      check('补进来的行确实来自目录（lead6 前缀）', a.items.some((it) => String(it.slug).indexOf('lead6') === 0),
        JSON.stringify(a.items.map((it) => it.slug)));
      check('补齐行与 browse 行同形状（installRef/homepage 指到技能页）',
        a.items.filter((it) => String(it.slug).indexOf('lead6') === 0)
          .every((it) => it.installable === true && it.homepage === 'https://www.skills.sh/acme/skills/' + it.slug),
        JSON.stringify(a.items.filter((it) => String(it.slug).indexOf('lead6') === 0).slice(0, 2)));
      check('撞顶后仍能往后翻（不再当场宣称到底）', a.hasMore === true, String(a.hasMore));
      check('上游总数仍不谎报为精确（目录补齐不等于数得清上游）', a.total === undefined, 'total=' + String(a.total));
      // 末屏才下断语：中间页还有下一页，话术留到并集走完那一屏
      const z = await run6('lead6', 17, 5000);
      check('目录补齐后能翻到最后一屏并自然收口', z.items.length === 16 && z.hasMore === false,
        'items=' + z.items.length + ' hasMore=' + String(z.hasMore));
      const hint6 = (z.hints || []).join('；') || String(z.hint || '');
      check('话术不再说「报不出来」，且仍写明这一轮只有 200 条',
        hint6.indexOf('报不出来') < 0 && hint6.indexOf(String(200)) >= 0, JSON.stringify(hint6));
      check('话术零工程词（不得漏 catalog/merge/dedup 之类）',
        !/catalog|merge|dedup|union|slice|offset/i.test(hint6), JSON.stringify(hint6));
      // 跨页零重复（补齐不得把同一行发两遍）
      const seen = [];
      for (let pg = 1; pg <= 17; pg += 1) { const r = await run6('lead6', pg, 5000); for (const it of r.items) seen.push(it.id); }
      check('整趟翻页零重复行', new Set(seen).size === seen.length, 'count=' + seen.length + ' unique=' + new Set(seen).size);
    }
    // 目录与上游同批行：必须去重，不能把硬顶那 200 行再发一遍
    {
      upPrefix = 'dup';
      const dup = Array.from({ length: 300 }, (u, i) => ({ owner: 'acme/skills', slug: 'dup' + i }));
      const cache7 = makeCache(path.join(dir, 'pdet7'));
      await cache7.put(CAT_KEY, dup);
      upstreamRows = 5000;
      const ids = new Set();
      let total2 = 0;
      for (let pg = 1; pg <= 13; pg += 1) {
        const r = await searchSkills({ query: 'dup', source: 'skills.sh', page: pg, pageSize: 24, cache: cache7, budgetMs: 5000 });
        for (const it of r.items) { ids.add(it.slug); total2 += 1; }
      }
      check('目录与上游重名时去重（并集 200 上游 + 100 新行，不发两遍同 id）',
        total2 === 300 && ids.size === 300, 'rows=' + total2 + ' unique=' + ids.size);
      check('去重后末屏自然收口（第 13 页是最后一页）',
        (await searchSkills({ query: 'dup', source: 'skills.sh', page: 13, pageSize: 24, cache: cache7, budgetMs: 5000 })).hasMore === false);
      upPrefix = 'r';
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
