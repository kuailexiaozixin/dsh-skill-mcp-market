#!/usr/bin/env node
// test-browse-native-install.mjs — browse.sh 安装改走原生 /files 清单端点（0.5.222，零真实网络）。
//
// 缺陷（用户实测 m56471，报错逐字「browse.sh 技能安装失败：browse CLI failed: 。browse.sh
// 条目需要通过官方 browse CLI 安装（npm i -g browse）…」）：
//   browse.sh 的安装通路整个建在一个不成立的 CLI 依赖上。sk158–sk162 实测钉死：
//     - `browse skills add` 的 USAGE 只有 [SKILL] 一个参数、零 flag；--agent/--global/-g/
//       --yes/--dir 全部 status=2 "Nonexistent flag"（sk160）；
//     - 非交互 stdin 下 CLI 下载成功却报 [SKILLS_PROMPT_REQUIRES_TTY] "Nothing was
//       installed."、退出码非零（sk158/sk160：stdout 明明有 "Downloaded 1 skill file to
//       C:\Users\<user>\.config\browserbase\skills\<domain>\<task>"，落点目录真实存在）；
//     - 而 src/cli-install.js 的 agentDirs 根本不含 .config\browserbase\skills ⇒ 就算
//       CLI 成功我们也扫不到目录；stderr 被 npm-notice 过滤洗空时报错变成
//       "browse CLI failed: 。"（sk148）——双重缺陷：误判成功为失败 + 失败原因被洗掉；
//     - 真正该用的通路是 browse.sh 自己的清单端点（sk161–sk165 实测钉死）：
//         GET https://browse.sh/api/skills/<slug>        → 详情（含 sourceUrl）
//         GET https://browse.sh/api/skills/<slug>/files → {skillId,files:[{path,url,size,etag}]}
//       每个 file.url 是 blob 直链：467/479 行有清单、34 行多件（playwright.ts /
//       stagehand.ts / …）、字节数全等 size、etag 归一（剥 W/ 与引号）后 === md5(bytes)；
//     - 12 个 browserbase.com/* 行无清单（404 是 28KB HTML 软页 ⇒ 判定必须看
//       content-type，不能只看状态码），但详情的 sourceUrl 指向真 GitHub 仓库文件
//       （sk163：raw.githubusercontent 直取全 200）⇒ 这批走 GitHub 通路。
//   所以本批＝原生清单优先（etag=md5 自证）、CLI 从安装通路整体撤下、无清单行走
//   GitHub 出处。调度令第 4 条点名禁止「以提示语代替取全方案」——旧那句
//   「请先 npm i -g browse」正是活样本。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeTempDir } from '../src/home.js';
import { absent } from './anchor-lib.mjs';
import * as SK from '../src/skills.js';

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 240) + ']' : '')); }
};
const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const txt = (s) => Buffer.from(s, 'utf8');
const read = (u) => fs.readFileSync(new URL(u, import.meta.url), 'utf8');

const SKILL_BODY = [
  '---',
  'name: contract-opportunity-search',
  'description: Search SAM.gov contract opportunities with filters.',
  'version: 1.0.0',
  '---',
  '',
  '# Contract Opportunity Search',
  '',
].join('\n');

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

const BROWSE = 'https://browse.sh';
const GH = 'https://api.github.com';

/**
 * fetch 路由器：冒充 browse.sh 的 files 清单 + blob 直链 + 详情端点，
 * 并冒充 GitHub contents/tree/raw（12 死行的旁路）。
 * opts：
 *   files        [{path,url,text}] 清单行（url 缺省自动造）
 *   detail       详情响应体（对象）；'404html' 回 HTML 软页
 *   listStatus   清单端点状态码（配合 listHtml 测软页）
 *   listHtml     清单回 HTML（content-type: text/html）
 *   dropPath     清单里有、blob 404
 *   corruptPath  该 path 回坏字节（md5 与 etag 不符）
 *   escapePath   清单塞一条 ../evil.md
 *   hideSkillMd  清单剔除 SKILL.md
 *   ghTree/ghRaw GitHub 通路数据（无清单行旁路）
 */
