#!/usr/bin/env node
// test-market-version-op.mjs — TDD 0.5.214：进程装载版本必须能问出来，不能靠话术猜。
//
// 起因（本会话实测，sk115/sk116）：装机 0.5.213 后真 profile 仍无 modelscope_tail_v1.json，
// 宿主 RPC 对「监控」稳定回 0 条、wall 仅 250–550ms；同一份真缓存副本在全新进程里用装机码跑
// 同一条查询回 2 条。⇒ 差的是「进程载的是哪一份码」，不是代码。
// 而 live-verify 的判据①只认 hint 措辞（0.5.165 立的指纹），211/212/213 三批的 modelscope 话术
// 完全相同 ⇒ fingerprint=new 根本分不开这三版，更证明不了「进程载的是装机码」。
// 本套件锁两件事：① 服务端有 market.version 自描述 op，且回的是「index.js 旁边那份 package.json」
// 的版本（HERE 来自 import.meta.url ⇒ 载旧码就回旧版本号；旧码没有该 op ⇒ unknown operation，
// 缺席本身即证据）；② live-verify 装载判据的四形状与「装载陈旧必须压过 PASS」。
// 运行时判据必须真跑 handler（0.5.148 教训：文本锁满足 ≠ 代码能跑）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { safeTempDir } from '../src/home.js';
// 命名空间导入：RED 期 loadVerdict 尚未导出，具名 import 会让整个套件以 SyntaxError 崩掉
// （崩掉＝没有红形，gate-verdict 与变异都看不见这条到底缺什么）。缺导出必须在判据里点名。
import * as LV from './live-verify.mjs';
const { fingerprintOf, loadVerdict, summarize } = LV;

const W = path.resolve(import.meta.dirname, '..');
let passed = 0, failed = 0;
const check = (n, cond, d) => { if (cond) { passed++; console.log('  OK ' + n); } else { failed++; console.log('  FAIL ' + n + (d ? '  [' + d + ']' : '')); } };

const PKG = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8'));
const PKG_VERSION = String(PKG.version || '');

// 隔离：index.js 的 apply 会读 settings 并起后台泵，绝不碰真实 ~/.dsh/market。
const home = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-mkver-'));
fs.mkdirSync(path.join(home, 'market', 'skills'), { recursive: true });
fs.mkdirSync(path.join(home, 'market', 'mcp'), { recursive: true });
fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
fs.writeFileSync(path.join(home, 'market', 'settings.json'), JSON.stringify({
  skillDirs: [path.join(home, 'market', 'skills')],
  mcpDirs: [path.join(home, 'market', 'mcp')],
  disabledSkills: [],
  shippedRoot: '',
}, null, 2) + String.fromCharCode(10));
process.env.DSH_HOME = home;
process.env.DSH_AGENTS_HOME = path.join(home, '.agents');

const effects = [];
const registered = [];
const ctx = {
  config: { get: () => undefined, getAll: () => ({}) },
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  plugin: { dataDir: path.join(home, 'data'), metadata: { id: 'dsh-market' } },
  effect(fn) { try { effects.push(fn()); } catch { /* 记在 disposer 判据外 */ } },
  tools: { register: () => (() => {}) },
  get(name) {
    if (name === 'webServer') return { register: (r) => registered.push(r) };
    if (name === 'scheduler') return { every: () => (() => {}), daily: () => (() => {}) };
    if (name === 'config') return { get: () => undefined, getAll: () => ({}) };
    return undefined;
  },
};

console.log('');
console.log('V1: index.js 真跑 —— market.version 自描述 op');
let mod = null, importErr = '';
try {
  mod = await import(pathToFileURL(path.join(W, 'index.js')).href + '?t=' + Date.now());
} catch (e) { importErr = String((e && e.message) || e); }
check('V1 index.js 可被 import', Boolean(mod), importErr.slice(0, 160));
const plugin = mod && (mod.default ?? mod);
let applyErr = '';
try { await plugin.apply(ctx, {}); } catch (e) { applyErr = String((e && e.message) || e); }
check('V1 apply(ctx) 不抛', applyErr === '', applyErr.slice(0, 160));
check('V1 面板 RPC 端点注册成功', registered.length === 1, 'registered=' + registered.length);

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
  try { json = JSON.parse(res.body); } catch { /* 由判据点名 */ }
  return { json, thrown, status: res.code };
}
const handler = (registered[0] || {}).handler;

