#!/usr/bin/env node
// test-skillhub-native-install.mjs — SkillHub 安装走原生文件端点（0.5.218，零真实网络）。
//
// 缺陷（用户三次实测 m54326 / m55125 / m55393，报错逐字「Parsing skill ID... ×
// Failed to connect to GitHub × Not Found - https://docs.github.com/rest/repos/repos#get-a-repository」）：
//   SkillHub 的安装通路整个建在一个不可能成立的前提上。sk134/sk135 实测钉死：
//     - skillhub CLI 的 install 只吃 GitHub 仓库形 owner/repo[/skill-name]，
//       给它 canonicalName（@clawhub_xiucheng/xiucheng-self-improving-agent）就
//       当 repo 去 GitHub 取 → 404；给裸 slug → Invalid skill ID format；
//     - sk136 扫三类 source（community 60 / enterprise 25 / clawhub 35 行）：
//       **githubRepo 字段全为 null** ⇒ 对任何 SkillHub 条目 CLI 都必败；
//       而 src/skills.js 的 skillhub 支只有 CLI + 真 GitHub 形 upstreamUrl 回退，
//       clawhub 条目的 upstreamUrl 是别站页面（守卫挡下）⇒ 剩下的就是抛 CLI 原文。
//     - clawhub CLI 反过来只吃裸 slug（sk135 实测 OK，装出 5 文件 + .clawhub/origin.json），
//       带命名空间两形都受拒 —— 拿它当万能回退会把归属丢掉（同名 slug 多作者，
//       sk82 记过 global-biblio-base 同属两人）。
//   真正该用的通路是 SkillHub 自己的文件端点（sk136/sk137 实测钉死）：
//     GET /api/v1/skills/<slug>/files?namespace=<@handle> → {count,files:[{path,sha256,size}]}
//     GET /api/v1/skills/<slug>/file?namespace=<@handle>&path=<p>[&version=] → 字节
//     三类 source 各一条逐文件核验：sha256 全 match、长度全等 declared；嵌套路径存在
//     （references/…、examples/中文目录/…）；清单外路径与 ../ 一律 404；缺 path → 400。
//   所以本批改形＝原生端点取回优先（带 sha256 自证），CLI 从安装通路上撤下（它必然
//   制造假失败），GitHub 回退仍只认真 GitHub 形且仅在取回失败时兜底。取全而不是「取
//   不到」是调度令第 4 条的直接要求。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeTempDir } from '../src/home.js';
import * as SH from '../src/skillhub.js';
import * as SK from '../src/skills.js';

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 240) + ']' : '')); }
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const txt = (s) => Buffer.from(s, 'utf8');

const SKILL_BODY = [
  '---',
  'name: self-improving-agent',
  'description: Analyzes conversation quality and continuously optimizes response strategies.',
  'version: 1.0.0',
  '---',
  '',
  '# Self Improving Agent',
  '',
].join('\n');

// 上游形状（照 sk137 实测字段，不多不少）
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
 * 冒充 api.skillhub.cn 的 files/file 两端。opts：
 *   listStatus / fileStatus  端点整体状态码
 *   corruptPath              该 path 回坏字节（sha 与清单不符）
 *   dropPath                 清单里有、取字节 404
 *   hideSkillMd              清单里剔除 SKILL.md（测「无 SKILL.md 拒装」）
 *   escapePath               清单里塞一条 ../evil.md（测本地必须自净）
 */
function fakeUpstream(files, opts = {}) {
  const calls = [];
  let list = files.map((f) => ({ path: f.path, sha256: sha(f.buf), size: f.buf.length }));
  if (opts.hideSkillMd) list = list.filter((f) => f.path !== 'SKILL.md');
  if (opts.escapePath) list = list.concat([{ path: opts.escapePath, sha256: sha(txt('x')), size: 1 }]);
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (!u.includes('api.skillhub.cn')) return res(404, 'NOT-SKILLHUB');
    const p = new URL(u).pathname;
    const m = p.match(/^\/api\/v1\/skills\/([^/]+)\/(files|file)$/);
    if (!m) return res(405, '');
    if (m[2] === 'files') {
      if (opts.listStatus && opts.listStatus !== 200) return res(opts.listStatus, JSON.stringify({ error: 'upstream refuses' }));
      return res(200, JSON.stringify({ count: list.length, files: list }), 'application/json');
    }
    const q = new URL(u).searchParams;
    const wantPath = q.get('path');
    if (opts.fileStatus && opts.fileStatus !== 200) return res(opts.fileStatus, JSON.stringify({ error: 'file endpoint down' }));
    if (!wantPath) return res(400, JSON.stringify({ error: 'missing path parameter' }));
    if (opts.dropPath === wantPath) return res(404, JSON.stringify({ error: 'file not found' }));
    if (opts.escapePath === wantPath) return res(200, 'escape content', 'text/plain');
    const hit = files.find((f) => f.path === wantPath);
    if (!hit) return res(404, JSON.stringify({ error: 'file not found' }));
    if (opts.corruptPath === wantPath) return res(200, 'tampered bytes here', 'application/octet-stream');
    return res(200, hit.buf, 'application/octet-stream');
  };
  return calls;
}
const restoreFetch = () => { delete globalThis.fetch; };

