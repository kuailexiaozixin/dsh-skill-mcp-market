#!/usr/bin/env node
// test-skillsmp-html-browse.mjs — 0.5.288：skillsmp 浏览走网页服务端分页
//
// 缺陷（用户截图 + 真机实测 2026-12-08）：skillsmp 匿名浏览整源失效
//（「skillsmp 对匿名浏览已关闭」），用户点分类/默认浏览看不到任何条目。
// 真通路不在 /api/*：技能市场网页自身用服务端分页 /zh/skills/page/<n>
//（每页 100 条，JSON-LD ItemList，numberOfItems=8377，第 85 页起 404），
// 分类页 /zh/categories/<slug>（精选集）。
//
// 判据：
//   H1 parseSkillsMpLdJson 从真实形状的 ld+json 里取出 total 与条目（name/url）
//   H2 无 ItemList 时返回 null（不编数据）
//   H3 skillsMpCardFromLd 从 creator URL 拆出 owner/repo，upstreamUrl=owner/repo
//   H4 卡片带 name（安装按 name 的 basename 找目录）且 homepage=creator URL
//   H5 searchSkillsMp 在无关键词时先试 HTML 通路（源码形状锁：分发在 v1 之后、
//      游标链之前，且仅当无显式 sort——排序已有 dropdown，不在此悄悄换序）
//   H6 分页映射：插件页大小切片逻辑存在（SKILLSMP_HTML_PAGE_SIZE=100，上游页为单位）
//   H7 套件已登记进 CI 门
import fs from 'node:fs';
import path from 'node:path';

const W = path.resolve(import.meta.dirname, '..');
const es = fs.readFileSync(path.join(W, 'src', 'extra-sources.js'), 'utf8');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 200) + ']' : '')); }
};

// 提取纯函数并求值（与 test-unjudged-exports 的 sliceFn 同法）
function sliceFn(src, name) {
  const sig = 'function ' + name + '(';
  const start = src.indexOf(sig);
  if (start < 0) return '';
  let paren = 1;
  let i = start + sig.length;
  for (; i < src.length; i++) {
    if (src[i] === '(') paren++;
    else if (src[i] === ')') { paren--; if (paren === 0) break; }
  }
  if (i >= src.length) return '';
  const open = src.indexOf('{', i + 1);
  if (open < 0) return '';
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(start, j + 1); }
  }
  return '';
}

console.log('');
console.log('H1/H2 parseSkillsMpLdJson（真跑提取出的函数体，夹具取自真页形状）');
{
  const body = sliceFn(es, 'parseSkillsMpLdJson');
  check('H0 函数体可提取', !!body, 'sliceFn 失败');
  const parseSkillsMpLdJson = new Function(body + '\nreturn parseSkillsMpLdJson;')();
  const FIXTURE = '<html><head><title>Agent Skills 索引 - 第 2 页</title>'
    + '<script type="application/ld+json">{"@context":"https://schema.org","@type":"CollectionPage",'
    + '"name":"Agent Skills 索引 - 第 2 页","mainEntity":{"@type":"ItemList","numberOfItems":8377,'
    + '"itemListElement":[{"@type":"ListItem","position":101,"name":"nature-reviewer",'
    + '"url":"https://skillsmp.com/creators/yuan1z0825/nature-skills/skills-nature-reviewer"},'
    + '{"@type":"ListItem","position":102,"name":"api-design",'
    + '"url":"https://skillsmp.com/creators/affaan-m/ecc/agents-skills-api-design"}]}}</script>'
    + '</head><body></body></html>';
  const r = parseSkillsMpLdJson(FIXTURE);
  check('H1 total=8377', r && r.total === 8377, JSON.stringify(r && r.total));
  check('H1 items=2 且首条 name/url 正确',
    r && r.items.length === 2 && r.items[0].name === 'nature-reviewer' && r.items[0].url.endsWith('/skills-nature-reviewer'),
    JSON.stringify(r && r.items && r.items[0]));
  check('H2 无 ItemList 时返回 null（不编数据）',
    parseSkillsMpLdJson('<html><body>nothing</body></html>') === null, 'should be null');
}