const mv = typeof handler === 'function' ? await rpc('market.version') : { json: null, thrown: 'no handler' };
const mvj = mv.json || {};
check('V1 market.version 不抛', mv.thrown === '', mv.thrown.slice(0, 160));
check('V1 market.version 返回 ok:true', mvj.ok === true, mvj.ok === undefined ? 'body=' + JSON.stringify(mvj).slice(0, 120) : String(mvj.error).slice(0, 120));
check('V1 version 等于仓库 package.json 的版本（载哪份回哪份）', mvj.version === PKG_VERSION, 'op=' + String(mvj.version) + ' pkg=' + PKG_VERSION);
check('V1 version 是 semver 形', /^\d+\.\d+\.\d+/.test(String(mvj.version || '')), String(mvj.version));
check('V1 package 名对得上装载标识', String(mvj.package || '') === 'dsh-skill-mcp-market', String(mvj.package));
check('V1 loadedAt 是可解析时刻（对照装机 mtime 用）', Boolean(mvj.loadedAt) && Number.isFinite(Date.parse(String(mvj.loadedAt))), String(mvj.loadedAt).slice(0, 40));

console.log('');
console.log('V2: default 分支未被新 op 顶掉');
const unk = typeof handler === 'function' ? await rpc('no.such.op') : { json: null };
check('V2 未知 op 仍报 unknown operation', Boolean(unk.json && unk.json.ok === false && /unknown operation/.test(String(unk.json.error))), String(unk.json && unk.json.error).slice(0, 120));
const sg = typeof handler === 'function' ? await rpc('settings.get') : { json: null };
check('V2 settings.get 未被挤掉（ok:true）', Boolean(sg.json && sg.json.ok === true), String(sg.json && sg.json.error).slice(0, 120));