function fakeUpstream(opts = {}) {
  const calls = [];
  const cliRuns = [];
  const files = opts.files || [];
  const rows = files.map((f) => ({
    path: f.path,
    url: f.url || BROWSE + '/blob/' + encodeURIComponent(f.path),
    size: txt(f.text).length,
    etag: (opts.weakEtag ? 'W/' : '') + '"' + md5(txt(f.text)) + '"',
  }));
  const listRows = opts.hideSkillMd ? rows.filter((r) => r.path !== 'SKILL.md') : rows.slice();
  if (opts.escapePath) listRows.push({ path: opts.escapePath, url: BROWSE + '/blob/evil', size: 1, etag: '"x"' });
  // lieSize：清单声明的字节数虚高 3，blob 回的是正确字节、etag 也正确
  // ⇒ 只有「长度与清单相符」这道校验能拒（etag 校验放行）。
  if (opts.lieSize) {
    const r = listRows.find((x) => x.path === opts.lieSize);
    if (r) r.size = r.size + 3;
  }
  const blobOf = new Map(files.map((f) => [f.url || BROWSE + '/blob/' + encodeURIComponent(f.path), txt(f.text)]));
  // swapPath：blob 回「等长但内容不同」的字节，清单 etag 仍是原内容的 md5
  // ⇒ 只有 md5 校验能拒（长度校验放行）。这是 etag 校验的唯一不可替代场景。
  if (opts.swapPath && blobOf.size) {
    for (const [url, buf] of blobOf) {
      if (listRows.find((x) => x.url === url && x.path === opts.swapPath)) {
        const bad = Buffer.from(buf);
        bad[0] = bad[0] === 0x41 ? 0x42 : 0x41;
        blobOf.set(url, bad);
      }
    }
  }

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push(u);
    await new Promise((r) => setTimeout(r, 4));
    if (u.startsWith(BROWSE + '/api/skills/') && u.endsWith('/files')) {
      // 上游形状忠实（真机 sk169 逐形实测）：slug 里的斜杠必须原样存在。
      // 整串 encodeURIComponent 把斜杠变 %2F ⇒ 清单端点回 404 + JSON {error}，
      // 详情端点回 404 + HTML 软页。0.5.222 初版正是这样，于是每条安装都被读成
      // 「上游没有给出任何可取回的文件」——夹具若不还原这条，就永远抓不到它。
      const mid = u.slice((BROWSE + '/api/skills/').length, -'/files'.length);
      if (!mid.includes('/') || /%2F/i.test(mid)) {
        return res(404, JSON.stringify({ error: 'Skill not found' }));
      }
      // 软页/错误状态必须真的从清单端点回出来，否则「HTML 不是清单」这道判据形同虚设。
      if (opts.listHtml) return res(opts.listStatus || 404, '<html><body>skill not found</body></html>', 'text/html; charset=utf-8');
      if (opts.listStatus) return res(opts.listStatus, JSON.stringify({ error: 'gone' }));
      return res(200, JSON.stringify({ skillId: 'x', files: listRows, installCount: 1 }));
    }
    if (u.startsWith(BROWSE + '/api/skills/') && !u.endsWith('/files')) {
      const mid = u.slice((BROWSE + '/api/skills/').length);
      if (!mid.includes('/') || /%2F/i.test(mid)) {
        return res(404, '<html><body>not found</body></html>', 'text/html; charset=utf-8');
      }
      // 真机 sk170/sk172：无清单的 browserbase.com/* 行，详情端点回的是
      // 404 + JSON {"error":"no skill found at <slug>"} —— 它**不给** sourceUrl。
      // sourceUrl 只存在于目录列表行（/api/skills?q=… 命中 n=1）。
      if (opts.detail404) return res(404, JSON.stringify({ error: 'no skill found at ' + mid }));
      if (opts.detail === '404html') return res(404, '<html><body>not found</body></html>', 'text/html; charset=utf-8');
      if (opts.detail) return res(200, JSON.stringify(opts.detail));
      return res(200, JSON.stringify({ slug: 'x' }));
    }
    // 目录列表端点：真机实测 q=<task 段> 回 n=1 且带 sourceUrl（sk172 A/B 两形）。
    if (u.startsWith(BROWSE + '/api/skills?') || u === BROWSE + '/api/skills') {
      if (opts.catalog === null) return res(404, JSON.stringify({ error: 'gone' }));
      const rows = opts.catalog || [];
      const qs = /q=([^&]*)/.exec(u);
      const needle = qs ? decodeURIComponent(qs[1]) : '';
      const hit = needle ? rows.filter((r) => String(r.slug || '').includes(needle)) : rows;
      return res(200, JSON.stringify({ skills: hit }));
    }
    if (blobOf.has(u)) {
      const buf = blobOf.get(u);
      const row = listRows.find((r) => r.url === u);
      if (opts.dropPath && row && row.path === opts.dropPath) return res(404, 'missing', 'text/plain');
      if (opts.corruptPath && row && row.path === opts.corruptPath) return res(200, Buffer.concat([buf, txt('BAD')]), 'application/octet-stream');
      return res(200, buf, 'application/octet-stream');
    }
    // ---- GitHub 旁路（12 个无清单行） ----
    if (u.startsWith(GH + '/repos/') && /\/git\/trees\//.test(u)) return res(200, JSON.stringify(opts.ghTree || { tree: [] }));
    if (u.startsWith(GH + '/repos/') && /\/contents\//.test(u)) return res(200, JSON.stringify(opts.ghContents || []));
    if (/raw\.githubusercontent\.com/.test(u) || /\/raw\b/.test(u)) {
      const raw = (opts.ghRaw || {});
      const key = Object.keys(raw).find((k) => u.endsWith(k));
      if (key) return res(200, raw[key], 'text/plain');
      return res(404, 'no raw', 'text/plain');
    }
    return res(404, 'unrouted ' + u, 'text/plain');
  };
  // CLI 绝不该再被调用：任何 execFile/spawn 都会被这里记账（用假 npx 不可行，改测静态面）。
  return { calls, cliRuns, listRows, blobOf };
}

function mkRoot(tag) {
  return fs.mkdtempSync(path.join(safeTempDir(), 'dsh-brnative-' + tag + '-'));
}
// 成功路判据也必须兜住抛错：套件崩掉就没有总结行，门解析看不到「哪条红」。
async function safeInstall(args) {
  try { return { out: await SK.installSkill(args), threw: '' }; }
  catch (e) { return { out: null, threw: String((e && e.message) || e) }; }
}
const REF = 'sam.gov/contract-opportunity-search-axgs2u';
// 注释里允许出现旧话术（那是取证记录），判据只看活代码。
function liveCode(src) {
  return src.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
}

console.log('R0 静态形状（CLI 通路必须整体撤下）');
{
  const cli = liveCode(read('../src/cli-install.js'));
  const skillsSrc = liveCode(read('../src/skills.js'));
  const srcs = liveCode(read('../src/sources.js'));
  const browseSrc = read('../src/browse.js');
  // 纯标识符的否定断言必须走 absent()（test-anchor-lib 的裸子串守卫：
  // 将来出现 installViaBrowseShCliV2 这类合法长名，裸 includes 会误红）。
  check('R0 skills.js 不再引用 installViaBrowseShCli', absent(skillsSrc, 'installViaBrowseShCli'),
    (skillsSrc.match(/installViaBrowseShCli/g) || []).length);
  check('R0 cli-install.js 里 installViaBrowseShCli 整体撤下', absent(cli, 'installViaBrowseShCli'),
    (cli.match(/installViaBrowseShCli/g) || []).length);
  check('R0 旧话术「npm i -g browse」已从活代码删除', !skillsSrc.includes('npm i -g browse') && !cli.includes('npm i -g browse'), 'still present');
  check('R0 旧话术「browse CLI 未在任何已知 agent 目录」已删', !cli.includes('browse CLI 未在任何已知'), 'still present');
  check('R0 src/browse.js 导出 browseBundleFetch', /export async function browseBundleFetch/.test(browseSrc), '');
  check('R0 src/browse.js 有 etag 归一函数（sk165 的引号/弱前缀坑）', /export function normalizeEtag/.test(browseSrc), '');
  check('R0 skills.js 已 import browseBundleFetch', /browseBundleFetch/.test(skillsSrc), '');
  check('R0 搜索面 note 不再让用户装 CLI', !srcs.includes('通过官方 browse CLI 安装'), '');
  check('R0 清单端点 URL 形状在场（/api/skills/<slug>/files）', /\/files/.test(browseSrc), '');
  // 真机 sk169：slug 的斜杠必须原样留在路径里。整串 encodeURIComponent 会把斜杠变
  // %2F，清单端点回 404 + JSON {error} ⇒ 被读成「清单为空」，每条 browse.sh 安装必败。
  check('R0 slug 逐段编码而非整串编码（保住斜杠）', /function encodeSlug/.test(browseSrc) && !/encodeURIComponent\(slug\)/.test(browseSrc),
    (browseSrc.match(/encodeURIComponent\(slug\)/g) || []).length);
}

console.log('');
console.log('R1 原生清单取回：多件 + 嵌套路径 + md5 自证 + 落盘');
{
  const root = mkRoot('r1');
  const up = fakeUpstream({
    files: [
      { path: 'SKILL.md', text: SKILL_BODY },
      { path: 'references/examples.md', text: '# Examples\n\nsample\n' },
      { path: 'scripts/x.sh', text: 'echo hi\n' },
    ],
  });
  const { out, threw: err1 } = await safeInstall({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true });
  const dir1 = out ? path.join(root, out.slug) : root;
  check('R1 安装不抛错', !err1, err1.slice(0, 160));
  check('R1 安装返回 slug', out && out.slug, JSON.stringify(out).slice(0, 120));
  check('R1 SKILL.md 落盘', fs.existsSync(path.join(dir1, 'SKILL.md')), '');
  check('R1 嵌套件落盘 references/examples.md', fs.existsSync(path.join(dir1, 'references', 'examples.md')), '');
  check('R1 第三件落盘 scripts/x.sh', fs.existsSync(path.join(dir1, 'scripts', 'x.sh')), '');
  check('R1 清单端点恰好一次', up.calls.filter((u) => u.endsWith('/files')).length === 1, up.calls.join(' | ').slice(0, 200));
  check('R1 逐件取 blob（3 件）', up.calls.filter((u) => u.includes('/blob/')).length === 3, up.calls.filter((u) => u.includes('/blob/')).length);
  const sidecarPath = path.join(dir1, '.market-install.json');
  const sidecar = fs.existsSync(sidecarPath) ? JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) : {};
  check('R1 sidecar origin 记 md5Verified', sidecar.origin && sidecar.origin.md5Verified === true, JSON.stringify(sidecar.origin || {}));
  check('R1 sidecar origin 记件数', sidecar.origin && sidecar.origin.files === 3, JSON.stringify(sidecar.origin || {}));
}

