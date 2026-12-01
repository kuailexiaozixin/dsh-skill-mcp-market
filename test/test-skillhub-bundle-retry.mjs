#!/usr/bin/env node
// test-skillhub-bundle-retry.mjs — SkillHub 逐件取回必须重试并限流并发（0.5.221，零真实网络）。
//
// 缺陷（用户实测 m56430，报错逐字「SkillHub 文件取回失败 README.md（The operation was
// aborted due to timeout）」）：src/skillhub.js 的清单驱动取回对每一件只发一次请求、
// 一次即抛（:149-151），串行遍历整单。sk157 用用户点的那条（@clawhub_pskoett/
// self-improving-agent，17 件 62,737 B）实测：单件 851–3,266ms、串行合计 26.7s、
// README.md 连打 5 次 797–4,128ms（首件冷连接罚时）、sha256 全配零失败。
// ⇒ 30s 上限本身够，但**一次瞬时抖动就整单报废**：README.md 是清单第一件，它抖一次
//   用户就装不上，而且串行把墙钟推到 26.7s，越接近上限越容易撞。
//   这正是调度令第 4 条的反面——用一次失败代替持续取全。
// 改形：①清单端点与每件取回各自带重试（有限次数 + 退避），②件级限流并发压墙钟，
//   ③sha256/长度不符属于内容校验，绝不重试（重试坏字节没意义，必须直接拒装），
//   ④任何一件最终取不到仍然整单抛错（不许部分落盘）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeTempDir } from '../src/home.js';
import * as SH from '../src/skillhub.js';

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 240) + ']' : '')); }
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const txt = (s) => Buffer.from(s, 'utf8');

const SKILL_BODY = [
  '---',
  'name: retry-probe',
  'description: Probe body for the retry bundle.',
  'version: 1.0.0',
  '---',
  '',
  '# Retry Probe',
  '',
].join('\n');