const CANON = '@clawhub_xiucheng/xiucheng-self-improving-agent';
const GOOD = mkFiles([
  { path: 'SKILL.md', text: SKILL_BODY },
  { path: '_meta.json', text: '{"ownerId":"kn7c2","slug":"xiucheng-self-improving-agent"}' },
  { path: 'skill.yaml', text: 'name: self-improving-agent\n' },
  { path: 'references/guide.md', text: '# guide\n' },
]);

console.log('');
console.log('Test 1: skillhubBundleFetch 导出并真按清单取回全部文件（含嵌套路径）');
const fn = SH.skillhubBundleFetch;
check('src/skillhub.js 导出 skillhubBundleFetch', typeof fn === 'function', 'typeof=' + typeof fn);
if (typeof fn === 'function') {
  const calls = fakeUpstream(GOOD);
  let r = null, e = null;
  try { r = await fn({ reference: CANON }); } catch (err) { e = err; }
  restoreFetch();
  check('取回不抛错', !e, e && e.message);
  check('清单里的 4 个文件一个不少', r && Object.keys(r.files || {}).length === 4, r && Object.keys(r.files || {}).length);
  check('SKILL.md 正文与上游逐字一致', r && r.files['SKILL.md'] === SKILL_BODY, r && String(r.files['SKILL.md']).slice(0, 40));
  check('嵌套路径原样保留（不压平不丢目录）', r && typeof r.files['references/guide.md'] === 'string', r && Object.keys(r.files || {}).join(','));
  check('skillText 就是 SKILL.md', r && r.skillText === SKILL_BODY, '');
  check('files 端点先被调用（清单驱动，不是猜文件名）', calls.some((u) => /\/files\?/.test(u)) && calls.some((u) => /[?&]path=SKILL\.md/.test(u)), calls.map((c) => c.slice(28, 96)).join(' | '));
  check('namespace 参数带 @handle（sk137：不给作者就归属不明）', calls.some((u) => /namespace=%40clawhub_xiucheng/.test(u)), calls[0] || '');
  check('返回声明的完整性数字（count / totalBytes）', r && Number(r.count) === 4 && Number(r.totalBytes) === GOOD.reduce((a, f) => a + f.buf.length, 0), JSON.stringify(r && { c: r.count, t: r.totalBytes }));
}

console.log('');
console.log('Test 2: sha256 与清单不符必须拒装（拿坏字节冒充取全是更糟的谎）');
if (typeof fn === 'function') {
  fakeUpstream(GOOD, { corruptPath: 'SKILL.md' });
  let ok = false, msg = '';
  try { await fn({ reference: CANON }); } catch (err) { ok = true; msg = String(err && err.message); }
  restoreFetch();
  check('被篡改的文件抛出而非返回', ok, '未抛错＝坏字节会落盘');
  check('错误点名 sha 校验与涉事文件', /sha256/i.test(msg) && /SKILL\.md/.test(msg), msg.slice(0, 160));
}

console.log('');
console.log('Test 3: 清单缺 SKILL.md / 单文件取不到，都不算成功');
if (typeof fn === 'function') {
  fakeUpstream(GOOD, { hideSkillMd: true });
  let ok = false, msg = '';
  try { await fn({ reference: CANON }); } catch (err) { ok = true; msg = String(err && err.message); }
  restoreFetch();
  check('无 SKILL.md 直接拒（不是装个空壳）', ok && /SKILL\.md/.test(msg), msg.slice(0, 160));
  fakeUpstream(GOOD, { dropPath: 'skill.yaml' });
  let ok2 = false, msg2 = '';
  try { await fn({ reference: CANON }); } catch (err) { ok2 = true; msg2 = String(err && err.message); }
  restoreFetch();
  check('清单声明有 4 件却只取到 3 件 ⇒ 抛错（不许静默少给）', ok2 && /skill\.yaml/.test(msg2), msg2.slice(0, 160));
}

console.log('');
console.log('Test 4: 越界路径与整体失败的形状');
if (typeof fn === 'function') {
  fakeUpstream(GOOD, { escapePath: '../evil.md' });
  let ok = false, msg = '';
  try { await fn({ reference: CANON }); } catch (err) { ok = true; msg = String(err && err.message); }
  restoreFetch();
  check('清单里出现越界 path 就整单拒收（本地自净不靠上游）', ok && /\.\./.test(msg), msg.slice(0, 160));
  fakeUpstream(GOOD, { listStatus: 405 });
  let ok2 = false, msg2 = '';
  try { await fn({ reference: CANON }); } catch (err) { ok2 = true; msg2 = String(err && err.message); }
  restoreFetch();
  check('清单端点失败时报的是 files 端点（不是 GitHub 串场）', ok2 && /files/.test(msg2) && !/github/i.test(msg2), msg2.slice(0, 160));
  check('非 200 一定带状态码（面板据此如实降级）', ok2 && /405/.test(msg2), msg2.slice(0, 160));
}

