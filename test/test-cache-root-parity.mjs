#!/usr/bin/env node
// test-cache-root-parity.mjs — 0.5.215：宿主读写的缓存根必须同一份。
//
// 缺陷（sk118/sk122 取证）：后台泵把 modelscope 目录/分区写在 marketCache
// （$DSH_HOME/market/cache），但 index.js 的 skills.search / skill_market_search /
// harvest.start 三个调用点都不传 cache ⇒ searchSkills 默认 fallbackCache
// （$TEMP/dsh-market-cache）。那份根下没有 catalog ⇒ P7 目录并入恒为空 ⇒
// 「监控」分类在宿主里永远 total=0（盘上明明有 2 行），并播「其余暂时取不到」。
//
// RED 判据形：
//  A 行为：隔离 DSH_HOME + 往 $DSH_HOME/market/cache 放一份只含 2 条监控行的
//    modelscope 目录 + stub 掉 globalThis.fetch（上游窗口集不含该行）⇒ 经真
//    index.js handler 调 skills.search {source:'modelscope',category:'监控'}
//    必须 total>=2。旧码回 0 ⇒ 红。
//  B 静态：index.js 三处调用点带 cache: marketCache；src/sources.js warmMarketCache
//    内 searchModelScope 调用带 cache；默认值形不动（test-nocache 靠它）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { safeTempDir } from '../src/home.js';
import { pathToFileURL } from 'node:url';

const W = path.resolve(import.meta.dirname, '..');
let passed = 0, failed = 0;
const check = (n, cond, d) => { if (cond) { passed++; console.log('  OK ' + n); } else { failed++; console.log('  FAIL ' + n + (d ? '  [' + String(d).slice(0, 200) + ']' : '')); } };

// ---- 隔离 home（test-index-runtime 同形）
const home = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-mkparity-'));
fs.mkdirSync(path.join(home, 'market', 'skills'), { recursive: true });
fs.mkdirSync(path.join(home, 'market', 'mcp'), { recursive: true });
fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
const cacheRoot = path.join(home, 'market', 'cache');
fs.mkdirSync(cacheRoot, { recursive: true });
fs.writeFileSync(path.join(home, 'market', 'settings.json'), JSON.stringify({
  skillDirs: [path.join(home, 'market', 'skills')],
  mcpDirs: [path.join(home, 'market', 'mcp')],
  disabledSkills: [],
  shippedRoot: '',
}, null, 2) + String.fromCharCode(10));
process.env.DSH_HOME = home;
process.env.DSH_AGENTS_HOME = path.join(home, '.agents');

// ---- 播种 marketCache 根：只含 2 条监控行的目录 + 全 done 的分区表
const mkRow = (p, n, gc) => ({
  Path: p, Name: n, DisplayName: n, Description: '', DescriptionEn: '', SourceURL: '',
  Owner: p.replace(/^@/, ''), Organization: '', Visibility: 'Public', License: '',
  DownloadCount: 10, SourceStar: 0, Likes: 0,
  GmtCreate: gc, GmtModify: gc, LastSyncTime: gc, Tags: [],
  L1: { Business: 'skills', CatalogID: 'monitor', ChineseName: '监控', ID: 39, Name: 'Monitor', Parent: 0, Weight: 50 },
  L2: null,
});
const rows = [mkRow('@duclm1x1', 'mactop', 1773511540), mkRow('@bjs-innovation-lab', 'agent-health', 1773451787)];
const now = Date.now();
fs.writeFileSync(path.join(cacheRoot, 'modelscope_catalog_v1.json'), JSON.stringify({ at: now, value: { rows, savedAt: now } }));
// 分区表：136 词全 done（让 modelScopeCatalogStats 走 done 支，msHasBg=true）
const words = ['ma', 'co', 'ai', 're', 'de', 'se', 'te', 'mo', 'vi', 'an'];
const partition = {};
for (const w of words) partition[w] = { total: 1000, page: 2, done: true, censused: true, depth: 0, pagesDone: true, lastAt: now };
fs.writeFileSync(path.join(cacheRoot, 'modelscope_partition_v1.json'), JSON.stringify({ at: now, value: partition }));
// tail 水位（msBgDone 需要它）
fs.writeFileSync(path.join(cacheRoot, 'modelscope_tail_v1.json'), JSON.stringify({ at: now, value: { lastAt: now, pages: 1, new: 0, caughtUp: true } }));

// ---- stub 上游：宿主里 fetch 打到的是窗口集，绝不包含这两行
const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = async (url, init) => {
  fetchCalls++;
  const body = init && typeof init.body === 'string' ? init.body : '';
  const parsed = (() => { try { return JSON.parse(body); } catch { return {}; } })();
  const out = { Data: { SkillList: [], TotalCount: 89219 } };
  return { ok: true, status: 200, json: async () => out, text: async () => JSON.stringify(out), headers: new Map() };
};

const mod = await import(pathToFileURL(path.join(W, 'index.js')).href + '?t=' + Date.now());
const plugin = mod.default ?? mod;
const effects = [], registered = [], logs = [];
const ctx = {
  config: { get: () => undefined, getAll: () => ({}) },
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  plugin: { dataDir: path.join(home, 'data'), metadata: { id: 'dsh-market' } },
  effect(fn) { try { effects.push(fn()); } catch (e) { logs.push(['effect-throw', String((e && e.message) || e)]); } },
  tools: { register: () => (() => {}) },
  get(name) {
    if (name === 'webServer') return { register: (r) => registered.push(r) };
    if (name === 'scheduler') return { every: () => (() => {}), daily: () => (() => {}) };
    if (name === 'config') return { get: () => undefined, getAll: () => ({}) };
    return undefined;
  },
};
let applyErr = '';
try { await plugin.apply(ctx, {}); } catch (e) { applyErr = String((e && e.message) || e); }
check('apply(ctx) 不抛', applyErr === '', applyErr.slice(0, 160));
const handler = (registered.find((r) => r.path === '/api/dsh-market/rpc') || {}).handler;
check('RPC handler 已注册', typeof handler === 'function', String(registered.length));

