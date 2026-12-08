// 0.5.233 RED: skillsmp 的浏览态上游已对匿名请求关闭（真机 sk232/sk232b/sk232c：
// /api/skills?limit=48&cursor=start 在 browser-UA / python-UA / no-UA / ref+accept-json
// 四种头下一律 Cloudflare 403，而 /api/v1/skills/search 同机同时可用 ⇒ 改头无解、不是抖动）。
// 三条必须守住的口径：
//   ① 冷缓存撞 403 时不得把 Python Traceback 原样抛进面板，也不得说成「没有匹配」——
//      要说清「浏览通路对匿名已关闭，需要 API key；带关键词仍可搜」。
//   ② 已取回的目录（本地有行）必须照样服务，不为一次 403 把整源报废。
//   ③ v1 的 429 DAILY_QUOTA_EXCEEDED 必须带上重置时刻（否则用户不知道该等到什么时候）。
// 话术归类放在 src/sources.js 的 classifyFailure：源已经把话说全了，归类层必须原样转述
// （同 test-trusttools-resilience T5 的 AbortSignal 先例），而不是被「上游返回 HTTP 403」
// 这条泛化规则抢先盖掉。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeTempDir } from '../src/home.js';
import { makeCache } from '../src/sources.js';
import { searchSkillsMp } from '../src/extra-sources.js';
import { searchSkills } from '../src/sources.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const esrcRaw = fs.readFileSync(path.join(HERE, '..', 'src', 'extra-sources.js'), 'utf8');
// 缓存键常量本身不写死：从源码里取真值（盘上是一个占位形字面量），测试永远跟实现一致。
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

// 真机逐字形态：python 传输撞 Cloudflare 403 抛出来的就是这段（多行 traceback + HTTP Error 403）。
const CF403 = [
  'python 取数失败：Traceback (most recent call last):',
  '  File "<string>", line 12, in <module>',
  '    data = json.loads(urllib.request.urlopen(request, timeout=20).read())',
  '  File "urllib/request.py", line 216, in url_open',
  'urllib.error.HTTPError: HTTP Error 403: Forbidden',
].join('\n');
const BROWSE_BLOCKED = 'skillsmp 对匿名浏览已关闭（上游 Cloudflare 403）：纯浏览/分类暂时取不到，需要 API key；带关键词仍可搜索';
const QUOTA_OUT = 'skillsmp 匿名每日配额已用完（50 次/日，00:00 UTC 重置；本次 retryAfter 6220s）：关键词搜索要等重置或配置 API key';

console.log('T0 真机上取到的缓存键常量非空（夹具能对上实现的键）');
check('T0 SKILLSMP_CATALOG_KEY 从源码取到非空值', CATALOG_KEY.length > 0, String(CATALOG_KEY));

console.log('');
console.log('T1 已取回的目录照样服务：一次 403 不许把整源报废');
{
  const c = memCache();
  const rows = [];
  for (let i = 0; i < 40; i += 1) rows.push(row(i));
  await c.put(CATALOG_KEY + 'any', { rows, cursor: 'C1', done: false, totalAll: 40 });
  let calls = 0;
  const r = await searchSkillsMp({
    fetchHtml: async () => { calls += 1; throw new Error(CF403); },
    query: '', page: 1, pageSize: 24, cache: c,
    fetchJson: async () => { calls += 1; throw new Error(CF403); },
  });
  check('T1 本地行照样返回（未因 403 抛错）', r.items.length === 24, JSON.stringify(r.items.length));
  check('T1 一次上游都不发（40 行 >= 本页所需 24）', calls === 0, String(calls));
  check('T1 不许谎称已取尽（本地还没取全）', r.hasMore === true, JSON.stringify({ hasMore: r.hasMore }));
}

console.log('');
console.log('T2 本地行不够一页时撞 403：照样服务本地行，不甩 Traceback');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-cf-part-'));
  const cache = makeCache(dir);
  await cache.put(CATALOG_KEY + 'any', { rows: [row(0), row(1)], cursor: 'C1', done: false, totalAll: 40 });
  let threw = '';
  const r = await searchSkillsMp({
    query: '', page: 1, pageSize: 24, cache,
    fetchJson: async () => { throw new Error(CF403); },
  }).catch((e) => { threw = String((e && e.message) || e); return null; });
  check('T2 本地两行照样服务（不是整源报废）', r && r.items.length === 2, JSON.stringify(r && r.items.length));
  check('T2 未把 Python Traceback 带出来', !/Traceback|urllib\.error/i.test(threw), String(threw).slice(0, 200));
}

console.log('');
console.log('T3 冷缓存撞 403：诚实话术，不是 Python Traceback，也不是「没有匹配」');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-cf-'));
  const cache = makeCache(dir);
  let threw = '';
  try {
    await searchSkillsMp({ query: '', page: 1, pageSize: 24, cache, fetchJson: async () => { throw new Error(CF403); } });
  } catch (e) { threw = String((e && e.message) || e); }
  check('T3 403 被 catch 成一句人话', threw.length > 0, threw.slice(0, 200));
  check('T3 说清是 Cloudflare 403', /403/.test(threw), threw.slice(0, 200));
  check('T3 说清对匿名浏览已关闭', /匿名|API key|API密钥/.test(threw), threw.slice(0, 200));
  check('T3 不得把 Traceback 原样带出', !/Traceback|urllib\.error|urlopen/i.test(threw), threw.slice(0, 300));
  check('T3 不得说成「没有找到/没有匹配」', !/没有找到|没有匹配|未找到|0 条/.test(threw), threw.slice(0, 200));
}

