// 0.5.232 RED: skillsmp keyword search must move off the dead /api/skills endpoint.
// Live evidence: sk205/sk206/sk207 (old endpoint = Cloudflare 403), sk209-contract.md,
// /openapi.json, and a real /api/v1/skills/search?q=pdf&limit=2 response.
// The v1 endpoint has real page/limit pagination, a {success,data:{skills,pagination}} envelope,
// and 9-key flat rows whose githubUrl still carries /tree/<branch>/<path> (install mapping survives).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchSkillsMp } from '../src/extra-sources.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'extra-sources.js'), 'utf8');
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log('OK  ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (detail ? ' [' + String(detail).slice(0, 260) + ']' : '')); }
}
function memCache() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, v); },
    has(k) { return m.has(k); },
  };
}
function row(id, name = id) {
  return {
    id,
    name,
    author: 'openclaw',
    description: 'desc ' + id,
    contentLanguage: 'en',
    githubUrl: 'https://github.com/openclaw/openclaw/tree/main/skills/' + name,
    skillUrl: 'https://skillsmp.com/creators/openclaw/openclaw/skills-' + name,
    stars: 395109,
    updatedAt: 1779015027,
  };
}
function v1(rows, pagination = {}, filters = { search: 'pdf', sortBy: 'stars' }) {
  return {
    success: true,
    data: { skills: rows, pagination: { page: 1, limit: 24, ...pagination }, filters },
    meta: { requestId: 'req-1', responseTimeMs: 8 },
  };
}

// S1: keyword search uses the live v1 endpoint, q (not search), and unwraps the envelope.
{
  const urls = [];
  const r = await searchSkillsMp({
    query: 'pdf', page: 1, pageSize: 24, cache: null,
    fetchJson: async (u) => { urls.push(u); return v1([row('openclaw-openclaw-skills-nano-pdf-skill-md', 'nano-pdf')], { total: 25, hasNext: true, totalIsExact: false }); },
  });
  const u = new URL(urls[0] || 'https://invalid/');
  check('S1 v1 端点替换旧 /api/skills', u.origin + u.pathname === 'https://skillsmp.com/api/v1/skills/search', urls[0]);
  check('S1 关键词参数名是 q 且不再发 search/cursor', u.searchParams.get('q') === 'pdf' && !u.searchParams.has('search') && !u.searchParams.has('cursor'), urls[0]);
  check('S1 page/limit 真分页参数保留', u.searchParams.get('page') === '1' && u.searchParams.get('limit') === '24', urls[0]);
  check('S1 v1 信封被拆开并映射成行', r.items.length === 1 && r.items[0].slug === 'nano-pdf' && r.items[0].id === 'skillsmp:openclaw-openclaw-skills-nano-pdf-skill-md', JSON.stringify(r).slice(0, 200));
  check('S1 安装三元组不丢（repo@branch/skillDir/ref）', r.items[0] && r.items[0].upstreamUrl === 'openclaw/openclaw@main' && r.items[0].skillDir === 'skills/nano-pdf' && r.items[0].ref === 'main' && r.items[0].installable === true, JSON.stringify(r.items[0] || {}));
}

// S2: page=2 is a real upstream page, never a cursor=start replay.
{
  const urls = [];
  const r = await searchSkillsMp({
    query: 'pdf', page: 2, pageSize: 24, cache: null,
    fetchJson: async (u) => { urls.push(u); return v1([row('page2-row', 'page2-row')], { page: 2, total: 49, hasNext: false, totalIsExact: false }); },
  });
  const u = new URL(urls[0] || 'https://invalid/');
  check('S2 第二页真的发 page=2', u.searchParams.get('page') === '2' && !u.searchParams.has('cursor'), urls[0]);
  check('S2 第二页行不被首页夹具覆盖', r.items.length === 1 && r.items[0].slug === 'page2-row', JSON.stringify(r.items));
  check('S2 hasNext=false 必须 hasMore=false', r.hasMore === false, JSON.stringify({ hasMore: r.hasMore, hint: r.hint }));
}

