// 0.5.209 RED：browse.sh 分类面——行行带真 category（sk99 V1 479/479、sk99b W1 184 类），
// 但 handler 签名连 category 入参都没有（src/sources.js:441），上游又实测不认 category/tags
// （sk99b W2 四种带参请求全回同一份 479 行）⇒ 分类只能由 handler 本地筛整份目录（local-filter，
// 同 modelscope 形）。表行却写死 false/none（category-capability.js:30）⇒ 三层后果：
//   ① tail 逐类取数整批 tailRejected("unsupported")、一次上游都不打（第 4 条令禁形）；
//   ② 面板 chip 只能当页派生（无条数、窗 32 截断 184 类）；
//   ③ 聚合层「分类为面板本地过滤（仅当前页）」对它是假陈述——整份目录就在 cache 里。
// 附带修一条：CLI 兜底触发条件 items.length===0 && q 让「越界空页」也打 CLI（matched 明明有货）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchSkills } from '../src/sources.js';
import * as cc from '../src/category-capability.js';

const W = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) { passed++; console.log('  OK ' + name); }
  else { failed++; REDS.push(name); console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + String(got).slice(0, 200))); }
}

// 与 test-total-pages.mjs:22 同一函数体切片法（searchBrowseSh 未导出，dead-exports 门锁着）
function extractFnBody(source, header) {
  const start = source.indexOf(header);
  if (start < 0) return null;
  let quote = 0, paren = 1;
  let i = start + header.length;
  for (; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (quote !== 0) { if (ch === 92) i++; else if (ch === quote) quote = 0; continue; }
    if (ch === 39 || ch === 34 || ch === 96) { quote = ch; continue; }
    if (ch === 40) paren++;
    else if (ch === 41) { paren--; if (paren === 0) break; }
  }
  const brace = source.indexOf('{', i + 1);
  if (brace < 0) return null;
  let depth = 0;
  for (let j = brace; j < source.length; j++) {
    const c = source.charCodeAt(j);
    if (quote !== 0) { if (c === 92) j++; else if (c === quote) quote = 0; continue; }
    if (c === 39 || c === 34 || c === 96) { quote = c; continue; }
    if (c === 123) depth++;
    else if (c === 125) { depth--; if (depth === 0) return source.slice(start, j + 1); }
  }
  return null;
}

const SR = fs.readFileSync(path.join(W, 'src/sources.js'), 'utf8');
const fnSrc = extractFnBody(SR, 'async function searchBrowseSh(');
const mkSlice = (rows, p, size) => rows.slice((p - 1) * size, (p - 1) * size + size);
const winProcess = { platform: 'win32', env: { ComSpec: 'cmd.exe' } };
const row = (n, cat, desc) => ({ slug: 'acme/s' + n, name: 's' + n, title: 'T' + n, description: desc || ('d' + n), category: cat, tags: [], hostname: 'acme.example', installCount: n, updated: '2026-05-19' });

function buildHandler(apiRows, cliRows) {
  const calls = [];
  const fakeExecFile = (c0, rest, opts, cb) => {
    calls.push(rest);
    setImmediate(() => cb(null, JSON.stringify({ skills: cliRows || [] }), ''));
  };
  const fakeFetchText = async () => JSON.stringify({ skills: apiRows });
  const fn = new Function('fetchText', 'execFile', 'pageSlice', 'childEnv', 'process', 'return ' + fnSrc)(fakeFetchText, fakeExecFile, mkSlice, () => ({}), winProcess);
  return { fn, calls };
}

console.log('');
console.log('Test 1: handler 收 category——本地筛的是整份 matched，不是当前页');
{
  if (!fnSrc) { check('函数体可切片', false, '未找到 searchBrowseSh'); }
  else {
    const rows = [];
    for (let i = 1; i <= 10; i++) rows.push(row(i, 'docs'));
    for (let i = 11; i <= 20; i++) rows.push(row(i, 'tools'));
    for (let i = 21; i <= 30; i++) rows.push(row(i, 'misc'));
    const { fn, calls } = buildHandler(rows, []);
    const r = await fn({ query: '', page: 1, pageSize: 24, cache: null, sort: '', category: 'docs' });
    check('category=docs 交回该分类全部 10 行（整份目录里筛，不是窗口里筛）',
      r.items.length === 10 && r.items.every((x) => x.category === 'docs'), 'n=' + r.items.length);
    check('total 是筛后集合 10（上游没有这个数，本地算出来的，必须如实）', r.total === 10, 'total=' + String(r.total));
    check('筛后只剩一页 ⇒ hasMore=false 诚实收口', r.hasMore === false, String(r.hasMore));
    check('出参带 facetUsed（tail 正证门的凭据：sources.js:1511 读的就是它）',
      String(r.facetUsed || '').toLowerCase() === 'docs', JSON.stringify(r.facetUsed));
    check('出参声明 categoryInfo:true（聚合层 catSupported 听声明）', r.categoryInfo === true, JSON.stringify(r.categoryInfo));
    check('无命中类别交空集合且如实 total=0（不回落成全目录冒充）',
      (await fn({ query: '', page: 1, pageSize: 24, cache: null, sort: '', category: 'nope' })).items.length === 0,
      '');
    check('不带 category 时行为不变（30 行全量、total=30）',
      (await fn({ query: '', page: 1, pageSize: 24, cache: null, sort: '' })).total === 30, '');
    check('全程没打 CLI（分类态无命中是事实，不是取数失败）', calls.length === 0, 'cliCalls=' + calls.length);
  }
}

