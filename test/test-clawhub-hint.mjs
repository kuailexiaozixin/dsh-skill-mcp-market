// 0.5.193：clawhub 目录取全文案的诚实性（把 0.5.192 给 skillsmp 的三态口径铺到第二个源）。
// 为什么必须做（用户 m41100「必须确保所有技能被完整取回」+ 镜像原理「谎报未完成也是谎报」）：
// 0.5.191 给 clawhub 挂了后台泵，但 searchClawHub 的浏览支一条进度文案都没有——
// done=true（上游不再给后继）时不告诉用户「这一面已取完」，未 done 时既不区分
// 「后台正在补取」和「没人补取」，用户看到的就是「总数未知、我也不知道会不会补齐」。
// 同时有一条硬约束：没泵跑过时绝不许出现「后台」字样（不能凭空谎称后台在跑）。
// 判据只数文案与落盘戳，不改取数形态：test-clawhub-quality 锁 searchClawHub 体内
// clawhubIdOf(raw)；test-clawhub-category-vocab Test 9 锁分类页 calls<=3、Test 10 锁
// calls3<=60；test-warm-budget Test 3 五条文本锁钉死 warmClawHubCatalog —— 本批都不碰。
import fs from 'node:fs';

let passed = 0, failed = 0;
function check(name, ok, got) {
  if (ok) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + got)); }
}

const es = await import('../src/extra-sources.js');

// 与生产 catKey 同形（extendClawHubCatalog :271 / pumpClawHubCatalog 的 key 拼装）。
const CAT_KEY = 'clawhub_catalog_v1:cat:security';

function mkUpstream({ stopAt = Infinity, per = 50 } = {}) {
  const urls = [];
  const fetchJson = async (u) => {
    urls.push(u);
    const n = urls.length;
    return {
      items: Array.from({ length: per }, (_, k) => ({
        slug: `h${n}-${k}`, ownerHandle: 'o', displayName: 'D' + k, summary: '',
        categories: ['security'], topics: [], stats: { downloads: 10 },
        latestVersion: '1.0.0', updatedAt: 1, createdAt: 1,
      })),
      nextCursor: n >= stopAt ? '' : 'c' + n,
    };
  };
  return { urls, fetchJson };
}

function mkStore() {
  const raw = new Map();
  return {
    raw,
    async get(key) { const h = raw.get(key); return h ? h.value : undefined; },
    async put(key, value) { raw.set(key, { value }); },
  };
}

console.log('Test 1: 泵跑过一面 ⇒ 进度里落下可读的活动戳');
{
  const store = mkStore();
  const up = mkUpstream();
  const r = await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up.fetchJson, rounds: 2 });
  const st = store.raw.get(CAT_KEY).value;
  check('两轮攒到 100 行', r.rows === 100 && st.rows.length === 100, 'rows=' + r.rows);
  check('落盘状态带 pumpedAt 数字戳', Number.isFinite(Number(st.pumpedAt)) && Number(st.pumpedAt) > 0, JSON.stringify(st.pumpedAt));
}

console.log('');
console.log('Test 2: 后台刚推过 ⇒ 文案说「后台正在继续补取」并报已取条数');
{
  const store = mkStore();
  const up = mkUpstream();
  await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up.fetchJson, rounds: 2 });
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, category: 'security', fetchJson: up.fetchJson });
  const hint = String(r.hint || '');
  check('文案改成后台补取口径', /后台正在继续补取/.test(hint), hint);
  check('报出已取条数 100', /100/.test(hint), hint);
  check('未取完仍不说总数已定', r.total === undefined, 'total=' + JSON.stringify(r.total));
  check('本页仍给 24 条', r.items.length === 24, 'items=' + r.items.length);
}

console.log('');
console.log('Test 3: 没泵推过 ⇒ 绝不允许出现「后台」（不许凭空谎称）');
{
  const store = mkStore();
  const up = mkUpstream();
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, category: 'security', fetchJson: up.fetchJson });
  const hint = String(r.hint || '');
  check('文案里没有「后台」', !/后台/.test(hint), hint);
  check('仍把进度说清（已取条数 + 翻页会继续）', /翻页/.test(hint) && /\d/.test(hint), hint);
  check('不含工程黑话（cursor/TTL/rounds/泵）', !/cursor|TTL|rounds|pumpedAt/i.test(hint), hint);
}

