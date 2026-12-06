// 0.5.273 RED: skillsmp 浏览面在旧端点对匿名关闭（0.5.233 起 403 Cloudflare）后，
// 聚合层必须区分「空结果」与「源不可用」，且绝不为一次 403 把已取回的行从本次交付里删掉、
// 也绝不承诺「接着翻页会继续往后取」（反向谎报，0.5.206 已判死）。
// 三条口径：
//   ① 本地有行 + 上游关门 ⇒ 已取回的行照样出屏（不丢数据），但 hasMore/total 留未知、
//      hint 点明「对匿名浏览已关闭，需 API key；带关键词仍可搜索」。
//   ② 冷缓存（本地无行）+ 上游关门 ⇒ 源以人话形式进 sourceErrors（「对匿名…已关闭」），
//      面板不得渲染成泛化「上游返回 HTTP 403（该来源拒绝或找不到这次请求）」，也不得说「没有匹配」。
//   ③ v1 搜索面（带关键词）不受浏览面关门影响——同一 fetchJson 下 403 关门态，
//      关键词态仍按 v1 契约取数（上游行为独立，浏览端点 403 不等于搜索端点 403）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeTempDir } from '../src/home.js';
import { makeCache, searchSkills } from '../src/sources.js';
import { searchSkillsMp } from '../src/extra-sources.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const esrcRaw = fs.readFileSync(path.join(HERE, '..', 'src', 'extra-sources.js'), 'utf8');
const CATALOG_KEY = (esrcRaw.match(/const SKILLSMP_CATALOG_KEY = "([^"]*)"/) || [])[1] || '';
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log('OK   ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (detail ? ' [' + String(detail).slice(0, 300) + ']' : '')); }
}
function memCache() {
  const m = new Map();
  return { async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); }, has(k) { return m.has(k); } };
}
function row(i) {
  return { id: 'sk-' + i, name: 'skill-' + i, slug: 'skill-' + i, author: 'o', description: 'd', stars: 10, githubUrl: 'https://github.com/o/o/tree/main/skills/skill-' + i };
}
// 真机逐字形态：python 传输撞 Cloudflare 403 抛出的多行 traceback + HTTP Error 403。
const CF403 = [
  'python 取数失败：Traceback (most recent call last):',
  '  File "<string>", line 12, in <module>',
  '    data = json.loads(urllib.request.urlopen(request, timeout=20).read())',
  '  File "urllib/request.py", line 216, in url_open',
  'urllib.error.HTTPError: HTTP Error 403: Forbidden',
].join('\n');

console.log('S0 夹具前置（缓存键常量取到）');
check('S0 SKILLSMP_CATALOG_KEY 非空', CATALOG_KEY.length > 0, String(CATALOG_KEY));

console.log('');
console.log('S1 本地有行 + 上游关门：行不丢，但不承诺续翻');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-273-partial-'));
  const cache = makeCache(dir);
  await cache.put(CATALOG_KEY + 'any', { rows: [row(0), row(1)], cursor: 'C1', done: false, totalAll: 40 });
  const r = await searchSkillsMp({
    query: '', page: 1, pageSize: 24, cache,
    fetchJson: async () => { throw new Error(CF403); },
  });
  check('S1 本地两行照样出屏（行不丢）', Array.isArray(r.items) && r.items.length === 2, JSON.stringify(r.items && r.items.length));
  check('S1 不再谎称可续翻（hasMore !== true）', r.hasMore !== true, JSON.stringify(r.hasMore));
  check('S1 hint 点明对匿名浏览已关闭 + 可带关键词搜', /对匿名浏览已关闭/.test(String(r.hint || '')) && /关键词|API key/i.test(String(r.hint || '')), String(r.hint || '').slice(0, 200));
  check('S1 载荷带 blocked 标记（聚合层可据以归因）', r.blocked === true, JSON.stringify({ blocked: r.blocked }));
}