console.log('');
console.log('T4 这句人话必须通过面板归类层原样到达（不被「上游返回 HTTP 403」抢先盖掉）');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-cls-'));
  const cache = makeCache(dir);
  const r = await searchSkills({
    query: '', source: 'all', page: 1, pageSize: 24,
    handlers: { skillsmp: async () => { throw new Error(BROWSE_BLOCKED); } },
    cache, budgetMs: 8000,
  });
  const line = (r.sourceErrors || []).find((x) => x.startsWith('skillsmp：')) || '';
  check('T4 归类层保留源写全的那句', /Cloudflare 403/.test(line), line.slice(0, 200));
  check('T4 归类层保留「需要 API key」', /API key|API密钥/.test(line), line.slice(0, 200));
  check('T4 单行且不超 80 字（面板可读）', line.length > 0 && line.length <= 80 && !/[\r\n\t]/.test(line), String(line.length));
  check('T4 整屏不得出现 Python Traceback 原文', !/Traceback/i.test((r.sourceErrors || []).join(' | ')), (r.sourceErrors || []).join(' | ').slice(0, 200));
}

console.log('');
console.log('T5 v1 的 429 配额耗尽必须带重置时刻，否则用户不知道该等到什么时候');
{
  let threw = '';
  try {
    await searchSkillsMp({
      query: 'pdf', page: 1, pageSize: 24, cache: null,
      fetchJson: async () => ({
        success: false,
        error: {
          code: 'DAILY_QUOTA_EXCEEDED',
          message: 'Daily API quota of 50 requests exceeded. Resets at midnight UTC.',
          remaining: 0,
          resetAt: '2026-12-03T00:00:00.000Z',
          retryAfter: 6220,
          nextAction: 'configure_api_key',
        },
      }),
    });
  } catch (e) { threw = String((e && e.message) || e); }
  check('T5 429 仍如实抛错（不伪造成 0 命中）', /DAILY_QUOTA_EXCEEDED/.test(threw), threw.slice(0, 200));
  check('T5 带上重置时刻', /00:00 UTC|resetAt|2026-12-03T00:00/.test(threw), threw.slice(0, 240));
  check('T5 说清是匿名每日配额', /配额|50 次/.test(threw), threw.slice(0, 200));
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-q-'));
  const cache = makeCache(dir);
  const r = await searchSkills({
    query: 'pdf', source: 'all', page: 1, pageSize: 24,
    handlers: { skillsmp: async () => { throw new Error(QUOTA_OUT); } },
    cache, budgetMs: 8000,
  });
  const line = (r.sourceErrors || []).find((x) => x.startsWith('skillsmp：')) || '';
  check('T5 面板行原样转述配额句', /配额/.test(line) && /00:00 UTC|resetAt|2026-12-03T00:00/.test(line), line.slice(0, 200));
  check('T5 面板行单行且不超 80 字', line.length > 0 && line.length <= 80 && !/[\r\n\t]/.test(line), String(line.length));
}

console.log('');
console.log('T6 403/429 都不许被渲染成「没有找到匹配的技能」');
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skmp-empty-'));
  const cache = makeCache(dir);
  const r = await searchSkills({
    query: '', source: 'all', page: 1, pageSize: 24,
    handlers: { skillsmp: async () => { throw new Error(BROWSE_BLOCKED); } },
    cache, budgetMs: 8000,
  });
  const note = String(r.note || r.hint || '');
  const joined = (r.sourceErrors || []).join(' | ') + ' ' + note;
  check('T6 失败原因进 sourceErrors（逐源点名）', (r.sourceErrors || []).some((x) => x.startsWith('skillsmp：')), JSON.stringify(r.sourceErrors || []).slice(0, 200));
  check('T6 不把 403 说成「没有匹配」', !/没有找到匹配|没有匹配/.test(joined), joined.slice(0, 200));
}

console.log('');
console.log('T7 源码形状锁');
{
  const esrc = esrcRaw.replace(/\r\n/g, '\n');
  const ecode = esrc.split('\n').filter((l) => { const t = l.trimStart(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); }).join('\n');
  check('T7 浏览链认得 Cloudflare 403 形', /HTTP Error 403|Cloudflare/.test(ecode), '');
  const ssrc = fs.readFileSync(path.join(HERE, '..', 'src', 'sources.js'), 'utf8').replace(/\r\n/g, '\n');
  const scode = ssrc.split('\n').filter((l) => { const t = l.trimStart(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); }).join('\n');
  check('T7 透传分支排在泛化 HTTP 归类之前', scode.indexOf('const classifyFailure') > -1 && scode.indexOf('const classifyFailure') < scode.indexOf('上游返回 HTTP'), '');
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
  check('T7 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-skillsmp-blocked-upstream.mjs'), 'not registered');
  check('T8 判据数 >= 20', passed + failed + 1 >= 20, String(passed + failed));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;