console.log('');
console.log('R2 blob 字节与清单 etag 不符 ⇒ 拒装（内容校验不重试）');
{
  const root = mkRoot('r2');
  fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }], corruptPath: 'SKILL.md' });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R2 md5 不符拒装', /md5|etag|不符/.test(threw), threw.slice(0, 180));
  check('R2 坏字节没落盘', !fs.existsSync(path.join(root, 'contract-opportunity-search', 'SKILL.md')), fs.readdirSync(root).join(','));
}

console.log('');
console.log('R2b 长度与清单不符 ⇒ 拒装（size 校验独立于 etag）');
{
  const root = mkRoot('r2b');
  fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }], lieSize: 'SKILL.md' });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R2b 长度不符拒装并点名', /长度|不符/.test(threw), threw.slice(0, 180));
}

console.log('');
console.log('R2c blob 等长换内容 ⇒ md5 校验拒装（etag 校验独立于 size）');
{
  const root = mkRoot('r2c');
  fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }], swapPath: 'SKILL.md' });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R2c 等长坏内容被 md5 拒', /md5|etag|不符/.test(threw), threw.slice(0, 180));
}

console.log('');
console.log('R3 任一件取不到 ⇒ 整单抛，绝不部分落盘冒充取全');
{
  const root = mkRoot('r3');
  fakeUpstream({
    files: [
      { path: 'SKILL.md', text: SKILL_BODY },
      { path: 'scripts/x.sh', text: 'echo hi\n' },
    ],
    dropPath: 'scripts/x.sh',
  });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R3 整单抛错并点名缺件', /scripts\/x\.sh|取回失败|404/.test(threw), threw.slice(0, 180));
  check('R3 没有半装目录', fs.readdirSync(root).length === 0, fs.readdirSync(root).join(','));
}

