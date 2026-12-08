#!/usr/bin/env node
// test-lobehub-cli-retry.mjs — lobehub 搜索腿必须重试瞬时失败（0.5.229）
//
// 缺陷（真机 sk193，装机 0.5.228 码直调生产函数 + 真上游，validation 类）：
//   harvest 会话里该类 landed=0，错误逐字
//     "@lobehub/market-cli CLI failed: Search failed: fetch failed"
//   同一函数同一参数复跑三次全过：
//     ES#1 ok items=8 total=8 ms=4315 / ES#2 items=8 ms=5089 / ES#3 items=8 ms=8497
//   ⇒ 不是参数触发、不是该类特殊，是 CLI 内部 fetch 的瞬时抖动。
//   而 src/extra-sources.js:1537 只发一次 npxRun ⇒ 一次抖动就抛到 src/sources.js:996
//   的 box.error ⇒ degraded ⇒ **lobehub 在这一屏贡献 0 条**。这个害形生产注释自己点过
//   （:1509-1511「用户看到的不是『排序没生效』而是 lobehub 贡献 0 条（整源消失）」），
//   但那里修的是参数，抖动这一半一直没修。
//   族内对照：trusttools 0.5.225 有 TRUSTTOOLS_ATTEMPTS、SkillHub 0.5.221 有逐件重试、
//   clawhub 有续取腿——**只有 lobehub 搜索腿一次都没有**。
//
// 判据口径：真跑生产 spawn 姿势（PATH 注入假 npx.cmd，同 test-lobehub-category-vocab.mjs
// :131-174），零真实网络；失败形用真机逐字文案。重试必须有上限（白烧上游违规），且
// **参数性失败（too many arguments / Bad Request）一次都不许多打**——那是我们自己的错，
// 重打只是把预算烧三遍。
// 夹具目录必须纯 ASCII：cmd.exe 走 OEM 代码页解析路径，含中文的用户名目录会让 npx.cmd
// 直接「文件名、目录名或卷标语法不正确」（本机 Temp 在 C:\Users\<中文>\ 下必挂）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeTempDir } from '../src/home.js';
import * as srcMod from '../src/sources.js';
import * as es from '../src/extra-sources.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NL = String.fromCharCode(10);
const TRANSIENT = "Search failed: fetch failed";
const ARG_FAIL = "error: too many arguments for 'search'";
const IS_WIN = process.platform === 'win32' && process.env.DSH_LH_WIN_ONLY !== 'off';
const WIN_SKIP_WHY = 'win32-only fixture (cmd.exe + .cmd shim + windowsVerbatimArguments); process.platform=' + process.platform;

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log('  PASS ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail === undefined ? '' : '  ' + String(detail).slice(0, 300))); }
}
function skip(name, why) { skipped += 1; console.log('  SKIP ' + name + (why ? '  ' + String(why).slice(0, 160) : '')); }
function checkPlat(name, ok, detail) {
  if (!IS_WIN) { skip(name, WIN_SKIP_WHY); return; }
  check(name, ok, detail);
}
const needWinSkip = (names) => { if (IS_WIN) return; for (const n of names) skip(n, WIN_SKIP_WHY); };

// 缺导出时桩住而不是具名 import：链接期崩掉的红拿不到判据原文，那种红是无效红。
const MISSING_EXPORTS = [];
const noExport = (name) => { if (!MISSING_EXPORTS.includes(name)) MISSING_EXPORTS.push(name); return null; };
const searchLobeHubSkills = typeof es.searchLobeHubSkills === 'function'
  ? es.searchLobeHubSkills : async () => noExport('searchLobeHubSkills');
const makeCacheOf = srcMod.makeCache;

// ── ASCII 夹具根（与姊妹套件同法）
const asciiDir = (p) => typeof p === 'string' && /^[ -~]+$/.test(p);
const shimRoot = (() => {
  const cand = [
    path.join(HERE, '..', '.dsh-tmp'),
    process.env.DSH_SCRATCH_DIR || null,
    process.env.TEMP || null,
    process.env.TMP || null,
    safeTempDir(),
  ].filter(Boolean);
  for (const c of cand) {
    if (!asciiDir(c)) continue;
    try { fs.mkdirSync(c, { recursive: true }); fs.writeFileSync(path.join(c, '.dsh-lhr-probe'), '1', 'utf8'); return c; } catch (err) {}
  }
  return null;
})();
checkPlat('L0a 夹具根可用且纯 ASCII（cmd OEM 代码页红线）', !!shimRoot, 'candidates 全不可用或含非 ASCII');

const SHIM = path.join(shimRoot || safeTempDir(), 'dsh-lhr-shim-' + process.pid);
const CALLS_OUT = path.join(SHIM, 'calls.json');
const CLI_SCRIPT = path.join(SHIM, 'cli.cjs');
const OK_BODY = path.join(SHIM, 'ok.json');
const NODE_BIN = path.normalize(fs.existsSync('D:/nodejs/node.exe') ? 'D:/nodejs/node.exe' : process.execPath);
const SYSROOT = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
const SYSTEM32 = SYSROOT + '\\System32\\';