console.log('');
console.log('H3/H4 skillsMpCardFromLd 从 creator URL 拆身份');
{
  const body = sliceFn(es, 'skillsMpCardFromLd');
  check('H0b 函数体可提取', !!body, 'sliceFn 失败');
  const skillsMpCardFromLd = new Function(body + '\nreturn skillsMpCardFromLd;')();
  const card = skillsMpCardFromLd({ name: 'api-design', url: 'https://skillsmp.com/creators/affaan-m/ecc/agents-skills-api-design' }, '');
  check('H3 owner=affaan-m', card.owner === 'affaan-m', JSON.stringify(card.owner));
  check('H3 upstreamUrl=affaan-m/ecc', card.upstreamUrl === 'affaan-m/ecc', JSON.stringify(card.upstreamUrl));
  check('H3 installable=true（有 repo）', card.installable === true, String(card.installable));
  check('H4 name 保留 api-design（安装按 name 找目录）', card.name === 'api-design', JSON.stringify(card.name));
  check('H4 homepage=creator URL', card.homepage.endsWith('/agents-skills-api-design'), JSON.stringify(card.homepage));
  check('H4 skillDir 留空（交解析器按名匹配，不猜路径）', card.skillDir === '', JSON.stringify(card.skillDir));
}

console.log('');
console.log('H5/H6 分发与分页常量形状锁');
{
  const htmlCall = es.indexOf('searchSkillsMpHtmlBrowse({ page: p, pageSize: size');
  const extendCall = es.indexOf('noteSkillsMpDemand(facet, q)');
  const extendGuard = es.indexOf('} catch (extendErr) {', extendCall);
  const blockedBranch = es.indexOf('if (cat.blocked) {');
  check('H5 救援在 extend 调用点的 catch（冷缓存时 extend 直接抛，救援必须在调用处接）',
    extendCall > 0 && htmlCall > extendGuard,
    'extend=' + extendCall + ' guard=' + extendGuard + ' html=' + htmlCall);
  check('H5 blocked 分支内也救援（本地无行时），两处兜底齐备', /bItems\.length === 0 && !sort/.test(es), 'no branch rescue');
  check('H5 仅当无显式排序才走 HTML（不悄悄换序）', /if \(sort\) return null/.test(es), 'no sort guard');
  check('H6 上游页大小常量存在（SKILLSMP_HTML_PAGE_SIZE=100）',
    /SKILLSMP_HTML_PAGE_SIZE = 100/.test(es), 'missing constant');
  check('H6 越界页回干净空页（不穿透旧通路抛错）',
    /if \(chunks\.length === 0 && start > 0\)/.test(es), 'no beyond-end guard');
}

console.log('');
console.log('H9 parseSkillsMpDomEnrichment（DOM 卡片简介/星数对齐）');
{
  const body = sliceFn(es, 'parseSkillsMpDomEnrichment');
  check('H9 函数体可提取', !!body, 'sliceFn 失败');
  const parseDom = new Function('decodeHtmlEntities', body + '\nreturn parseSkillsMpDomEnrichment;')(
    new Function(sliceFn(es, 'decodeHtmlEntities') + '\nreturn decodeHtmlEntities;')(),
  );
  const DOM_FIXTURE = '<a href="/creators/obra/superpowers/skills-writing-plans">'
    + '<span class="block truncate">writing-plans</span>'
    + '<span class="mt-1 line-clamp-2 block"><span dir="auto">Use when you have a spec &amp; requirements</span></span></a>'
    + '<div>仓库: obra/superpowers GitHub Stars : 332,581 更新: 2026年9月25日</div>'
    + '<a href="/creators/mattpocock/skills/skills-handoff">'
    + '<span class="block truncate">handoff</span>'
    + '<span class="line-clamp-2"><span dir="auto">Compact the conversation</span></span></a>'
    + '<div>GitHub Stars : 12,345</div>';
  const m = parseDom(DOM_FIXTURE);
  const e1 = m.get('creators/obra/superpowers/skills-writing-plans');
  check('H9 简介提取且实体解码（&amp; → &）',
    e1 && e1.description === 'Use when you have a spec & requirements', JSON.stringify(e1));
  check('H9 星数提取（332,581 → 332581）', e1 && e1.stars === 332581, JSON.stringify(e1 && e1.stars));
  const e2 = m.get('creators/mattpocock/skills/skills-handoff');
  check('H9 第二卡亦提取（分段不串扰）',
    e2 && e2.description === 'Compact the conversation' && e2.stars === 12345, JSON.stringify(e2));
}