console.log('');
console.log('Test 5: 三类 source 的 canonicalName 都能解析（community/enterprise/clawhub 同构）');
if (typeof fn === 'function') {
  const forms = [
    ['@clawhub_xiucheng/xiucheng-self-improving-agent', 'clawhub'],
    ['@user_3b69e11c/courseware-generator-skill', 'community'],
    ['@org-0ll53pt7/pdf-table-extractor', 'enterprise'],
  ];
  let all = true, seen = [];
  for (const [canon] of forms) {
    const slug = canon.split('/').pop();
    const files = mkFiles([{ path: 'SKILL.md', text: SKILL_BODY.replace('self-improving-agent', slug) }]);
    const calls = fakeUpstream(files);
    try { const rr = await fn({ reference: canon }); all = all && rr.files['SKILL.md'] === files[0].buf.toString('utf8'); seen.push(calls[0]); } catch (err) { all = false; seen.push('ERR ' + err.message); }
    restoreFetch();
  }
  check('三种命名空间形都取回成功（不特殊对待 clawhub 族）', all, seen.join(' | ').slice(0, 220));
  check('每形都把 @handle 当 namespace 传（防同名 slug 串作者）', seen.every((u) => /namespace=%40/.test(u)), seen.join(' | ').slice(0, 200));
}

console.log('');
console.log('Test 6: installSkill 的 skillhub 支真落盘（走原生通路，不再靠 CLI）');
{
  const root = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-sknative-'));
  const calls = fakeUpstream(GOOD);
  let out = null, e = null;
  try {
    out = await SK.installSkill({ source: 'skillhub', reference: CANON, dir: root, skillDirs: [root], name: 'self-improving-agent' });
  } catch (err) { e = err; }
  restoreFetch();
  check('安装不抛错', !e, e && String(e.message).slice(0, 200));
  const target = out && out.dir ? out.dir : path.join(root, 'self-improving-agent');
  check('SKILL.md 落在技能目录', !!out && fs.existsSync(path.join(target, 'SKILL.md')), target);
  check('嵌套 references/guide.md 一并落地', !!out && fs.existsSync(path.join(target, 'references', 'guide.md')), out && Object.keys(out.files || {}).length);
  // recursive readdir 会把目录本身也列出来（references），只数真文件
  const landed = out ? fs.readdirSync(target, { recursive: true })
    .map(String)
    .filter((f) => !f.startsWith('.'))
    .filter((f) => fs.statSync(path.join(target, f)).isFile())
    .sort() : [];
  check('清单里每件都落盘（4 件）', !!out && landed.length === 4 && landed.every((f) => ['SKILL.md', 'skill.yaml', '_meta.json', path.join('references', 'guide.md')].includes(f)), landed.join(','));
  const side = out && fs.existsSync(path.join(target, '.market-install.json')) ? JSON.parse(fs.readFileSync(path.join(target, '.market-install.json'), 'utf8')) : null;
  check('安装元数据记 origin.source=skillhub 与 canonicalName', !!side && side.origin && side.origin.source === 'skillhub' && side.origin.reference === CANON, JSON.stringify(side && side.origin));
  check('安装过程一次 GitHub 请求都没发', calls.every((u) => u.includes('api.skillhub.cn')), calls.filter((u) => !u.includes('api.skillhub.cn')).join(','));
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log('Test 7: 静态锁 —— CLI 假通路撤下、回退守卫保留');
{
  const sk = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'skills.js'), 'utf8');
  const ci = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'cli-install.js'), 'utf8');
  const at = sk.indexOf('if (source === "skillhub") {');
  check('找到 skillhub 分支', at >= 0);
  const seg = sk.slice(at, at + 2600);
  check('skillhub 支改用原生取回函数', /skillhubBundleFetch/.test(seg), seg.slice(0, 200));
  check('skillhub 支不再调 skillhub CLI', !/installViaSkillHubCli/.test(seg) && !/installViaSkillHubCli/.test(sk.slice(0, at)), '');
  check('cli-install.js 里那条必败通路已删（不留死码）', !/export async function installViaSkillHubCli/.test(ci), '');
  check('GitHub 回退仍过形状守卫', seg.includes('const ghRef = githubRefOf(upstreamUrl);'), seg.slice(0, 220));
  check('回退只在守卫给值时发生', /const ghRef = githubRefOf\([^)]*\);\s*\r?\n\s*if \(ghRef\)/.test(seg), '');
  check('取回失败时如实带上原生端点的错因（不是空转）', /(nativeError|native)/.test(seg) && /throw/.test(seg), seg.slice(0, 260));
  check('src/skillhub.js 引入 sha256 核验（crypto）', /node:crypto/.test(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'skillhub.js'), 'utf8')), '');
}

console.log('');
console.log('Test 8: 登记与自身形状');
{
  const pkg = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8');
  check('新套件已登记进 CI 门', pkg.includes('test-skillhub-native-install.mjs'), 'not registered');
  check('判据数达标（>=20）', passed + failed >= 20, String(passed + failed));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