// 脚本由 LH_PLAN 决定：前 failFirst 次退出 1 并把 failText 写 stderr，之后成功回 LH_STDOUT_FILE。
function installShimFixture() {
  fs.mkdirSync(SHIM, { recursive: true });
  fs.writeFileSync(CLI_SCRIPT, [
    'const fs = require("fs");',
    'const out = process.env.LH_CALLS_OUT;',
    'const calls = out && fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : [];',
    'calls.push(process.argv.slice(2).join(" "));',
    'if (out) fs.writeFileSync(out, JSON.stringify(calls));',
    'let plan = { failFirst: 0, failText: "" };',
    'try { plan = JSON.parse(process.env.LH_PLAN || "{}"); } catch (err) {}',
    'if (calls.length <= (plan.failFirst || 0)) {',
    '  process.stderr.write(plan.failText || "Search failed: fetch failed");',
    '  process.exit(1);',
    '}',
    'const src = process.env.LH_STDOUT_FILE;',
    'if (src) process.stdout.write(fs.readFileSync(src, "utf8"));',
    'process.exit(0);',
  ].join(NL), 'utf8');
  fs.writeFileSync(path.join(SHIM, 'npx.cmd'), '@echo off' + NL + '"' + NODE_BIN + '" "' + CLI_SCRIPT + '" %*' + NL, 'utf8');
  const ROWS = [];
  for (let i = 0; i < 40; i += 1) {
    ROWS.push({ identifier: 'lobehub/skill-' + i, name: 'skill-' + i, description: 'd' + i, author: 'a', category: 'validation', installCount: 1000 - i });
  }
  fs.writeFileSync(OK_BODY, JSON.stringify({ items: ROWS, totalCount: 722, totalPages: 31 }), 'utf8');
}
if (IS_WIN && shimRoot) installShimFixture();
checkPlat('L0b 假 npx 夹具可用（真 node.exe 与 cmd.exe 都在位）',
  fs.existsSync(NODE_BIN) && fs.existsSync(SYSTEM32 + 'cmd.exe') && fs.existsSync(path.join(SHIM, 'npx.cmd')),
  NODE_BIN + ' / ' + SYSTEM32);

const savedPath = process.env.PATH;
const savedComSpec = process.env.ComSpec;
function useShim(plan) {
  if (fs.existsSync(CALLS_OUT)) fs.rmSync(CALLS_OUT);
  process.env.PATH = SHIM + ';' + SYSTEM32 + ';' + path.dirname(SYSTEM32);
  process.env.ComSpec = path.join(SYSTEM32, 'cmd.exe');
  process.env.LH_CALLS_OUT = CALLS_OUT;
  process.env.LH_PLAN = JSON.stringify(plan);
  process.env.LH_STDOUT_FILE = OK_BODY;
}
function releaseShim() {
  process.env.PATH = savedPath;
  if (savedComSpec !== undefined) process.env.ComSpec = savedComSpec;
  delete process.env.LH_CALLS_OUT;
  delete process.env.LH_PLAN;
  delete process.env.LH_STDOUT_FILE;
}
const callCount = () => (fs.existsSync(CALLS_OUT) ? JSON.parse(fs.readFileSync(CALLS_OUT, 'utf8')).length : 0);
const freshCache = () => makeCacheOf(fs.mkdtempSync(path.join(shimRoot || safeTempDir(), 'dsh-lhr-cache-')));
const soft = async (fn) => {
  try { return { ok: true, v: await fn() }; }
  catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
};

const BEHAVIOUR = [
  'L1 一次瞬时失败不再报废整屏', 'L1 确实重打了上游（调用数 >=2）', 'L1 两次调用之间确有退避间隔（不是零间隔猛打）',
  'L1 total 仍如实（上游 totalCount 未被重试搅坏）', 'L1 serverFacet 仍如实声明（发了 --category）',
  'L2 参数性失败如实抛错（不假成功）', 'L2 参数性失败只打一次上游', 'L2 没有为参数错空等退避',
  'L3 全瞬时失败时如实抛错', 'L3 请求数被上限夹住（>=2 且 <=4，绝不是一路重试）', 'L3 抛出的仍是真机逐字文案（没被自造话术盖掉）',
  'L4 第二轮全走缓存、一次上游都不发', 'L4 第一轮成功路径无多余重试（调用数恰为 1）',
];