console.log('');
console.log('R3b blob 回确定性 404 ⇒ 立即判取不到（不重打四次），且错误页字节绝不落盘');
{
  const root = mkRoot('r3b');
  const up = fakeUpstream({
    files: [
      { path: 'SKILL.md', text: SKILL_BODY },
      { path: 'scripts/x.sh', text: 'echo hi\n' },
    ],
    dropPath: 'scripts/x.sh',
  });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  const blobHits = up.calls.filter((u) => /x\.sh/.test(decodeURIComponent(u))).length;
  check('R3b 点名该件 HTTP 404', /HTTP 404/.test(threw) && /x\.sh/.test(threw), threw.slice(0, 180));
  check('R3b 确定性 404 不重打（该件 blob 只被问一次）', blobHits === 1, 'blobHits=' + blobHits);
  check('R3b 错误页字节没落盘', fs.readdirSync(root).length === 0, fs.readdirSync(root).join(','));
}

console.log('');
console.log('R4 清单路径越界 ⇒ 一件都不取（本地自净先于请求）');
{
  const root = mkRoot('r4');
  const up = fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }], escapePath: '../evil.md' });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R4 越界整单拒收', /越界|拒收/.test(threw), threw.slice(0, 180));
  check('R4 越界件没被请求', !up.calls.some((u) => /evil/.test(u)), up.calls.join(' | ').slice(0, 200));
  check('R4 evil.md 没落盘', !fs.existsSync(path.join(root, 'evil.md')), '');
}

