#!/usr/bin/env node
// test-total-pages.mjs — TDD: 分页总页数的诚实性。
// 事实：clawhub 的 browse 目录是 30k+ 且不封顶的 cursor 流，上游从不返回 total。
//       因此「精确总页数」对它是不可能的；谎报一个下界（共 2 页）比说「未知」更糟。
// 规格：单源若不知道自己有多少页 → totalPages 必须是 undefined，客户端走窗口式 +「可继续加载」；
//       只有真正耗尽游标（done=true）才给精确值。
import { searchSkills, makeCache } from '../src/sources.js';
import { searchLobeHubMarket } from '../src/lobehub-market.js';
import fs from 'node:fs';
import path from 'node:path';
import { safeTempDir } from '../src/home.js';

let passed = 0, failed = 0, skipped = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log('  \u2713 ' + name); }
  else { failed++; console.log('  \u2717 ' + name + (detail ? '  ' + detail : '')); }
};
const skip = (n, d = '') => { skipped++; console.log('  SKIP ' + n + (d ? '  [' + String(d).slice(0, 70) + ']' : '')); };
// extractFnBody：取函数**体**（含外层大括号）。不能用 test-batch-select.mjs:21 那种从 header 起
// 计深度的形状 —— 本函数签名带解构默认值参数 `{ query = "", ... }`，参数里的 `}` 会把深度打回 0，
// 于是只切到签名尾（len=87）。正解＝先扫过形参表（圆括号深度 0 处的那个 `)`），再取其后第一个 `{`。
function extractFnBody(source, header) {
  const start = source.indexOf(header);
  if (start < 0) return null;
  let quote = 0, paren = 1; // header 已含开括号 ⇒ 从 1 起算，否则会被函数体内第一个 `(` 误判收尾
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
    if (c === 47 && source.charCodeAt(j + 1) === 47) { const nl = source.indexOf('\n', j); j = nl < 0 ? source.length : nl; continue; }
    if (c === 123) depth++;
    else if (c === 125) { depth--; if (depth === 0) return source.slice(start, j + 1); }
  }
  return null;
}

const W = path.resolve(import.meta.dirname, '..');
const dir = path.join(safeTempDir(), 'dsh-tp-' + Date.now());
const cache = makeCache(dir);
const fakeRows = Array.from({ length: 600 }, (_, i) => ({
  id: 'fake-' + i, slug: 'fake-skill-' + i, displayName: 'Fake ' + i,
  summary: 'x', ownerHandle: 'owner', downloads: i,
}));

console.log('\nTest 1: 游标未尽（无界流）→ totalPages 未知，绝不谎报');
{
  await cache.put('clawhub_catalog_v1', { rows: fakeRows, cursor: 'still-going', done: false });
  const r = await searchSkills({ query: '', source: 'clawhub', page: 1, pageSize: 24, cache });
  check('items = 24', r.items.length === 24);
  check('hasMore = true', r.hasMore === true, 'got ' + r.hasMore);
  check('totalPages undefined (honest unknown)', r.totalPages === undefined, 'got ' + r.totalPages);
  check('pages undefined too (client needs 0)', r.pages === undefined || r.pages === 0, 'got ' + r.pages);
}

console.log('\nTest 2: 游标耗尽 → 精确总页数');
{
  await cache.put('clawhub_catalog_v1', { rows: fakeRows, cursor: null, done: true });
  const r = await searchSkills({ query: '', source: 'clawhub', page: 25, pageSize: 24, cache });
  check('totalPages = ceil(600/24) = 25', r.totalPages === 25, 'got ' + r.totalPages);
  check('hasMore = false on last page', r.hasMore === false, 'got ' + r.hasMore);
}

