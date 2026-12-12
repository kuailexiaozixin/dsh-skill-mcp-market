// test-skills-sh-chunked-catalog.mjs — 0.5.299：skills.sh 全量目录必须分片落盘。
// 缺陷（真机复现）：缓存单条目上限 2MB，而全量目录（191,481 行 ≈ 4-6MB）整表 put
// 被静默丢弃 ⇒ 枚举中期的 flush 全丢、末批小表 put 成功并把磁盘覆盖成残表
// （本机实测：per-owner 缓存 256,275 行在盘，目录只剩 34,505 行，面板显示 2,416）。
// 分片后 rows = 191,481、48 片完整落盘。
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const src = fs.readFileSync(path.join(REPO, 'src', 'sources.js'), 'utf8');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed += 1; console.log('  PASS ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 200) + ']' : '')); }
};

console.log('K1 分片助手存在（putChunked / getChunked，模块内）');
// 0.5.302：分片助手现在被 extra-sources.js 跨模块使用（skillsmp/lobehub 目录同样要分片），
  // 因此是「已导出的有引用导出」；死导出红线的判据也随之从「不导出」改为「确有引用」。
  const es = fs.readFileSync(path.join(REPO, 'src', 'extra-sources.js'), 'utf8');
  check('K1a putChunked 定义存在且被跨模块引用', /async function putChunked\(/.test(src) && /putChunked\(/.test(es), '');
  check('K1b getChunked 定义存在且被跨模块引用', /async function getChunked\(/.test(src) && /getChunked\(/.test(es), '');
check('K1c 分片键带 :keys 清单', /`\$\{baseKey\}:keys`/.test(src), 'missing keys marker');

console.log('K2 skills.sh 大表读写全部走分片');
check('K2a catalog 写走 putChunked', /await putChunked\(cache, SKILLS_SH_CATALOG_KEY/.test(src), 'no chunked write');
check('K2b catalog 读走 getChunked', /await getChunked\(cache, SKILLS_SH_CATALOG_KEY/.test(src), 'no chunked read');
check('K2c skills_sh_full 写走分片', /await putChunked\(cache, "skills_sh_full"/.test(src), 'no chunked merge write');
check('K2d 不再有裸 put（整表超限即被丢弃）', !/await cache\.put\(SKILLS_SH_CATALOG_KEY/.test(src), 'bare put remains');

  // 0.5.326：两根同名分片键内容不同 ⇒ 必须两边都读并合并；索引分配也必须跨根唯一。
  // 真机：catalogs 根 c1 遮蔽 cache 根 c1，96,471 行只读回 92,474。
  check('K2e 分片索引跨根唯一分配（nextChunkIndex 取两根最大 cN）',
    /async function nextChunkIndex\(cache, baseKey, sink\)/.test(src)
      && /let idx = await nextChunkIndex\(cache, baseKey, sink\);/.test(src), '');
  check('K2f 同一分片键两根都读并合并（不遮蔽旧根）',
    /const partA = await sink\.get\(k, ttlMs\)/.test(src) && /const partB = await cache\.get\(k, ttlMs\)/.test(src)
      && /if \(Array\.isArray\(partA\)\) addArr\(partA\)/.test(src)
      && /if \(Array\.isArray\(partB\)\) addArr\(partB\)/.test(src), '');

  // 0.5.344：skillsShFullCatalogLocal 必须是并集，不能是二选一回落。真机实测：
  // skills_sh_full 只有 19,434 行，SKILLS_SH_CATALOG_KEY 有 142,793 行（53 片全在盘上），
  // 旧形 `if (merged.length > 0) return merged;` 让面板只看到 19,434 行、少报 6.4 倍数据。
  check('K2h skillsShFullCatalogLocal 是真并集（两个键都读并按 key 去重合并）',
    /const merged = await getChunked\(cache, "skills_sh_full", SKILLS_SH_CATALOG_TTL\)/.test(src)
      && /const sm = await getChunked\(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL\)/.test(src)
      && /for \(const r of \[\.\.\.a, \.\.\.b\]\) \{/.test(src)
      && !/^\s*if \(Array\.isArray\(merged\) && merged\.length > 0\) return merged;/m.test(src), 'still either/or');
  check('K2i 并集去重键与目录行一致（owner/slug）',
    /r\.owner && r\.slug/.test(src) && /seen\.has\(k\)/.test(src), 'no dedupe');
  // 0.5.356：getChunked 必须自愈读取——扫目录把未登记的孤儿分片并入读集；
  // nextChunkIndex 必须并入文件扫描的最大索引（防并发写同一片）。
  // 真机：cache 根 92 个分片文件仅登记 1 片，约 7.4 万行已落盘却读不到（130,471 vs 55,681）。
  check('K2j getChunked 自愈扫目录 + nextChunkIndex 并入文件索引',
    /async function scanChunkFiles\(cache, baseKey\)/.test(src)
      && /await scanChunkFiles\(cache, baseKey\)/.test(src)
      && /for \(const k of await scanChunkFiles\(cache, baseKey\)\)/.test(src), 'no self-heal scan');
  check('K2g 反证：「命中即跳过」的遮蔽写法必须已消失',
    !/if \(!Array\.isArray\(part\)\) part = await cache\.get\(k, ttlMs\)/.test(src), '');

const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
check('K3 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-skills-sh-chunked-catalog.mjs'), 'not registered');
check('K4 判据数 >= 6', passed + failed + 1 >= 6, 'p=' + passed + ' f=' + failed);

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);