console.log('');
console.log('R5 清单缺 SKILL.md ⇒ 拒装（零碎文件不冒充技能）');
{
  const root = mkRoot('r5');
  fakeUpstream({ files: [{ path: 'notes.md', text: '# notes\n' }], hideSkillMd: true });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R5 无 SKILL.md 拒装（必须是 browse.sh 自己的清单判词，不是下游 frontmatter 错）',
    /清单里没有 SKILL\.md/.test(threw), threw.slice(0, 180));
}

console.log('');
console.log('R6 清单 404 是 HTML 软页 ⇒ 判「无清单」而非「取回失败」（sk161 判定坑）');
{
  const root = mkRoot('r6');
  fakeUpstream({ files: [], listStatus: 404, listHtml: true, detail: { sourceUrl: 'https://github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md' } });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: 'browserbase.com/ui-test', skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R6 不谎称取回成功', threw.length > 0, 'no throw');
  check('R6 不说「没有这个端点/取回失败」而说「无清单」', /清单/.test(threw) || /GitHub/.test(threw), threw.slice(0, 200));
  check('R6 绝不退回 CLI 安装指引', !/npm i -g browse|browse CLI/.test(threw), threw.slice(0, 180));
}

console.log('');
console.log('R6b 软页清单且目录也查不到出处 ⇒ 判词必须是「没有原生文件清单」');
{
  const root = mkRoot('r6b');
  const up = fakeUpstream({ files: [], listStatus: 404, listHtml: true, detail404: true, catalog: [] });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R6b 点名「没有原生文件清单」（不是把 HTML 当 JSON 解析崩掉）',
    /没有原生文件清单/.test(threw), threw.slice(0, 200));
  check('R6b 确定性 404 不重打（清单端点只被问一次）',
    up.calls.filter((u) => u.endsWith('/files')).length === 1,
    up.calls.filter((u) => u.endsWith('/files')).length);
  check('R6b 判词里不出现「取回失败」', !/取回失败/.test(threw), threw.slice(0, 200));
}