console.log('\nTest 3: 有精确总数的源照常报数（skills.sh sitemap）');
{
  const r = await searchSkills({ query: '', source: 'skills.sh', page: 1, pageSize: 24, cache });
  // 证据门控（0.5.140 改口径后必须跟着改，否则门内假红）：空查询走 browseSkillsSh，
  // 它的总数来自本地全量目录（sitemap ~2MB）。目录没载入成功时本页 items=0，聚合层
  // 如实报「页数未知」—— 那正是 0.5.140 立的规矩（一次取数失败不许谎称「共 1 页」，
  // 也不许谎称已到底），不是回归。旧注释写的「不可达时 totalPages=1」就是被修掉的缺陷。
  // 所以：只有本页真取到条目，才有资格断言数字；取不到就是没测成。
  if (r.items.length === 0) {
    skip('skills.sh totalPages is a number', '目录未载入：items=0，无证据可断言（degraded=' + (r.degraded || []).length + '）');
  } else {
    check('skills.sh totalPages is a number', typeof r.totalPages === 'number' && r.totalPages >= 1, 'got ' + r.totalPages);
    check('总页数与总数同源于证据（ceil(total/pageSize)）',
      r.totalPages === Math.ceil(Number(r.total) / r.pageSize), 'pages=' + r.totalPages + ' total=' + r.total + ' size=' + r.pageSize);
  }
}

console.log('\nTest 4: 聚合 all 模式仍给出可用的 pages');
{
  const r = await searchSkills({ query: 'mcp', source: 'all', page: 1, pageSize: 24, cache });
  check('pages positive or unknown', r.pages === undefined || r.pages >= 1, 'got ' + r.pages);
}