console.log('');
console.log('Test 4: 上游说到到底（done）⇒ 说「已全部取回」，不再谎称还在补取');
{
  const store = mkStore();
  const up = mkUpstream({ stopAt: 2, per: 30 });
  await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up.fetchJson, rounds: 6 });
  const st = store.raw.get(CAT_KEY).value;
  check('链自报到底', st.done === true, 'done=' + st.done);
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, category: 'security', fetchJson: up.fetchJson });
  const hint = String(r.hint || '');
  check('取完口径', /已全部取回/.test(hint), hint);
  check('报出实数 60 条', /60/.test(hint), hint);
  check('取完后不再说后台补取', !/后台/.test(hint), hint);
  check('取完后 total 报实数', r.total === 60, 'total=' + JSON.stringify(r.total));
}

console.log('');
console.log('Test 5: 被 400 拒分类时仍以拒收说明为准（进度文案不得盖过它）');
{
  const store = mkStore();
  const up = mkUpstream();
  await es.pumpClawHubCatalog(store, { category: 'security', fetchJson: up.fetchJson, rounds: 2 });
  let calls = 0;
  const boom = async (u) => {
    calls += 1;
    if (/category=nope/.test(u)) { const e = new Error('HTTP Error 400: Bad Request'); throw e; }
    return up.fetchJson(u);
  };
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, category: 'nope', fetchJson: boom });
  const hint = String(r.hint || '');
  check('仍回全库这一页（不整源降级）', Array.isArray(r.items) && r.items.length > 0, 'items=' + (r.items || []).length);
  check('文案是拒收说明', /不接受分类/.test(hint), hint);
}

console.log('');
console.log('Test 6: 空目录仍说「没有返回条目」，不套进度口径');
{
  const store = mkStore();
  const empty = async () => ({ items: [], nextCursor: '' });
  const r = await es.searchClawHub({ query: '', page: 1, pageSize: 24, cache: store, fetchJson: empty });
  check('空态文案不变', String(r.hint || '').includes('当前没有返回条目'), String(r.hint));
  check('空态不说后台', !/后台/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log('Test 7: 源码锁 —— 文案走一个函数，判定读落盘戳而不是进程内定时器');
{
  // 该文件是 CRLF，先归一成 LF 再取函数体：否则 indexOf('\n}\n') 永不命中，
  // 取到的是整份文件尾巴，锁面会假绿（test-catalog-pump 同款坑）。
  const src = fs.readFileSync(new URL('../src/extra-sources.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  check('新鲜度常量在场（与泵间隔同量级）', /const CLAWHUB_PUMP_FRESH_MS = /.test(src), 'no CLAWHUB_PUMP_FRESH_MS');
  const s = src.indexOf('export async function searchClawHub');
  const body = src.slice(s, src.indexOf('\n}\n', s) + 2);
  check('searchClawHub 体内调用进度文案函数', /clawhubProgressHint\(/.test(body), 'no call in body');
  check('读的是落盘 pumpedAt（不是模块内变量）', /state\.pumpedAt|st\.pumpedAt/.test(body), 'no pumpedAt read');
  check('既有的「诚实说未知」注释仍在', /无界流必须诚实说/.test(body), 'comment lost');
}

console.log('');
console.log('Test 8: 本地目录攒到单轮上限（40 跳 × 50 ＝ 2000 行）而链未 done ⇒ 绝不许报 hasMore=false');
{
  // 这是 m41100 家族的第四条「谎称取完」通路：翻页请求要的深度（size×page）超过单轮链能攒的
  // 上限时，循环是撞 rounds 上界退出的，state.done 仍是 false（上游明明还有后继）。
  // 旧写法 `p*size<rows.length || (!state.done && rows.length>=p*size)` 在这一格两个分支同时为假
  // ⇒ hasMore=false，面板分页器就地停摆、第 2000 条之后再也翻不动，而后台泵其实还在补。
  // skillsmp 侧同一处写的是 `hasMore: done ? … : true`（未 done 一律 true），两源必须同口径。
  const store = mkStore();
  const up = mkUpstream();          // 每屏 50 行 + 永远给新 cursor（不收敛的上游）
  const r = await es.searchClawHub({ query: '', page: 84, pageSize: 24, cache: store, category: 'security', fetchJson: up.fetchJson });
  const st = store.raw.get(CAT_KEY).value;
  console.log('   实测: calls=' + up.urls.length + ' rows=' + st.rows.length + ' done=' + st.done + ' items=' + r.items.length + ' hasMore=' + String(r.hasMore));
  check('链确实撞上轮次上界而非取完（rows=2000、done=false）', st.rows.length === 2000 && st.done === false, 'rows=' + st.rows.length + ' done=' + st.done);
  check('未取完绝不报 hasMore=false（分页器不许停摆）', r.hasMore === true, 'hasMore=' + String(r.hasMore));
  check('总数仍报未知（不拿 2000 冒充目录上限）', r.total === undefined, 'total=' + JSON.stringify(r.total));
  check('文案不说已全部取回', !/已全部取回/.test(String(r.hint || '')), String(r.hint));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