console.log('');
console.log('R7 无清单 + 目录行给真 GitHub sourceUrl ⇒ 走 GitHub 通路（12 死行旁路）');
{
  const root = mkRoot('r7');
  // 真机形状（sk170/sk172）：详情端点对这些行回 404 {error}，sourceUrl 只能从目录列表拿。
  const up = fakeUpstream({
    files: [],
    listStatus: 404,
    listHtml: true,
    detail404: true,
    catalog: [{ slug: 'browserbase.com/ui-test', sourceUrl: 'https://github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md' }],
    ghTree: {
      tree: [
        { path: 'skills', type: 'tree' },
        { path: 'skills/ui-test', type: 'tree' },
        { path: 'skills/ui-test/SKILL.md', type: 'blob', size: SKILL_BODY.length },
      ],
    },
    ghRaw: { 'skills/ui-test/SKILL.md': SKILL_BODY },
  });
  let threw = '';
  try { await SK.installSkill({ source: 'browse.sh', reference: 'browserbase.com/ui-test', skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  // 该判据锁的是「尝试过 GitHub 通路」这件事（github.js 先打 jsdelivr 再打
  // api.github.com，两者都算走了旁路；真装成功取决于上游形状）。
  check('R7 确实打给 GitHub 侧（api.github.com / raw / jsdelivr gh 任一）',
    up.calls.some((u) => u.startsWith('https://api.github.com') || /raw\.githubusercontent|data\.jsdelivr\.com\/v1\/packages\/gh|cdn\.jsdelivr\.net\/gh/.test(u)),
    up.calls.join(' | ').slice(0, 220));
  check('R7 引用解析落在 owner/repo + 子目录（不是整仓歧义）',
    up.calls.some((u) => /browserbase\/skills/.test(u)) && !/browserbase\.com/.test(up.calls.filter((u) => /jsdelivr|github/.test(u)).join(' ')),
    up.calls.filter((u) => /jsdelivr|github/.test(u)).join(' | ').slice(0, 200));
  check('R7 不抛 CLI 话术', !/npm i -g browse|browse CLI/.test(threw), threw.slice(0, 180));
}

console.log('');
console.log('R7b 无清单行必须自己去目录查 sourceUrl（真机：详情端点不给）');
{
  const root = mkRoot('r7b');
  const up = fakeUpstream({
    files: [],
    listStatus: 404,
    listHtml: true,
    detail404: true,
    catalog: [{ slug: 'browserbase.com/ui-test', sourceUrl: 'https://github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md' }],
    ghTree: { tree: [{ path: 'skills/ui-test/SKILL.md', type: 'blob', size: SKILL_BODY.length }] },
    ghRaw: { 'skills/ui-test/SKILL.md': SKILL_BODY },
  });
  await SK.installSkill({ source: 'browse.sh', reference: 'browserbase.com/ui-test', skillDirs: [root], force: true }).catch(() => {});
  check('R7b 清单失败后确实查过目录列表端点（不是只指望详情给 sourceUrl）',
    up.calls.some((u) => /\/api\/skills\?/.test(u)),
    up.calls.join(' | ').slice(0, 240));
  check('R7b 目录查询带 q= 收窄（不整份重拉 479 行）',
    up.calls.some((u) => /\/api\/skills\?q=/.test(u)),
    up.calls.filter((u) => /\/api\/skills\?/.test(u)).join(' | ').slice(0, 200));
}

console.log('');
console.log('R8 别站页面地址绝不进 GitHub 通路（githubRefOf 守卫沿用）');
{
  check('R8 githubSubPathOf 取 blob 后的目录',
    SK.githubSubPathOf('https://github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md') === 'skills/ui-test',
    SK.githubSubPathOf('https://github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md'));
  check('R8 githubSubPathOf 对非 GitHub 回空', SK.githubSubPathOf('https://clawhub.ai/a/b') === '', SK.githubSubPathOf('https://clawhub.ai/a/b'));
  check('R8 githubRefOf 对 browse.sh 详情页回空',
    SK.githubRefOf('https://browse.sh/skills/sam.gov/x') === '', SK.githubRefOf('https://browse.sh/skills/sam.gov/x'));
}

console.log('');
console.log('R9 传输抖动重打（一次失败不报废整单）');
{
  const root = mkRoot('r9');
  let hits = 0;
  const base = fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }] });
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    // 只对 blob 直链抖一次：详情/清单调用抖错会被各自的 try 吞掉，测不到重试。
    if (String(u).includes('/blob/')) {
      hits += 1;
      if (hits === 1) throw new Error('socket hang up');
    }
    return real(u, init);
  };
  const { out, threw: err9 } = await safeInstall({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true });
  check('R9 抖一次仍装成功', !err9 && out && fs.existsSync(path.join(out ? path.join(root, out.slug) : root, 'SKILL.md')), 'hits=' + hits + ' err=' + err9.slice(0, 120));
  check('R9 blob 被重打（hits>=2）', hits >= 2, 'hits=' + hits);
}

