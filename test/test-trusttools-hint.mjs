// 0.5.195 RED：trusttools 两条「谎报完整性」通路（m41100 家族）
// 靶一（sortMode 超卖）：name 排序只能排到本次取回的那批行（最多 60 个上游页 × 10 行 ≈ 600 行），
//   旧写法却把上游目录总数（实测 579,074）当成交付上限报出去：hasMore = p*size < known
//   ⇒ 面板按这个数算出两万多页，第 26 页起每页 0 行却都标「还有更多」＝「谎称还有」。
// 靶二（无 total 时谎报到底）：上游不回 pagination.total 且从某页起回重复行时，
//   旧写法 hasMore = items.length >= size 把「本窗口行数不够一页」当成「目录到底」，
//   第一页 10 行就敢说「没有更多」，其余 4,990 条再也看不见。
import fs from 'node:fs';

import * as es from '../src/extra-sources.js';

const safe = (x) => { try { return typeof x === 'string' ? x : JSON.stringify(x); } catch { return String(x); } };
// 内存缓存（形状照 makeCache 被 searchTrustTools 用到的那一面：get(key, ttl) / put(key, value)）
function mkCache() {
  const map = new Map();
  return { map, async get(key) { return map.has(key) ? map.get(key) : undefined; }, async put(key, value) { map.set(key, value); } };
}

let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) { passed++; console.log('  OK ' + name); }
  else { failed++; REDS.push(name); console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + String(got).slice(0, 200))); }
}

const row = (n) => ({ id: 'sk' + n, slug: 'sk' + n, name: 'skill' + String(n).padStart(5, '0'), description: 'd', repo: 'r', path: 'p', tags: [] });

// 忠实上游（0.5.208 重写，取代旧的「无视页宽恒回 per 行」夹具）：照 sk94/sk94b/sk95 实测契约
// —— **只吃 limit**（缺省 10、上限 100），pageSize / per_page / size 一律忽略；pagination 回显
// {page,limit,total,pages}。opts.noTotal 时不回 pagination（靶二形状）；repeatFrom 起回第 1 页
// 同一批（上游忽略翻页的退化形）；emptyFrom 起回空数组（真「到底」证据）。
// 旧夹具无视请求页宽，会让新页宽判据在修复前也「碰巧」绿＝无效红（本轮实测踩到）。
function mkPages(totalAll, opts = {}) {
  const seen = [];
  const serve = (p, want) => {
    seen.push(p);
    const per = Math.min(100, Math.max(1, Number(want) || 10));
    const pagination = opts.noTotal ? undefined : { page: p, limit: per, total: totalAll, pages: Math.ceil(totalAll / per) };
    if (opts.repeatFrom && p >= opts.repeatFrom) {
      return { data: Array.from({ length: per }, (_, k) => row(1 + k)), pagination };
    }
    if (opts.emptyFrom && p >= opts.emptyFrom) return { data: [], pagination };
    const start = (p - 1) * per;
    const data = [];
    for (let k = 0; k < per && start + k < totalAll; k++) data.push(row(start + k + 1));
    return { data, pagination };
  };
  const getJson = async (url) => {
    const u = new URL(url);
    return serve(Number(u.searchParams.get('page')) || 1, u.searchParams.get('limit'));
  };
  // 真实调用形状是 postJson(url, body, opts)——page/limit 都在第二个参数里
  const postJson = async (url, body) => serve(Number(body && body.page) || 1, body && body.limit);
  return { getJson, postJson, seen };
}