console.log('');
console.log('Test 2: 分类态翻页 —— 越界空页绝不再触发 CLI 兜底（matched 有货）');
{
  if (fnSrc) {
    const rows = [];
    for (let i = 1; i <= 60; i++) rows.push(row(i, 'docs', 'pdf thing ' + i));
    const { fn, calls } = buildHandler(rows, [row(900, 'docs', 'pdf cli')]);
    const r1 = await fn({ query: 'pdf', page: 1, pageSize: 24, cache: null, sort: '', category: 'docs' });
    check('第 1 屏 24 行、total=60（筛后集合大小）', r1.items.length === 24 && r1.total === 60,
      'n=' + r1.items.length + ' total=' + String(r1.total));
    const r3 = await fn({ query: 'pdf', page: 3, pageSize: 24, cache: null, sort: '', category: 'docs' });
    check('第 3 屏尾屏 12 行', r3.items.length === 12, 'n=' + r3.items.length);
    const r4 = await fn({ query: 'pdf', page: 4, pageSize: 24, cache: null, sort: '', category: 'docs' });
    check('第 4 屏越界：items=0 但 hasMore=false（集合到底）', r4.items.length === 0 && r4.hasMore === false,
      'n=' + r4.items.length + ' hasMore=' + String(r4.hasMore));
    check('越界空页不得打 CLI（旧判据 items.length===0&&q 的假路）', calls.length === 0, 'cliCalls=' + calls.length);
  }
}

console.log('');
console.log('Test 3: CLI 兜底腿同样吃 category（备用通道回来也得筛）');
{
  if (fnSrc) {
    const cliRows = [row(1, 'docs', 'pdf a'), row(2, 'tools', 'pdf b'), row(3, 'docs', 'pdf c')];
    const { fn, calls } = buildHandler([], cliRows);
    const r = await fn({ query: 'pdf', page: 1, pageSize: 24, cache: null, sort: '', category: 'docs' });
    check('API 无命中 + category=docs ⇒ CLI 集合筛到 2 行', r.items.length === 2 && r.items.every((x) => x.category === 'docs'),
      'n=' + r.items.length);
    check('CLI 腿 total 也是筛后集合 2', r.total === 2, 'total=' + String(r.total));
    check('CLI 腿带 facetUsed（正证门不分通道）', String(r.facetUsed || '').toLowerCase() === 'docs', JSON.stringify(r.facetUsed));
    check('确实打了一次 CLI（整份无命中才允许兜底）', calls.length === 1, 'cliCalls=' + calls.length);
  }
}

console.log('');
console.log('Test 4: 能力表行——browse.sh 升为 local-filter（实测凭据 sk99/sk99b）');
{
  const cap = cc.categoryCapability('browse.sh');
  check('browse.sh supportsCategory=true（行行带 category，479/479 实测）', cap.supportsCategory === true, JSON.stringify(cap));
  check('facetProof=local-filter（上游不认参数、本地筛整份＝取全）', cap.facetProof === 'local-filter', JSON.stringify(cap));
  check('isLocalFilterSource(browse.sh)=true', cc.isLocalFilterSource('browse.sh') === true, '');
  check('isTailExhaustiveSource(browse.sh)=true（整份在手，逐类取数可穷尽）', cc.isTailExhaustiveSource('browse.sh') === true, '');
  const list = cc.categoryCapableSources(['skills.sh', 'clawhub', 'skillsmp', 'trusttools', 'browse.sh', 'lobehub', 'skillhub', 'modelscope']);
  check('capableSources 七源含 browse.sh（tail 选源不再跳过它）',
    list.join(',') === 'clawhub,skillsmp,trusttools,browse.sh,lobehub,skillhub,modelscope', list.join(','));
  const body = fs.readFileSync(path.join(W, 'src/category-capability.js'), 'utf8');
  check('注释里「browse.sh 同上 → false」旧断语已改写（断语必须跟实测走）',
    !/browse\.sh[^\n]*→\s*false/.test(body), (body.match(/browse\.sh[^\n]*/) || [''])[0].slice(0, 120));
}

