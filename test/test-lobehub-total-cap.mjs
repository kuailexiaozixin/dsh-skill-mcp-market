#!/usr/bin/env node
// test-lobehub-total-cap.mjs — 0.5.282：LobeHub totalCount=500 是上游钳位，不得当精确规模
//
// 缺陷（真机 2026-12-08，market.lobehub.com）：
//   mcp_market_search({query:"test"}) 回 total:500 / totalPages:100，
//   mcp_market_search({query:"playwright"}) 回逐字相同的 500/100；
//   --q zzzznonexistent 回 totalCount 0；分类浏览 facet 回真实规模 3074。
// 两个互不相干的查询词回同一个 500 ⇒ 500 是「这次搜索最多翻到 500 条」的钳位，
// 不是命中总数。报成 total 等于告诉用户/agent「正好 500 个命中」。
//
// 判据：
//   C1 searchLobeHubMarket 命中钳位值 500 时 total/totalPages 退回 undefined（不谎报精确规模）
//   C2 同一调用给出 totalCapped=true（钳位是事实，不是上游出错）
//   C3 钳位下 hasMore 仍按页满判定（page 1 取满 size → true，不卡死在「没有更多」）
//   C4 非钳位值（分类/多词搜索回真实规模 3074）照常透传 total/totalPages
//   C5 无 --q 的浏览态 total 照常透传（138114 是真实目录规模）
//   C6 totalCount=0 时照旧 undefined（0 不是规模证据，与旧契约一致）
//   C7 src/lobehub-market.js 源码形状锁：有 UPSTREAM_TOTAL_CAP=500 与 cappedByUpstream 判定
//   C8 src/extra-sources.js 源码形状锁：同样的钳位判定存在于 searchLobeHubSkills
//   C13 0.5.340 上游限流信封（success:false）抛错，不当成 items=[] 假完成（同型 skillsmp 0.5.338）
//   C11 新套件已登记进 CI 门
//   C12 判据数 >= 14
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { searchLobeHubMarket } from '../src/lobehub-market.js';

const W = path.resolve(import.meta.dirname, '..');
let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 200) + ']' : '')); }
};

const mkRows = (n) => Array.from({ length: n }, (_, i) => ({ identifier: 's-' + i, name: 'skill-' + i, description: 'd' + i }));
const capped = (n) => async () => JSON.stringify({ items: mkRows(n), totalCount: 500, totalPages: 100, currentPage: 1, pageSize: 5 });


  // 0.5.335：取数失败不得说成完成。
console.log('');
console.log('C1/C2 命中钳位值 500 → 退回未知 + 明确标记钳位');
{
  const r = await searchLobeHubMarket({ query: 'test', pageSize: 5, page: 1, run: capped(5) });
  check('C1 total 是 undefined（不谎报精确规模 500）', r.total === undefined, 'total=' + r.total);
  check('C1 totalPages 是 undefined', r.totalPages === undefined, 'totalPages=' + r.totalPages);
  check('C2 totalCapped=true（钳位是事实，不是上游出错）', r.totalCapped === true, JSON.stringify(r.totalCapped));
  check('C3 hasMore 仍按页满判定（本页取满 size → true）', r.hasMore === true, String(r.hasMore));
}

console.log('');
console.log('C4 非钳位值（真实规模）照常透传，不得一并退回未知');
{
  const r = await searchLobeHubMarket({
    query: 'pdf', pageSize: 24, page: 1,
    run: async () => JSON.stringify({ items: mkRows(24), totalCount: 3074, totalPages: 615, currentPage: 1, pageSize: 24 }),
  });
  check('C4 total=3074 照常透传（真实规模不是钳位）', r.total === 3074, 'total=' + r.total);
  check('C4 totalPages=615 照常透传', r.totalPages === 615, 'totalPages=' + r.totalPages);
  check('C4 totalCapped 不出现（没有钳位就不许标记）', r.totalCapped === undefined, JSON.stringify(r.totalCapped));
}