console.log('');
console.log('L1 瞬时失败后必须重试并交付整屏（真机形：一次抖动＝lobehub 这屏 0 条）');
if (!IS_WIN || !shimRoot) { needWinSkip(BEHAVIOUR); }
else {
  {
    useShim({ failFirst: 1, failText: TRANSIENT });
    const t0 = Date.now();
    const g = await soft(() => searchLobeHubSkills({ query: '', page: 1, pageSize: 24, cache: null, sort: '', category: 'validation' }));
    const waited = Date.now() - t0;
    const n = callCount();
    releaseShim();
    // 0.5.291：浏览改大页取数 + 本地切片，交付量 = 请求 pageSize（24），不再是夹具回多少给多少。
    check('L1 一次瞬时失败不再报废整屏（夹具回 40 行、按 pageSize 切 24 交付）', g.ok && g.v.items.length === 24, g.ok ? g.v.items.length : g.err.slice(0, 160));
    check('L1 确实重打了上游（调用数 >=2）', n >= 2, n);
    check('L1 两次调用之间确有退避间隔（不是零间隔猛打）', waited >= 300, waited + 'ms');
    check('L1 total 仍如实（上游 totalCount 未被重试搅坏）', g.ok && g.v.total === 722, g.ok ? g.v.total : '-');
    check('L1 serverFacet 仍如实声明（发了 --category）', g.ok && g.v.serverFacet === true, g.ok ? g.v.serverFacet : '-');
  }

  console.log('');
  console.log('L2 参数性失败绝不重试（那是我们自己的错，重打只是烧预算）');
  {
    useShim({ failFirst: 99, failText: ARG_FAIL });
    const t0 = Date.now();
    const g = await soft(() => searchLobeHubSkills({ query: '', page: 1, pageSize: 24, cache: null, sort: '', category: '' }));
    const n = callCount();
    const waited = Date.now() - t0;
    releaseShim();
    check('L2 参数性失败如实抛错（不假成功）', !g.ok, g.ok ? '假成功' : '');
    check('L2 参数性失败只打一次上游', n === 1, n);
    check('L2 没有为参数错空等退避', waited < 3000, waited + 'ms');
  }

  console.log('');
  console.log('L3 瞬时失败全挂时：如实抛错 + 请求数被上限夹住');
  {
    useShim({ failFirst: 99, failText: TRANSIENT });
    const g = await soft(() => searchLobeHubSkills({ query: 'pdf', page: 1, pageSize: 24, cache: null, sort: '', category: '' }));
    const n = callCount();
    releaseShim();
    check('L3 全瞬时失败时如实抛错', !g.ok, g.ok ? '假成功' : '');
    check('L3 请求数被上限夹住（>=2 且 <=4，绝不是一路重试）', n >= 2 && n <= 4, n);
    check('L3 抛出的仍是真机逐字文案（没被自造话术盖掉）', !g.ok && /Search failed: fetch failed/.test(g.err), g.ok ? '-' : g.err.slice(0, 120));
  }

  console.log('');
  console.log('L4 缓存命中时绝不因重试而多打上游（回归护栏）');
  {
    const cache = freshCache();
    useShim({ failFirst: 0, failText: TRANSIENT });
    await soft(() => searchLobeHubSkills({ query: '', page: 1, pageSize: 24, cache, sort: '', category: '' }));
    const first = callCount();
    releaseShim();
    useShim({ failFirst: 99, failText: TRANSIENT });
    const g2 = await soft(() => searchLobeHubSkills({ query: '', page: 1, pageSize: 24, cache, sort: '', category: '' }));
    const second = callCount();
    releaseShim();
    check('L4 第二轮全走缓存、一次上游都不发', g2.ok && second === 0, second + ' ' + (g2.ok ? '' : g2.err.slice(0, 80)));
    check('L4 第一轮成功路径无多余重试（调用数恰为 1）', first === 1, first);
  }
}

console.log('');
console.log('L5 源码形状锁（跨平台照跑）');
{
  const src = fs.readFileSync(path.join(HERE, '..', 'src', 'extra-sources.js'), 'utf8').replace(/\r\n/g, NL);
  const code = src.split(NL).filter((l) => { const t = l.trimStart(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); }).join(NL);
  const segStart = code.indexOf('export async function searchLobeHubSkills');
  const seg = code.slice(segStart, segStart + 7000);
  check('L5 lobehub 腿有重试次数常量', /const LOBEHUB_ATTEMPTS = \d+;/.test(code), '');
  check('L5 lobehub 腿有退避常量（不零间隔猛打）', /const LOBEHUB_BACKOFF_MS = \d+;/.test(code), '');
  check('L5 取数出口被重试循环包住（在 searchLobeHubSkills 体内）', /for \(let attempt = 1; attempt <= LOBEHUB_ATTEMPTS/.test(seg), '');
  check('L5 参数性失败走短路（存在不重试的判定）', /too many arguments|unknown option|nonexistent flag|Bad Request/.test(seg), '');
  check('L5 重试上限绝不超过 4 次（白烧上游红线）', (() => { const m = /const LOBEHUB_ATTEMPTS = (\d+);/.exec(code); return !!m && Number(m[1]) >= 2 && Number(m[1]) <= 4; })(), '');
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
  check('L5 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-lobehub-cli-retry.mjs'), 'not registered');
}

console.log('');
check('L6 判据数 >= 18', passed + failed + skipped + 1 >= 18, 'p=' + passed + ' f=' + failed + ' s=' + skipped);
if (MISSING_EXPORTS.length) console.log('缺导出：' + MISSING_EXPORTS.join(','));
console.log('');
console.log(passed + " passed, " + failed + " failed" + (skipped ? ", " + skipped + " skipped" : ""));
process.exit(failed ? 1 : 0);