console.log('');
console.log('Test 5: 聚合层端到端（真 handler 形状喂进 searchSkills）——「仅当前页」假陈述消失');
{
  if (fnSrc) {
    const rows = [];
    for (let i = 1; i <= 40; i++) rows.push(row(i, i % 2 ? 'docs' : 'tools'));
    const h = buildHandler(rows, []);
    const r = await searchSkills({
      query: '', source: 'browse.sh', page: 1, pageSize: 24, cache: null,
      category: 'docs', handlers: { 'browse.sh': (opts) => h.fn(opts) },
    });
    const note = String(r.categoryNote || '');
    check('20 行 docs 全交回（聚合层不再只做当页过滤）', r.items.length === 20 && r.items.every((x) => x.category === 'docs'),
      'n=' + r.items.length);
    check('「仅当前页」话术不再出现（整份目录在手，这句对 browse.sh 是假陈述）',
      !/仅当前页/.test(note), JSON.stringify(note));
    check('「不提供分类信息」话术不得出现（它提供）', !/不提供分类信息/.test(note), JSON.stringify(note));
    check('聚合 filteredOut=0（handler 已筛过，聚合层二次过滤是空转）', r.filteredOut === 0, JSON.stringify(r.filteredOut));
  }
}

console.log('');
console.log('Test 6: 源码形状锁');
{
  if (fnSrc) {
    check('签名收 category', /\{[^}]*\bcategory\b[^}]*\}\s*\)/.test(fnSrc.slice(0, 140)), fnSrc.slice(0, 140));
    check('CLI 兜底触发看的是整份命中集合（matched），不是本页 items',
      /if \(matched\.length === 0 && q\)/.test(fnSrc), (fnSrc.match(/if \([^)]*=== 0 && q\)/g) || []).join(' | '));
    check('两条返回腿都带 facetUsed', (fnSrc.match(/facetUsed/g) || []).length >= 3,
      'facetUsed 出现 ' + (fnSrc.match(/facetUsed/g) || []).length + ' 次');
  }
}

console.log('');
console.log('Test 7: 两通道皆空的分类腿 —— 空集合也必须带正证（变异 M6 的补判据）');
{
  if (fnSrc) {
    const rows = [row(1, 'docs', 'pdf a'), row(2, 'tools', 'pdf b')];
    const { fn, calls } = buildHandler(rows, []);
    // 词有命中（pdf 命中两行）、这个类没有（nope）⇒ 不该打 CLI、必须如实交空且带 facetUsed
    const r = await fn({ query: 'pdf', page: 1, pageSize: 24, cache: null, sort: '', category: 'nope' });
    check('词有命中而该类无命中 ⇒ 交空集合（不拿别的类冒充）',
      Array.isArray(r.items) && r.items.length === 0, 'n=' + String(r.items && r.items.length));
    check('该腿不打 CLI（CLI 的 find 不认 category，兜底不会多出该类的行）',
      calls.length === 0, 'cliCalls=' + calls.length);
    check('空集合腿同样带 facetUsed（正证门认筛子生效过，与有没有行无关）',
      String(r.facetUsed || '').toLowerCase() === 'nope', JSON.stringify(r.facetUsed));
    check('空集合腿声明 categoryInfo:true', r.categoryInfo === true, JSON.stringify(r.categoryInfo));
    check('空集合腿 total=0 / hasMore=false 如实', r.total === 0 && r.hasMore === false,
      'total=' + String(r.total) + ' hasMore=' + String(r.hasMore));
    // 两条通道都空（词也没命中）：hint 必须说到，且分类态仍带正证
    const h2 = buildHandler([], []);
    const r2 = await h2.fn({ query: 'zzz', page: 1, pageSize: 24, cache: null, sort: '', category: 'docs' });
    check('两通道皆空仍带 hint（用户分不清「没有」与「没打通」）',
      typeof r2.hint === 'string' && r2.hint.length > 0, JSON.stringify(String(r2.hint).slice(0, 60)));
    check('两空腿也带 facetUsed（分类态的正证不分有没有货）',
      String(r2.facetUsed || '').toLowerCase() === 'docs', JSON.stringify(r2.facetUsed));
  }
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
for (const r of REDS) console.log('RED| ' + r);
process.exit(failed ? 1 : 0);