function mkFiles(spec) {
  return spec.map((f) => ({ path: f.path, buf: Buffer.isBuffer(f.buf) ? f.buf : txt(f.text || '') }));
}
function res(status, body, ct) {
  const buf = Buffer.isBuffer(body) ? body : txt(body == null ? '' : body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => ct || 'application/json' },
    text: async () => buf.toString('utf8'),
    json: async () => JSON.parse(buf.toString('utf8')),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

/**
 * 冒充 api.skillhub.cn 的 files/file 两端，带故障脚本。
 *   opts.listThrows   前 N 次清单请求抛（模拟连接抖动）
 *   opts.listStatus   前 N 次清单请求回非 200
 *   opts.fileThrows   对某 path 前 N 次请求抛
 *   opts.fileStatus   对某 path 前 N 次请求回非 200（默认 500）
 *   opts.corruptPath  该 path 恒回坏字节（sha 与清单不符）
 *   opts.dropPath     清单里有、取字节恒 404
 * 记录：calls（全部 URL）、attempts{path:n}、inFlight 峰值、listAttempts。
 */
function fakeUpstream(files, opts = {}) {
  const state = { calls: [], attempts: {}, listAttempts: 0, inFlight: 0, peakInFlight: 0 };
  const list = files.map((f) => ({ path: f.path, sha256: sha(f.buf), size: f.buf.length }));
  const bump = (k) => { state.attempts[k] = (state.attempts[k] || 0) + 1; return state.attempts[k]; };
  globalThis.fetch = async (url) => {
    const u = String(url);
    state.calls.push(u);
    if (!u.includes('api.skillhub.cn')) return res(404, 'NOT-SKILLHUB');
    const p = new URL(u).pathname;
    const m = p.match(/^\/api\/v1\/skills\/([^/]+)\/(files|file)$/);
    if (!m) return res(405, '');
    if (m[2] === 'files') {
      const n = (state.listAttempts += 1);
      if (opts.listThrows != null && n <= opts.listThrows) throw new TypeError('fetch failed');
      if (opts.listStatus != null && n <= opts.listStatus) return res(opts.listStatus, JSON.stringify({ error: 'list busy' }));
      return res(200, JSON.stringify({ count: list.length, files: list }), 'application/json');
    }
    const wantPath = new URL(u).searchParams.get('path');
    const n = bump(String(wantPath));
    state.inFlight += 1;
    if (state.inFlight > state.peakInFlight) state.peakInFlight = state.inFlight;
    try {
      if (opts.fileThrows != null && String(opts.fileThrows.path) === String(wantPath) && n <= opts.fileThrows.times) {
        await new Promise((r) => setTimeout(r, 5));
        throw new TypeError('fetch failed');
      }
      if (opts.fileStatus != null && String(opts.fileStatus.path) === String(wantPath) && n <= opts.fileStatus.times) {
        await new Promise((r) => setTimeout(r, 5));
        return res(opts.fileStatus.status || 500, JSON.stringify({ error: 'file busy' }));
      }
      if (opts.dropPath === wantPath) return res(404, JSON.stringify({ error: 'file not found' }));
      const hit = files.find((f) => f.path === wantPath);
      if (!hit) return res(404, JSON.stringify({ error: 'file not found' }));
      if (opts.corruptPath === wantPath) return res(200, 'tampered bytes here', 'application/octet-stream');
      await new Promise((r) => setTimeout(r, 8));
      return res(200, hit.buf, 'application/octet-stream');
    } finally {
      state.inFlight -= 1;
    }
  };
  return state;
}
const restoreFetch = () => { delete globalThis.fetch; };

const CANON = '@clawhub_pskoett/self-improving-agent';
const GOOD = mkFiles([
  { path: 'README.md', text: '# readme\n' },
  { path: 'SKILL.md', text: SKILL_BODY },
  { path: '_meta.json', text: '{"ownerId":"pskoett","slug":"self-improving-agent"}' },
  { path: 'references/examples.md', text: '# examples\n' },
  { path: 'scripts/activator.sh', text: '#!/bin/sh\nexit 0\n' },
]);

console.log('');
console.log('R1: 单件抖一次必须重试成功（用户主诉：一次超时＝整单报废）');
{
  const fn = SH.skillhubBundleFetch;
  check('src/skillhub.js 导出 skillhubBundleFetch', typeof fn === 'function', 'typeof=' + typeof fn);
  if (typeof fn === 'function') {
    const st = fakeUpstream(GOOD, { fileThrows: { path: 'README.md', times: 1 } });
    let r = null, e = null;
    try { r = await fn({ reference: CANON }); } catch (err) { e = err; }
    restoreFetch();
    check('README.md 首次连接失败后仍取回成功', !e, e && String(e.message).slice(0, 200));
    check('README.md 真被重试过（不止一次请求）', (st.attempts['README.md'] || 0) >= 2, JSON.stringify(st.attempts));
    check('五件一个不少', r && Object.keys(r.files || {}).length === 5, r && Object.keys(r.files || {}).length);
    check('SKILL.md 正文逐字一致（重试不许换内容）', r && r.files['SKILL.md'] === SKILL_BODY, '');
  }
}

console.log('');
console.log('R2: 单件连续 5xx 也要重试到成功（上游忙不等于取不到）');
{
  const fn = SH.skillhubBundleFetch;
  if (typeof fn === 'function') {
    const st = fakeUpstream(GOOD, { fileStatus: { path: 'scripts/activator.sh', times: 2, status: 500 } });
    let r = null, e = null;
    try { r = await fn({ reference: CANON }); } catch (err) { e = err; }
    restoreFetch();
    check('两次 500 后第三次成功', !e && r && typeof r.files['scripts/activator.sh'] === 'string', e && String(e.message).slice(0, 200));
    check('该件请求数 >=3', (st.attempts['scripts/activator.sh'] || 0) >= 3, JSON.stringify(st.attempts));
  }
}

console.log('');
console.log('R3: 重试有上限，最终仍取不到就整单抛错并点名尝试次数');
{
  const fn = SH.skillhubBundleFetch;
  if (typeof fn === 'function') {
    const st = fakeUpstream(GOOD, { fileThrows: { path: 'references/examples.md', times: 99 } });
    let ok = false, msg = '', files = null;
    try { const rr = await fn({ reference: CANON }); files = rr && rr.files; } catch (err) { ok = true; msg = String(err && err.message); }
    restoreFetch();
    check('永久失败必须抛（不许静默少给一件）', ok && !files, 'ok=' + ok + ' files=' + (files && Object.keys(files).length));
    check('错误点名涉事文件', /references\/examples\.md/.test(msg), msg.slice(0, 180));
    check('错误如实说明重试过几次', /尝试|次|retry|attempts/i.test(msg), msg.slice(0, 180));
    const n = st.attempts['references/examples.md'] || 0;
    check('重试次数有限（不打爆上游，>=2 且 <=6）', n >= 2 && n <= 6, 'attempts=' + n);
  }
}

console.log('');
console.log('R4: sha256 不符是内容校验，绝不重试（重试坏字节没有意义）');
{
  const fn = SH.skillhubBundleFetch;
  if (typeof fn === 'function') {
    const st = fakeUpstream(GOOD, { corruptPath: '_meta.json' });
    let ok = false, msg = '';
    try { await fn({ reference: CANON }); } catch (err) { ok = true; msg = String(err && err.message); }
    restoreFetch();
    check('坏字节直接拒装', ok && /sha256/i.test(msg), msg.slice(0, 180));
    check('被篡改的件只请求一次（未重试）', (st.attempts['_meta.json'] || 0) === 1, JSON.stringify(st.attempts));
  }
}

console.log('');
console.log('R5: 清单端点自身抖动也要重试（它失败同样不该等于装不上）');
{
  const fn = SH.skillhubBundleFetch;
  if (typeof fn === 'function') {
    const st = fakeUpstream(GOOD, { listThrows: 1 });
    let r = null, e = null;
    try { r = await fn({ reference: CANON }); } catch (err) { e = err; }
    restoreFetch();
    check('清单第一次抛、第二次成功 ⇒ 整体成功', !e && r && Object.keys(r.files).length === 5, e && String(e.message).slice(0, 200));
    check('清单真被重打（请求数 >=2）', st.listAttempts >= 2, 'listAttempts=' + st.listAttempts);
  }
}

console.log('');
console.log('R6: 件级限流并发（串行 17 件 26.7s 太慢，但并发必须有上限）');
{
  const fn = SH.skillhubBundleFetch;
  if (typeof fn === 'function') {
    const st = fakeUpstream(GOOD);
    let r = null;
    try { r = await fn({ reference: CANON }); } catch (err) { r = null; r = { __err: err }; }
    restoreFetch();
    check('并发确实在跑（峰值 >1 路）', st.peakInFlight > 1, 'peak=' + st.peakInFlight);
    check('并发有上限（峰值 <=6 路，不打爆上游）', st.peakInFlight <= 6, 'peak=' + st.peakInFlight);
    check('并发取回内容仍完整（5 件 + totalBytes 与清单一致）', r && !r.__err && Object.keys(r.files).length === 5 && Number(r.totalBytes) === GOOD.reduce((a, f) => a + f.buf.length, 0), JSON.stringify(r && { n: r.count, t: r.totalBytes, err: r.__err && String(r.__err.message).slice(0, 80) }));
  }
}

console.log('');
console.log('R7: 重试/并发不许改变既有安全口径（无 SKILL.md 仍拒、越界仍拒）');
{
  const fn = SH.skillhubBundleFetch;
  if (typeof fn === 'function') {
    fakeUpstream(GOOD, { dropPath: 'SKILL.md' });
    let ok = false, msg = '';
    try { await fn({ reference: CANON }); } catch (err) { ok = true; msg = String(err && err.message); }
    restoreFetch();
    check('SKILL.md 最终取不到 ⇒ 抛错（重试次数用尽也算失败）', ok && /SKILL\.md/.test(msg), msg.slice(0, 180));
    fakeUpstream(GOOD, { dropPath: 'README.md' });
    let ok2 = false;
    try { await fn({ reference: CANON }); } catch (err) { ok2 = true; }
    restoreFetch();
    check('任一件取不到都整单失败（不做部分成功）', ok2, '未抛错＝会落残缺技能');
  }
}

console.log('');
console.log('R8: 静态锁 —— 取回通路真的带重试与限流，不是话术');
{
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'skillhub.js'), 'utf8');
  check('skillhub.js 出现重试常量或重试循环', /MS_|RETRY|retry|attempt/i.test(src), '');
  check('件级取回不再是一次即抛（存在尝试循环）', /for\s*\([^)]*(attempt|tries|try)/.test(src) || /while\s*\([^)]*(attempt|tries|try)/.test(src), src.slice(src.indexOf('files 端点'), src.indexOf('files 端点') + 120));
  check('并发限流有显式上限（不是无限 Promise.all）', /(CONCURRENCY|concurrency|limit|pool|worker|semaphore|queue)/i.test(src), '');
  check('内容校验（sha256/长度）失败路径不套重试', /sha256/i.test(src) && !/if \(want && want !== got\)[\s\S]{0,200}(attempt|retry)/i.test(src), '');
  check('清单端点走同一条重试通路', /(fetchJsonWithRetry|withRetry|fetchWithRetry|retryFetch)/i.test(src), '');
}

console.log('');
console.log('R9: 登记与自身形状');
{
  const pkg = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8');
  check('新套件已登记进 CI 门', pkg.includes('test-skillhub-bundle-retry.mjs'), 'not registered');
  const self = fs.readFileSync(path.resolve(import.meta.dirname, 'test-skillhub-bundle-retry.mjs'), 'utf8');
  check('临时目录一律走 safeTempDir（temp-hygiene 契约）', !/os\.tmpdir\(|require\(/.test(self), '');
  check('判据数达标（>=18）', passed + failed >= 18, String(passed + failed));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
