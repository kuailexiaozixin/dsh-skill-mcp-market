#!/usr/bin/env node
// test-skillhub-install-ref.mjs — SkillHub 的安装身份与回退守卫（TDD，零真实网络）。
//
// 缺陷（用户实测 m54326 + 截图 m54324，探针 sk139/parseRepoRef 直调坐实）：
//   点 skillhub「self-improving agent」的「安装」报
//     安装失败：cannot resolve a branch for https:/clawhub.ai
//   链路逐字：src/sources.js installRefOf 的 skillhub 支首选 item.upstreamUrl，
//   而上游该字段是**另一个站的页面**（实测 api.skillhub.cn 行
//   {@clawhub_ivangdavila/self-improving, upstream_url:"https://clawhub.ai/ivangdavila/self-improving"}），
//   于是 client.js 把这条 clawhub 页面地址当 reference 传给 skills.install；
//   src/skills.js 的 skillhub 分支先拿它当 skill-id 喂 CLI（CLI 要的是
//   canonicalName，这一步本就错），CLI 失败后再 `if (upstream) installSkill({source:"github",
//   reference: upstream})` ⇒ src/github.js parseRepoRef 只剥 github 域，把
//   "https://clawhub.ai/…" 切成 repo="https:/clawhub.ai" ⇒ cannot resolve a branch。
//   两处错：①身份取错字段（该用 canonicalName）；②回退不设形状守卫（别站页面
//   绝不能进 GitHub 通路）。判据分两层：行为层锁 installRefOf 与纯函数形状守卫，
//   静态层锁 skills.js 的 GitHub 回退必须过那道守卫。
import * as SRC from '../src/sources.js';
import * as SK from '../src/skills.js';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 200) + ']' : '')); }
};

const skillsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'skills.js'), 'utf8');

// 真实上游行（字段名与 api.skillhub.cn 实测一致）
const CLAWHUB_BACKED = {
  id: 'skillhub:@clawhub_ivangdavila/self-improving',
  source: 'skillhub',
  slug: 'self-improving',
  name: 'self-improving agent',
  namespace: '@clawhub_ivangdavila/self-improving',
  reference: '@clawhub_ivangdavila/self-improving',
  upstreamUrl: 'https://clawhub.ai/ivangdavila/self-improving',
  homepage: 'https://api.skillhub.cn/clawhub_ivangdavila/self-improving',
};
const NO_UPSTREAM = {
  id: 'skillhub:@user_814dbe54/douyin-shujuleida',
  source: 'skillhub',
  slug: 'douyin-shujuleida',
  namespace: '@user_814dbe54/douyin-shujuleida',
  reference: '@user_814dbe54/douyin-shujuleida',
  upstreamUrl: '',
  homepage: 'https://api.skillhub.cn/user_814dbe54/douyin-shujuleida',
};
const GITHUB_BACKED = {
  id: 'skillhub:ns/pdf-tools',
  source: 'skillhub',
  slug: 'pdf-tools',
  namespace: 'ns/pdf-tools',
  reference: 'ns/pdf-tools',
  upstreamUrl: 'https://github.com/ns/pdf-tools',
};

console.log('');
console.log('Test 1: skillhub 的安装身份必须是 canonicalName（CLI 吃的那个），不是别站页面');
{
  const refOf = SRC.installRefOf;
  check('installRefOf 已导出', typeof refOf === 'function');
  const a = refOf(CLAWHUB_BACKED);
  check('upstreamUrl 是 clawhub 页面时不得当安装身份',
    a !== 'https://clawhub.ai/ivangdavila/self-improving', a);
  check('取 canonicalName（CLI 可用形）',
    a === '@clawhub_ivangdavila/self-improving', a);
  const b = refOf(NO_UPSTREAM);
  check('无 upstreamUrl 的行同样取 canonicalName', b === '@user_814dbe54/douyin-shujuleida', b);
  // GitHub 形 upstream 是**可用**信息，但不能顶掉 CLI 身份（那是回退用的，见 Test 2）
  const c = refOf(GITHUB_BACKED);
  check('GitHub 形 upstream 也不顶掉 canonicalName', c === 'ns/pdf-tools', c);
}