console.log('');
console.log('H10 前缀枚举泵（0.5.302：对官网 456 万的正面攻坚）');
{
  check('H10a pumpSkillsMpPrefixes 导出', /export async function pumpSkillsMpPrefixes/.test(es), 'missing');
  check('H10a2 前缀泵轮转 + 跑完自动升 3 字母（0.5.304/0.5.315；0.5.339 起直写 3 字母末尾）',
    /startSkillsMpPrefixPump/.test(es) && /next: 17576, len: 3/.test(es), 'no rotation/advance');
  check('H10a3 前缀泵可停手（stopSkillsMpPrefixPump，测试/关停可用）', /export function stopSkillsMpPrefixPump/.test(es), 'no stop');
  // 0.5.338：payload 存在不等于成功。上游 HTTP 429 回 {"success":false,"error":...}，
  // 解析出来仍是 truthy ⇒ 旧判据把限流当成成功、进度照常前进（真机 delta=2 / 0 行）。
  // 锁住：判据必须看 success !== false 且 data.skills 是数组。
  check('H10a6 取数成功判据收紧（success!==false 且 data.skills 为数组）',
    /const usable = payload && payload\.success !== false && payload\.data && Array\.isArray\(payload\.data\.skills\);/.test(es)
      && /const rows = payload && payload\.success !== false && payload\.data && Array\.isArray\(payload\.data\.skills\)\s*\? payload\.data\.skills : \[\]/.test(es), 'loose payload criterion');
  check('H10a7 退避重查后的判据同样收紧（不留第二处宽松口子）',
    /if \(payload && payload\.success !== false && payload\.data && Array\.isArray\(payload\.data\.skills\)\) ok = true;/.test(es), 'retry site loose');

  // 0.5.320 回归锁：0.5.317 把进度读取改成 readCacheEntryDisk，但导入行含 appendChunked
  // 导致替换没命中 ⇒ 两个前缀泵一调就 ReferenceError、多轮 +0 的真因。导入必须在场。
  check('H10a4 readCacheEntryDisk 已导入（缺导入=泵一调即抛）',
    /import \{[^}]*readCacheEntryDisk[^}]*\} from "\.\/sources\.js"/.test(es), 'not imported');
  const lhSrc = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('H10a5 lobehub-market 同样导入了 readCacheEntryDisk',
    /import \{[^}]*readCacheEntryDisk[^}]*\} from "\.\/sources\.js"/.test(lhSrc), 'not imported');
  check('H10b 断点续跑（进度键落盘）', /skillsmp_prefix_progress/.test(es), 'no progress key');
  check('H10c 每查询上限 1,000 / limit 50 的实测口径写进代码', /maxPages = 20/.test(es), 'missing cap');
  check('H10d 挂懒启动（预热不跑，测试进程可退出）',
    /__ensureSkillsMpSeedLazy[\s\S]{0,600}?pumpSkillsMpPrefixes\(cache\)/.test(es), 'not wired');
  check('H10e sitemap 追加层（popular + discovered）', /skills-popular\.xml/.test(es) && /skills-discovered\.xml/.test(es), 'no sitemap layer');
}
console.log('');
console.log('H11 纯浏览读本地目录（0.5.303：总数反映真实取回量，随前缀泵增长）');
{
  check('H11a 纯浏览目录分支存在（rows.length > 100 才接管）', /rows\.length > 100/.test(es), 'no browse catalog branch');
  check('H11b 目录行数即 total（随泵增长，不再是上游 8,377 口径）', /total: rows\.length/.test(es), 'total not from catalog');
  check('H11c 排序/查询/分类不走纯浏览分支（排序语义不篡改）', /!sort && cache\) \{\s*\n\s*const rows = await skillsMpCatalogRows/.test(es), 'guard missing');
}
console.log('');
const pkg = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8'));
check('H7 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-skillsmp-html-browse.mjs'), 'not registered');
check('H8 判据数 >= 12', passed + failed + 1 >= 12, 'p=' + passed + ' f=' + failed);
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