// D3（0.5.144）：LobeHub 的 totalCount/totalPages 缺失时不得编造。
// 实测（真 Node，2026-11-22）上游正常时确实给数：total=127537 totalPages=63769。
// 但旧实现写 `Number(data.totalCount) || items.length` 与 `Number(data.totalPages) || 1`：
// 字段一旦缺失/为 0/非数字，面板就显示「共 40 个 · 第 1/1 页」并永久禁用下一页 ——
// 把「本页窗口条数」当目录规模、把「不知道」当「只有一页」，正是 0.5.140/0.5.141
// 已对其它源立过的规矩：没有证据就不给数字。
console.log('\nTest 5: LobeHub 缺字段时报未知，不报窗口条数/共 1 页');
{
  const lmSrc = fs.readFileSync(new URL('../src/lobehub-market.js', import.meta.url), 'utf8');
  check('totalCount 的 || items.length 兜底已消失', !lmSrc.includes('Number(data.totalCount) || items.length'), '仍在拿本页条数当总数');
  check('totalPages 的 || 1 兜底已消失', !lmSrc.includes('Number(data.totalPages) || 1'), '仍在拿 1 当总页数');
  check('可注入 run 接缝存在（否则下面四组用例只能打真网络）',
    /run = runCli/.test(lmSrc) && /await run\(/.test(lmSrc), '没有 run 接缝');
}

// Test 6 是 Test 5 的运行时证据：同一个判定在缺字段/给数/给 0 三种上游输出下的实际值。
console.log('\nTest 6: LobeHub 注入用例 —— 缺字段报未知，给数照常透传，0 不算规模');
{
  const mk = (n) => Array.from({ length: n }, (u, i) => ({ identifier: 'm' + i, name: 'm' + i }));
  // 桩返回真实 CLI 形态的 JSON 文本；这里刻意不给 totalCount/totalPages（潜伏缺陷的触发条件）。
  const noScale = async (args) => JSON.stringify({ items: mk(Number(args[args.indexOf('--page-size') + 1])) });
  const r = await searchLobeHubMarket({ pageSize: 24, page: 1, run: noScale });
  check('缺失时 total 是 undefined（不拿 24 冒充总数）', r.total === undefined, 'total=' + r.total);
  check('缺失时 totalPages 是 undefined（不谎称共 1 页）', r.totalPages === undefined, 'totalPages=' + r.totalPages);
  check('本页条数不受影响', r.items.length === 24, 'items=' + r.items.length);
  const r2 = await searchLobeHubMarket({ pageSize: 2, page: 1, run: async () => JSON.stringify({ items: mk(2), totalCount: 127537, totalPages: 63769 }) });
  // 0.5.294 更正：浏览改大页取数切片（MCP 上限 40 × 前 5 页 = 200 条窗口），
  // totalPages 按可达窗口折算（200/size）；total 仍是真实目录规模。
  check('浏览态：total 照常透传、totalPages 按 200 条窗口折算', r2.total === 127537 && r2.totalPages === 100, 'total=' + r2.total + ' totalPages=' + r2.totalPages);
  // 带查询词的搜索路径深翻不受钳位影响（上限 500 另有 totalCapped 口径，见 test-lobehub-total-cap）。
  const r2q = await searchLobeHubMarket({ query: 'pdf', pageSize: 24, page: 1, run: async () => JSON.stringify({ items: mk(24), totalCount: 3074, totalPages: 615, currentPage: 1, pageSize: 24 }) });
  check('搜索态：真实规模的 total/totalPages 照常透传（不误伤钳位）', r2q.total === 3074 && r2q.totalPages === 615, 'total=' + r2q.total + ' totalPages=' + r2q.totalPages);
  const r3 = await searchLobeHubMarket({ pageSize: 2, page: 1, run: async () => JSON.stringify({ items: mk(2), totalCount: 0, totalPages: 0 }) });
  check('0 也不是规模证据', r3.total === undefined && r3.totalPages === undefined, 'total=' + r3.total + ' totalPages=' + r3.totalPages);
}


console.log('');
console.log('Test 10: LobeHub 规模未知时仍要说清还能不能翻页（D3 接线）');
{
  const LM = fs.readFileSync(path.resolve(W, 'src/lobehub-market.js'), 'utf8');
  const IX = fs.readFileSync(path.resolve(W, 'index.js'), 'utf8');
  const CL = fs.readFileSync(path.resolve(W, 'client.js'), 'utf8');
  check('lobehub 返回体带诚实 hasMore（本页取满即还有）',
    LM.includes('hasMore: items.length >= size'), '返回体里没有 hasMore：下一页会被永久禁用');
  const lb = IX.slice(IX.indexOf('async function loadLobeHubCatalog'), IX.indexOf('async function registerInstalledSkillToCatalog'));
  check('loadLobeHubCatalog 把 hasMore 透传出去（成功分支两处）',
    (lb.match(/hasMore: result\.hasMore/g) || []).length === 2, (lb.match(/hasMore: result\.hasMore/g) || []).length + ' 处');
  const cwAt = CL.indexOf('resultCacheRef.current[cacheKey] = { items: rows');
  check('MCP 缓存写入不再把本页条数当总数', cwAt > 0 && !CL.slice(cwAt, cwAt + 320).includes('total: d.total || rows.length'), cwAt < 0 ? '未找到 MCP 缓存写入点' : '缓存写进的就是窗口条数');
  check('LobeHub 专行走 pagerSummary 同一判据',
    CL.includes("pagerSummary({ label: 'LobeHub'"), '专行仍自己拼数量与 1/0 页');
  check('专行裸模板已消失（不再有 第 N/0 页）', !CL.includes('个连接器 · 第 ${mcpPage}/${mcpTotalPages} 页'), '仍在裸插 totalPages');
  const lmCalls = [];
  const stubRun = (data) => async () => JSON.stringify(data);
  {
    const items = [];
    for (let i = 0; i < 40; i++) items.push({ id: 'full' + i, identifier: 'full' + i, name: 'x' });
    const r = await searchLobeHubMarket({ query: 'lead-full', pageSize: 40, page: 1, run: stubRun({ items }) });
    check('本页取满 40 条且无 totalCount ⇒ hasMore 为真', r.hasMore === true, String(r.hasMore));
  }
  {
    const r = await searchLobeHubMarket({ query: 'lead-tail', pageSize: 40, page: 1, run: stubRun({ items: [{ id: 'a', identifier: 'a', name: 'x' }] }) });
    check('本页没取满 ⇒ hasMore 为假（真的到底了）', r.hasMore === false, String(r.hasMore));
  }
}

console.log('');
console.log('Test 11: 工具面 total 与 RPC 面同口径（D5）');
{
  const IX = fs.readFileSync(path.resolve(W, 'index.js'), 'utf8');
  check('工具面不再拿本页条数当总数', !IX.includes('total: catalog.total || items.length'), 'index.js 仍写着 catalog.total || items.length');
  // 0.5.283：estimatedTotal 是**随页增长的下界**（官方注册表 cursor 型，`已累计行数 + 一页`），
  // 不是规模。真机实测：同一次 browsing 翻到第 2 页，total 从 69 变 109、只展示 24 行。
  // 拿它填 total 等于谎报目录规模（本仓 client.js 自己写着「与首页基准不一致的数字一律按未知」）。
  // 新契约：total 只填真报了 total 的源；下界另放 estimatedTotal，两面同一写法。
  check('工具面 total 不再拿随页增长的下界兜底',
    IX.includes('total: catalog.total || undefined') && !IX.includes('total: catalog.estimatedTotal || catalog.total'),
    '工具面仍在用 estimatedTotal 填 total');
  check('工具面另给 estimatedTotal 字段（下界不丢，但名字即口径）',
    IX.includes('estimatedTotal: catalog.estimatedTotal || undefined'), '工具面没有 estimatedTotal 字段');
  check('两面的 canLoadMore 判据同源（同一表达式两次）',
    (IX.match(/catalog\.hasMore !== undefined \? Boolean\(catalog\.hasMore\)/g) || []).length === 2, (IX.match(/catalog\.hasMore !== undefined/g) || []).length + ' 处');
  // 同缺陷的第二处：RPC 面也拿本页条数兜底（catalog.estimatedTotal || catalog.total || catalog.items.length）。
  check('RPC 面不再拿本页条数当总数', !IX.includes('catalog.total || catalog.items.length'), 'RPC 面仍在本页条数兜底');
  check('两面 total 口径为同一表达式', (IX.match(/total: catalog\.total \|\| undefined/g) || []).length === 2, '两面 total 写法不同');
  check('两面 estimatedTotal 口径为同一表达式', (IX.match(/estimatedTotal: catalog\.estimatedTotal \|\| undefined/g) || []).length === 2, '两面 estimatedTotal 写法不同');
  // canLoadMore 的回落分支也要锁：totalPages 未知时旧写法算成 page < 1 恒假，
  // 下一页被永久禁用 —— 与 hasMore 缺失时「不知道能不能翻」是两回事。
  check('两面 totalPages 未知时不回落成「只有 1 页」',
    (IX.match(/catalog\.totalPages \|\| Infinity/g) || []).length === 2 && !IX.includes('catalog.totalPages || 1'),
    (IX.match(/catalog\.totalPages \|\| Infinity/g) || []).length + ' 处 Infinity 回落');
}

console.log('');
console.log('Test 12: SkillHub 钳制后的请求页宽必须用于分页判据（D4）');
{
  const SH = fs.readFileSync(path.resolve(W, 'src/skillhub.js'), 'utf8');
  check('hasMore 不再与未钳制的入参比', !SH.includes('items.length >= pageSize'), '仍在用 pageSize 原值');
  check('hasMore 与钳制后的 size 比', SH.includes('items.length >= size'), '没换成 size');
  check('pageSize 字段回的是真实页宽', SH.includes('pageSize: size') && !SH.includes('pageSize: items.length || pageSize'), 'pageSize 仍拿本页条数或入参');
  check('上游没报 total 时不给数字', !SH.includes('Number(data.total ?? items.length) || items.length'), '仍拿本页条数兜底');
  let shSeen = null;
  globalThis.fetch = async (url) => {
    // 0.5.255：这条路径上 searchSkills 在冷缓存时会顺带去取 skills.sh 目录（暖缓存），
    // 旧写法无条件记「最后一次 fetch」会把 skills.sh 的 URL 记成 shSeen，于是 CI 冷缓存
    // 必红、本地热缓存偶尔假绿。判据只认 skillhub 域发出的那一条，别的域一律不记。
    const u = String(url);
    if (u.indexOf('api.skillhub.cn') >= 0) shSeen = u;
    const skills = [];
    for (let i = 0; i < 50; i++) skills.push({ slug: 'lead-s' + i, name: 'n', description: '', displayName: 'd' });
    const data = { skills };
    return { ok: true, status: 200, json: async () => ({ code: 0, message: 'success', data }), text: async () => JSON.stringify(data) };
  };
  try {
    const r = await searchSkills({ query: 'lead', source: 'skillhub', page: 1, pageSize: 60, cache: makeCache(dir) });
    check('请求实际发出去的页宽已钳到 50', /pageSize=50/.test(shSeen || ''), shSeen || '未发出请求');
    check('取满钳后页宽 ⇒ 还有下一页', r.hasMore === true, String(r.hasMore));
  } finally { delete globalThis.fetch; }
}

console.log('');
console.log('Test 13: browse.sh CLI 兜底腿（0.5.200 取证重写）');
{
  // 取证凭据（sk67/sk70–sk73，逐字见台账 CHANGELOG）：
  //  · Web API 一次给整份目录 479 行，分页参数全被忽略 ⇒ 根本没有「窗口」可言；
  //  · 生产旧调用形把每个参数 JSON.stringify 后塞进 cmd /s 行 ⇒ oclif 收到带字面引号的
  //    argv，实测报 `"browse "skills"" is not a browse command` ⇒ 这条兜底腿在 Windows
  //    从来没跑通过（面板把「API 无命中」误报成「Web API 与官方 CLI 均无结果或不可达」）；
  //  · `--limit` 对 --json 输出无效（实测 find pdf --limit 25 与 --limit 1000 都是 23 行、
  //    find e = 479 行整份）⇒「CLI 单次最多返回 N 条」这句断语无据；
  //  · CLI 命中集合 = API 本地过滤集合（pdf 23/23、search 218/218、整份 479/479 互覆盖）
  //    ⇒ CLI 回来的就是完整命中集合，所以 total 可以如实给（旧判据锁的反面）。
  const SR = fs.readFileSync(path.resolve(W, 'src/sources.js'), 'utf8');
  // 13.0 真机 sk74 炸出的最深根因：`execFile` 自 0.5.74 引入这条兜底腿起**就没被 import 进
  // sources.js**（`git show HEAD:src/sources.js` 只有调用、没有 import）⇒ 每次走兜底都抛
  // ReferenceError: execFile is not defined，被 catch 吞成「CLI 没取回结果」。
  // 这条腿在 Windows 与 POSIX 上**从未跑通过**，比下面的引号缺陷更早就死了。
  check('13.0 sources.js 必须 import execFile（否则 CLI 腿恒抛 ReferenceError）',
    /import \{[^}]*\bexecFile\b[^}]*\} from "node:child_process"/.test(SR.slice(0, 2000)),
    'sources.js 头部没有 child_process 的 execFile import');
  const fnSrc = extractFnBody(SR, 'async function searchBrowseSh(');
  check('searchBrowseSh 函数体可切片', Boolean(fnSrc) && fnSrc.length > 800, fnSrc ? 'len=' + fnSrc.length : '未找到');
  let evaluable = false;
  if (fnSrc) {
    try { new Function('fetchText', 'execFile', 'pageSlice', 'childEnv', 'process', 'return ' + fnSrc); evaluable = true; }
    catch (e) { check('searchBrowseSh 可求值', false, String(e.message).slice(0, 90)); }
  }
  const mkSlice = (rows, p, size) => rows.slice((p - 1) * size, (p - 1) * size + size);
  const winProcess = { platform: 'win32', env: { ComSpec: 'cmd.exe' } };
  const CLI_ROWS = [{ slug: 'acme/pdf-tool', name: 'pdf-tool', title: 'PDF Tool', description: 'read pdf', category: 'docs', tags: ['pdf'], hostname: 'acme.example', installCount: 7, updated: '2026-05-19' }];
  const build = ({ cliErr = null, stdout = '', apiRows }) => {
    const calls = []; const puts = [];
    const fakeProcess = winProcess;
    const fakeExecFile = (c0, rest, opts, cb) => {
      calls.push({ c0, rest, opts });
      setImmediate(() => cb(cliErr, cliErr ? '' : stdout, cliErr ? 'boom' : ''));
    };
    const fakeFetchText = async () => JSON.stringify({ skills: apiRows });
    const fakeCache = { get: async () => null, put: async (k, v) => { puts.push(k); } };
    const fn = new Function('fetchText', 'execFile', 'pageSlice', 'childEnv', 'process',
      'return ' + fnSrc)(fakeFetchText, fakeExecFile, mkSlice, () => ({}), fakeProcess);
    return { fn, calls, puts, fakeCache };
  };
  if (evaluable) {
    // 腿一：Web API 无命中 ⇒ 走 CLI 兜底
    const a = build({ stdout: JSON.stringify({ skills: CLI_ROWS }), apiRows: [] });
    const r = await a.fn({ query: 'pdf', page: 1, pageSize: 24, cache: a.fakeCache, sort: '' });
    const cstr = a.calls.length ? String(a.calls[0].rest[a.calls[0].rest.length - 1]) : '';
    const opts = a.calls.length ? a.calls[0].opts : {};
    check('13.1 Windows 形用 windowsVerbatimArguments（sk72 E/F 实测唯一打得通的形状）',
      opts.windowsVerbatimArguments === true, JSON.stringify(opts).slice(0, 90));
    check('13.1 命令行不再逐参数加引号（旧形 produce `"skills"` ⇒ oclif 认不出子命令）',
      !/""/.test(cstr) && !/"skills"/.test(cstr) && /\bbrowse skills find\b/.test(cstr), cstr.slice(0, 140));
    check('13.2 不再传无效 flag --limit（--json 下根本不裁行）', !/--limit/.test(cstr), cstr.slice(0, 140));
    check('13.3 CLI 行带上 installs（上游 installCount，否则按安装量排序全 0）',
      Array.isArray(r.items) && r.items.length === 1 && Number(r.items[0].installs) === 7,
      JSON.stringify(r.items && r.items[0] && r.items[0].installs));
    check('13.4 CLI 回来的是完整命中集合 ⇒ total 如实给、hasMore 假',
      r.total === 1 && r.hasMore === false, 'total=' + String(r.total) + ' hasMore=' + String(r.hasMore));
    check('13.5 话术不再谎称窗口上限/未取全，只说明结果来自官方 CLI',
      /CLI/.test(String(r.hint || '')) && !/窗口之外|单次最多返回|取不到/.test(String(r.hint || '')),
      String(r.hint || '').slice(0, 120));
    check('13.6 CLI 结果不得回写 Web API 缓存键（30min TTL 会把备用通道行冒充成目录）',
      a.puts.length === 0, JSON.stringify(a.puts));
    // 腿二：两条通道都没有 ⇒ 必须把话说到，不得静默交空
    const b = build({ cliErr: Object.assign(new Error('x'), { message: 'browse CLI 失败：not found' }), apiRows: [] });
    const r2 = await b.fn({ query: 'pdf', page: 1, pageSize: 24, cache: b.fakeCache, sort: '' });
    check('13.7 两通道都空时返回带 hint（旧形把 hint 写在数组上＝死代码，界面静默空表）',
      Array.isArray(r2.items) && r2.items.length === 0 && typeof r2.hint === 'string' && r2.hint.length > 0,
      JSON.stringify({ n: r2.items && r2.items.length, hint: String(r2.hint || '').slice(0, 90) }));
    // 腿三：Web API 有命中 ⇒ 绝不该碰 CLI
    const c = build({ stdout: JSON.stringify({ skills: CLI_ROWS }), apiRows: [{ slug: 'z/pdf', name: 'pdf', title: 'Pdf', description: 'x', category: 'docs', tags: [], hostname: 'z', installCount: 3 }] });
    const r3 = await c.fn({ query: 'pdf', page: 1, pageSize: 24, cache: c.fakeCache, sort: '' });
    check('13.8 Web API 有命中时不调用 CLI', c.calls.length === 0 && r3.items.length === 1 && Number(r3.items[0].installs) === 3,
      'cliCalls=' + c.calls.length + ' installs=' + String(r3.items[0] && r3.items[0].installs));
    // 腿四：CLI 兜底集合也必须按用户点的排序口径排（sk74 D 腿实测旧形返回乱序）
    const d = build({
      apiRows: [],
      stdout: JSON.stringify({
        skills: [
          { slug: 'a/x1', name: 'x1', title: 'X1', description: 'pdf', category: 'docs', tags: [], hostname: 'a', installCount: 23 },
          { slug: 'a/x2', name: 'x2', title: 'X2', description: 'pdf', category: 'docs', tags: [], hostname: 'a', installCount: 499 },
          { slug: 'a/x3', name: 'x3', title: 'X3', description: 'pdf', category: 'docs', tags: [], hostname: 'a', installCount: 42 },
        ],
      }),
    });
    const r4 = await d.fn({ query: 'pdf', page: 1, pageSize: 24, cache: d.fakeCache, sort: 'installCount' });
    const iv = (r4.items || []).map((x) => Number(x.installs) || 0);
    check('13.9 CLI 兜底集合也按 installCount 降序（Web API 与 CLI 共用同一排序口径）',
      iv.length === 3 && iv.every((v, i) => i === 0 || iv[i - 1] >= v) && iv[0] === 499 && iv[2] === 23,
      JSON.stringify(iv));
  } else {
    skip('Test 13 其余判据（函数体不可求值）');
  }
}
console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
process.exit(failed ? 1 : 0);
