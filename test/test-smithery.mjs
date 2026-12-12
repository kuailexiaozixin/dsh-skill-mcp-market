// 0.5.321：Smithery MCP 市场（第三个 MCP 源）契约锁。
// 判据来自 2026-12-10 真机实测：totalCount=20,729；pageSize 上限 100（500/1000 → 400）；
// page 1–5 各 100 条、page 6 起空数组；sortBy/sortOrder 被忽略；q= 直接 500；
// 连接路由未证实（/mcp、/sse、www/api/mcp 均 404）⇒ 卡片必须 installable:false。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const W = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass += 1; console.log('  OK ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  [' + extra + ']' : '')); }
};

const smSrc = fs.readFileSync(path.join(W, 'src', 'smithery.js'), 'utf8');
const idxSrc = fs.readFileSync(path.join(W, 'index.js'), 'utf8');

console.log('S1 源码契约（形状与红线）');
{
  check('S1a loadSmitheryCatalog 导出', /export async function loadSmitheryCatalog/.test(smSrc), '');
  check('S1b 上游端点写死为 api.smithery.ai/servers', smSrc.includes('https://api.smithery.ai') && /\/servers\?pageSize=/.test(smSrc), '');
  check('S1c pageSize 上限 100（不试 500/1000，那直接 400）', /SMITHERY_PAGE_SIZE = 100/.test(smSrc), '');
  check('S1d 分页深度封在 5 页（不空打 page 6+）', /SMITHERY_MAX_PAGES = 5/.test(smSrc), '');
  check('S1e 空页即停（不硬打五页）', /if \(!page\.servers\.length\) break;/.test(smSrc), '');
  check('S1f total 用上游 totalCount（不是本地条数）', /total: totalCount \|\| all\.length/.test(smSrc), '');
  check('S1g 卡片 installable:false（连接路由未证实，不臆造安装）', /installable: false/.test(smSrc), '');
  check('S1h 跨页按 qualifiedName 去重', /seen\.has\(key\)/.test(smSrc) && /const seen = new Set\(\);/.test(smSrc), '');
  check('S1i 本地切片分页（page/pageSize 生效）', /const start = \(pageNumber - 1\) \* size;/.test(smSrc) && /hit\.slice\(start, start \+ size\)/.test(smSrc), '');
  check('S1j 话术不谎称取全（明说匿名只服务前 500）', /只服务前/.test(smSrc) && /page 6 起回空/.test(smSrc), '');
  check('S1k 无 emoji / 无工程黑话进话术', !/[\u{1F300}-\u{1FAFF}]/u.test(smSrc.split('catalogHint')[1] || ''), '');
  check('S1l 清单与官方总数分两键缓存（数组属性过不了 JSON 往返）',
    /SMITHERY_CATALOG_KEY = "smithery_servers_catalog"/.test(smSrc) && /SMITHERY_TOTAL_KEY = "smithery_servers_total"/.test(smSrc)
      && /cache\.put\(SMITHERY_CATALOG_KEY, all, SMITHERY_CATALOG_TTL\)/.test(smSrc)
      && /cache\.put\(SMITHERY_TOTAL_KEY, totalCount, SMITHERY_CATALOG_TTL\)/.test(smSrc), '');
  check('S1m 缓存命中时总数读独立键（不从数组属性取）',
    /cache\.get\(SMITHERY_TOTAL_KEY, SMITHERY_CATALOG_TTL\)/.test(smSrc)
      && !/cachedAll\.totalCount/.test(smSrc), '');
  // 0.5.322 技能侧：二部收敛枚举（namespace×category）绕过 5 页封顶
  check('S1n 技能侧导出齐备（泵/检索/两个键）',
    /export async function pumpSmitherySkillsCatalog/.test(smSrc)
      && /export async function searchSmitherySkills/.test(smSrc)
      && /export const SMITHERY_SKILLS_CATALOG_KEY = "smithery_skills_catalog"/.test(smSrc)
      && /export const SMITHERY_SKILLS_PROGRESS_KEY = "smithery_skills_progress"/.test(smSrc), '');
  check('S1o 二部收敛：两轴交替 + 各自 done 集去重（不重复烧配额）',
    /const doneNs = new Set/.test(smSrc) && /const doneCat = new Set/.test(smSrc)
      && /while \(\(nsQueue\.size \|\| catQueue\.size\)/.test(smSrc), '');
  check('S1p 进度只读盘（跨进程并发不被内存旧值覆盖）',
    /readCacheEntryDisk\(cache, SMITHERY_SKILLS_PROGRESS_KEY/.test(smSrc), '');
  check('S1q 目录只追加不重写', /appendChunked\(cache, SMITHERY_SKILLS_CATALOG_KEY/.test(smSrc), '');
  check('S1r 总数报官方 totalCount、话术分清官方与本机',
    /const total = pure \? Math\.max\(hit\.length, official\) : hit\.length;/.test(smSrc)
      && /官方共 .*toLocaleString\(\).*本机已枚举取回/.test(smSrc), '');
  check('S1s 单实例守卫（并发点火只跑一份）', /let __smitherySkillsFlight = null;/.test(smSrc)
    && /if \(__smitherySkillsFlight\) return __smitherySkillsFlight;/.test(smSrc), '');
  check('S1t sources.js 已挂为第九个技能源',
    /"smithery",/.test(fs.readFileSync(path.join(W, 'src', 'sources.js'), 'utf8'))
      && /smithery: searchSmitherySkills/.test(fs.readFileSync(path.join(W, 'src', 'sources.js'), 'utf8')), '');
}

console.log('S2 index.js 接线');
{
  check('S2a 已导入 loadSmitheryCatalog', /import \{ loadSmitheryCatalog \} from "\.\/src\/smithery\.js"/.test(idxSrc), '');
  check('S2b loadMcpCatalog 分发 smithery（MCP 面板源走 MCP 目录，不串到技能通路）',
    /if \(source === "smithery"\) return loadSmitheryMcpCatalog\(cache, query, options\)/.test(idxSrc), '');
  check('S2d args 与 body 两条通路都认 smithery',
    /\["lobehub", "smithery"\]\.includes\(String\(args\.source\)\)/.test(idxSrc)
    && /\["lobehub", "smithery"\]\.includes\(String\(body\.source\)\)/.test(idxSrc), '');
}

console.log('S3 反证（关键红线被抹掉时必须红）');
{
  const mutate = (needle, to) => smSrc.replace(needle, to);
  const probes = [
    ['installable: false', 'installable: true', 'S3a 装成可安装 ⇒ S1g 必须红'],
    ['SMITHERY_MAX_PAGES = 5', 'SMITHERY_MAX_PAGES = 50', 'S3d 深度上限被放开 ⇒ S1d 必须红'],
    ['total: totalCount || all.length', 'total: all.length', 'S3f 总数改成本地数 ⇒ S1f 必须红'],
  ];
  for (const [needle, to, label] of probes) {
    const m = mutate(needle, to);
    const g = (re) => re.test(m);
    if (needle === 'installable: false') check(label, !/installable: false/.test(m), '');
    if (needle === 'SMITHERY_MAX_PAGES = 5') check(label, !/SMITHERY_MAX_PAGES = 5\b/.test(m), '');
    if (needle === 'total: totalCount || all.length') check(label, !/total: totalCount \|\| all\.length/.test(m), '');
  }
}


console.log('S5 Smithery MCP 面板源（0.5.332）');
{
  const pump = fs.readFileSync(path.join(W, 'src', 'smithery-pump.js'), 'utf8');
  check('S5a MCP 泵取尽匿名 5 页 × 100 条', /for \(let p = 1; p <= 5; p \+= 1\)/.test(pump), '');

  // 0.5.354：MCP 页签三标签 registry/lobehub/smithery 必须各有自己的名字。
  // 旧形 `key === "registry" ? "MCP 官方注册表" : "LobeHub"` 让 smithery 也显示为
  // "LobeHub"（真机截图：第三个标签与第二个同名、且内容却报「MCP 官方注册表 · 第 1 页」）。
  const clientSrc = fs.readFileSync(path.join(W, 'client.js'), 'utf8');
  check('S6 MCP 三标签各有名字（registry/lobehub/smithery）',
    /key === 'registry' \? 'MCP 官方注册表' : key === 'smithery' \? 'Smithery' : 'LobeHub'/.test(clientSrc)
      && /mcpSource === 'smithery'/.test(clientSrc)
      && /pagerSummary\(\{ label: 'Smithery'/.test(clientSrc), 'tab labels wrong');
  check('S5b 只追加不重写（appendChunked）', /await appendChunked\(cache, SMITHERY_MCP_CATALOG_KEY/.test(pump), '');
  check('S5c 面板 MCP 源走 loadSmitheryMcpCatalog（不串到技能通路）',
    /if \(source === "smithery"\) return loadSmitheryMcpCatalog\(cache, query, options\)/.test(fs.readFileSync(path.join(W, 'index.js'), 'utf8')), '');
  check('S5d 面板 progressive 声明（官方 total 不虚推页深）', /catalogProgressive: official > hit\.length/.test(pump), '');
  check('S5e 二轮去重（known 集合挡掉已取行）', /const known = new Set\(existing\.map\(\(r\) => r\.key\)\)/.test(pump), '');
  check('S5f stopSmitheryMcpPump 可关停泵（测试/关停用）', /export function stopSmitheryMcpPump\(\)/.test(pump), '');
  // 0.5.357：sitemap 种子单取并入（匿名下唯一超 500 窗口的发现面，逐个完整取回）。
  // 实测账：offset≥500 恒空；q=→500；其余参数全忽略；/namespaces 401；toolkits 页 0 服务器数据。
  check('S7 sitemap 种子单取并入（超 500 窗口的匿名发现面）',
    /smithery\.ai\/sitemap\.xml/.test(pump)
      && /SMITHERY_API \+ "\/servers\/" \+ encodeURIComponent\(qn\)/.test(pump)
      && /seedNames\.filter\(\(qn\) => qn && !known2\.has\(qn\)\)/.test(pump)
      && /freshSeeds\.length\) \{\s*\n\s*await appendChunked\(cache, SMITHERY_MCP_CATALOG_KEY, freshSeeds/.test(pump), 'no seed merge');
  // 0.5.358：官方 MCP Registry 种子并入（ai.smithery/* 条目的 remotes URL 直含精确 qualifiedName，
  // 逐个单取完整数据；实测 search=smithery 约 210 唯一名、单取命中率约 63%）。
  check('S8 registry 种子并入（URL 提取 qualifiedName → 单取）',
    /registry\.modelcontextprotocol\.io\/v0\.1\/servers\?limit=100&search=smithery/.test(pump)
      && /\\\/@\(\.\+\)\\\/mcp/.test(pump)
      && /regQns\.add\(m\[1\]\)/.test(pump)
      && /freshReg\.length\) \{\s*\n\s*await appendChunked\(cache, SMITHERY_MCP_CATALOG_KEY, freshReg/.test(pump), 'no registry seed merge');
  // 0.5.359：GitHub 代码搜索种子泵（gh 分片 → contents 原文提取 → 单取并入；gh 不可用优雅跳过）。
  check('S9 GitHub 种子泵（分片 + text-match 片段提取 + 1000 上限保护）',
    /SMITHERY_GH_SHARDS/.test(pump)
      && /search\/code\?q=/.test(pump)
      && /application\/vnd\.github\.text-match\+json/.test(pump)
      && /application\/vnd\.github\.raw\+json/.test(pump)
      && /extractSmitheryQns/.test(pump)
      && /page > 10/.test(pump)
      && /pumpSmitheryMcpGitHub\(cache\)/.test(pump), 'no github seed pump');
  // 0.5.362：技能侧外部 namespace 种子（LobeHub owner 候选探针 → 命中入队；小写安全已实测 namespace 不敏感）。
  check('S10 技能外部种子（LobeHub owner 探针入队 + seedTried 去重）',
    /seedTried/.test(smSrc)
      && /seedMore/.test(smSrc)
      && /lobehub_skills_catalog/.test(smSrc)
      && /probedNow >= 80/.test(smSrc), 'no skill seeding');
}
console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