console.log('');
console.log('Test 1: sort=name 撞上本地取数窗口 ⇒ 不许拿上游目录总数冒充可交付总数（幽灵空页）');
{
  // 0.5.208 页宽重对齐：limit=100 后 name 窗＝60 页 × 100 行＝6000 行 ⇒ 越界屏从第 26 屏
  // （旧 601 行处）挪到第 300 屏（7201 行处）。靶不变：越界屏不许谎称还有、总数不超卖。
  const up = mkPages(579074);
  const r = await es.searchTrustTools({ query: '', page: 300, pageSize: 24, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: p300 items=' + r.items.length + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint));
  check('窗口内只有 6000 行可排（p300 已越界，items 空是事实）', r.items.length === 0, r.items.length);
  check('越界页绝不标「还有更多」（两万多页幽灵尾巴的根）', r.hasMore === false, String(r.hasMore));
  check('总数不超卖：报排得到的行数，不是上游目录规模 579074', r.total !== 579074 && Number(r.total) <= 6000, String(r.total));
  check('如实说明只排到了本次取回的那部分', /本次取回|只排到|排不到/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 2: 同形首页 —— 窗口内仍应诚实说后面还有');
{
  const up = mkPages(579074);
  const r = await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: p1 items=' + r.items.length + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore));
  check('首页取满 24 行', r.items.length === 24, r.items.length);
  check('窗口内还有下一页', r.hasMore === true, String(r.hasMore));
}

console.log('');
console.log('Test 3: 小分类（目录小于窗口）⇒ 不许套截断文案，total 就是该分类条数');
{
  const up = mkPages(137);
  const r = await es.searchTrustTools({ query: '', page: 6, pageSize: 24, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: p6 items=' + r.items.length + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint));
  check('总数报该分类的 137 条', r.total === 137, String(r.total));
  check('翻到 144 越界 ⇒ hasMore=false', r.hasMore === false, String(r.hasMore));
  check('未截断就不说截断话', !/排不到|只能排到|只排到/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 4: 上游不报 total 且开始回重复页 ⇒ 没有证据就不许说「没有更多」');
{
  // 新夹具只吃 limit：修复前生产码发的是 pageSize（被忽略）⇒ 上游按缺省回 10 行，
  // 修复后发 limit ⇒ 上游回 100 行。本判据锁的是「重复页从第 2 页起被去重挡掉」这一事实，
  // 与页宽无关，故改成「只拿到第一张页的行数」并按 seen 自证。
  const up = mkPages(5000, { noTotal: true, repeatFrom: 2 });
  const r = await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: items=' + r.items.length + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint));
  check('第一张页取回后，重复页被去重挡住（不再往里加行）', r.items.length > 0 && r.items.length <= 24, r.items.length);
  check('上游到底没到底未知 ⇒ 不许报 hasMore=false', r.hasMore === true, String(r.hasMore));
  check('要如实说确认不了后面还有没有，不许静默', /确认不了|说不准|拿不准|重复/.test(String(r.hint || '')), String(r.hint));
  check('不许写「已全部取回」', !/已全部取回|取完了/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 5: 上游不报 total 但回了一页空数据（有「到底」证据）⇒ 允许说没有更多');
{
  // 页宽 100 后，第 1 屏只需一张上游页（perBatch=1），拿不到「空页」证据；故请求第 5 屏
  // （需上游第 1、2 张页）——第 2 张页回空数组才是真「到底」证据。
  const up = mkPages(5000, { noTotal: true, emptyFrom: 2 });
  const r = await es.searchTrustTools({ query: '', page: 5, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: p5 items=' + r.items.length + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint) + ' seen=' + JSON.stringify(up.seen));
  check('上游回空页即「到底」证据 ⇒ hasMore=false 诚实', r.hasMore === false, String(r.hasMore));
  check('有证据时不发「确认不了」那套话', !/确认不了|说不准/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 6: 用户可见文案零工程黑话（cursor/游标/窗口/TTL/rounds/offset/pagination/pageSize）');
{
  const cases = [];
  const up1 = mkPages(579074);
  // 新窗 6000 行 ⇒ 越界屏取第 300 屏（7200 行处），才会触发截断文案
  cases.push(await es.searchTrustTools({ query: '', page: 300, pageSize: 24, cache: null, sort: 'name', getJson: up1.getJson, postJson: up1.postJson }));
  const up2 = mkPages(5000, { noTotal: true, repeatFrom: 2 });
  cases.push(await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, getJson: up2.getJson, postJson: up2.postJson }));
  const bad = [];
  for (const c of cases) {
    const h = String(c.hint || '');
    if (h === '') bad.push('（应有文案却为空：' + JSON.stringify(c.items.length) + '）');
    else if (/cursor|游标|TTL|rounds|offset|pagination|pageSize|窗口|上游页|本地排/i.test(h)) bad.push(h);
  }
  check('两条新文案都是白话（无工程词）', bad.length === 0, JSON.stringify(bad));
}

// 忠实假上游（0.5.208）：照 sk94/sk95 实测契约建模——**只吃 limit**（默认 10、上限 100），
// pageSize / per_page / size 一律被忽略（实测三者同值时都只回 10 行）。
// 上一版夹具无视请求页宽恒回 per 行，会让新判据在修复前也「碰巧」绿 ⇒ 无效红。
function mkUpstream(totalAll) {
  const seen = [];
  const serve = (page, want) => {
    const per = Math.min(100, Math.max(1, Number(want) || 10));
    const start = (page - 1) * per;
    const data = [];
    for (let k = 0; k < per && start + k < totalAll; k += 1) data.push(row(start + k + 1));
    return { data, pagination: { page, limit: per, total: totalAll, pages: Math.ceil(totalAll / per) } };
  };
  const getJson = async (url) => {
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams.entries());
    seen.push({ via: 'GET', ...q });
    return serve(Number(q.page) || 1, q.limit);
  };
  const postJson = async (url, body) => {
    const b = body || {};
    seen.push({ via: 'POST', ...b });
    return serve(Number(b.page) || 1, b.limit);
  };
  return { getJson, postJson, seen };
}

console.log('');
console.log('Test 7: 页宽走上游真参数 limit（0.5.208 —— 旧注释把参数名找错，误判成「上游固定 10 条/页」）');
{
  // sk94/sk95 逐字凭据：pageSize=100 / per_page=100 / size=100 全回 10 行（pagination 恒 pages=687/57908），
  // 而 limit=100 ⇒ rows=100、pagination 回显 {"limit":100,"pages":69}（POST）/{"limit":100,"pages":5791}（GET）；
  // limit=150 起被上游拒。⇒ 两个端点都吃 limit，上限 100。
  const up = mkUpstream(579074);
  const r = await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, sort: 'installCount', getJson: up.getJson, postJson: up.postJson });
  const gets = up.seen.filter((x) => x.via === 'GET');
  check('GET 请求发的是 limit=100，不再写死参数 pageSize',
    gets.length > 0 && gets.every((s) => String(s.limit) === '100' && s.pageSize === undefined),
    JSON.stringify(gets.map((s) => ({ limit: s.limit, pageSize: s.pageSize }))));
  check('一屏只要一发上游请求（旧形每 24 行要打 3 页）', up.seen.length === 1, 'reqs=' + up.seen.length);
  check('交付的仍是请求的 24 行（页宽变了而屏宽不变）', r.items.length === 24, 'n=' + r.items.length);
  check('首页首行仍是上游序首条', String((r.items[0] || {}).name) === 'skill00001', safe((r.items[0] || {}).name));
  check('总数仍是上游集合 579074（页宽不进 total）', Number(r.total) === 579074, String(r.total));
}

console.log('');
console.log('Test 8: 同一张 100 行页切成 4 屏（页宽进偏移，第二屏不再重打上游）');
{
  const up = mkUpstream(579074);
  const cache = mkCache();
  const call = (page) => es.searchTrustTools({ query: '', page, pageSize: 24, cache, sort: 'installCount', getJson: up.getJson, postJson: up.postJson });
  const r1 = await call(1);
  const before = up.seen.length;
  const r2 = await call(2);
  check('第 2 屏首行紧接第 1 屏末行（不跳 100 行、不回头重放）',
    String((r2.items[0] || {}).name) === 'skill00025' && String((r1.items[23] || {}).name) === 'skill00024',
    'r2[0]=' + safe((r2.items[0] || {}).name) + ' r1[23]=' + safe((r1.items[23] || {}).name));
  check('第 2 屏复用已取回的那张 100 行页（不再打上游）', up.seen.length === before, 'reqs ' + before + '->' + up.seen.length);
  const r4 = await call(4);
  check('第 4 屏（72–96 行）仍在那张页内，零新请求', up.seen.length === before && String((r4.items[0] || {}).name) === 'skill00073',
    'reqs=' + up.seen.length + ' r4[0]=' + safe((r4.items[0] || {}).name));
  const r5 = await call(5);
  check('第 5 屏（96–120 行）跨到第二张页且接得上', String((r5.items[0] || {}).name) === 'skill00097' && r5.items.length === 24,
    'r5[0]=' + safe((r5.items[0] || {}).name) + ' n=' + r5.items.length);
  check('五屏总共只打两发上游（旧形要十五发）', up.seen.filter((x) => x.via === 'GET').length === 2,
    'reqs=' + up.seen.filter((x) => x.via === 'GET').length);
}

console.log('');
console.log('Test 9: name 排序窗口从 600 行扩到 6000 行（旧窗是参数名找错带出来的假边界）');
{
  const up = mkUpstream(579074);
  const r = await es.searchTrustTools({ query: '', page: 1, pageSize: 60, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  check('name 腿第一屏照样满 60 行', r.items.length === 60, 'n=' + r.items.length);
  check('总数按本地可排行数报，且等于新窗 6000 行', Number(r.total) === 6000, 'total=' + String(r.total));
  const deep = await es.searchTrustTools({ query: '', page: 25, pageSize: 24, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  check('旧越界页（第 600 行处）现在有行（新窗 6000 行内）', deep.items.length === 24, 'n=' + deep.items.length + ' total=' + String(deep.total));
  const over = await es.searchTrustTools({ query: '', page: 300, pageSize: 24, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  check('越出 6000 行窗仍如实收口（hasMore=false、不幽灵翻页）', over.hasMore === false && over.items.length === 0,
    'hasMore=' + String(over.hasMore) + ' n=' + over.items.length);
  check('截断话术报的是新窗行数 6000', /6000/.test(String(over.hint || '')), safe(over.hint));
  check('name 腿也发 limit=100（两通道同一页宽参数）', up.seen.every((s) => String(s.limit) === '100'),
    JSON.stringify([...new Set(up.seen.map((s) => s.via + ':' + s.limit))]));
}

console.log('');
console.log('Test 10: 缓存键带页宽（同一 page 号在 10 行/页与 100 行/页下不是同一段行）');
{
  const src = fs.readFileSync(new URL('../src/extra-sources.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function searchTrustTools'));
  const keyLine = (body.match(/const key = `[^`]*`/) || [''])[0];
  check('逐页缓存键里带页宽（旧键升级后不许把 10 行页读成 100 行页）',
    /perPage|TRUSTTOOLS_PAGE_LIMIT/.test(keyLine), keyLine.slice(0, 160));
  const refLine = (body.match(/const refKey = `[^`]*`/) || [''])[0];
  check('facet 参照请求的键同样带页宽', /perPage|TRUSTTOOLS_PAGE_LIMIT/.test(refLine), refLine.slice(0, 160));
  check('上游页宽常量是 100（实测上限，limit=150 起被拒）',
    /TRUSTTOOLS_PAGE_LIMIT\s*=\s*100/.test(src), (src.match(/TRUSTTOOLS_PAGE_LIMIT\s*=\s*\d+/) || ['(无该常量)'])[0]);
}

console.log('');
console.log('Test 11: 默认腿（无排序）屏间无缝 —— 本批顺带修掉的隐藏漏行');
{
  // 旧默认腿是「从第 (p-1)*ceil(size/perPage)+1 页起取 ceil(size/perPage) 页，再 slice(0,size)」：
  // size=24/perPage=10 时第 1 屏取上游 1..3 页（30 行）只交付前 24 行，第 2 屏从第 4 页
  // （第 31 行）起取 ⇒ 第 25–30 行永远被跳过。页宽修成 100 后同写法每屏只交付页首 24 行，
  // 漏行从 6 行放大到 76 行。⇒ 必须按行偏移定位，屏间零缝隙。
  const up = mkUpstream(579074);
  const cache = mkCache();
  const call = (page) => es.searchTrustTools({ query: 'pdf', page, pageSize: 24, cache, getJson: up.getJson, postJson: up.postJson });
  const heads = [];
  const ids = [];
  for (let p = 1; p <= 5; p += 1) {
    const r = await call(p);
    heads.push((r.items[0] || {}).name);
    for (const it of r.items) ids.push(it.id);
  }
  check('五屏首行依次是 1/25/49/73/97 行（屏间无缝，不跳 76 行）',
    heads.join(',') === 'skill00001,skill00025,skill00049,skill00073,skill00097', heads.join(','));
  check('五屏 120 行零重复（旧写法会整屏重放页首）', new Set(ids).size === ids.length, ids.length + '/' + new Set(ids).size);
  check('默认腿走 POST 且发 limit=100', up.seen.every((s) => s.via === 'POST' && String(s.limit) === '100'),
    JSON.stringify([...new Set(up.seen.map((s) => s.via + ':' + s.limit))]));
  check('五屏只打两发上游（一张 100 行页摊四屏）', up.seen.length === 2, 'reqs=' + up.seen.length);
}

console.log('');
console.log('Test 12: 上游并列组跨页边重叠（sk97 L2 实测形状）⇒ 跨屏不许重行、也不许漏行');
{
  // sk97 逐字：页1 末5 = 64147:add-parallel / 64147:moltbook / 64146:project-risk-register /…
  //            页2 首5 = 64146:huddle-config / 64146:project-risk-register /…
  // ⇒ project-risk-register 同时出现在页1尾与页2头（install_count 并列组跨页边）。
  // 本夹具照此建模：第 k 页的首行重复第 k-1 页的末行，页宽仍是 100 行。
  // 旧实现「整段去重后按 (p-1)*size-(first-1)*perPage 切」在这种上游上会错切：
  // 含两页的那屏因为去重少了一行、偏移整体左移 1，与下一屏的首行撞上 ⇒ 跨屏重复行。
  // 重叠的形状（sk97 L2）：第 p 页（p>1）从上一页的末行起重发，整段因此比无重叠时错位一行
  //   页1 = sk1..sk100；页2 = sk100..sk199；页3 = sk200..sk299 …
  const tie = (totalAll) => {
    const serve = (p, want) => {
      const per = Math.min(100, Math.max(1, Number(want) || 10));
      const first = p === 1 ? 1 : (p - 1) * per;
      const data = [];
      for (let k = 0; k < per && first + k - 1 < totalAll; k += 1) data.push(row(first + k));
      return { data, pagination: { page: p, limit: per, total: totalAll, pages: Math.ceil(totalAll / per) } };
    };
    const getJson = async (url) => {
      const u = new URL(url);
      return serve(Number(u.searchParams.get('page')) || 1, u.searchParams.get('limit'));
    };
    const postJson = async (url, body) => serve(Number(body && body.page) || 1, body && body.limit);
    return { getJson, postJson };
  };
  const up = tie(579074);
  const cache = mkCache();
  const call = (page) => es.searchTrustTools({ query: '', page, pageSize: 24, cache, sort: 'installCount', getJson: up.getJson, postJson: up.postJson });
  const perScreen = [];
  const ids = [];
  for (let p = 1; p <= 6; p += 1) {
    const r = await call(p);
    perScreen.push(r.items.map((x) => x.name));
    for (const it of r.items) ids.push(it.id);
  }
  check('六屏零跨屏重复行（旧形在重叠页边界必撞一行：屏5 末＝屏6 首）',
    new Set(ids).size === ids.length, 'n=' + ids.length + ' uniq=' + new Set(ids).size + ' 各屏=' + perScreen.map((s) => s.length).join(','));
  check('屏5 末行与屏6 首行相邻（skill00119 → skill00120），不是同一条',
    perScreen[4].slice(-1)[0] === 'skill00119' && perScreen[5][0] === 'skill00120',
    'r5end=' + perScreen[4].slice(-1)[0] + ' r6head=' + perScreen[5][0]);
  check('上游重叠的那一行只交付一次', ids.filter((id) => id === 'trusttools:sk100').length === 1,
    'sk100 出现 ' + ids.filter((id) => id === 'trusttools:sk100').length + ' 次');
  check('重叠屏如实少一行（23 行，不硬凑 24 而把后续整体推歪）', perScreen[4].length === 23, '屏5 n=' + perScreen[4].length);
  check('接缝之后仍连续满屏：屏6 = skill00120..skill00143',
    perScreen[5].length === 24 && perScreen[5][perScreen[5].length - 1] === 'skill00143',
    '屏6 n=' + perScreen[5].length + ' tail=' + perScreen[5].slice(-1)[0]);
}

console.log('');
console.log('Test 13: 上游某页整段落在本屏之外（短页/跳段）⇒ 不许当成「重复页」收口，后面的页要继续取');
{
  // sk97 L1 实测：同一张页间隔 40s 重取，100 行里有 66 行位置不同、id 集合差 1 条
  // ⇒ 上游在实时重排。重排会让某张已取页整段落到本屏行区间之外（本屏一行都不从它取）。
  // 若按「本页没新增行＝上游忽略翻页」提前 break，就会把后面真正有货的页整批丢下
  // ＝又一次「以提示代替取全」。故取证位只看「上游给了什么」，不看「本屏筛掉多少」。
  const totalAll = 579074;
  const getJson = async (url) => {
    const u = new URL(url);
    const p = Number(u.searchParams.get('page')) || 1;
    const per = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 10));
    if (p === 1) {
      // 短页：上游只回 10 行（远少于请求页宽），且这 10 行全在本屏（61–120 行）之前
      return { data: Array.from({ length: 10 }, (_, k) => row(k + 1)), pagination: { page: p, limit: per, total: totalAll, pages: Math.ceil(totalAll / per) } };
    }
    const data = [];
    for (let k = 0; k < per; k += 1) data.push(row((p - 1) * 100 + k + 1));
    return { data, pagination: { page: p, limit: per, total: totalAll, pages: Math.ceil(totalAll / per) } };
  };
  const postJson = async (url, body) => getJson(url.replace(/^.*$/, '') + '?page=' + ((body && body.page) || 1) + '&limit=' + ((body && body.limit) || 10));
  // 屏 2（pageSize=60）需要第 61–120 行 ⇒ 上游页 1（短页，1..10 行）整段在窗外，页 2 才是本屏的货
  const r = await es.searchTrustTools({ query: '', page: 2, pageSize: 60, cache: mkCache(), sort: 'installCount', getJson, postJson });
  console.log('   实测: items=' + r.items.length + ' head=' + ((r.items[0] || {}).name) + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore));
  check('窗外短页不被当成收口证据：本屏仍从下一张页取到行', r.items.length === 20, 'n=' + r.items.length);
  check('取到的是第 101 行起的正确内容（不是短页的头 10 行）', String((r.items[0] || {}).name) === 'skill00101', safe((r.items[0] || {}).name));
  check('hasMore 仍按集合大小说还有（不谎报到底）', r.hasMore === true, String(r.hasMore));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
for (const r of REDS) console.log('RED| ' + r);
process.exit(failed ? 1 : 0);