console.log('');
console.log('V3: 静态面 —— 版本读的是自己旁边那份 package.json');
const ixSrc = fs.readFileSync(path.join(W, 'index.js'), 'utf8');
check('V3 readFileSync 已从 node:fs 导入', /import\s*\{[^}]*\breadFileSync\b[^}]*\}\s*from\s"node:fs"/.test(ixSrc), (ixSrc.match(/from "node:fs"/g) || []).join('|').slice(0, 80));
check('V3 版本取自 HERE/package.json（不是 process.cwd()，装机镜像目录不同）', /readFileSync\(\s*join\(\s*HERE\s*,\s*"package\.json"\s*\)\s*/.test(ixSrc), '未匹配 HERE 形');
check('V3 不含 process.cwd() 版本读取', !/readFileSync\([^)]*process\.cwd/.test(ixSrc), '出现 cwd 形');
check('V3 market.version 未被 HTTP 面封禁', !/HTTP_BLOCKED_OPS = new Set\(\[[^\]]*market\.version/.test(ixSrc), '被屏蔽');

console.log('');
console.log('V4: live-verify 装载判据四形状');
check('V4 loadVerdict 已导出', typeof loadVerdict === 'function', typeof loadVerdict);
const L = (v, kind) => ({ verdict: v, kind: kind || 'LOAD' });
if (typeof loadVerdict === 'function') {
  const okRow = loadVerdict({ http: 200, json: { ok: true, version: PKG_VERSION, loadedAt: '2026-12-01T00:00:00.000Z' } }, PKG_VERSION);
  check('V4 版本一致 → PASS', okRow.verdict === 'PASS', JSON.stringify(okRow).slice(0, 160));
  check('V4 PASS 的 why 带版本号（可进台账）', String(okRow.why || '').includes(PKG_VERSION), String(okRow.why).slice(0, 120));
  const mismRow = loadVerdict({ http: 200, json: { ok: true, version: '0.0.1', loadedAt: '2026-12-01T00:00:00.000Z' } }, PKG_VERSION);
  check('V4 版本不一致 → STALE-LOAD（不许写 PASS）', mismRow.verdict === 'STALE-LOAD', JSON.stringify(mismRow).slice(0, 160));
  check('V4 不一致的 why 同时点出载的与期望的', String(mismRow.why || '').includes('0.0.1') && String(mismRow.why || '').includes(PKG_VERSION), String(mismRow.why).slice(0, 140));
  const noOp = loadVerdict({ http: 200, json: { ok: false, error: 'unknown operation "market.version"' } }, PKG_VERSION);
  check('V4 旧码没有该 op → STALE-LOAD（缺席即证据）', noOp.verdict === 'STALE-LOAD', JSON.stringify(noOp).slice(0, 160));
  check('V4 缺席形状的话术说明「载的是旧码」而非「取不到」', /旧码|之前的码|未重载/.test(String(noOp.why)) && !/取不到/.test(String(noOp.why)), String(noOp.why).slice(0, 140));
  const down = loadVerdict({ http: 0, json: null, raw: 'ECONNREFUSED' }, PKG_VERSION);
  check('V4 RPC 未连上 → NOT-TESTED（判据未执行不判红）', down.verdict === 'NOT-TESTED', JSON.stringify(down).slice(0, 140));
  const junk = loadVerdict({ http: 200, json: { ok: true } }, PKG_VERSION);
  check('V4 ok 但无 version 字段 → NOT-TESTED（不猜版本）', junk.verdict === 'NOT-TESTED', JSON.stringify(junk).slice(0, 140));
} else {
  for (let i = 0; i < 7; i++) check('V4 loadVerdict 形状（缺导出，全部待补）', false, 'loadVerdict 未导出');
}

console.log('');
console.log('V5: 装载陈旧压过行级结论');
const H = (v) => ({ verdict: v, kind: 'HARD' });
check('V5 fp=new + 全 PASS（无装载行）→ PASS', summarize([H('PASS'), H('PASS')], 'new') === 'PASS', summarize([H('PASS'), H('PASS')], 'new'));
check('V5 STALE-LOAD 行不参与 HARD 取容', summarize([H('PASS'), L('STALE-LOAD')], 'new') === 'STALE-SERVER' || summarize([H('PASS'), L('STALE-LOAD')], 'new') !== 'PASS', summarize([H('PASS'), L('STALE-LOAD')], 'new'));
check('V5 装载陈旧绝不写 PASS（进程没换就是没验到）', summarize([H('PASS'), H('PASS'), L('STALE-LOAD')], 'new') !== 'PASS', summarize([H('PASS'), H('PASS'), L('STALE-LOAD')], 'new'));
check('V5 装载一致（PASS 的 LOAD 行）不改结论', summarize([H('PASS'), L('PASS')], 'new') === 'PASS', summarize([H('PASS'), L('PASS')], 'new'));
check('V5 话术指纹 old 仍先于一切', summarize([H('PASS'), L('PASS')], 'old') === 'STALE-SERVER', summarize([H('PASS'), L('PASS')], 'old'));
const lvSrc = fs.readFileSync(path.join(W, 'test', 'live-verify.mjs'), 'utf8');
const hardLine = (lvSrc.split(/\r?\n/).find((l) => l.includes("const hard = rows.filter")) || '');
check('V5 hard 取容排除 LOAD（否则装载态被当回归判红）', hardLine.includes("!== 'LOAD'"), hardLine.trim().slice(0, 140));
check('V5 fingerprintOf 措辞口径未被删（旧判据仍在位）', typeof fingerprintOf === 'function' && fingerprintOf('ModelScope 分类在已取回的 973 行里筛出') === 'new', 'fingerprintOf 退化');
check('V5 新套件已登记进 CI 门', String(PKG.scripts['test:chain'] || '').includes('test-market-version-op.mjs'), '未登记');
const mine = fs.readFileSync(path.join(W, 'test', 'test-market-version-op.mjs'), 'utf8');
check('V5 本套件判据数 >= 14', (mine.match(/\ncheck\(/g) || []).length >= 14, String((mine.match(/\ncheck\(/g) || []).length));
check('V5 summary 是输出末行裸形', /console\.log\(passed \+ ' passed, ' \+ failed \+ ' failed'\);\s*\r?\nprocess\.exit\(failed \? 1 : 0\)/.test(mine), '末行形状不合 gate-verdict');

for (const f of effects) { try { if (typeof f === 'function') f(); } catch { /* 卸载期尽力 */ } }

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