console.log('');
console.log('Test 2: 必须有 GitHub 形状守卫，别站页面绝不进 GitHub 通路');
{
  const guard = SK.githubRefOf;
  check('src/skills.js 导出 githubRefOf', typeof guard === 'function',
    'githubRefOf=' + String(guard));
  if (typeof guard === 'function') {
    check('clawhub 页面地址 ⇒ 空（不许拿去解析）', guard('https://clawhub.ai/ivangdavila/self-improving') === '',
      JSON.stringify(guard('https://clawhub.ai/ivangdavila/self-improving')));
    check('modelscope 页面地址 ⇒ 空', guard('https://modelscope.cn/skills/a/b') === '',
      JSON.stringify(guard('https://modelscope.cn/skills/a/b')));
    check('裸 owner/repo ⇒ 保留', guard('ns/pdf-tools') === 'ns/pdf-tools', guard('ns/pdf-tools'));
    check('owner/repo@branch ⇒ 剥掉 @branch', guard('morluto/rea@main') === 'morluto/rea',
      guard('morluto/rea@main'));
    check('github.com 完整地址 ⇒ 归一成 owner/repo',
      guard('https://github.com/ns/pdf-tools') === 'ns/pdf-tools', guard('https://github.com/ns/pdf-tools'));
    check('单段（无 owner）⇒ 空', guard('onlyone') === '', JSON.stringify(guard('onlyone')));
    check('空/非串 ⇒ 空', guard('') === '' && guard(null) === '' && guard(undefined) === '', '');
  }
}

console.log('');
console.log('Test 3: skillhub 分支静态锁 —— 回退必须过守卫，且失败要如实报 CLI 错');
{
  const at = skillsSrc.indexOf('if (source === "skillhub") {');
  check('找到 skillhub 分支', at >= 0);
  const seg = skillsSrc.slice(at, at + 2400);
  check('GitHub 回退过形状守卫（CLI 失败支逐字）',
    seg.includes('const ghRef = githubRefOf(upstreamUrl);'), seg.slice(0, 260));
  check('两条回退路都过守卫（不许有一侧裸传）',
    (seg.match(/const ghRef = githubRefOf\(/g) || []).length >= 2,
    (seg.match(/const ghRef = githubRefOf\(/g) || []).length);
  check('GitHub 回退仅在守卫给值时发生', /const ghRef = githubRefOf\([^)]*\);\s*\r?\n\s*if \(ghRef\)/.test(seg), '');
  check('别站页面不得裸进 GitHub 通路', !/const upstream = String\(reference \|\| ""\);\s*\r?\n\s*if \(upstream\) \{\s*\r?\n\s*return installSkill\(\{\s*\r?\n?\s*source: "github"/.test(seg), '');
  // 0.5.218：通路换成原生文件端点，失败时抛的必须是「原生取回的错」而非空转——
  // 名字从 cliError 改成 nativeError，锁的是同一个语义（不许吞错）。
  check('取回失败且无可回退形时抛出的是原生错（不是空转）',
    /nativeError/.test(seg) && /(throw|return).{0,200}nativeError/.test(seg), seg.slice(0, 300));
  check('安装通路不再引用必败的 skillhub CLI',
    !/installViaSkillHubCli/.test(seg), (seg.match(/installViaSkillHubCli/g) || []).length);
  check('守卫在文件里被真实引用（不是只导出）',
    /githubRefOf/.test(skillsSrc) && (skillsSrc.match(/githubRefOf/g) || []).length >= 2,
    (skillsSrc.match(/githubRefOf/g) || []).length);
}

console.log('');
console.log('Test 4: 其余源的 installRefOf 口径不许被改坏（回归哨）');
{
  const refOf = SRC.installRefOf;
  check('clawhub 仍取 owner/slug 形',
    refOf({ source: 'clawhub', installRef: 'owner/skill-a', upstreamUrl: 'https://clawhub.ai/owner/skill-a' }) === 'owner/skill-a',
    refOf({ source: 'clawhub', installRef: 'owner/skill-a', upstreamUrl: 'https://clawhub.ai/owner/skill-a' }));
  check('modelscope 仍取 ident',
    refOf({ source: 'modelscope', modelScopeIdent: 'owner/name', id: 'modelscope:owner/name' }) === 'owner/name',
    refOf({ source: 'modelscope', modelScopeIdent: 'owner/name', id: 'modelscope:owner/name' }));
  check('skills.sh 仍走 homepage/owner',
    refOf({ source: 'skills.sh', homepage: 'owner/repo', slug: 'x' }) === 'owner/repo',
    refOf({ source: 'skills.sh', homepage: 'owner/repo', slug: 'x' }));
  check('github 系仍取 upstreamUrl',
    refOf({ source: 'github', upstreamUrl: 'o/r' }) === 'o/r', refOf({ source: 'github', upstreamUrl: 'o/r' }));
  check('空对象安全', refOf(null) === '' && refOf({}) === '', '');
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