console.log('');
console.log('C5 无 --q 浏览态 total 照常透传（真实目录规模）');
{
  const r = await searchLobeHubMarket({
    pageSize: 2, page: 1,
    run: async () => JSON.stringify({ items: mkRows(2), totalCount: 138114, totalPages: 69057, currentPage: 1, pageSize: 2 }),
  });
  check('C5 total=138114 照常透传', r.total === 138114, 'total=' + r.total);
  // 0.5.294：浏览改大页取数切片（MCP 上限页大小 40，5 页 = 200 条窗口）。
  // totalPages 按可达窗口折算（200/size），不再是旧的「钳到 5 页」——那是按面板页大小取数时的口径。
  check('C5 totalPages 按 200 条窗口折算（size 2 → 100 页）', r.totalPages === 100, 'totalPages=' + r.totalPages);
  check('C5 hasMore 在第 1 页仍为真（边界在前面，不是现在）', r.hasMore === true, String(r.hasMore));
  // 窗口内页：取满且未到窗口末仍有下一页（stub 回 40 行的上游整页，切片 [16:40] 满 24）
  const r5 = await searchLobeHubMarket({
    pageSize: 24, page: 5,
    run: async () => JSON.stringify({ items: mkRows(40), totalCount: 138446, totalPages: 5769, currentPage: 5, pageSize: 40 }),
  });
  check('C5b 第 5 页（窗口内）hasMore=true', r5.hasMore === true, String(r5.hasMore));
  check('C5b totalPages 按窗口折算（ceil(200/24)=9）', r5.totalPages === 9, 'totalPages=' + r5.totalPages);
  // 0.5.288：浏览到底时给用户出路指引（换排序/关键词搜索取其他窗口），别让用户
  // 以为目录到此为止；搜索路径不给（无截断）。
  check('C5d 浏览态带指引 hint（切换排序或关键词搜索）',
    typeof r.hint === 'string' && /切换排序/.test(r.hint) && /关键词/.test(r.hint),
    String(r.hint).slice(0, 80));
  const rSearch = await searchLobeHubMarket({
    query: 'pdf', pageSize: 5, page: 1,
    run: async () => JSON.stringify({ items: mkRows(5), totalCount: 500, totalPages: 100, currentPage: 1, pageSize: 5 }),
  });
  check('C5d 搜索态不带浏览指引 hint', rSearch.hint === undefined, String(rSearch.hint));
  // 既有分类的真实规模仍透传（小分类 totalPages<5 不受钳位影响）
  const rSmall = await searchLobeHubMarket({
    pageSize: 24, page: 1,
    run: async () => JSON.stringify({ items: mkRows(24), totalCount: 50, totalPages: 3, currentPage: 1, pageSize: 24 }),
  });
  check('C5c 小目录 totalPages=3 原样（钳位只压上限，不动真实小值）', rSmall.totalPages === 3, 'totalPages=' + rSmall.totalPages);
}

console.log('');
console.log('C6 totalCount=0 照旧 undefined（0 不是规模证据）');
{
  const r = await searchLobeHubMarket({
    query: 'zzzznonexistent', pageSize: 5, page: 1,
    run: async () => JSON.stringify({ items: [], totalCount: 0, totalPages: 0 }),
  });
  check('C6 total/totalPages 都是 undefined', r.total === undefined && r.totalPages === undefined,
    'total=' + r.total + ' totalPages=' + r.totalPages);
}

console.log('');
console.log('C7/C8 源码形状锁（跨平台照跑）');
{
  const lm = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('C7 lobehub-market.js 有 UPSTREAM_TOTAL_CAP=500', /UPSTREAM_TOTAL_CAP\s*=\s*500/.test(lm));
  check('C7 lobehub-market.js 有 cappedByUpstream 判定', /cappedByUpstream/.test(lm));
  const es = fs.readFileSync(path.join(W, 'src', 'extra-sources.js'), 'utf8');
  const mcpSrc = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('C8 extra-sources.js 有 UPSTREAM_TOTAL_CAP=500', /UPSTREAM_TOTAL_CAP\s*=\s*500/.test(es));
  check('C8 extra-sources.js 有 cappedByUpstream 判定', /cappedByUpstream/.test(es));
}