async function rpc(op, payload) {
  const res = { code: 0, body: '', writeHead(c) { this.code = c; }, end(b) { this.body = String(b || ''); } };
  const req = {
    method: 'POST',
    url: '/api/dsh-market/rpc',
    headers: { 'content-type': 'application/json' },
    [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify({ op, ...(payload || {}) })); },
  };
  let thrown = '';
  try { await handler(req, res); } catch (e) { thrown = String((e && e.message) || e); }
  let json = null;
  try { json = JSON.parse(res.body); } catch {}
  return { json, thrown, status: res.code };
}

// ---- A1 行为：分类查询必须能看见 marketCache 根里那 2 行
{
  const r = await rpc('skills.search', { query: '', source: 'modelscope', category: '监控', page: 1, pageSize: 24, sort: '' });
  const j = r.json || {};
  const items = Array.isArray(j.items) ? j.items : [];
  const names = items.map((x) => x.slug || x.name || '').join(',');
  check('分类「监控」total>=2（目录行经 marketCache 并入）', r.thrown === '' && Number(j.total) >= 2, 'thrown=' + r.thrown.slice(0, 90) + ' total=' + String(j.total) + ' names=' + names);
  check('items 含 mactop', items.some((x) => (x.slug || x.name || '') === 'mactop'), 'names=' + names);
  const deg = Array.isArray(j.degraded) ? j.degraded.length : (j.degraded ? 1 : 0);
  check('分类响应非 degraded', deg === 0, JSON.stringify({ degraded: j.degraded, hint: String(j.hint || '').slice(0, 80) }));
}

// ---- A2 agent 工具调用点（同一缺陷的第二入口）也必须看见
// 直调源层传 marketCache 形 cache 是装机路径同形复现；再补一条对 index.js 静态
// 调用点的锁（M4 变异曾 NOT-CAUGHT：运行时测不到 agent 工具 handler，靠静态判据兜住）。
{
  const ix = fs.readFileSync(path.join(W, 'index.js'), 'utf8');
  const a = ix.indexOf('name: "skill_market_search"');
  const block = a >= 0 ? ix.slice(a, ix.indexOf('name: "', a + 30) > 0 ? ix.indexOf('name: "', a + 30) : a + 6000) : '';
  check('skill_market_search handler 带 cache: marketCache', /cache:\s*marketCache/.test(block), block.slice(0, 240));
  const es = await import(pathToFileURL(path.join(W, 'src', 'extra-sources.js')).href);
  const mk = (await import(pathToFileURL(path.join(W, 'src', 'sources.js')).href)).makeCache;
  const r = await es.searchModelScope({ query: '', category: '监控', page: 1, pageSize: 24, cache: mk(cacheRoot), transport: async () => { throw new Error('NOUP'); } });
  check('装机路径同形可复现：传 marketCache 形 cache ⇒ total>=2', Number(r && r.total) >= 2, 'total=' + String(r && r.total) + ' hint=' + String((r && r.hint) || '').slice(0, 60));
}

// ---- B 静态锁
{
  const ix = fs.readFileSync(path.join(W, 'index.js'), 'utf8');
  const ss = fs.readFileSync(path.join(W, 'src', 'sources.js'), 'utf8');
  const a = ix.indexOf('case "skills.search"');
  const blockA = a >= 0 ? ix.slice(a, ix.indexOf('case "skills.install"', a)) : '';
  check('skills.search 调用带 cache: marketCache', /cache:\s*marketCache/.test(blockA), blockA.slice(0, 200));
  check('skills.search 块无 harvest 字样（test-harvest Test6 锁）', !/harvest/i.test(blockA));
  const b = ix.indexOf('harvestStore.start({');
  const blockB = b >= 0 ? ix.slice(b, ix.indexOf('});', b) + 3) : '';
  check('harvestStore.start 带 cache: marketCache', /cache:\s*marketCache/.test(blockB), blockB.slice(0, 200));
  const w = ss.indexOf('export async function warmMarketCache');
  const blockW = w >= 0 ? ss.slice(w, ss.indexOf('}', ss.indexOf('searchModelScope', w))) : '';
  check('warmMarketCache 内 searchModelScope 带 cache', /searchModelScope\(\{[^}]*cache/.test(blockW), blockW.slice(0, 200));
  check('searchSkills 默认值形不动（cache = fallbackCache）', /export async function searchSkills\(\{[\s\S]{0,400}?cache = fallbackCache/.test(ss));
  check('warmMarketCache 默认值形不动', /export async function warmMarketCache\(cache = fallbackCache\)/.test(ss));
  check('makeHarvestStore start 允许透传 cache（o.cache 默认形不动）', /o\.cache === undefined \? fallbackCache : o\.cache/.test(ss));
}
// ---- fetch stub 确实被打到（证明行为判据走过上游路而不是纯缓存短路）
check('stub fetch 被调用过（证明走的是真通路）', fetchCalls > 0, 'calls=' + fetchCalls);
globalThis.fetch = realFetch;

console.log((passed) + ' passed, ' + (failed) + ' failed');
process.exitCode = failed > 0 ? 1 : 0;
