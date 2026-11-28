// 0.5.195 RED：trusttools 两条「谎报完整性」通路（m41100 家族）
// 靶一（sortMode 超卖）：name 排序只能排到本次取回的那批行（最多 60 个上游页 × 10 行 ≈ 600 行），
//   旧写法却把上游目录总数（实测 579,074）当成交付上限报出去：hasMore = p*size < known
//   ⇒ 面板按这个数算出两万多页，第 26 页起每页 0 行却都标「还有更多」＝「谎称还有」。
// 靶二（无 total 时谎报到底）：上游不回 pagination.total 且从某页起回重复行时，
//   旧写法 hasMore = items.length >= size 把「本窗口行数不够一页」当成「目录到底」，
//   第一页 10 行就敢说「没有更多」，其余 4,990 条再也看不见。
import * as es from '../src/extra-sources.js';

let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) { passed++; console.log('  OK ' + name); }
  else { failed++; REDS.push(name); console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + String(got).slice(0, 200))); }
}

const row = (n) => ({ id: 'sk' + n, slug: 'sk' + n, name: 'skill' + String(n).padStart(5, '0'), description: 'd', repo: 'r', path: 'p', tags: [] });

// 大目录形状上游：每屏 per 行；noTotal 时不回 pagination.total；
// repeatFrom 起回同一批（上游忽略翻页的退化形）；emptyFrom 起回空数组（真「到底」证据）。
function mkPages(totalAll, per = 10, opts = {}) {
  const seen = [];
  const mk = (p) => {
    seen.push(p);
    const pagination = opts.noTotal ? undefined : { total: totalAll };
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
    return mk(Number(u.searchParams.get('page')) || 1);
  };
  // 真实调用形状是 postJson(url, body, opts)——page 在第二个参数里
  const postJson = async (url, body) => mk(Number(body && body.page) || 1);
  return { getJson, postJson, seen };
}

console.log('');
console.log('Test 1: sort=name 撞上本地取数窗口 ⇒ 不许拿上游目录总数冒充可交付总数（幽灵空页）');
{
  const up = mkPages(579074);
  const r = await es.searchTrustTools({ query: '', page: 26, pageSize: 24, cache: null, sort: 'name', getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: p26 items=' + r.items.length + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint));
  check('窗口内只有 600 行可排（p26 已越界，items 空是事实）', r.items.length === 0, r.items.length);
  check('越界页绝不标「还有更多」（两万多页幽灵尾巴的根）', r.hasMore === false, String(r.hasMore));
  check('总数不超卖：报排得到的行数，不是上游目录规模 579074', r.total !== 579074 && Number(r.total) <= 600, String(r.total));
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
  const up = mkPages(5000, 10, { noTotal: true, repeatFrom: 2 });
  const r = await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: items=' + r.items.length + ' total=' + String(r.total) + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint));
  check('这一页只拿到 10 行（重复页被去重挡住）', r.items.length === 10, r.items.length);
  check('上游到底没到底未知 ⇒ 不许报 hasMore=false', r.hasMore === true, String(r.hasMore));
  check('要如实说确认不了后面还有没有，不许静默', /确认不了|说不准|拿不准|重复/.test(String(r.hint || '')), String(r.hint));
  check('不许写「已全部取回」', !/已全部取回|取完了/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 5: 上游不报 total 但回了一页空数据（有「到底」证据）⇒ 允许说没有更多');
{
  const up = mkPages(5000, 10, { noTotal: true, emptyFrom: 3 });
  const r = await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson });
  console.log('   实测: items=' + r.items.length + ' hasMore=' + String(r.hasMore) + ' hint=' + String(r.hint));
  check('上游回空页即「到底」证据 ⇒ hasMore=false 诚实', r.hasMore === false, String(r.hasMore));
  check('有证据时不发「确认不了」那套话', !/确认不了|说不准/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 6: 用户可见文案零工程黑话（cursor/游标/窗口/TTL/rounds/offset/pagination/pageSize）');
{
  const cases = [];
  const up1 = mkPages(579074);
  cases.push(await es.searchTrustTools({ query: '', page: 26, pageSize: 24, cache: null, sort: 'name', getJson: up1.getJson, postJson: up1.postJson }));
  const up2 = mkPages(5000, 10, { noTotal: true, repeatFrom: 2 });
  cases.push(await es.searchTrustTools({ query: '', page: 1, pageSize: 24, cache: null, getJson: up2.getJson, postJson: up2.postJson }));
  const bad = [];
  for (const c of cases) {
    const h = String(c.hint || '');
    if (/cursor|游标|TTL|rounds|offset|pagination|pageSize|窗口|上游页|本地排/i.test(h)) bad.push(h);
  }
  check('两条新文案都是白话（无工程词）', bad.length === 0, JSON.stringify(bad));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
for (const r of REDS) console.log('RED| ' + r);
process.exit(failed ? 1 : 0);