console.log('');
console.log('C9/C10/C11 totalCapped 必须经过全部三跳才到出货面');
// 这条链一共三跳，漏任何一跳都是死字段：
//   ① 源函数 searchLobeHubMarket 设 totalCapped: true
//   ② loadLobeHubCatalog（index.js）装配 catalog 时白名单转发
//   ③ 工具面 / RPC 面最终出货
// 0.5.282 只做了①；0.5.284 只补了③；live 复跑才发现②仍在吞字段（本批 0.5.285 补）。
{
  const IX = fs.readFileSync(path.join(W, 'index.js'), 'utf8');
  const lmSrc = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  const esSrc = fs.readFileSync(path.join(W, 'src', 'extra-sources.js'), 'utf8');
  // ① 源侧
  check('C9a 源函数 lobehub-market.js 设 totalCapped: true', lmSrc.includes('totalCapped: true'), '源函数未设');
  check('C9b 源函数 extra-sources.js 设 totalCapped: true', esSrc.includes('totalCapped: true'), '源函数未设');
  // ② 中间装配层（0.5.285 新锁）
  check('C10a loadLobeHubCatalog 转发 result.totalCapped',
    (IX.match(/totalCapped: result\.totalCapped/g) || []).length === 2,
    (IX.match(/totalCapped: result\.totalCapped/g) || []).length + ' 处');
  // ③ 出货面
  check('C10b 工具面 + RPC 面转发 catalog.totalCapped',
    (IX.match(/totalCapped: catalog\.totalCapped \|\| undefined/g) || []).length === 2,
    (IX.match(/totalCapped: catalog\.totalCapped \|\| undefined/g) || []).length + ' 处');
  // 反向锁：出货面不得出现 totalCapped 的其它写法（防止写成 totalCapped: catalog.total）
  check('C11 出货面无其它 totalCapped 口径',
    (IX.match(/totalCapped:[^\n]*/g) || []).every((l) => /totalCapped: catalog\.totalCapped \|\| undefined/.test(l) || /totalCapped: result\.totalCapped/.test(l)),
    (IX.match(/totalCapped:[^\n]*/g) || []).join(' | '));
}