// S3: totalIsExact=false 的 total 是移动下界，不许当命中总数。
{
  const r = await searchSkillsMp({
    query: 'pdf', page: 1, pageSize: 24, cache: null,
    fetchJson: async () => v1([row('a', 'a')], { total: 25, totalPages: 2, hasNext: true, totalIsExact: false }),
  });
  check('S3 移动下界不冒充 total', r.total === undefined, JSON.stringify({ total: r.total, totalPages: r.totalPages }));
  check('S3 移动下界不冒充 totalPages', r.totalPages === undefined, JSON.stringify({ totalPages: r.totalPages }));
  // windowed 的语义是「上游硬窗口封顶」（legacy 1000/480 那种）。v1 没有封顶，只是不给
  // 可核验总数 ⇒ 必须留 windowed:false（不得谎报被裁剪），翻页出路由 hint 说清。
  check('S3 无窗口封顶声明 + 翻页提示保留', r.windowed === false && typeof r.hint === 'string' && r.hint.includes('没有给出'), JSON.stringify({ windowed: r.windowed, hint: r.hint }));
}

// S4: totalIsExact=true 时精确总数照报。
{
  const r = await searchSkillsMp({
    query: 'pdf', page: 1, pageSize: 24, cache: null,
    fetchJson: async () => v1([row('a', 'a')], { total: 1, totalPages: 1, hasNext: false, totalIsExact: true }),
  });
  check('S4 精确 total 照报', r.total === 1, JSON.stringify({ total: r.total }));
  check('S4 精确 totalPages 照报', r.totalPages === 1, JSON.stringify({ totalPages: r.totalPages }));
  check('S4 精确且到底时 hasMore=false', r.hasMore === false, JSON.stringify({ hasMore: r.hasMore }));
}

// S5: 有 cache 时关键词搜索也不许走旧 cursor 链/旧端点；页缓存仍生效。
{
  const c = memCache();
  const urls = [];
  const fj = async (u) => { urls.push(u); return v1([row('cached-row', 'cached-row')], { total: 25, hasNext: true, totalIsExact: false }); };
  const r1 = await searchSkillsMp({ query: 'pdf', page: 1, pageSize: 24, cache: c, fetchJson: fj });
  const r2 = await searchSkillsMp({ query: 'pdf', page: 1, pageSize: 24, cache: c, fetchJson: fj });
  check('S5 cache 在场也只打 v1（无 /api/skills、无 cursor）', urls.length === 1 && urls.every((u) => u.includes('/api/v1/skills/search') && !u.includes('cursor=')), JSON.stringify(urls));
  check('S5 页缓存命中（第二次不再打上游）', r2.items.length === 1 && r2.items[0].slug === 'cached-row', JSON.stringify(urls));
  check('S5 缓存结果仍带源标识', r1.source === 'skillsmp' && r2.source === 'skillsmp', JSON.stringify({ a: r1.source, b: r2.source }));
}

// S6: 上游错误信封必须抛出，不得伪造成「0 条成功」。
{
  let threw = '';
  try {
    await searchSkillsMp({
      query: 'pdf', page: 1, pageSize: 24, cache: null,
      fetchJson: async () => ({ success: false, error: { code: 'RATE_LIMITED', message: 'rate limited' } }),
    });
  } catch (e) { threw = String((e && e.message) || e); }
  check('S6 RATE_LIMITED 错误信封原样 surfaced', /RATE_LIMITED/i.test(threw), threw || 'no throw');
}

// S7: 源码面锁——v1 URL 与 q 参数必须在场。
check('S7 v1 搜索 URL 常量/字面量在场', src.includes('https://skillsmp.com/api/v1/skills/search'), '');
check('S7 v1 参数构造使用 q（不再只认 search）', /URLSearchParams\(\{\s*q\b/.test(src) || /params\.set\(["']q["']/.test(src), '');

// S8 / Test 23: 死区收口话术锁定 SKILLSMP_DEAD_END_NOTE 字面；不许再承诺翻页，也不许报数字。
{
  const deadEndLine = src.split('\n').find((line) => line.startsWith('const SKILLSMP_DEAD_END_NOTE =')) || '';
  check('S8/Test 23 SKILLSMP_DEAD_END_NOTE 锁定为「只能显示到这里了；技能目录到此结束了；页面参数失效了」', deadEndLine.includes('"只能显示到这里了；技能目录到此结束了；页面参数失效了"'), deadEndLine);
  check('S8/Test 23 死区收口话术不得出现「继续翻页/看到更多」', !/继续翻页|看到更多/.test(deadEndLine), deadEndLine);
  check('S8/Test 23 死区收口话术不得出现数字', !/\d/.test(deadEndLine), deadEndLine);
}

console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