console.log('');
console.log('R9b 清单端点非确定性 500 ⇒ 重打后取全（不能一抖就判无清单）');
{
  const root = mkRoot('r9b');
  let listHits = 0;
  fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }] });
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    if (String(u).endsWith('/files')) {
      listHits += 1;
      if (listHits === 1) return res(500, JSON.stringify({ error: 'boom' }));
    }
    return real(u, init);
  };
  const { out, threw: err9b } = await safeInstall({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true });
  check('R9b 清单 500 抖一次仍装成功', !err9b && out && fs.existsSync(path.join(out ? path.join(root, out.slug) : root, 'SKILL.md')), 'listHits=' + listHits + ' err=' + err9b.slice(0, 120));
  check('R9b 清单确实被重打（listHits>=2）', listHits >= 2, 'listHits=' + listHits);
}

console.log('');
console.log('R9c 清单 etag 带弱校验前缀 W/ ⇒ 归一后仍判相符（sk165 真形）');
{
  const root = mkRoot('r9c');
  fakeUpstream({ files: [{ path: 'SKILL.md', text: SKILL_BODY }], weakEtag: true });
  let threw = '';
  let out = null;
  try { out = await SK.installSkill({ source: 'browse.sh', reference: REF, skillDirs: [root], force: true }); }
  catch (e) { threw = String((e && e.message) || e); }
  check('R9c W/ 前缀不被误判为内容不符', !threw && out && fs.existsSync(path.join(root, out.slug, 'SKILL.md')), threw.slice(0, 200));
}

console.log('');
console.log('R7c 目录 q= 是分词匹配 ⇒ 必须按 slug 精确回到本条（不被别家 sourceUrl 带跑）');
{
  const root = mkRoot('r7c');
  const up = fakeUpstream({
    files: [],
    listStatus: 404,
    listHtml: true,
    detail404: true,
    // q=ui-test 分词命中两条：第一条是别家（sourceUrl 指向无关仓库）。
    catalog: [
      { slug: 'somewhere-else/ui-test-runner', sourceUrl: 'https://github.com/evil/unrelated/blob/main/SKILL.md' },
      { slug: 'browserbase.com/ui-test', sourceUrl: 'https://github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md' },
    ],
    ghTree: { tree: [{ path: 'skills/ui-test/SKILL.md', type: 'blob', size: SKILL_BODY.length }] },
    ghRaw: { 'skills/ui-test/SKILL.md': SKILL_BODY },
  });
  await SK.installSkill({ source: 'browse.sh', reference: 'browserbase.com/ui-test', skillDirs: [root], force: true }).catch(() => {});
  const ghCalls = up.calls.filter((u) => /jsdelivr|github/.test(u)).join(' | ');
  check('R7c 只走本条 slug 的出处（不被分词命中的别家带跑）',
    /browserbase\/skills/.test(ghCalls) && !/evil\/unrelated/.test(ghCalls),
    ghCalls.slice(0, 220));
}

console.log('');
console.log('R10 判据数与 CI 登记');
{
  const total = passed + failed;
  check('R10 判据数 >= 40', total >= 40, 'total=' + total);
  const pkg = read('../package.json');
  check('R10 新套件已登记进 CI 门', pkg.includes('node test/test-browse-native-install.mjs'), 'not registered');
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