console.log('');
const pkg = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8'));
// 0.5.291：技能浏览改大页（100）取数 + 本地切片，可达窗口 5×100=500 条（原 5×24=120）。
{
  const es = fs.readFileSync(path.join(W, 'src', 'extra-sources.js'), 'utf8');
  const mcpSrc = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('D1 浏览大页常量存在（FETCH_SIZE=100 / MAX_PAGES=5）',
    /LOBEHUB_BROWSE_FETCH_SIZE = 100/.test(es) && /LOBEHUB_BROWSE_MAX_PAGES = 5/.test(es), 'missing constants');
  // 0.5.318：无词浏览分支内先读官方分类条数和当总数，代码变长；窗口放宽到 1600。
  // 0.5.318：无词浏览分支内先读官方分类条数和当总数，代码变长；窗口放宽到 1600。
  check('D2 无关键词时委托大页切片通路', /if \(!String\(query \|\| ""\)\.trim\(\)\) \{[\s\S]{0,1600}return searchLobeHubSkillsBrowse/.test(es), 'no browse dispatch');
  check('D2b 浏览/分类总数取官方口径（lobehubSkillsOfficialTotal + CategoryTotal）',
    /lobehubSkillsOfficialTotal\(cache\)/.test(es) && /lobehubSkillsCategoryTotal\(cache, catLower\)/.test(es), 'no official totals');
  check('D2c 官方总数优先于本地已取回数（Math.max 三路）',
    /Math\.max\(scoped\.length, catOfficial \|\| 0, officialAll \|\| 0\)/.test(es), 'no max');
  check('D3 大页缓存键带 sortArg（防跨排序污染，test-full-sort 同口径）',
    /lobehub_browse_up:\$\{cat \|\| "all"\}:\$\{sortArg \|\| "default"\}/.test(es), 'key missing sort segment');
  // 0.5.292：窗口必须声明 windowed，否则聚合层 Math.max(ceil(total/size)) 覆盖可达页深。
  check('D4 浏览助手声明 windowed:true（聚合层据此钳到可达页深）',
    /windowed: true/.test(es), 'missing windowed declaration');
  // 0.5.295：分类拼装泵存在（逐分类取齐去重落盘）且默认浏览读拼装目录。
  check('D5 拼装泵存在（技能侧 pumpLobehubSkillsCatalog/startLobehubSkillsPump + MCP 侧 pumpLobehubMcpCatalog/startLobehubMcpPump 导出）',
    /export async function pumpLobehubSkillsCatalog/.test(es) && /export function startLobehubSkillsPump/.test(es),
    'missing skills pump');
  const mjs = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('D6 MCP 拼装泵存在（pumpLobehubMcpCatalog + startLobehubMcpPump 导出）',
    /export async function pumpLobehubMcpCatalog/.test(mjs) && /export function startLobehubMcpPump/.test(mjs), 'missing mcp pump');
  // 0.5.300：分类窗口 500/类之上加前缀枚举覆盖层（676 个 2 字母前缀，每词深翻 500）。
  check('D7 前缀枚举泵存在（技能 + MCP 两侧导出）',
    /export async function pumpLobehubSkillPrefixes/.test(es) && /export async function pumpLobehubMcpPrefixes/.test(mjs), 'missing prefix pumps');
  check('D7 前缀泵有断点续跑（开跑/停手都落盘），挂启动链都点火',
    (es.includes('lobehub_skill_prefix_progress') && es.includes('pumpLobehubSkillPrefixes(cache)')), 'no resume');
  // 0.5.300：目录体积超 2MB 单条目上限 ⇒ 必须走分片，否则整表 put 被静默丢弃。
  // 0.5.340：目录写入改只追加增量（putChunked 全表重写会把 4 并发 worker 的中间行写丢）。
  check('D8 LobeHub 目录读写走分片（getChunked 读 + appendChunked 只追加）',
    /getChunked\(cache, LOBEHUB_SKILLS_CATALOG_KEY/.test(es)
      && /await appendChunked\(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL\)/.test(es), 'no chunked store');
  check('D5 默认浏览读拼装目录（catalog.length > 500 才接管）',
    /catalog\.length > 500/.test(es), 'no catalog serving branch');

  // 0.5.325：撞 500 上限的 2 字母前缀必须细分到 3 字母，否则目录停在官方的 29%。
  const deepStart = es.indexOf('export async function pumpLobehubSkillPrefixes(cache)');
  const deepSeg = deepStart >= 0 ? es.slice(deepStart, deepStart + 9000) : '';
  check('D9a 每查询上限按 5 页×100 计（CAP 常量在场）', /const CAP = 5 \* 100;/.test(deepSeg), 'no CAP');
  // 0.5.335：runOne 改返回 {got, ok}，判据随之从 got 变 r.got。
  check('D9b 取满 CAP 的前缀排队 26 个 3 字母子前缀',
    /if \(r\.got >= CAP\) for \(const c of letters\) deepQueue\.add\(prefixes\[i\] \+ c\)/.test(deepSeg), 'no subdivision');
  check('D9c 细分轮真跑（deepList 逐个子前缀取尽）',
    /for \(let d = 0; d < deepList\.length/.test(deepSeg) && /const r = await runOne\(deepList\[d\]\);/.test(deepSeg), 'no deep round');
  check('D9d 落盘改只追加增量（不再全表重写）',
    /flushDelta/.test(deepSeg) && !/putChunked\(cache, LOBEHUB_SKILLS_CATALOG_KEY, all/.test(deepSeg), 'still rewrite-all');
  check('D9e 进度只准前进（并发泵不得回写深度）', /if \(next >= cNext \|\| deep\.length > cDeep\)/.test(deepSeg), 'no monotonic save');
  check('D9f 断点续跑带 deep 队列', /Array\.isArray\(progress\.deep\) \? progress\.deep : \[\]/.test(deepSeg), 'no deep resume');
  // 0.5.326：重扫条件曾用 `!Array.isArray(progress.deep)`——第一次保存（deep:[]）后永远为假，
  // 细分轮从此再也不启动。必须用显式 scanned 标志，且 2 字母轮跑完就标上。
  // 0.5.352：原判据「deepQueue.size === 0 && !progress.scanned」在「进度已 scanned、目录为空」
  // 的自锁态下不触发（真机：清理缓存后重跑，next=676/scanned=true，2 字母轮循环体一次都不进，
  // flushDelta 无增量，目录永远 0 行）。判据改为「目录为空 byId.size === 0」⇒ 强制重扫。
  check('D9g 重扫条件按目录是否为空（而非 deep 队列）',
    /if \(i >= prefixes\.length && byId\.size === 0\) i = 0;/.test(deepSeg)
      && !/deepQueue\.size === 0 && !progress\.scanned/.test(deepSeg), 'bad rescan gate');
  check('D9h 2 字母轮跑完立刻标 scanned（细分轮被打断也不整轮重扫）',
    /saveProgress\(prefixes\.length, deepQueue, true\)/.test(deepSeg), 'not marked after pass');
  // 0.5.327：细分轮必须把处理完的子前缀从队列删掉，否则落盘的 deep 永远是全量，
  // 进程重启后整批重挖、成倍白烧上游配额。
  check('D9i 细分轮处理完即从 deepQueue 删除（队列真在排空）',
    /deepQueue\.delete\(deepList\[d\]\)/.test(deepSeg) && /doneDeep\.add\(deepList\[d\]\)/.test(deepSeg), 'queue never drains');
  // 0.5.328：并发泵各持一份 deep 队列互相覆盖，磁盘队列数会倒退（真机 3,166 → 3,666）。
  // 必须持久化 doneDeep（只增），pending = 候选 − doneDeep。
  check('D9j 持久化 doneDeep 且落盘前与磁盘现值取并集（并发不倒退）',
    /const mergedDone = new Set\(\[/.test(deepSeg)
      && /\.\.\.doneDeep,/.test(deepSeg)
      && /const pending = \[\.\.\.deep\]\.filter\(\(x\) => !mergedDone\.has\(x\)\)/.test(deepSeg), 'no merged doneDeep');
  check('D9k 读回的 deep 队列先扣掉已完成项（不把已挖的重新入队）',
    /\.filter\(\(x\) => !doneDeep\.has\(x\)\)/.test(deepSeg), 're-queues done items');
  check('D9l scanned 跨进程取或（一个泵标过就都算扫过）',
    /scanned: scanned === true \|\| cur\.scanned === true/.test(deepSeg), 'scanned not merged');
  // 0.5.329：doneDeep 必须落在独立键——旧版本进程只写主进度键且不带 doneDeep，
  // 它一保存就把并集抹成空、队列重新变全量（真机观测到 doneDeep 从 725 掉回 0）。
  check('D9m doneDeep 有独立键常量',
    /const LOBEHUB_PREFIX_DONE_KEY = "lobehub_skill_prefix_done"/.test(es), 'no separate key');
  check('D9n doneDeep 读写都走独立键（旧代码覆盖不掉）',
    /readCacheEntryDisk\(cache, LOBEHUB_PREFIX_DONE_KEY/.test(deepSeg)
      && /cache\.put\(LOBEHUB_PREFIX_DONE_KEY, \{ list: \[\.\.\.mergedDone\] \}/.test(deepSeg), 'not on own key');
  check('D9o 独立键与主键的 doneDeep 取并集（迁移期两边都认）',
    /\.\.\.\(Array\.isArray\(curDoneKey\.list\) \? curDoneKey\.list : \[\]\)/.test(deepSeg)
      && /\.\.\.\(Array\.isArray\(cur\.doneDeep\) \? cur\.doneDeep : \[\]\)/.test(deepSeg), 'no union');

  // 0.5.335：取数失败不得说成完成。
  check('D9r runOne 区分取数失败与无命中（返回 ok 标志，不再 .catch(()=>null)）',
    /return \{ got, ok \};/.test(deepSeg) && /ok = false;/.test(deepSeg), 'no ok flag');
  check('D9s 2 字母轮取数失败即停手（不把失败当完成）',
    /const r = await runOne\(prefixes\[i\]\);/.test(deepSeg) && /if \(!r\.ok\) break;/.test(deepSeg), 'no failure stop');
  check('D9t 细分轮取数失败即停手（未处理前缀留在队列下轮重试）',
    /const r = await runOne\(deepList\[d\]\);/.test(deepSeg) && (deepSeg.match(/if \(!r\.ok\) break;/g) || []).length >= 2, 'no deep failure stop');

  // 0.5.341：第 4 枚举轴（自适应长前缀）——上游 500/查询 + page5 封顶 + 排序无效，
  // 2/3 字母前缀已耗尽，改从已取回目录自己的名称派生下一级候选前缀。
  check('D11 第 4 枚举轴导出且从目录名称派生候选',
    /export async function pumpLobehubSkillPrefixes4/.test(es)
      && /const p4 = nm\.slice\(0, 4\);/.test(es), 'no 4-prefix axis');
  check('D11b 4 字母轮只追加不重写、失败不进 done',
    /await appendChunked\(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL\)/.test(es)
      && /if \(ok\) done\.add\(q\);/.test(es), 'no delta/no failure guard');

  // 0.5.342：MCP 侧同型第 4 轴。CLI 实测 mcp search --q 的 totalCount 钳位 500、
  // page 13 是最后有数据的页；无词浏览报真实 140,338 但同样只服务前 13 页。
  check('D12 MCP 侧第 4 枚举轴导出且从 MCP 目录名称派生候选',
    /export async function pumpLobehubMcpPrefixes4/.test(mcpSrc)
      && /const p4 = nm\.slice\(0, 4\);/.test(mcpSrc), 'no mcp 4-prefix axis');
  check('D12b MCP 4 字母轮失败不进 done（不制造假进度）',
    /if \(ok\) done\.add\(q\);/.test(mcpSrc) && /await appendChunked\(cache, LOBEHUB_MCP_CATALOG_KEY, delta/.test(mcpSrc), 'no guard/no delta');
  check('D12c MCP 前缀泵页深收到 13（page14+ 一律空，别白打 npx）',
    /maxPages = 13/.test(mcpSrc), 'maxPages not tightened');
  check('D12d MCP 4 字母轮挂启动链',
    /void pumpLobehubMcpPrefixes4\(cache, run\)/.test(mcpSrc), 'not armed');
  check('D11c 4 字母轮挂宿主启动链',
    /void pumpLobehubSkillPrefixes4\(cache\)/.test(es), 'not armed');
  // 0.5.351：自愈改为 CLI 直调 register（不再依赖 lobehub-market.js 的内部函数导出——
  // registerLobeHubClient 在导出收紧后变成非导出，import 调用会静默失败、自愈形同虚设）。
  check('D9u 凭据缺失时先 CLI 直调 register 自愈再重试（不当成无命中）',
    /no credentials found/i.test(deepSeg)
      && /market-cli", \["register"/.test(deepSeg)
      && !/m\.registerLobeHubClient/.test(deepSeg), 'no credential self-heal');
  // 0.5.347：排序轮换轴（与名称前缀正交的第二轴）。CLI 实测：无 --q 的浏览态排序轮换
  // 有效——5 种排序各返回不同窗口；技能侧已被前缀轴吸收（added=0），MCP 侧仍 +988。
  check('D11d 技能侧排序轮换轴导出且挂启动链',
    /export async function pumpLobehubSkillSortRotation/.test(es)
      && /void pumpLobehubSkillSortRotation\(cache\)/.test(es), 'no skill sort rotation');
  check('D11e 排序透传 searchPage（键带 sort/order、空 q 不带 --q）',
    /if \(sort\) args\.push\("--sort"/.test(es) && /if \(q\) args\.push\("--q", q\);/.test(es), 'no sort passthrough');
  check('D11f MCP 侧排序轮换轴导出且挂启动链',
    /export async function pumpLobehubMcpSortRotation/.test(mcpSrc)
      && /void pumpLobehubMcpSortRotation\(cache, run\)/.test(mcpSrc), 'no mcp sort rotation');
  check('D11g 两个排序轴都只追加不重写、失败不进 done',
    /pumpLobehubSkillSortRotation[\s\S]{0,3000}appendChunked\(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta/.test(es)
      && /pumpLobehubMcpSortRotation[\s\S]{0,3000}appendChunked\(cache, LOBEHUB_MCP_CATALOG_KEY, delta/.test(mcpSrc)
      && (es.match(/if \(ok\) done\.add\(combo\);/g) || []).length >= 1
      && (mcpSrc.match(/if \(ok\) done\.add\(combo\);/g) || []).length >= 1, 'no delta/no failure guard');
  // 0.5.348：两个 4 字母自适应前缀泵必须用 done 集合做唯一进度——
  // 候选集每轮从目录名称重新派生（目录在长），位置游标 next 会跳到新 sorted 列表的
  // 错位位置、把新出现的候选直接跳过（真机：skills 侧 done=201 / next=520 / 剩余候选 7,121，
  // 轴假性收敛、added=0）。排序轮换泵列表固定 14 项、永不重算，位置游标仍合法。
  // 0.5.348：两个 4 字母自适应前缀泵必须用 done 集合做唯一进度——
  // 候选集每轮从目录名称重新派生（目录在长），位置游标 next 会跳到新 sorted 列表的
  // 错位位置、把新出现的候选直接跳过（真机：skills 侧 done=201 / next=520 / 剩余候选 7,121，
  // 轴假性收敛、added=0）。排序轮换泵列表固定 14 项、永不重算，位置游标仍合法。
  // 判据：4 字母泵自己的 saveProgress 无参调用（只写 done，不写位置游标）。
  const p4Skills = es.slice(es.indexOf('pumpLobehubSkillPrefixes4'), es.indexOf('pumpLobehubSkillSortRotation'));
  const p4Mcp = mcpSrc.slice(mcpSrc.indexOf('pumpLobehubMcpPrefixes4'), mcpSrc.indexOf('pumpLobehubMcpSortRotation'));
  // 0.5.348：两个 4 字母自适应前缀泵必须用 done 集合做唯一进度——
  // 候选集每轮从目录名称重新派生（目录在长），位置游标 next 会跳到新 sorted 列表的
  // 错位位置、把新出现的候选直接跳过（真机：skills 侧 done=201 / next=520 / 剩余候选 7,121，
  // 轴假性收敛、added=0）。排序轮换泵列表固定 14 项、永不重算，位置游标仍合法。
  // 判据：从 4 字母泵的 export 定义切到其后的下一个 export，看这段是否已无位置游标、
  // 且 saveProgress 无参（只写 done）。
  const p4S = (() => { const a = es.indexOf('export async function pumpLobehubSkillPrefixes4'); const b = es.indexOf('export async function pumpLobehubSkillSortRotation'); return es.slice(a, b); })();
  const p4M = (() => { const a = mcpSrc.indexOf('export async function pumpLobehubMcpPrefixes4'); const b = mcpSrc.indexOf('export async function pumpLobehubMcpSortRotation'); return mcpSrc.slice(a, b); })();
  check('D11h 两个 4 字母泵不写位置游标（done 集合是唯一进度）',
    p4S.length > 500 && p4M.length > 500
      && !/Number\(progress\.next\)/.test(p4S) && !/Number\(progress\.next\)/.test(p4M)
      && /await saveProgress\(\);/.test(p4S) && /await saveProgress\(\);/.test(p4M),
    'still positional cursor');
  // 0.5.349：候选生成不得把整行 identifier（owner-name-slug，可达 60 字符）当 4 字母前缀
  // 直接喂给 CLI --q。MCP 侧实测：identifier 形如 krds-mcp-krds-mcp，slice(0,4)='krds'
0
  // 恰好也是名称前 4 位，但 name/slug 才是 CLI 搜索真正匹配的字段。候选生成必须只认
  // name/slug 前 4 位，identifier 只做兜底去重键，绝不作候选前缀。
  check('D11i 候选前缀只取 name/slug 前 4 位（identifier 兜底，不作候选）',
    /const nm = String\(r\.name \|\| r\.slug \|\| ""\)\.toLowerCase\(\);/m.test(es)
      && /const nm = String\(r\.name \|\| r\.slug \|\| ""\)\.toLowerCase\(\);/m.test(mcpSrc)
      && !/r\.identifier \|\| ""\)\.toLowerCase\(\)/.test(es.slice(es.indexOf('export async function pumpLobehubSkillPrefixes4'), es.indexOf('export async function pumpLobehubSkillSortRotation')))
      && !/r\.identifier \|\| ""\)\.toLowerCase\(\)/.test(mcpSrc.slice(mcpSrc.indexOf('export async function pumpLobehubMcpPrefixes4'), mcpSrc.indexOf('export async function pumpLobehubMcpSortRotation'))),
    'candidate prefix leaks full identifier');
  // 0.5.330：total 报官方口径，但分页必须按本机真能给出的条数收敛——否则面板显示
  // 13,939 页可翻，用户翻过已取回部分就撞「0 条 + hasMore:true」的死页（真机第 5,171 页起）。
  // 0.5.331：progressive 源声明 totalPages 时聚合层不得用官方 total 反推虚高页深；
  // 未声明时如实算「未知」。lobehub 现在标 catalogProgressive: shownTotal > scoped.length。
  check('D10 分页按可服务量收敛（totalPages 用本地条数，不用官方 total）',
    /totalPages: servablePages,/.test(es)
      && /catalogProgressive: shownTotal > scoped.length/.test(es), 'pagination not clamped');
  check('D10b hasMore 同样按本地条数（末尾不再谎称还有）',
    /hasMore: start \+ size < scoped\.length/.test(es), 'hasMore not clamped');
  check('D10c total 仍报官方口径（对账要求不因收敛分页而改掉）',
    /total: shownTotal,/.test(es) && /const shownTotal = Math\.max\(scoped\.length, catOfficial \|\| 0, officialAll \|\| 0\)/.test(es), 'total not official');
}
console.log('');
console.log('C13 0.5.340 上游限流信封不再被当成成功（同型 skillsmp 0.5.338）');
{
  // 静态锁：parseJsonOutput 对 success:false 照实抛错
  const mjs = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('C13a parseJsonOutput 识别 success===false 信封并抛错',
    /parsed\.success === false/.test(mjs) && /upstream = true/.test(mjs), 'envelope not detected');
  check('C13b 配额耗尽话术带 resetAt/retryAfter（不静默吞掉重置时刻）',
    /DAILY_QUOTA_EXCEEDED/.test(mjs) && /resetAt/.test(mjs), 'quota copy missing');
  // 行为锁：run: 回限流信封 ⇒ searchLobeHubMarket 抛错（不再 items=[] 假完成）
  let threw = null;
  try {
    await searchLobeHubMarket({
      query: 'test', pageSize: 5, page: 1,
      run: async () => JSON.stringify({ success: false, error: { code: 'DAILY_QUOTA_EXCEEDED', resetAt: '2026-12-11T00:00:00Z', retryAfter: 3600 } }),
    });
  } catch (e) { threw = e; }
  check('C13c 限流信封抛错（items 不再是空数组假完成）',
    threw && /LobeHub 市场上游限流/.test(String(threw.message)) && threw.upstream === true,
    threw ? String(threw.message).slice(0, 120) : 'no throw');
}
{
  // 0.5.360：官方 MCP Registry 全量枚举泵（绕开 CLI 500/查询封顶的新发现源）。
  const mjs = fs.readFileSync(path.join(W, 'src', 'lobehub-market.js'), 'utf8');
  check('D14a registry 泵存在（游标分页 + 进度续跑）',
    /export async function pumpLobehubMcpRegistry\(cache/.test(mjs)
      && /registry\.modelcontextprotocol\.io\/v0\.1\/servers/.test(mjs)
      && /nextCursor/.test(mjs)
      && /MCP_REGISTRY_PROGRESS_KEY/.test(mjs), 'no registry pump');
  check('D14b registry 泵接入启动链（startLobehubMcpPump）',
    /pumpLobehubMcpRegistry\(cache\)\.catch/.test(mjs), 'not wired');
  check('D14c identifier 映射（ai.smithery 直取、其余 owner-拼）',
    /function registryToIdentifier\(name\)/.test(mjs)
      && /ns === "ai\.smithery"/.test(mjs), 'no identifier mapping');
}
check('C11 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-lobehub-total-cap.mjs'), 'not registered');
check('C12 判据数 >= 14', passed + failed + 1 >= 14, 'p=' + passed + ' f=' + failed);
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
