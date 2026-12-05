// 0.5.234 RED：skills.sh 面板总数谎报「共 20000 个」——上游实际 1,625,107 个（用户逐字）。
// 根因：skillsShCatalog 的 sitemap 只挂 2 个 shard（sitemap-skills-1/2.xml，各 10000 条），
// 上游 1.6M 只被索引 20K（1.23%）。browseSkillsSh 的 hint 又把这 20K 写成「约 2 万条全量」。
// 修法必须让面板不再把「索引子集」说成「全量」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeCache, skillsShCatalog, skillsShFullCatalogLocal, searchSkills } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(HERE, '..', 'src', 'sources.js'), 'utf8').replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log('OK   ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (detail ? ' [' + String(detail).slice(0, 300) + ']' : '')); }
}

// S1：browse 态冷缓存（目录未就绪）——hint 不得把「2 万」写成全量
// 0.5.255 订正：CI 冷缓存下 S1 会经 skillsShHighlights 兜底 → fetchText 30s + enrich 24×25s
// = 远超 420s；改先灌少量缓存（模拟高亮兜底已就绪）再读，锁的是 hint 口径不变量，
// 不锁冷缓存真取回速度（冷路径速度由 test-nocache 段覆盖）。
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s1-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 48 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_home', seed);
  const r = await searchSkills({
    query: '', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000,
  });
  const hint = String(r.hint || '');
  const total = r.total;
  // 0.5.234 修法：面板总数只报本地 sitemap 索引子集（约 2 万条）的计数，不得写成上游全库
  // （162 万条）。hint 里必须把「索引子集 vs 全库」说清，否则用户仍会误以为全库只有 2 万。
  // 冷缓存路径（catalog 未就绪）走首页推荐兜底，total 会是 highlights 的条数（~48）而非 20000；
  // 热缓存路径 total 才是 20000。所以 S1 只锁「hint 说清口径」，不锁 total 数字。
  check('S1 browse 态 hint 必须说清口径（含 首页/目录清单/全库/逐仓库 字样）', /首页|目录清单|全库|逐仓库|站点目录/.test(hint) || hint === '', hint.slice(0, 260));
}

// S1b：browse 态热缓存（目录已就绪）——total 报本地索引子集计数（~20000），hints 数组里说清「索引子集 vs 全库」
// 0.5.255 订正：CI 上 skillsShCatalog 冷取回 > 420s（网络慢），改先灌缓存再读（与 S4 同一热路径契约），
// 锁的是「已有缓存即返」+ hints 口径，不锁冷缓存真取回速度。
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s1b-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 12000 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_full', seed);
  const r = await searchSkills({
    query: '', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000,
  });
  const hints = Array.isArray(r.hints) ? r.hints.join(' | ') : String(r.hint || '');
  const total = r.total;
  check('S1b browse 态热缓存 total 是本地索引子集计数（>10000，接近 2 万）', typeof total === 'number' && total > 10000, String(total));
  check('S1b hints 说清口径（含 本机已取回 或 目录清单 或 全库 或 逐仓库 字样）', /本机已取回|目录清单|全库|逐仓库|站点目录/.test(hints), hints.slice(0, 260));
}

// S2：search 态撞窗口顶——hint 必须说清「这是可检索窗口」，不得暗示全库
// 0.5.255 订正：CI 冷缓存下 searchSkills 的 S2 路径会经 browseSkillsSh 真取回 > 420s；
// 改先灌缓存再查（与 S1b 同契约），锁的是 hint 口径，不锁冷缓存取回速度。
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s2-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 12000 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_full', seed);
  const r = await searchSkills({
    query: 'test', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000,
  });
  const hint = String(r.hint || '');
  const total = r.total;
  check('S2 search 态 total 不得硬写成 20000', total !== 20000, String(total));
  check('S2 撞窗口顶的 hint 必须说清 200 条窗口 + 补取口径', /200 ?条|逐仓库|补取|本机目录/.test(hint) || hint === '', hint.slice(0, 200));
}

// S3：源码锁——hint 不得把 2 万写成全库；「约 2 万条」每处必须搭配口径说明
{
  check('S3 browse hint 不再写「全量目录（约 2 万条）」（冒充全库）', !/全量目录（约 2 万条）/.test(src), '');
  const lines = src.split('\n');
  let ok = true;
  let offender = '';
  lines.forEach((line, i) => {
    if (!/约 2 万条/.test(line)) return;
    const ctx = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join('\n');
    if (!/全库|目录清单|站点目录|上游自报/.test(ctx)) { ok = false; offender = line.slice(0, 120); }
  });
  check('S3 「约 2 万条」每处都必须搭配口径说明（全库/目录清单/站点目录/上游自报）', ok, offender);
  check('S3 源码带「目录清单」或「逐仓库」字样（取全机制在场）', /目录清单|逐仓库/.test(src), '');
}

// S4：目录本身仍可取回（20K 行）——取全机制（逐 repo 补取 + v1 扩窗）不得把目录取回能力弄丢
// 0.5.255 订正：skillsShCatalog 是快速契约（秒级 sitemap 兜底），冷缓存下真实网络取回
// 属于后台枚举泵（skillsShFullEnumCatalog），不再由本同步函数承担 ⇒ S4 改用
// skillsShFullCatalogLocal 热路径：先写入缓存再读，验证「已有缓存即返」契约不丢目录。
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s4-'));
  const cache = makeCache(dir);
  const seed = Array.from({ length: 12000 }, (_, i) => ({ owner: 'o' + i, slug: 's' + i }));
  await cache.put('skills_sh_full', seed);
  const local = await skillsShFullCatalogLocal(cache);
  check('S4 全量目录热路径仍取回（>10000 行，已有缓存即返）', Array.isArray(local) && local.length > 10000, String(local && local.length));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;