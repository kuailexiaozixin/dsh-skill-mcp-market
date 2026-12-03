// 0.5.234 RED：skills.sh 面板总数谎报「共 20000 个」——上游实际 1,625,107 个（用户逐字）。
// 根因：skillsShCatalog 的 sitemap 只挂 2 个 shard（sitemap-skills-1/2.xml，各 10000 条），
// 上游 1.6M 只被索引 20K（1.23%）。browseSkillsSh 的 hint 又把这 20K 写成「约 2 万条全量」。
// 修法必须让面板不再把「索引子集」说成「全量」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeCache, skillsShCatalog, searchSkills } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(HERE, '..', 'src', 'sources.js'), 'utf8').replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log('OK   ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (detail ? ' [' + String(detail).slice(0, 300) + ']' : '')); }
}

// S1：browse 态冷缓存（目录未就绪）——hint 不得把「2 万」写成全量
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s1-'));
  const cache = makeCache(dir);
  const r = await searchSkills({
    query: '', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000,
  });
  const hint = String(r.hint || '');
  const total = r.total;
  // 0.5.234 修法：面板总数只报本地 sitemap 索引子集（约 2 万条）的计数，不得写成上游全库
  // （162 万条）。hint 里必须把「索引子集 vs 全库」说清，否则用户仍会误以为全库只有 2 万。
  // 冷缓存路径（catalog 未就绪）走首页推荐兜底，total 会是 highlights 的条数（~48）而非 20000；
  // 热缓存路径 total 才是 20000。所以 S1 只锁「hint 说清口径」，不锁 total 数字。
  check('S1 browse 态 hint 必须说清是索引子集、不是全库（含 162 万 或 全库 或 索引字样）', /162 万|全库|索引|子集/.test(hint) || hint === '', hint.slice(0, 260));
}

// S1b：browse 态热缓存（目录已就绪）——total 报本地索引子集计数（~20000），hints 数组里说清「索引子集 vs 全库」
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s1b-'));
  const cache = makeCache(dir);
  // 先灌一份目录（模拟热缓存）
  const cat = await skillsShCatalog(cache);
  const r = await searchSkills({
    query: '', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000,
  });
  const hints = Array.isArray(r.hints) ? r.hints.join(' | ') : String(r.hint || '');
  const total = r.total;
  check('S1b browse 态热缓存 total 是本地索引子集计数（>10000，接近 2 万）', typeof total === 'number' && total > 10000, String(total));
  check('S1b hints 说清「索引子集 vs 全库」（含 162 万 或 全库 或 索引字样）', /162 万|全库|索引|子集/.test(hints), hints.slice(0, 260));
}

// S2：search 态撞窗口顶——hint 必须说清「这是可检索窗口」，不得暗示全库
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s2-'));
  const cache = makeCache(dir);
  const r = await searchSkills({
    query: 'test', source: 'skills.sh', page: 1, pageSize: 24, cache, budgetMs: 15000,
  });
  const hint = String(r.hint || '');
  const total = r.total;
  check('S2 search 态 total 不得硬写成 20000', total !== 20000, String(total));
  check('S2 撞窗口顶的 hint 必须说清是可检索窗口而非全库', /可检索|窗口|封顶|前 20000|前 2 万|只取到/.test(hint) || hint === '', hint.slice(0, 200));
}

// S3：源码锁——hint 文本不再把 20K 写成全量目录，且 search 撞顶 hint 不再写「约 2 万条」
{
  check('S3 browse hint 不再写「全量目录（约 2 万条）」（冒充全库）', !/全量目录（约 2 万条）/.test(src), '');
  // 0.5.234：所有 hint 里的「约 2 万条」必须搭配「索引子集/全库 162 万」字样，不得单独出现。
  // 检查：每个出现「约 2 万条」的行，同一段（±80 字）内必须出现 162 万 或 全库 或 索引。
  const lines = src.split('\n');
  let ok = true;
  let offender = '';
  lines.forEach((line, i) => {
    if (!/约 2 万条/.test(line)) return;
    const ctx = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join('\n');
    if (!/162 万|全库|索引|子集/.test(ctx)) { ok = false; offender = line.slice(0, 120); }
  });
  check('S3 「约 2 万条」每处都必须搭配「索引子集/全库 162 万」字样', ok, offender);
  check('S3 新 hint 带「索引」或「子集」字样（说清口径）', /索引|子集/.test(src), '');
}

// S4：目录本身仍可取回（20K 行）——索引子集不是 bug，bug 是说谎
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), 'dsh-skillsh-s4-'));
  const cache = makeCache(dir);
  const cat = await skillsShCatalog(cache);
  check('S4 全量目录仍取回（>10000 行，索引子集保留）', Array.isArray(cat) && cat.length > 10000, String(cat && cat.length));
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;