console.log('');
console.log('S2 冷缓存 + 上游关门：人话进 sourceErrors，不是泛化 HTTP 403');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-273-cold-'));
  const cache = makeCache(dir);
  const r = await searchSkills({
    query: '', source: 'all', page: 1, pageSize: 24,
    handlers: { skillsmp: async () => {
      // 冷缓存态：extend 腿本地无行 ⇒ 抛人话（与 0.5.233 T3 同形状）。
      throw new Error('skillsmp 对匿名浏览已关闭（上游 Cloudflare 403）：纯浏览/分类暂时取不到，需要 API key；带关键词仍可搜索');
    } },
    cache, budgetMs: 8000,
  });
  const line = (r.sourceErrors || []).find((x) => x.startsWith('skillsmp：')) || '';
  check('S2 sourceErrors 点名 skillsmp', line.length > 0, JSON.stringify(r.sourceErrors || []).slice(0, 200));
  check('S2 保留「对匿名浏览已关闭」人话', /对匿名浏览已关闭|已关闭/.test(line), line.slice(0, 200));
  check('S2 保留「需要 API key / 带关键词可搜」', /API key|API密钥|关键词/.test(line), line.slice(0, 200));
  check('S2 不被泛化成「上游返回 HTTP 403」', !/上游返回 HTTP 403/.test(line), line.slice(0, 200));
  check('S2 不说成「没有匹配」', !/没有找到匹配|没有匹配/.test((r.sourceErrors || []).join(' | ')), (r.sourceErrors || []).join(' | ').slice(0, 200));
}

console.log('');
console.log('S3 关键词搜索面（v1）不受浏览面 403 影响');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-273-v1-'));
  const cache = makeCache(dir);
  const r = await searchSkillsMp({
    query: 'pdf', page: 1, pageSize: 24, cache,
    fetchJson: async (url, opt) => {
      if (/\/api\/v1\/skills\/search/.test(String(url))) {
        // v1 端点独立可用：回 2 条 + 精确 total。
        return { success: true, data: { skills: [row(0), row(1)], pagination: { total: 2, totalIsExact: true, hasNext: false } } };
      }
      throw new Error(CF403);
    },
  });
  check('S3 v1 关键词态取回 2 行', Array.isArray(r.items) && r.items.length === 2, JSON.stringify(r.items && r.items.length));
  check('S3 v1 精确 total=2', r.total === 2, JSON.stringify(r.total));
  check('S3 不带浏览面 blocked 标记', r.blocked !== true, JSON.stringify({ blocked: r.blocked }));
}

console.log('');
console.log('S4 源码形状锁：浏览链认得 Cloudflare 403 + 关门人话 + 新套件登记');
{
  const esrc = esrcRaw.replace(/\r\n/g, '\n');
  const ecode = esrc.split('\n').filter((l) => { const s = l.trimStart(); return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*'); }).join('\n');
  check('S4 浏览链认得 Cloudflare 403 形', /HTTP Error 403|Cloudflare|Just a moment/.test(ecode), '');
  check('S4 源写全关门人话（含 对匿名 与 API key）', /对匿名浏览已关闭/.test(ecode) && /API key|API密钥/.test(ecode), '');
  const ssrc = fs.readFileSync(path.join(HERE, '..', 'src', 'sources.js'), 'utf8').replace(/\r\n/g, '\n');
  const scode = ssrc.split('\n').filter((l) => { const s = l.trimStart(); return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*'); }).join('\n');
  check('S4 人话透传腿排在泛化 HTTP 归类之前', scode.indexOf('const classifyFailure') > -1 && scode.indexOf('const classifyFailure') < scode.indexOf('上游返回 HTTP'), '');
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
  check('S4 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-skillsmp-browse-closed-honest.mjs'), 'not registered');
  check('S5 判据数 >= 15', passed + failed + 1 >= 15, String(passed + failed));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
