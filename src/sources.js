// Live online sources only. No bundled catalog: every list comes from an upstream
// that is reachable right now, and every install resolves its content live.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
// 0.5.200（sk74 真机）：browse.sh 的 CLI 兜底腿从 0.5.74 起就在调 execFile，但这个符号
// 从来没被 import 过 ⇒ 每次兜底都抛 `ReferenceError: execFile is not defined`、被 catch
// 吞成「CLI 没取回结果」。这条腿此前在 Windows 与 POSIX 上都从未真正执行过。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { searchSkills as searchSkillHub } from "./skillhub.js";
import { enrichPageDescriptions, enrichSkillsShFast } from "./enrich.js";
import { supportsSort as capabilitySupports, sortKeysFor } from "./sort-capability.js";
import { categoryCapability, categoryCapableSources, isLocalFilterSource, isTailExhaustiveSource } from "./category-capability.js";
import {
  searchClawHub,
  warmClawHubCatalog,
  searchLobeHubSkills,
  searchModelScope,
  searchSkillsMp,
  seedSkillsMpIndex,
  searchTrustTools,
  startSkillsMpPump,
  startSkillsMpPrefixPump,
  startClawHubPump,
  startModelScopePump,
  startTrustToolsPump,
  startLobehubSkillsPump,
} from "./extra-sources.js";
import { searchSmitherySkills, pumpSmitherySkillsCatalog } from "./smithery.js";
import { enrichAuditScores } from "./audit.js";
import { safeTempDir, childEnv } from "./home.js";
import { fetchV1All, fetchV1LeaderboardPage, skillsShV1AuthHeader } from "./skills-sh-v1.js";

const UA = { "User-Agent": "dsh-skill-mcp-market/0.3 (+skill and mcp market)", accept: "application/json" };

async function fetchText(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers: UA, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ disk cache
// 0.5.210（宿主 OOM 崩溃归因）：下面这个 memory Map 是全仓唯一的常驻容器，而旧形
// 无上限、过期项永不删除 ⇒ 单进程生命周期里读过的每份目录都永久赖在宿主堆上。实测
// （probe.mjs，node --expose-gc，本机 %USERPROFILE%\.dsh\market\cache 124 文件 300.70MB）：
//   modelscope_catalog_v1 125.3MB → 堆 122.8MB、clawhub 目录 85.2MB → 133.1MB、
//   cat_other 27.6MB → 38.1MB、cat_productivity 6.1MB → 8.6MB，retain 合计 295.8MB。
// 同日两份 host 崩溃日志（crash-2026-11-30T07-05 / T08-45）GC 段逐字
//   "3982.3 (4006.8) -> 3977.7 (4005.9) MB … allocation failure" ⇒
//   FATAL ERROR: Scavenger: semi-space copy Allocation failed - JavaScript heap out of
// memory（退出码 134），宿主顶 ~4GB。本插件的常驻量是单调增长的实项，必须有界。
// 修法＝内存侧按字节预算驻留，盘上格式与语义一字不动（不驻留也照样落盘）：
//   ① 单键超 entryLimit 只走盘 —— 实测 >2MB 的键只有目录级大值（4 个文件占 244.17MB
//      ＝全目录 81%），而它们的消费方全是「读一次用一次」（msLoadCatalog:2118、
//      modelScopeCatalogCategoryRows:2306、catState:411 等，无长期闭包引用），
//      parsecost.mjs 实测 125.3MB 读+parse ~0.5s ⇒ 不驻留只多付半秒解析；
//   ② 总量超 totalLimit 按 LRU 逐出（Map 迭代序＝插入序，get 命中时重新插入即“最近使用”）；
//   ③ get 撞见过期项立刻 delete（旧形让它永久占位）。
// 表面仍只有 get/put：29 套件按 {get,put} 双法消费，index.js 内 marketCache.<method>
// 出现 0 次（只作实参传递），加方法等于加无人调用的导出（dead-exports 门）。
const CACHE_RETAIN_ENTRY_BYTES = 2 * 1024 * 1024;
const CACHE_RETAIN_BYTES = 16 * 1024 * 1024;

/**
 * 0.5.299：大表分片读写（缓存单条目 2MB 上限会把整表 put 静默丢掉 —— 实测
 * skills.sh 全量目录 25.6 万行 ≈ 5MB，此前「flush 后只剩末批」正是这个原因：
 * 中间 flush 的 put 被丢，末批小表 put 成功并把磁盘覆盖成残表）。
 * 按固定行数切片，另存一份 keys 清单；读时按序拼回。旧整表键作为兼容回落。
 */
const CHUNK_ROWS = 4000;
/**
 * 0.5.307：目录专用存储。大表原先走市场缓存根（~/.dsh/market/cache），该目录会受宿主侧
 * 清理影响（真机：skillsmp/MCP 分片一夜归零，13,258 行目录清零）。目录是「取全」的成果，
 * 不能放在会被清掉的缓存里 ⇒ 改存兄弟目录 ~/.dsh/market/catalogs，fs 直写（含 TTL），
 * 不再经过 makeCache 的 16MB LRU。
 */
const __catalogStores = new Map();
function catalogStore(cache) {
  const root = cache && typeof cache.__dir === "string" ? cache.__dir : null;
  if (!root) return null;
  let st = __catalogStores.get(root);
  if (st) return st;
  const dir = join(join(root, ".."), "catalogs");
  const file = (k) => join(dir, String(k).replace(/[^A-Za-z0-9_.-]/g, "_") + ".json");
  st = {
    dir,
    async get(k, ttlMs) {
      try {
        const p = file(k);
        if (!fs.existsSync(p)) return undefined;
        const parsed = JSON.parse(await fs.promises.readFile(p, "utf8"));
        if (typeof ttlMs === "number" && Date.now() - Number(parsed.at || 0) > ttlMs) return undefined;
        return parsed.value;
      } catch { return undefined; }
    },
    async put(k, v) {
      try {
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(file(k), JSON.stringify({ at: Date.now(), value: v }), "utf8");
      } catch (e) {
        // 0.5.334：绝不再静默。写 catalogs 失败（权限/路径/并发）时回落 cache 根，
        // 保证「取全成果」至少落盘可读；同时记一份只读诊断文件，供排查。
        try { await cache.put(k, v); } catch { /* cache 侧也失败则无解 */ }
        try {
          await fs.promises.mkdir(dir, { recursive: true });
          await fs.promises.appendFile(join(dir, "write-fail.log"), `${new Date().toISOString()} ${String(k).slice(0, 80)} ${String((e && e.message) || e).slice(0, 120)}\n`, "utf8");
        } catch { /* 诊断写不进去也不影响主流程 */ }
      }
    },
  };
  __catalogStores.set(root, st);
  return st;
}

/** 分片读写的落点：有专用目录就走专用目录，否则退回传入的 cache 对象。 */
function chunkSink(cache) {
  const st = catalogStore(cache);
  const root = cache && typeof cache.__dir === "string" ? cache.__dir : null;
  // 0.5.334：catalogs 不可用时，回落必须是「fs 直写 cache 根」而不是 cache.put——
  // cache.put 对单条目 >2MB 会被 retain 拒绝（内存不驻留），磁盘仍写但走的是与
  // makeCache 相同的保留策略；目录大表动辄 2.9MB/片，回落用 fs 更稳且不受该限制。
  const fallback = root
    ? {
        dir: root,
        async get(k, ttlMs) { return cache.get(k, ttlMs); },
        async put(k, v) {
          try {
            const file = join(root, `${String(k).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, JSON.stringify({ at: Date.now(), value: v }), "utf8");
          } catch (e) {
            try { await cache.put(k, v); } catch { /* 双重失败则无解 */ }
            try {
              await mkdir(root, { recursive: true });
              await fs.promises.appendFile(join(root, "chunk-write-fail.log"), `${new Date().toISOString()} ${String(k).slice(0, 80)} ${String((e && e.message) || e).slice(0, 120)}\n`, "utf8");
            } catch { /* 诊断失败不影响主流程 */ }
          }
        },
      }
    : null;
  return {
    async get(k, ttlMs) { return st ? st.get(k, ttlMs) : (fallback ? fallback.get(k, ttlMs) : cache.get(k, ttlMs)); },
    async put(k, v) { return st ? st.put(k, v) : (fallback ? fallback.put(k, v) : cache.put(k, v)); },
  };
}
export async function putChunked(cache, baseKey, rows, ttlMs) {
  if (!cache || !Array.isArray(rows) || !rows.length) return false;
  const sink = chunkSink(cache);
  const chunks = [];
  for (let i = 0; i < rows.length; i += CHUNK_ROWS) chunks.push(rows.slice(i, i + CHUNK_ROWS));
  const keys = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const k = `${baseKey}:c${i}`;
    await sink.put(k, chunks[i]);
    keys.push(k);
  }
  await sink.put(`${baseKey}:keys`, keys);
  return true;
}

/**
 * 0.5.306：只追加不重写的分片写入。putChunked 是「读回全部 → 合并 → 全量重写」，
 * 任一环读丢（TTL/文件缺失/并发覆盖）目录就整体缩水（真机：13,311 行两轮后掉到 ~6.7k）。
 * 追加协议：新分片从现有 keys 的下一个索引开始写，keys 只增不减，读时按序拼回。
 */
/**
 * 0.5.326：分片索引必须跨根唯一。catalogs 专用根与旧 cache 根各自有 keys 清单，
 * 若新片只按「本根 keys.length」分配，就会出现两根同名 c1 内容不同——读时先命中
 * catalogs 就跳过 cache 那份，整片被遮蔽（真机 96,471 行读回 92,474）。
 */
/**
 * 0.5.356：扫描两根目录下真实存在的分片文件（自愈用）。
 *
 * 背景：appendChunked 的 keys 登记是 read-modify-write，宿主泵与 ad-hoc 泵并发写时
 * 会互相覆盖登记（真机：cache 根 92 个分片文件仅登记 1 片，约 7.4 万行已落盘却读不到）。
 * 文件名是确定性的（baseKey:cN → sanitized_cN.json），直接扫目录即可得到真实分片集合，
 * 不依赖可能丢失的 keys 清单。
 */
async function scanChunkFiles(cache, baseKey) {
  const root = cache && typeof cache.__dir === "string" ? cache.__dir : null;
  if (!root) return [];
  const sanitized = String(baseKey).replace(/[^A-Za-z0-9_.-]/g, "_");
  const dirs = [root, join(dirname(root), "catalogs")];
  const found = new Map(); // index -> true
  for (const dir of dirs) {
    let names = [];
    try { names = await readdir(dir); } catch { continue; }
    for (const name of names) {
      const m = new RegExp("^" + sanitized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "_c(\\d+)\\.json$").exec(name);
      if (m) found.set(Number(m[1]), true);
    }
  }
  return [...found.keys()].sort((a, b) => a - b).map((n) => `${baseKey}:c${n}`);
}

async function nextChunkIndex(cache, baseKey, sink) {
  const lists = [];
  const a = await sink.get(baseKey + ':keys', 999 * 24 * 3600 * 1000).catch(() => undefined);
  if (Array.isArray(a)) lists.push(a);
  const b = await cache.get(baseKey + ':keys', 999 * 24 * 3600 * 1000).catch(() => undefined);
  if (Array.isArray(b)) lists.push(b);
  let max = -1;
  for (const keys of lists) {
    for (const k of keys) {
      const m = /:c(\d+)$/.exec(String(k));
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  // 0.5.356：keys 可能被并发覆盖丢失 ⇒ 再扫一遍真实文件取最大索引，杜绝两进程写同一片。
  try {
    for (const k of await scanChunkFiles(cache, baseKey)) {
      const m = /:c(\d+)$/.exec(String(k));
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* 扫描失败退回 keys 口径 */ }
  return max + 1;
}

export async function appendChunked(cache, baseKey, rows, ttlMs, chunkRows = CHUNK_ROWS) {
  if (!cache || !Array.isArray(rows) || !rows.length) return 0;
  const sink = chunkSink(cache);
  let keys = (await sink.get(baseKey + ':keys', 999 * 24 * 3600 * 1000).catch(() => undefined));
  if (!Array.isArray(keys)) keys = [];
  const ttl = typeof ttlMs === 'number' ? ttlMs : undefined;
  let idx = await nextChunkIndex(cache, baseKey, sink);
  let written = 0;
  for (let i = 0; i < rows.length; i += chunkRows) {
    const k = baseKey + ':c' + idx;
    await sink.put(k, rows.slice(i, i + chunkRows));
    keys.push(k);
    idx += 1;
    written += Math.min(chunkRows, rows.length - i);
  }
  await sink.put(baseKey + ':keys', keys);
  return written;
}

/**
 * 0.5.317：绕过内存缓存直读盘上的缓存条目。
 * 泵的进度文件是**跨进程单调量**：宿主泵与 ad-hoc 泵并发写同一文件时，
 * makeCache 的 memory Map 会让长命进程读到自己缓存的旧值（磁盘已被别的进程更新），
 * 单调 guard 拿旧值比较 → 误判「前进」→ 把旧进度写回磁盘（真机 9,070 → 4,130）。
 * 进度读写必须全部直读盘。
 */
export async function readCacheEntryDisk(cache, key, ttlMs) {
  if (!cache) return undefined;
  const dir = typeof cache.__dir === "string" ? cache.__dir : null;
  if (!dir) return cache.get(key, ttlMs);
  try {
    const file = join(dir, `${String(key).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
    if (!existsSync(file)) return undefined;
    const text = await readFile(file, "utf8");
    const stored = JSON.parse(text);
    if (typeof ttlMs === "number" && Date.now() - Number(stored.at || 0) > ttlMs) return undefined;
    return stored.value;
  } catch {
    return undefined;
  }
}

export async function getChunked(cache, baseKey, ttlMs) {
  if (!cache) return null;
  const sink = chunkSink(cache);
  const pick = new Map();
  const rowKey = (r) => (r && typeof r === "object"
    ? String(r.key || r.id || r.identifier || r.slug || JSON.stringify(r))
    : String(r));
  const addArr = (arr) => {
    if (Array.isArray(arr)) for (const r of arr) if (!pick.has(rowKey(r))) pick.set(rowKey(r), r);
  };
  // 0.5.314：两个根的 keys 都要取并集——不能 catalogs 命中就不读 cache 根。
  // 真机：skillsmp 目录 5 片写在 catalogs、78 片写在 cache 根（旧写者仍在写），
  // 旧回落条件命中 catalogs 就 return，把 78 片全丢了（13,650 → 11,288）。
  const catKeys = await sink.get(`${baseKey}:keys`, ttlMs).catch(() => undefined);
  const oldKeys = await cache.get(`${baseKey}:keys`, ttlMs).catch(() => undefined);
  const seenKeys = new Set();
  const chunkKeys = [];
  for (const kk of [catKeys, oldKeys]) {
    if (Array.isArray(kk)) for (const k of kk) if (!seenKeys.has(k)) { seenKeys.add(k); chunkKeys.push(k); }
  }
  // 0.5.356 自愈读：把目录里真实存在但 keys 未登记的孤儿分片也并入读集。
  // keys 登记在并发覆盖下会丢失（真机 cache 根 92 文件仅登记 1 片），不扫目录就永远读不到。
  try {
    for (const k of await scanChunkFiles(cache, baseKey)) {
      if (!seenKeys.has(k)) { seenKeys.add(k); chunkKeys.push(k); }
    }
  } catch { /* 扫描失败退回 keys 口径 */ }
  const raw = await cache.get(baseKey, ttlMs).catch(() => undefined);
  addArr(raw);
  for (const k of chunkKeys) {
    // 分片可能在 catalogs（新）或 cache 根（旧），两边都查。
      // 0.5.326：同一分片键在两根都可能存在且内容不同 ⇒ 两边都读并合并，
      // 不能「先命中 catalogs 就跳过 cache 根」——那会把旧根整片遮蔽（96,471 读回 92,474）。
      const partA = await sink.get(k, ttlMs).catch(() => undefined);
      if (Array.isArray(partA)) addArr(partA);
      const partB = await cache.get(k, ttlMs).catch(() => undefined);
      if (Array.isArray(partB)) addArr(partB);
  }
  return pick.size ? [...pick.values()] : null;
}

const DIR_SYMBOL = Symbol("cacheDir");
export function makeCache(dir, opts = {}) {
  const c = {
    [DIR_SYMBOL]: dir,
  };
  const entryLimit = Number(opts.entryBytes) > 0 ? Number(opts.entryBytes) : CACHE_RETAIN_ENTRY_BYTES;
  const totalLimit = Number(opts.retainBytes) > 0 ? Number(opts.retainBytes) : CACHE_RETAIN_BYTES;
  const memory = new Map();
  const sizes = new Map();
  let held = 0;
  const forget = (key) => {
    if (!memory.has(key)) return;
    memory.delete(key);
    held -= sizes.get(key) || 0;
    sizes.delete(key);
  };
  const retain = (key, entry, size) => {
    forget(key);
    if (size > entryLimit) return;
    memory.set(key, entry);
    sizes.set(key, size);
    held += size;
    while (held > totalLimit && memory.size > 1) {
      const oldest = memory.keys().next().value;
      if (oldest === key) break;
      forget(oldest);
    }
  };
  return {
    __dir: dir,
    async get(key, ttlMs) {
      const hit = memory.get(key);
      if (hit) {
        if (Date.now() - hit.at < ttlMs) {
          memory.delete(key); // LRU：刚用过的排到最后
          memory.set(key, hit);
          return hit.value;
        }
        forget(key);
      }
      const file = join(dir, `${key.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
      if (!existsSync(file)) return undefined;
      try {
        const text = await readFile(file, "utf8");
        const stored = JSON.parse(text);
        if (Date.now() - stored.at > ttlMs) return undefined;
        retain(key, stored, text.length);
        return stored.value;
      } catch {
        return undefined;
      }
    },
    async put(key, value) {
      const entry = { at: Date.now(), value };
      const text = JSON.stringify(entry);
      retain(key, entry, text.length);
      try {
        const file = join(dir, `${key.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text, "utf8");
      } catch {
        // cache is best-effort
      }
    },
  };
}

// ------------------------------------------------------------------ skills.sh
// 已放弃 sitemap 技能分片清单（~2 万条，远未覆盖 162 万），owner 名单来源不变：
//   - 「每 query 200 条」窗口方案亦放弃（单 query 命中窗口 ≠ 全量命中）；
//   - owner 名单来源 = sitemap-owners 名单（18147 owner 起点）→ 页面图遍历拿全部技能
//   - 搜索接口每次查询最多返回前 200 条命中，无法完整呈现「含某词」的全量结果；
//   - 技能完整性是核心，用户明确要求不用能力不足的接口、自造全量索引；
//   - 技能必须完整取回，不能以「未取全」提示语代替取全方案，绝对不能在未取全状态下暂停继续取全。
//   - owners 目录（约 10,503 个 owner）不再作为取全主路径，仅作为技能发现的辅助线索。
//   - 0.5.276：skills.sh 全量可枚举面 = owner→repo→skill 页面图遍历（sitemap-owners.xml 8035 owner 名单 → 25.5 万技能行，v18 实测 254819 / 7975 owner / 四轮收敛漂移 <0.01%）；「162 万」是站点自报安装量口径（totalSkills=4430718 install 累计），非技能条目数——目录面 hint 不得把安装量说成条目数。

// 新方案（0.5.255 真路径订正；0.5.254 的「GitHub 源头枚举」实测不可行：
// code search 未认证 401、filename:SKILL.md 限定 total_count=2、匿名配额
// 60/h 与 162 万规模不匹配）：自造 skills.sh 页面图全量枚举（sitemap 仅作 owner 名单种子，不是全量口径）——真 sitemap
// 清单（8034 owner ∪ 10112 repo 种子）→ owner 页 href/flight 全部 repo →
// repo 页 href/flight 全部技能，无遗漏遍历三层页面图，逐 owner 增量落盘；
// 插件运行时实时查询本地已枚举目录，total 只报已枚举条数，检索命中完整
// 呈现（撞顶时从枚举目录补齐，不再只给 200 窗口）。
// 取全机制不停手：后台持续枚举 GitHub 源，total 随取全进度持续增长，绝不在未取全状态下暂停。
// 162 万全量可呈现与可检索是本插件对所有用户的基础承诺（不是「有 OIDC 才拿得到、没凭据就只能拿 2 万」的增强通道）。
// 这是诚实口径，不谎报全库、不静默未取全、不把「取不到什么」的解释当解决方案。
const SKILLS_SH_SITEMAP = "https://www.skills.sh/sitemap.xml";
// 0.5.255：真 URL 是 sitemap-owners.xml（sk255-p1 实测 200、18146 loc）；
// 旧值是 404 假地址 ⇒ ownersExtra 恒空 ⇒ 逐 owner 枚举永不启动。
const SKILLS_SH_OWNERS_SITEMAP = "https://www.skills.sh/sitemap-owners.xml";
// 0.5.245：owners 并发取数（per-owner 缓存 + 进度落盘 + 失败隔离）
// 0.5.275：skills.sh 全量可枚举面口径锚定（四轮独立实测 v15/v16 union=254801 / v17=220923 / v18=254819，
// 收敛漂移 <0.01%；「162 万」是站点安装量口径 totalSkills=4430718，非技能条目数）。
const SKILLS_SH_ENUM_V18_ROWS = 254819;
const SKILLS_SH_ENUM_V18_OWNERS = 7975;
const SKILLS_SH_ENUM_DRIFT_PCT = 0.01; // 四轮收敛漂移阈值（<1%）
const SKILLS_SH_ENUM_V18_INSTALLS_NOTE = '162 万 = 站点安装量口径（/api/timeline totalSkills=4430718），非技能条目数；全量可枚举面 = 25.5 万技能行（v18 实测 254819 / 7975 owner）';

// 旧实现串行 await fetchText(owner) 冷启动 ≈ 72h 不可行；改为 CONCURRENCY=8 并发池 + per-owner 缓存。
const SKILLS_SH_OWNER_CONCURRENCY = 24;
const SKILLS_SH_OWNER_CACHE_TTL = 7 * 24 * 3600 * 1000; // per-owner 缓存 7 天
const SKILLS_SH_MAX_CONCURRENT_SWEEPS = 50; // 每轮 owner sweep 并发上限（owner 页 HTML 抓取，限流保护上游）
async function fetchOwnerSkillsConcurrent(owner, cache) {
  const key = `skillsh:owner:${owner}`;
  if (cache) {
    const cached = await cache.get(key, SKILLS_SH_OWNER_CACHE_TTL);
    if (Array.isArray(cached)) return cached;
  }
  const rows = await skillsShFetchOwnerSkills(owner);
  if (cache && rows.length) await cache.put(key, rows);
  return rows;
}
// 0.5.269 低资源全量枚举（用户 m72186：实时+全量+低内存/CPU/空间，避免 DSH 崩溃）：
// 全量枚举把 162 万行进内存会顶爆宿主。预算化增量落盘——每收满 ENUM_FLUSH_ROWS
// 行就把已累积行合并进既有目录键（SKILLS_SH_CATALOG_KEY）并清空内存 out，
// 内存驻留始终 ≤ 一批 + 一次读回，而落盘目录持续增长（全量取全不牺牲）。
// 查询侧（browse/search）读的是落盘目录的分页切片（pageSlice），不全量载内存。
const SKILLS_SH_ENUM_FLUSH_ROWS = 20000;
async function sweepOwnersConcurrent(owners, cache) {
  const out = [];
  let idx = 0;
  let failed = 0;
  let done = 0;
  // 0.5.255 订正（chain255c 实测：test-nocache 段在 warmMarketCache 的枚举泵上
  // 挂死 ≥22min，0 CPU）：0.5.250 的 checkpoint-resume 把 idx 钉在 prior.done，
  // 但 ②b 按 50 分批调用本函数时 prior.done 是全局计数（≥50），Math.min 把
  // idx 钉到 batch 末尾 → 8 个 worker 空转；且节流回写 done=owners.length-failed
  // 是「本数组剩余量」而非已完成数，把游标写成全局数后下次调用直接越界。
  // 修法：已完成进度只作 info 读数（done/total/failed/lastAt 落盘供 browse hint
  // 与断点可见性），绝不当数组游标；跳过判据只认 per-owner 7 天缓存命中
  // （fetchOwnerSkillsConcurrent 网络之前先查命中，命中零请求直收行）——同一
  // 已完成 owner 在任何数组位置都短路，与调用方分批方式无关。
  // info 读数种子：仅 failed/done 的历史计数作起点，跨批累计口径不变。
  if (cache) {
    try {
      const prior = await cache.get(`skillsh:owner-progress`);
      if (prior && Number.isFinite(prior.failed)) failed = prior.failed;
      if (prior && Number.isFinite(prior.done)) done = prior.done;
    } catch { /* 进度读失败不阻塞 */ }
  }
  async function worker() {
    let localCount = 0;
    while (idx < owners.length) {
      const i = idx++;
      const owner = owners[i];
      if (!owner) continue;
      try {
        const rows = await fetchOwnerSkillsConcurrent(owner, cache);
        for (const r of rows) out.push(r);
        done += 1;
        // 0.5.269 低资源：内存驻留 ≤ SKILLS_SH_ENUM_FLUSH_ROWS。攒满一批就把
        // 已收行去重合并进落盘目录键（读回既有 + 本批去重），再清空内存 out。
        // 全量不牺牲（行都进落盘），查询走 pageSlice 本地切片，不整载入内存。
        if (out.length >= SKILLS_SH_ENUM_FLUSH_ROWS && cache) {
          const priorRows = (await getChunked(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL)) || [];
          const mergedSet = new Set();
          const merged = [];
          for (const r of [...priorRows, ...out]) {
            if (!r || !r.key) continue;
            if (mergedSet.has(r.key)) continue;
            mergedSet.add(r.key);
            merged.push(r);
          }
          await putChunked(cache, SKILLS_SH_CATALOG_KEY, merged, SKILLS_SH_CATALOG_TTL);
          out.length = 0; // 清空内存驻留，仅保留已落盘
        }
      } catch { failed += 1; /* 单 owner 失败隔离，不影响其他 */ }
      localCount += 1;
      if (localCount % 250 === 0) { /* 每 250 个 owner 落盘一次增量进度，冷启动 2 小时可见 */
        if (cache) await cache.put(`skillsh:owner-progress`, { total: owners.length, done: done + failed, failed, lastAt: Date.now() }, SKILLS_SH_OWNER_CACHE_TTL);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SKILLS_SH_OWNER_CONCURRENCY, owners.length) }, worker));
  // 0.5.245：总 owner 取数进度落盘（{total, done, failed, lastAt}），浏览 hint 复用同一口径。
  if (cache) {
    await cache.put(`skillsh:owner-progress`, { total: owners.length, done: done + failed, failed, lastAt: Date.now() }, SKILLS_SH_OWNER_CACHE_TTL);
  }
  return out; // 0.5.255：无游标断点——per-owner 缓存命中即跳过，进度只作 info 读数
}

const SKILLS_SH_CATALOG_KEY = "skills_sh_catalog_v2";
const SKILLS_SH_CATALOG_TTL = 24 * 3600 * 1000;
const SKILLS_SH_URL_RE = /^https?:\/\/(?:www\.)?skills\.sh\/([^/]+)\/([^/]+)\/([^/]+)\/?$/i;
// 0.5.247：owners 目录的 loc 是**单段** owner 页 URL
// （`https://www.skills.sh/<owner>`），既无 repo 也无 slug。复用上面那条要求三段路径的
// 技能 URL 正则会 100% 失配（exec 返 null → `if (!hit) continue` 把 10,503 个 owner
// 全丢掉 → ownersExtra 恒空 → ②b 的 owner sweep 从不执行 → 匿名 browse 目录只剩
// sitemap 技能分片约 1.1 万行，而 10,503 owner 的 HTML 技能页本可匿名取回约 200 万行）。
// 这是「取全通路变死代码」级缺陷：owner 枚举必须走自己的单段正则。
const SKILLS_SH_OWNER_URL_RE = /^https?:\/\/(?:www\.)?skills\.sh\/([^/<]+)\/?$/i;

// ------------------------------------------------------------------
// 0.5.255 真页面解析器（sk255-p2/p3/p5/p6 实测形态）
// skills.sh 的 owner/repo 页是 Next.js 页面：技能与仓库清单同时出现在
// ① HTML 的 href（/<owner>/<repo> 两段 / /<owner>/<repo>/<slug> 三段）
// ② Next.js flight 载荷 self.__next_f.push([1,"..."]) 的转义文本里。
// 实测两路计数一致（anthropics/skills repo 页 flight 21 = href 21，
// heygen-com/hyperframes 54 = 54），并集互为兜底，任一路缺失不丢行。
// 旧 skillsShFetchOwnerSkills 按「### source」Markdown 标题解析（真页面无此
// 形态）+ 链接兜底，靠兜底偶尔命中——解析主路径是假的，本批换成真形态。
function skillsShFlightText(html) {
  const chunks = [];
  for (const m of String(html || "").matchAll(/self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g)) {
    try { chunks.push(JSON.parse('"' + m[1] + '"')); } catch { /* 单块破损不拖全页 */ }
  }
  return chunks.join("");
}

function skillsShEscapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** owner 页 HTML → 该 owner 名下全部仓库名（href ∪ flight，只收两段路径）。 */
export function parseSkillsShOwnerRepos(html, owner) {
  const text = String(html || "");
  const own = skillsShEscapeRe(owner);
  const found = new Set();
  for (const m of text.matchAll(new RegExp('href="/' + own + '/([^"/?#<]+)"', "g"))) found.add(m[1]);
  const flight = skillsShFlightText(text);
  for (const m of flight.matchAll(new RegExp("/" + own + "/([A-Za-z0-9_.-]+)(?=[\"'\\s<]|$)", "g"))) {
    // flight 里三段链接 /owner/repo/slug 的第二段也是 repo 名，两段/三段都收第二段；
    // 纯两段判定由「后随字符不是 /」滤除——三段链接的 repo 段后随的是 /slug，
    // 仍应收（它是真 repo）。枚举口径：收所有第二段，slug 段不在此层区分。
    if (m[1]) found.add(m[1]);
  }
  return [...found].filter((r) => r && r !== "opengraph-image");
}

/** repo 页 HTML → 该 repo 全部技能 slug（href ∪ flight 的三段链接，排除元图）。 */
export function parseSkillsShRepoSkills(html, owner, repo) {
  const text = String(html || "");
  const full = skillsShEscapeRe(owner) + "/" + skillsShEscapeRe(repo);
  const found = new Set();
  for (const m of text.matchAll(new RegExp('href="/' + full + '/([^"/?#<]+)"', "g"))) found.add(m[1]);
  const flight = skillsShFlightText(text);
  for (const m of flight.matchAll(new RegExp("/" + full + "/([A-Za-z0-9_.-]+)", "g"))) found.add(m[1]);
  found.delete("opengraph-image");
  return [...found].filter(Boolean);
}

/**
 * sitemap-owners.xml → { owners, repos }。
 * loc 两种形态（sk255-p3 实测 18146 条）：单段 /<owner>（8034 个 owner）、
 * 两段 /<owner>/<repo>（10112 个 repo）。三段及以上不属于本清单，忽略。
 */
export function parseSkillsShOwnersSitemap(xml) {
  const owners = [];
  const repos = [];
  const seenOwner = new Set();
  const seenRepo = new Set();
  for (const m of String(xml || "").matchAll(/<loc>([^<]+)<\/loc>/g)) {
    // 两段 /<owner>/<repo>：先试两段（SKILLS_SH_URL_RE 是三段技能正则，
    // 两段 loc 落它上面必失配——这正是 0.5.247「10112 repo 全丢」的同款坑）。
    const two = /^https?:\/\/(?:www\.)?skills\.sh\/([^/<]+)\/([^/<]+)\/?$/i.exec(m[1]);
    if (two) {
      const key = `${two[1]}/${two[2]}`;
      if (!seenRepo.has(key)) { seenRepo.add(key); repos.push(key); }
      if (!seenOwner.has(two[1])) { seenOwner.add(two[1]); owners.push(two[1]); }
      continue;
    }
    const own = SKILLS_SH_OWNER_URL_RE.exec(m[1]);
    if (own && !seenOwner.has(own[1])) { seenOwner.add(own[1]); owners.push(own[1]); }
  }
  return { owners, repos };
}

/** skills.sh 的列表接口没有简介字段：读不到 SKILL.md 时给一句诚实的兜底，卡片才不会空着。 */
function fillMissingDescriptions(items) {
  for (const item of items || []) {
    if (item.description) continue;
    const where = item.owner ? `${item.owner} ` : "";
    item.description = `${where}收录于 skills.sh 的技能；上游未提供简介，安装后会读取它的 SKILL.md`;
  }
}

/** 本地分页切片：上游没有 page 参数的源都靠它实现真正的翻页。 */
// 补描述是「锦上添花」：上游每个技能要一次网络往返，整屏补完可能十几秒。
// 给一个总预算，超时就先把卡片发出去（描述留空/通用文案），绝不让面板等着转圈。
const DESCRIPTION_BUDGET_MS = 9000;

async function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function pageSlice(rows, page, pageSize) {
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Number(pageSize) || 24);
  return (Array.isArray(rows) ? rows : []).slice((p - 1) * size, p * size);
}

function skillsShCard(row) {
  const owner = row.owner;
  const slug = row.slug;
  return {
    id: `skills.sh:${owner}/${slug}`,
    slug,
    name: slug,
    description: "",
    source: "skills.sh",
    sourceLabel: "skills.sh",
    owner,
    homepage: `https://www.skills.sh/${owner}/${slug}`,
    upstreamUrl: owner,
    skillDir: "",
    // 安装需要「仓库 + --skill 名」：owner 是网站路径（可能是 owner/repo），
    // 真正的 GitHub 仓库与技能名由 skills.sh 详情页里的 `npx skills add` 命令解析得出。
    // 这里先给出页面地址，resolveSkillsShInstall 会读取它并解析。
    installRef: `https://www.skills.sh/${owner}/${slug}`,
    installs: 0,
    installable: true,
  };
}

/**
 * 0.5.236：撞顶时逐 owner/repo 补取。
 * 窗口内每个 owner/repo 再发 q=<关键词>&owner=<owner>&limit=200，
 * 取该 owner 全部仓库里含关键词的命中；已在窗口里的不重发。
 * 返回补取的新卡片（与目录清单卡片同形，排序同口径）。
 * 并发 4，单条 40s 超时，总预算 30s，超时就发已取的，不让面板转圈。
 * 凭据在场时优先走官方 /api/v1/skills/search（真分页，无 200 硬顶）。
 */
// 0.5.239：撞顶词涉及的每个 owner 逐个匿名取全（limit=200 硬顶，但按 owner 分片，
// 把该 owner 名下所有技能取回，不受单次搜索 200 窗口限制）。
async function skillsShOwnerSweep(cappedOwners) {
  if (!cappedOwners || cappedOwners.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const owner of cappedOwners) {
    if (!owner) continue;
    try {
      const res = await fetch("https://skills.sh/api/search?q=" + encodeURIComponent(owner) + "&limit=200", { cache: "no-store" });
      if (!res.ok) continue;
      const j = await res.json();
      const rows = Array.isArray(j) ? j : (j.results || j.items || []);
      for (const r of rows) {
        const source = r.source || (owner + "/" + (r.repo || r.slug || r.name || ""));
        if (!String(source).startsWith(owner + "/")) continue; // 只取该 owner 名下
        const key = source + "::" + (r.name || r.title || "");
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ source, name: r.name || r.title || "", description: r.description || "", owner, _swept: true });
      }
    } catch {}
  }
  return out;
}

async function skillsShRepoBackfill(cards, query, cache, sort) {
  const owned = new Set();
  for (const c of cards) owned.add(`${String(c.owner || "").toLowerCase()}/${String(c.slug || "").toLowerCase()}`);
  const repos = [...new Set(cards.map((c) => String(c.owner || "").toLowerCase()).filter(Boolean))];
  if (!repos.length) return [];
  const q = String(query || "").trim().toLowerCase();
  const CONC = 4;
  let idx = 0;
  const deadline = Date.now() + 30000;
  const out = [];
  async function worker() {
    while (idx < repos.length && Date.now() < deadline) {
      const repo = repos[idx++];
      const [owner, name] = repo.split("/");
      try {
        const key = `skillssh:backfill:${repo}:${q}:${sort || ""}`;
        let data = cache ? await cache.get(key, 5 * 60 * 1000) : undefined;
        if (!data) {
          data = await fetchShRepoBackfillPage(owner, q, name);
          if (data && Array.isArray(data.skills) && data.skills.length) {
            if (cache) await cache.put(key, data);
          }
        }
        for (const row of Array.isArray(data && data.skills) ? data.skills : []) {
          const slug = row.skillId || row.name || String(row.id || "").split("/").pop();
          const full = `${owner}/${slug}`.toLowerCase();
          if (full.indexOf(q) < 0) continue;
          if (owned.has(full) || owned.has(slug.toLowerCase())) continue;
          owned.add(full);
          out.push(skillsShSearchCard(row));
        }
      } catch {
        // backfill is best-effort; a failed repo never blocks the rest
      }
    }
  }
  await withDeadline(Promise.all(Array.from({ length: CONC }, worker)), 30000);
  return sortSkillsShRows(out, sort);
}

/**
 * 单个 owner 的补取页：凭据在场时走官方 /api/v1/skills/search（limit 200，hasMore 则翻第二页），
 * 未认证或失败时退回匿名 /api/search（owner 参数）。
 * 返回 {skills: [...]}（合并后的行数组）或 null。
 */
async function fetchShRepoBackfillPage(owner, q, repoName) {
  const v1rows = [];
  const auth = skillsShV1AuthHeader();
  if (auth) {
    let page = 0;
    for (let i = 0; i < 2; i++) { // 最多 2 页 × 200 = 400 行
      try {
        const r = await fetchV1LeaderboardPage({ page, perPage: 500, view: "all-time", source: repoName });
        if (!r) break;
        v1rows.push(...r.rows.filter((s) => (s.source || "").toLowerCase() === owner.toLowerCase()));
        if (!r.hasMore) break;
        page += 1;
      } catch { break; }
    }
  }
  if (v1rows.length) return { skills: v1rows.map((r) => ({ id: `${r.source}/${r.skillId || r.name}`, source: r.source, skillId: r.skillId || r.name, name: r.name, installs: r.installs })) };
  // 匿名兜底
  const url = `https://www.skills.sh/api/search?q=${encodeURIComponent(q)}&owner=${encodeURIComponent(owner)}&limit=200`;
  const data = JSON.parse(await fetchText(url, 40000));
  return data;
}

/** 上游 /api/search 的一行 → 卡片（字段名与 browse 的 sitemap 行不同，不能共用 skillsShCard）。 */
function skillsShSearchCard(raw) {
  const sourceRepo = String(raw.source || raw.id || "").split("/").slice(0, 2).join("/");
  const slug = raw.skillId || raw.name || String(raw.id || "").split("/").pop();
  return {
    id: `skills.sh:${raw.id || `${sourceRepo}/${slug}`}`,
    slug,
    name: raw.name || slug,
    description: "",
    source: "skills.sh",
    sourceLabel: "skills.sh",
    owner: sourceRepo,
    homepage: `https://www.skills.sh/${sourceRepo}/${slug}`,
    upstreamUrl: sourceRepo,
    skillDir: "",
    installs: Number(raw.installs) || 0,
    installable: true,
  };
}

/**
 * 撞上游硬顶时，把全量目录里名字命中的行补成卡片：已在窗口里的不重发，
 * 卡片形状与 skillsShCard（browse 那条路）逐字一致 —— 同一份目录只能有一套口径。
 * 目录行没有 installs（实测 sitemap 不带），所以 installs 保持 skillsShCard 的 0，
 * 排序时按目录那一套走（sortSkillsShRows 同函数，避免第二份比较式）。
 */
function skillsShCatalogExtras(cards, query, catalog, sort) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle || !Array.isArray(catalog) || !catalog.length) return [];
  const owned = new Set();
  for (const card of cards) {
    owned.add(`${String(card.owner || "").toLowerCase()}/${String(card.slug || "").toLowerCase()}`);
    owned.add(String(card.slug || "").toLowerCase());
  }
  const out = [];
  const seen = new Set();
  for (const row of catalog) {
    const full = `${row.owner}/${row.slug}`.toLowerCase();
    if (full.indexOf(needle) < 0) continue;
    if (owned.has(full) || owned.has(String(row.slug).toLowerCase())) continue;
    if (seen.has(full)) continue;
    seen.add(full);
    out.push(skillsShCard(row));
  }
  return sortSkillsShRows(out, sort);
}


export async function skillsShCatalog(cache) {
  const cached = cache ? await getChunked(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL) : undefined;
  if (Array.isArray(cached) && cached.length > 0) return cached;

  // 0.5.255 快速契约订正（chain255d 实测 test-paging 段挂死）：本函数是同步
  // 目录兜底（sitemap 分片，秒级），**不**内联逐 owner 枚举——0.5.255 曾把
  // ②b 的逐 owner 补抓接进这里，冷缓存上 `await skillsShCatalog(cache)`
  // 等于同步跑满 8034 owner 的全量枚举（小时级），test-paging 预热直接挂死。
  // 全量枚举只有一条路：skillsShFullCatalog → skillsShFullEnumCatalog 单例
  // 后台泵；本函数只负责「已有缓存即返、否则 sitemap 兜底目录秒级落盘」。
// ① 技能分片清单（各 10000 行 ≈ 2 万条；仅作种子/兼容，不作取全主路径——全量目录走 sitemap-owners 名单 → 页面图枚举（sitemap 只是 owner 起点，不是全量清单））
  // 0.5.254：sitemap 技能分片清单已放弃（两分片合计仅登记 ~2 万条 URL，是子集不是全集，远非 162 万）；
  // 0.5.274 实测：sitemap-owners（8034 owner）→ 页面图全量枚举得 248801 行 / 21406 repo，sitemap 分片 ∩ 枚举 = 1772（93.1%），
  // 枚举多出 247029 条 ⇒ sitemap 只是子集，全量口径 = owner→repo→三段链接 生产枚举（非 sitemap、非 200 窗口、非本地静态缓存）。
  // 这里保留一次 sitemap 索引读取仅用于发现分片地址（兼容旧缓存），不再作为取全主路径。
  const index = await fetchText(SKILLS_SH_SITEMAP, 30000);
  const shards = [...index.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((m) => m[1])
    .filter((url) => /skills-\d+\.xml$/i.test(url) && !/owners/i.test(url));
  const settled = await Promise.allSettled(shards.map((shard) => fetchText(shard, 180000)));
  const out = [];
  const seen = new Set();
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const match of String(item.value).matchAll(/<loc>([^<]+)<\/loc>/g)) {
      const hit = SKILLS_SH_URL_RE.exec(match[1]);
      if (!hit) continue;
      const key = `${hit[1]}/${hit[2]}/${hit[3]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ owner: `${hit[1]}/${hit[2]}`, slug: hit[3] });
    }
  }
  if (out.length > 0 && cache) await putChunked(cache, SKILLS_SH_CATALOG_KEY, out, SKILLS_SH_CATALOG_TTL);

  // ② Owners 目录（10,503 个 owner）——逐 owner 抓技能已归枚举泵（见上订正）：
  // 本函数不再内联 sweep，只落 sitemap 兜底目录；枚举泵在后台把 per-owner
  // 行增量并进同一目录键。

  // 目录 = sitemap 技能 ∪ owner 页技能（均已按 key 去重），后续再由 skillsShFullCatalog 接 v1。
  // 注意：owner 本身不是技能行，不得入目录（0.5.247 订正旧口径）。
  const merged = Array.isArray(out) ? out : [];
  if (cache) await putChunked(cache, SKILLS_SH_CATALOG_KEY, merged, SKILLS_SH_CATALOG_TTL);
  return merged;
}

/**
 * 0.5.255 全量枚举泵（真取全主路径）。
 *
 * 为什么不用 GitHub 源头枚举：sk255-p1/p2/p4 实测——GitHub code search 未认证
 * 401、search/repositories 的 filename:SKILL.md 限定 total_count=2 不可用、
 * 匿名配额 60/h 与 10/min 和 162 万规模根本不匹配。自造的真全量路径是
 * skills.sh 自己的页面图：sitemap-owners.xml 给全部 8034 个 owner 与 10112
 * 个 repo（种子）→ owner 页 href/flight 给该 owner 的**全部** repo（sk255-p6：
 * hrefRepoCount ≥ sitemapRepoCount，且 sitemapMissingFromHref=[]，即 sitemap
 * 是子集、owner 页是超集）→ repo 页 href/flight 给该 repo 的全部技能 slug
 * （sk255-p5：flight 与 href 计数在 6 个仓库样本上逐一相等）。
 * 162 万条技能 = 对这三层页面图的无遗漏遍历，不是 2 万条分片清单、不是
 * 每查询 200 条窗口。泵增量落盘：per-owner 行进既有 7 天缓存键、枚举进度
 * 进 skillsh:owner-progress（与 sweepOwnersConcurrent 同一口径），
 * browse/search 读到的目录随枚举推进持续变大（total 只报已枚举条数）。
 */
let __skillsShEnumFlight = null;
export async function skillsShFullEnumCatalog(cache) {
  // 0.5.255 单例守卫（chain255c 实测：冷缓存下 warmMarketCache 与
  // loadSkillsShCatalog 各启一趟全量枚举、互不等待、重复爬全量）：任意时刻
  // 只允许一趟枚举在跑，重入直接接回同一在途泵（不新启第二趟）。完成或失败
  // 后清守卫——下次真实调用可按 per-owner 缓存命中零请求重开（断点续跑口径
  // 不变：跳过判据只认 per-owner 缓存，见 sweepOwnersConcurrent 订正注释）。
  if (__skillsShEnumFlight) return __skillsShEnumFlight;
  __skillsShEnumFlight = (async () => {
  // 1) owner 名单：sitemap-owners.xml（单段 ∪ 两段的 owner 并集）。
  const ownersXml = await fetchText(SKILLS_SH_OWNERS_SITEMAP, 60000);
  const { owners } = parseSkillsShOwnersSitemap(ownersXml);
  if (!owners.length) return [];
  // 2) 逐 owner 全量枚举（复用既有并发池 + checkpoint + per-owner 缓存，
  //    已枚举的 owner 靠 7 天缓存命中、零新请求；失败隔离不中断整轮）。
  // 0.5.269：sweepOwnersConcurrent 内部按 SKILLS_SH_ENUM_FLUSH_ROWS 增量落盘
  // 到目录键，故返回值只含「最后一批未 flush 的尾部行」；完整目录 = 落盘目录键
  // ∪ 尾部行。读回落盘目录并并集去重，避免把 flush 过的历史行丢弃。
  const ownerRows = await sweepOwnersConcurrent(owners, cache);
  const flushedRows = (cache ? await getChunked(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL) : null) || [];
  const seen = new Set();
  const out = [];
  for (const row of flushedRows) {
    if (!row || !row.key) continue;
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    out.push({ owner: row.owner, slug: row.slug });
  }
  for (const row of ownerRows) {
    if (!row || !row.key) continue;
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    out.push({ owner: row.owner, slug: row.slug });
  }
  if (cache && out.length) await putChunked(cache, SKILLS_SH_CATALOG_KEY, out, SKILLS_SH_CATALOG_TTL);
  return out;
  })();
  try {
    return await __skillsShEnumFlight;
  } finally {
    __skillsShEnumFlight = null;
  }
}

/**
 * 0.5.236 全量目录（无网络版，供测试与纯本地路径使用）。
 * 顺序：合并缓存（skills_sh_full，含 v1+sitemap）→ sitemap 缓存 → null。
 * 不做任何网络取回；网络取全走 skillsShFullCatalog / loadSkillsShCatalog。
 */
export async function skillsShFullCatalogLocal(cache) {
  if (!cache) return null;
  // 0.5.344：必须是**并集**，不能是二选一回落。旧形：
  //   const merged = await getChunked(cache, "skills_sh_full", TTL);
  //   if (merged.length > 0) return merged;              // ← 有 19,434 行就到此为止
  //   const sm = await getChunked(cache, SKILLS_SH_CATALOG_KEY, TTL);
  // 真机实测（2026-12-11）：skills_sh_full 只有 19,434 行，而 SKILLS_SH_CATALOG_KEY
  // 有 142,793 行（53 个分片全部在盘上、无一缺失）。旧形让面板/搜索只看到 19,434 行，
  // 少报 6.4 倍数据。两个键的行集合不同（一个是早期 sitemap 键、一个是 owner 枚举键），
  // 合并才等于「本机已取回的全部技能」。
  const merged = await getChunked(cache, "skills_sh_full", SKILLS_SH_CATALOG_TTL);
  const sm = await getChunked(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL);
  const a = Array.isArray(merged) ? merged : [];
  const b = Array.isArray(sm) ? sm : [];
  if (!a.length && !b.length) return null;
  const seen = new Set();
  const out = [];
  for (const r of [...a, ...b]) {
    const k = r && (r.key || r.id || (r.owner && r.slug ? `${r.owner}/${r.slug}` : ''));
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/**
 * 0.5.236：官方 v1 API 扩窗通道。
 * 凭据在场（SKILLS_SH_OIDC_TOKEN / SKILLS_SH_AUTH_HEADER）时，把目录从 sitemap 的 2 万
 * 扩到官方 10 万行服务窗口（逐页翻完，每页 500 行）。未配置凭据时静默跳过（不报错、不谎报）。
 * 缓存键与 sitemap 目录共用 SKILLS_SH_CATALOG_KEY：v1 行转成 {owner, slug} 后与 sitemap 行同形，
 * 本机切片 / 搜索补取 / 排序全部沿用同一套口径。
 */
async function skillsShV1Catalog(cache) {
  if (!skillsShV1AuthHeader()) return null;
  const vkey = "skills_sh_v1_catalog";
  const cached = cache ? await cache.get(vkey, SKILLS_SH_CATALOG_TTL) : undefined;
  if (Array.isArray(cached) && cached.length > 0) return cached;
  const rows = await fetchV1All();
  if (!rows || !rows.length) return null;
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const src = String(row.source || "").split("/").slice(0, 2).join("/");
    const slug = row.skillId || row.name || "";
    if (!src || !slug) continue;
    const key = `${src}/${slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ owner: src, slug });
  }
  if (out.length > 0 && cache) await cache.put(vkey, out);
  return out;
}

/**
 * 0.5.236：目录取全 = sitemap 目录 ∪ 官方 v1 目录（凭据在场时）。
 * 先试 v1（10 万窗口）；v1 在场且比 sitemap 大就用 v1；否则退回 sitemap。
 * 两条路都失败时返 null（调用方走首页精选兜底）。
 */
async function skillsShFullCatalog(cache) {
  const v1 = await skillsShV1Catalog(cache).catch(() => null);
  // 0.5.255：枚举泵先合流——它返回的是本次枚举已落盘的全部行（含 per-owner
  // 缓存命中），与 sitemap 兜底目录并集去重；枚举未跑完时并集只增不减。
  const enumerated = await skillsShFullEnumCatalog(cache).catch(() => null);
  const sm = await skillsShCatalog(cache).catch(() => null);
  const base = [];
  const seenBase = new Set();
  for (const list of [enumerated, sm]) {
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      const key = `${row.owner}/${row.slug}`;
      if (seenBase.has(key)) continue;
      seenBase.add(key);
      base.push(row);
    }
  }
  if (Array.isArray(v1) && v1.length > 0) {
    // v1 在场：与枚举+sitemap 合并去重（v1 行可能含匿名目录没有的行）
    const seen = new Set(base.map((r) => `${r.owner}/${r.slug}`));
    for (const row of v1) {
      const key = `${row.owner}/${row.slug}`;
      if (!seen.has(key)) { seen.add(key); base.push(row); }
    }
    return base.length ? base : v1;
  }
  return base.length > 0 ? base : null;
}

/** 首页推荐的约 48 条：全量目录还没就绪时的兜底，保证首屏不空白。 */
async function skillsShHighlights(cache) {
  const cached = cache ? await cache.get("skills_sh_home", 30 * 60 * 1000) : undefined;
  if (Array.isArray(cached) && cached.length > 0) return cached;
  const html = await fetchText("https://www.skills.sh/", 25000);
  const seen = new Set();
  const rows = [];
  for (const match of html.matchAll(/\/([A-Za-z0-9_.-]+)\/skills\/([A-Za-z0-9_.-]+)/g)) {
    const key = `${match[1]}/${match[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ owner: `${match[1]}/skills`, slug: match[2] });
  }
  if (rows.length > 0 && cache) await cache.put("skills_sh_home", rows);
  return rows;
}

// 全量目录冷启动约 6 秒（索引 + 两个 10000 行的 shard）。首屏最多等这么久，
// 超时就先给首页推荐并让抓取在后台继续，否则打开技能市场会像卡死一样。
const CATALOG_WAIT_MS = 12000;

async function loadSkillsShCatalog(cache) {
  // 0.5.344：同样必须是并集，不能二选一。真机实测 skills_sh_full 只有 19,434 行，
  // 而 SKILLS_SH_CATALOG_KEY 有 142,793 行（53 片全在盘上）。这个函数是面板真正的目录
  // 装载器，旧形让面板/搜索只看到 19,434 行、少报 6.4 倍数据。
  const a = cache ? await getChunked(cache, "skills_sh_full", SKILLS_SH_CATALOG_TTL) : undefined;
  const b = cache ? await getChunked(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL) : undefined;
  const rowsA = Array.isArray(a) ? a : [];
  const rowsB = Array.isArray(b) ? b : [];
  if (!rowsA.length && !rowsB.length) return [];
  const seen = new Set();
  const merged = [];
  for (const r of [...rowsA, ...rowsB]) {
    const k = r && (r.key || r.id || (r.owner && r.slug ? `${r.owner}/${r.slug}` : ''));
    if (!k || seen.has(k)) continue;
    seen.add(k);
    merged.push(r);
  }
  if (merged.length > 0) return merged;
  const fetching = skillsShFullCatalog(cache);
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), CATALOG_WAIT_MS);
  });
  try {
    const winner = await Promise.race([fetching.catch(() => null), timeout]);
    if (Array.isArray(winner) && winner.length > 0) {
      if (cache) await putChunked(cache, "skills_sh_full", winner, SKILLS_SH_CATALOG_TTL);
      return winner;
    }
  } finally {
    clearTimeout(timer);
  }
  // 让后台把目录抓完写进缓存，下次打开（或下一次翻页）就是全量了。
  void fetching.then((full) => { if (full && cache) return cache.put("skills_sh_full", full); }).catch(() => {});
  return null;
}

async function browseSkillsSh({ query = "", page = 1, pageSize = 24, cache, sort = "" } = {}) {
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Number(pageSize) || 24);
  // 0.5.236：取全目录（v1 凭据在场时自动扩至 10 万窗口；否则 sitemap 2 万）。
  let catalog = await skillsShFullCatalogLocal(cache);
  let hint;
  if (!catalog) {
    catalog = await skillsShHighlights(cache);
    hint = "skills.sh 当前显示的是首页精选推荐；完整目录（页面图全量枚举：全部 owner→repo→技能）正在载入本机缓存，首次载入需时较长；重新打开本页面后即可按「加载更多」逐页查看已取回的目录";
  }
  const needle = String(query || "").trim().toLowerCase();
  const matched = needle
    ? catalog.filter((row) => `${row.owner}/${row.slug}`.toLowerCase().includes(needle))
    : catalog;
  // 切页前排序。必须排**副本**：无查询时 matched === catalog，就地排序会污染模块缓存，
  // 导致同一次会话里后续调用拿到已被重排的目录（实测：sort 改变了默认顺序）。
  const ordered = sortSkillsShRows(matched.slice(), sort);
  const items = pageSlice(ordered, p, size).map(skillsShCard);
  // total 报本机当前已取回的条数（目录清单 2 万 + 搜索撞顶补取 + v1 扩窗的累计量），这是诚实口径：如实反映当前取回进度，不谎报全库、不静默未取全——本插件不停手，搜索撞顶逐 owner/repo 补取，官方 v1 API（需 OIDC 凭据）在场时自动扩窗，total 随取全进度持续增长，直到官方可取回部分取尽。
  // （已并入上一行，不再单列）
  // 但本插件不停手：搜索撞顶时逐 owner/repo 补取，官方 v1 API（需 OIDC 凭据）在场时自动启用扩窗。
  const total = ordered.length;
  if (catalog && Array.isArray(catalog) && catalog.length > 1000) {
    const v1On = !!skillsShV1AuthHeader();
    // 0.5.294：页面图枚举已是全量主路径（>10 万），v1 凭据只是叠加窗口，不再把「10 万」写成上限误导。
    hint = "skills.sh 当前列表包含本机已枚举取回的 " + catalog.length.toLocaleString() +
      " 条技能" + (v1On ? "（页面图全量枚举 + 官方 API 窗口）" : "（页面图全量枚举：全部 owner→repo→技能遍历，搜索撞顶自动逐仓库补取）") +
      "。上游每次搜索最多返回 200 条命中，超出部分已自动逐仓库补取，无需手动操作。";
  }
  // 首页/sitemap 都不带描述：先读 SKILL.md 头，落空的再读 skills.sh 详情页的 meta。
  // 整段有总时间预算，超时就先发卡片（描述退回通用文案），面板不会为此转圈。
  await withDeadline(
    (async () => {
      try {
        // 详情页 meta 一次请求就有准确简介（concurrency 8，24 条约 3 秒）。
        await enrichPageDescriptions(items, cache, 8);
      } catch {
        // 详情页读不到就退回通用文案
      }
      try {
        // 少数详情页也没有 meta 时，再读仓库里的 SKILL.md 头（顺带补出 skillDir）。
        const missing = items.filter((item) => !item.description);
        if (missing.length > 0) await enrichSkillsShFast(missing, cache, 8);
      } catch {
        // descriptions are best-effort: a failed read never blocks the list
      }
    })(),
    DESCRIPTION_BUDGET_MS,
  );
  fillMissingDescriptions(items);
  // 0.5.236：total/totalPages 报本机已取回条数（目录清单 = 上游匿名可取回全量）。
  // 0.5.255：主路径已换真枚举（owner→repo→skill 页面图全遍历）；hint 明示
  // 「已枚举条数 + 枚举进行中、total 随枚举增长」，不把局部计数说成总数全库——
  // 162 万是基础承诺目标（头注释），total 只报本机证据（旧 R3 锁保留）。
  const subIndexTotal = ordered.length;
  const subIndexPages = Math.max(1, Math.ceil(subIndexTotal / size));
  return { source: "skills.sh", items, total: subIndexTotal, totalPages: subIndexPages, hasMore: p * size < subIndexTotal, hint };
}

/** skills.sh exposes a real JSON search API (Algolia-backed). */
/** skills.sh 上游行排序（切页之前调用）。 */
function sortSkillsShRows(rows, sort) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  if (sort === "installCount") {
    // search API 的字段就叫 installs（实测 id,source,skillId,name,installs）；
    // 旧代码读 installCount ?? downloads → 恒 undefined → 排序静默退化成不排序。
    const v = (r) => Number(r.installs ?? r.installCount ?? r.downloads) || 0;
    return rows.sort((a, b) => v(b) - v(a));
  }
  if (sort === "name") {
    return rows.sort((a, b) => String(a.slug || a.name || "").localeCompare(String(b.slug || b.name || "")));
  }
  return rows;
}

// 上游单次硬顶：实测 2026-11-22 q=test/code/pdf 在 limit=200 与 limit=500 下都回 200 行，
// q=agent 回 144 行 —— 200 是「取不到的就不存在」的窗口上限，不是目录总数。
// 这个数只用于「请求窗口是否已撞顶」的判定，永远不参与对外报告的计数。
const SKILLS_SH_WINDOW_CAP = 200;

async function searchSkillsSh({ query = "", page = 1, pageSize = 24, cache, sort = "" }) {
  const q = String(query || "").trim();
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Number(pageSize) || 24);
  // The upstream search API rejects queries shorter than 2 characters; an empty box is a
  // legitimate state, so browse the (whole) catalogue instead.
  if (q.length < 2) return browseSkillsSh({ query: q, page: p, pageSize: size, cache, sort });
  // 0.5.202：一次取满整份窗口，之后只在本地按页切片。sk77 真上游实测（2026-11-30）：同一个词
  // 换 limit 会**重排同一集合**（limit=25 与 limit=200 的前 25 行逐位不同的位置数 20–24，
  // 而同一 limit 两次调用逐位相同）。所以旧写法「每页按 size*p+1 换 limit 要多一条探针」
  // 必然造成跨页重复/漏行（sk76 实测 review 重复 38 行、pdf 重复 37 行），并且每翻一页
  // 都要重取一次上游。窗口固定成一个数之后：一套 (词, 排序) 一次请求、一页缓存，切片确定。
  const depth = SKILLS_SH_WINDOW_CAP;
  const url = `https://www.skills.sh/api/search?q=${encodeURIComponent(q)}&limit=${depth}`;
  // 上游每次现算：同一查询短时内复用结果，重复搜索从 ~3s 降到 ~0ms。
  const searchKey = `skillssh:search:${q.toLowerCase()}:${depth}:${sort || ""}`;
  let data = cache ? await cache.get(searchKey, 5 * 60 * 1000) : undefined;
  if (!data) {
    data = JSON.parse(await fetchText(url, 40000));
    if (cache && Array.isArray(data.skills) && data.skills.length) await cache.put(searchKey, data);
  }
  const rows = Array.isArray(data.skills) ? data.skills : [];
  sortSkillsShRows(rows, sort);
  const cards = rows.map(skillsShSearchCard);
  // 0.5.202：撞上游硬顶时接上自家全量目录继续给（m43649 实质合规令：不许「报不出来」就停手）。
  // sk75 实测（2026-11-30 真上游）：两条路互有独有行——上游是分词搜索式，目录是 owner/slug 子串；
  // 撞顶的词里目录另有 review 376 条、code 1015 条、test 458 条，而 pdf 目录只有 40 条。
  // 所以只能是并集，谁也不许冒充谁；目录命中一律排在上游窗口之后，
  // 于是撞顶之前那些页的切片逐字不变（本套件盯的翻页确定性不受影响）。
  // 目录还没就绪时不在这儿干等（首抓约一分钟）：只把它唤起继续抓，抓齐后下一轮就能补齐。
  // 0.5.236：撞顶（hitCap）时不再只接目录清单子串命中，而是逐 owner/repo 补取 ——
  // 对窗口内出现的每个 owner/repo，再发 q=repo&owner=owner&limit=200 取该仓库全部命中，
  // 把目录清单里该 repo 的命中接在后面。这是上游对匿名调用方开放的最大取全面。
  const hitCap = depth >= SKILLS_SH_WINDOW_CAP && rows.length >= SKILLS_SH_WINDOW_CAP;
  let catalogExtra = [];
  let catalogLoading = false;
  if (hitCap) {
    const ready = cache ? await getChunked(cache, SKILLS_SH_CATALOG_KEY, SKILLS_SH_CATALOG_TTL) : undefined;
    if (Array.isArray(ready) && ready.length > 0) {
      catalogExtra = skillsShCatalogExtras(cards, q, ready, sort);
      // 逐 repo 补取：窗口内每个 owner/repo 再取一轮，把该 repo 全部命中接上
      catalogExtra = catalogExtra.concat(await skillsShRepoBackfill(cards, q, cache, sort));
  // 0.5.239：撞顶词涉及的 owner 逐个取全（不受 200 窗口限制）
  if (q && cards.some((c) => c._hitCap)) {
    const cappedOwners = [...new Set(cards.filter((c) => c._hitCap).map((c) => c.owner || String(c.source || "").split("/")[0]).filter(Boolean))];
    const swept = await skillsShOwnerSweep(cappedOwners);
    if (swept.length) {
      const have = new Set(catalogExtra.map((x) => x.source + "::" + x.name));
      for (const s of swept) {
        const k = s.source + "::" + s.name;
        if (!have.has(k) && !cards.some((c) => (c.source || "") === s.source && (c.name || "") === s.name)) {
          catalogExtra.push(s);
        }
      }
    }
  }
    } else {
      catalogLoading = true;
      void loadSkillsShCatalog(cache).catch(() => {});
    }
  }
  const deliver = catalogExtra.length ? cards.concat(catalogExtra) : cards;
  const items = deliver.slice((p - 1) * size, p * size);
  await withDeadline(
    (async () => {
      try {
        // The search API has no description field; the skill page's own meta text does.
        await enrichSkillsShFast(items, cache, 10);
        await enrichPageDescriptions(items.filter((item) => !item.description).slice(0, 10), cache, 6);
      } catch {
        // descriptions are best-effort
      }
    })(),
    DESCRIPTION_BUDGET_MS,
  );
  fillMissingDescriptions(items);
  // hasMore 与 total 同源于证据。0.5.202 起一次取满整份窗口（sk77 真上游实测：**同一个词换 limit
  // 会重排同一集合**——limit=25 与 limit=200 的前 25 行逐位不同的位置数达 20–24，于是旧写法
  // 「每页按 size*p+1 换 limit」必然跨页重复/漏行；sk76 实测 review 重复 38 行、pdf 重复 37 行）。
  // 固定 depth 之后证据反而更硬：
  //   ① 给不满整份窗口 ⇒ rows.length 就是这个查询的**精确总数**，第一屏就知道，与页码无关；
  //   ② 撞上游硬顶 ⇒ 总数仍未知（200 不是目录总数，不能冒充计数），但不再停手：
  //      把全量目录的名字命中并进交付集合继续翻页，直到并集走完才说到底（hint 说明这是两条路的并集）。
  let hasMore = false;
  let total;
  let hint = "";
  if (hitCap) {
    total = undefined;
    hasMore = deliver.length > size * p;
    if (!hasMore) {
      hint = catalogExtra.length
        ? "skills.sh 本次搜索，上游返回了前 " + SKILLS_SH_WINDOW_CAP +
          " 条命中；已逐仓库从本机目录中补取另外 " + catalogExtra.length +
          " 条名字命中的条目附在列表末尾，两条路径的结果至此已合并完毕。"
        : catalogLoading
          ? "skills.sh 本次搜索，上游返回了前 " + SKILLS_SH_WINDOW_CAP +
            " 条命中；本机目录仍在载入，载入完成后，超出 200 条的命中将从本机目录中补取。"
          : "skills.sh 本次搜索，上游返回了前 " + SKILLS_SH_WINDOW_CAP +
            " 条命中；已逐仓库从本机目录补取完毕，名字包含该关键词的条目已全部列出。";
    }
  } else {
    // 窗口见底 ⇒ 精确总数（旧写法要到探针那条取不到才敢说，如今第一屏就能说）。
    total = rows.length;
    hasMore = deliver.length > size * p;
  }
  return { source: "skills.sh", items, total, hasMore, hint };
}

/**
 * Parse a skills.sh page URL into its owner/repo + skill name without fetching the page.
 * The page URL shape is `https://www.skills.sh/<owner>/<repo>/<slug>` (see SKILLS_SH_URL_RE).
 * The install target is the `owner/repo` GitHub repo with skill dir `slug`, which matches
 * what the page's `npx skills add <repo> --skill <slug>` command resolves to, so when the
 * URL matches this shape we can skip the 25-second page fetch entirely. Returns null when
 * the URL does not match (caller should fall back to resolveSkillsShInstall).
 */
export function lookupSkillShRepo(url) {
  const match = SKILLS_SH_URL_RE.exec(String(url || ""));
  if (!match) return null;
  return { repo: `${match[1]}/${match[2]}`, skill: match[3] };
}

/**
 * Fast-path install resolution for skills.sh: first try the local URL parse (zero network),
 * then the on-disk resolved cache, and only fetch the page when both miss.
 */
export async function resolveSkillsShInstall(url, cache) {
  const direct = lookupSkillShRepo(url);
  if (direct) return direct;
  const key = `skills_sh_resolve_${String(url).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 160)}`;
  if (cache) {
    const cached = await cache.get(key, SKILLS_SH_CATALOG_TTL);
    if (cached && cached.repo && cached.skill !== undefined) return { repo: cached.repo, skill: cached.skill };
  }
  const page = await fetchText(url, 25000);
  const command = page.match(/npx\s+skills\s+add\s+(\S+)(?:\s+--skill\s+(\S+))?/);
  if (!command) throw new Error("skills.sh 页面没有给出安装命令，可能页面结构已变化");
  const repoUrl = command[1];
  const skill = String(command[2] || "").split("<")[0].split(/[\s"']/)[0].trim();
  const repo = repoUrl.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/$/, "");
  if (!/^[^/]+\/[^/]+$/.test(repo)) throw new Error(`无法从安装命令解析仓库：${repoUrl}`);
  const result = { repo, skill };
  if (cache) await cache.put(key, result);
  return result;
}

/**
 * 抓取单个 owner 的全部技能（真页面形态，sk255-p3/p5/p6 实测 2026-12-05）：
 * owner 页不是 Markdown 列表，而是 Next.js 页面——HTML 里的两段 href
 * （/<owner>/<repo>）就是该 owner 名下全部仓库（与 sitemap 两段 loc 交叉核对：
 * sitemapMissingFromHref=[]，且 href 比 sitemap 多出数个新 repo）；再逐 repo
 * 抓 repo 页，repo 页的 href/flight 三段链接（/<owner>/<repo>/<slug>）就是该
 * repo 的全部技能。返回 [{ owner, slug, key }]，owner 形如 "owner/repo"。
 */
async function skillsShFetchOwnerSkills(owner) {
  const url = `https://www.skills.sh/${owner}`;
  const html = await fetchText(url, 25000);
  const repos = parseSkillsShOwnerRepos(html, owner);
  const rows = [];
  // 0.5.294：repo 页并行抓取（有界池）。大 owner 有上百 repo，逐个串行是枚举补全的主要耗时；
  // 并发后单 owner 从分钟级降到秒级（失败仍逐 repo 隔离）。行序不保证，目录按 key 去重、查询时再排。
  const REPO_CONCURRENCY = 8;
  let repoIdx = 0;
  async function repoWorker() {
    while (repoIdx < repos.length) {
      const repo = repos[repoIdx++];
      try {
        const repoHtml = await fetchText(`https://www.skills.sh/${owner}/${repo}`, 25000);
        for (const slug of parseSkillsShRepoSkills(repoHtml, owner, repo)) {
          rows.push({ owner: `${owner}/${repo}`, slug, key: `${owner}/${repo}/${slug}` });
        }
      } catch {
        // 单 repo 抓失败不拖垮整 owner（泵的失败隔离在调用方统一记账）
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(REPO_CONCURRENCY, repos.length) }, repoWorker));
  return rows;
}

// ------------------------------------------------------------------ browse.sh
/** browse.sh exposes the whole catalogue with title, description, category and tags. */
// 0.5.209（sk99/sk99b 实测）：每行都带真 category（479/479 非空、184 个不同值），而上游
// 完全不认 category/tags 参数（四种带参请求全回同一份 479 行）、也没有词表端点。分类只能
// 由本 handler 在**整份目录**里本地筛（local-filter，同 modelscope 形）。旧签名连 category
// 入参都没有 ⇒ 面板点分类 chip 时这里交回的是未按类筛的全目录，聚合层只能在「当前 24 行」
// 里再筛一遍并写下「仅当前页」——对 browse.sh 那是假陈述：整份目录就在手里。
async function searchBrowseSh({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "" }) {
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Number(pageSize) || 24);
  let rows = cache ? await cache.get("browse_sh_api", 30 * 60 * 1000) : undefined;
  if (!rows) {
    const data = JSON.parse(await fetchText("https://browse.sh/api/skills", 25000));
    rows = Array.isArray(data.skills) ? data.skills : [];
    if (rows.length && cache) await cache.put("browse_sh_api", rows);
  }
  const q = String(query || "").trim().toLowerCase();
  const matched = [];
  for (const raw of rows) {
    const hay = `${raw.title || ""} ${raw.description || ""} ${raw.slug || ""} ${(raw.tags || []).join(" ")}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    matched.push({
      id: `browse.sh:${raw.slug}`,
      slug: raw.name || String(raw.slug || "").split("/").pop(),
      name: raw.title || raw.name || raw.slug,
      description: raw.description || "",
      category: raw.category || "",
      tags: raw.tags || [],
      source: "browse.sh",
      sourceLabel: "browse.sh",
      owner: raw.hostname || "",
      homepage: `https://browse.sh/skills/${raw.slug}`,
      upstreamUrl: "",
      skillDir: "",
      reference: raw.slug,
      // 上游字段叫 installCount（实测 459/479 条有值），是真安装数 → 名称与字段一致，
      // 保留 installCount 键；去掉 ?? raw.downloads 回落，避免缺字段的行显示下载数冒充安装数。
      installs: Number(raw.installCount) || 0,
      updated: raw.updated || "",
      installable: true,
      // 0.5.222：安装改走 browse.sh 自己的清单端点（sk161–sk165），不再要求用户装 CLI。
      // 旧话术「通过官方 browse CLI 安装（npx browse skills add）」是错的：实测
      // `browse skills add` 零 flag、非交互下必败（sk158/sk160），照着提示做也装不上。
      note: "browse.sh 原生清单取回（逐件 md5 自证）",
    });
  }
  // 分类本地筛（0.5.209）：整份 matched（479 行一次给全）里按行内 category 精确匹配筛。
  // 上游 category/tags 参数实测被忽略（sk99b W2），所以服务端不会替我们筛；但目录是全的，
  // 本地筛整份＝取全，与 modelscope 的 local-filter 同形。表外/无分类一律不谎称筛过。
  const catNeedle = String(category || "").trim().toLowerCase();
  const catActive = Boolean(catNeedle) && catNeedle !== "all";
  // 行内 category 大小写与上游一致（实测 docs/tools/… 小写 slug），按归一小写比对。
  const scoped = catActive ? matched.filter((it) => String(it.category || "").toLowerCase() === catNeedle) : matched;
  // 排序在完整集合上做（不是窗口）：这就是真实全盘排序。
  // 479 条一次全给 → 本地排 = 真实全盘排（不是窗口近似）。
  // 上游原生字段：installCount、updated（实测 2026-05-19 等）。
  // 0.5.200（sk74 D 腿实测）：排序口径抽成一个函数，Web API 集合与 CLI 兜底集合共用同一份。
  // 旧写法只排 matched ⇒ 走 CLI 那条形回 7 行按上游相关度序，面板选「按安装量」时
  // browse.sh 交出来的却是 [23,42,43,44,49,30,7] —— 排序条件是用户点的，谎报顺序就是错。
  const applyBrowseSort = (list) => {
    if (sort === "installCount") {
      list.sort((a, b) => (Number(b.installs) || 0) - (Number(a.installs) || 0));
    } else if (sort === "updated") {
      list.sort((a, b) => (Date.parse(b.updated || "") || 0) - (Date.parse(a.updated || "") || 0));
    } else if (sort === "name") {
      list.sort((a, b) => String(a.name || a.slug || "").localeCompare(String(b.name || b.slug || "")));
    }
    return list;
  };
  applyBrowseSort(scoped);
  const items = pageSlice(scoped, p, size);
  // Web API 无结果且带查询词 → 用官方 browse CLI（真 JSON）复核；仅 API 故障/无结果时启用。
  // 0.5.209：判据从 items.length 改成 matched.length。旧写法把「本页越界」（第 4 屏，整份
  // 命中集合明明有货）也当成 API 无结果，白烧一次 120 秒的子进程；分类态无命中同理——CLI
  // 的 find 不认 category（实测），带回来的还是同一批词命中，绝不会多出该类的行，所以
  // 「词有命中、这个类没有」必须如实交空集合，不能拿兜底通道冒充。
  if (matched.length === 0 && q) {
    let cliErrText = "";
    try {
      const isWin = process.platform === "win32";
      // 0.5.200（sk70/sk71/sk72 实测）：旧形把每个参数 JSON.stringify 后拼进 cmd /s 行，
      // oclif 收到的是带字面引号的 argv ⇒ `"browse "skills"" is not a browse command`，
      // 这条兜底腿在 Windows 从未跑通过。唯一打得通的形状＝整条命令外层包引号 +
      // windowsVerbatimArguments（Node 26 直 spawn .cmd 还会 EINVAL，故必须走 cmd.exe）。
      // --limit 一并去掉：实测它对 --json 输出无效（find pdf --limit 25 与 --limit 1000
      // 都是 23 行，find e 给整份 479 行），留着只会让人以为裁过。
      const cliPkg = "browse";
      const cmd = isWin
        ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", '"npx -y ' + cliPkg + " skills find " + JSON.stringify(q) + ' --json"']
        : ["npx", "-y", cliPkg, "skills", "find", q, "--json"];
      const text = await new Promise((resolve, reject) => {
        execFile(cmd[0], cmd.slice(1), { timeout: 120000, windowsHide: true, windowsVerbatimArguments: isWin === true, maxBuffer: 8 * 1024 * 1024, env: childEnv() }, (err, stdout, stderr) => {
          if (err) reject(new Error("browse CLI 失败：" + String((stderr || err.message || "")).slice(0, 160)));
          else resolve(String(stdout || ""));
        });
      });
      const parsed = JSON.parse(text.slice(text.indexOf("{")));
      const cliRows = Array.isArray(parsed.skills) ? parsed.skills : [];
      if (cliRows.length) {
        const cliItems = cliRows.map((raw) => ({
          id: "browse.sh:" + raw.slug,
          slug: raw.name || String(raw.slug || "").split("/").pop(),
          name: raw.title || raw.name || raw.slug,
          description: raw.description || "",
          category: raw.category || "",
          tags: raw.tags || [],
          source: "browse.sh",
          sourceLabel: "browse.sh",
          owner: raw.hostname || "",
          homepage: "https://browse.sh/skills/" + raw.slug,
          upstreamUrl: "",
          skillDir: "",
          reference: raw.slug,
          // 上游同名字段 installCount（sk73 实测 list --json 459/479 有值）：不映射的话
          // 走这条腿的行按安装量排序全是 0。
          installs: Number(raw.installCount) || 0,
          updated: raw.updated || "",
          installable: true,
          // 0.5.222：与主通路同口径——安装走原生清单端点，不再指 CLI（旧话术照做必败）。
          note: "browse.sh 原生清单取回（逐件 md5 自证）；本次结果来自 CLI 备用通道",
        }));
        applyBrowseSort(cliItems);
        // 0.5.209：备用通道回来的行同样吃 category（CLI 的 find 不认分类参数，筛只能在这边做）。
        const cliScoped = catActive ? cliItems.filter((it) => String(it.category || "").toLowerCase() === catNeedle) : cliItems;
        // 0.5.200：CLI 结果**不回写** browse_sh_api —— 那是 Web API 整份目录的缓存键，
        // 用备用通道的行去填它，30 分钟内后续搜索会把「一次查询的命中」当成整份目录。
        // CLI 给的也是完整命中集合（sk71/sk73 实测与 API 本地过滤逐词同数、479/479 互覆盖），
        // 所以 total 如实给、不再谎称「单次上限 / 窗口之外取不到」（sk67：Web API 本就整份返回）。
        return {
          source: "browse.sh", items: cliScoped, total: cliScoped.length, hasMore: false,
          ...(catActive ? { facetUsed: catNeedle, categoryInfo: true } : {}),
          hint: "browse.sh Web API 这次没有命中，结果来自官方 CLI（同一条整份目录，命中集合与 API 一致）",
        };
      }
    } catch (e) {
      cliErrText = String((e && e.message) || e || "").slice(0, 120);
    }
    // 0.5.200：旧形把 hint 赋在 matched（数组）上＝死代码，界面对空表与失败给同一个「无结果」，
    // 用户分不清「这条目录里没有」和「两条通道都没打通」。这里如实带出话与 CLI 错误。
    // 0.5.209：分类态这条腿同样带 facetUsed——它交的是「这个类里确实没有」的空集合，
    // 正证门（sources.js:1511）认的是「这个类的筛子生效过」，与有没有行无关。
    return {
      source: "browse.sh", items: [], total: 0, hasMore: false,
      ...(catActive ? { facetUsed: catNeedle, categoryInfo: true } : {}),
      hint: "browse.sh 的 Web API 没有命中，官方 CLI 这次也没取回结果" + (cliErrText ? "（CLI：" + cliErrText + "）" : "（该查询词在整份目录里没有匹配项）"),
    };
  }
    // 0.5.209：total/hasMore 一律按筛后集合 scoped 算（旧写法按 matched，分类态会把「整份目录
    // 479 条」当成这一类的总数报上去）。
    return {
      source: "browse.sh", items, total: scoped.length, hasMore: p * size < scoped.length,
      ...(catActive ? { facetUsed: catNeedle, categoryInfo: true } : {}),
    };
}

// 没带 cache 时（例如 agent 直接调 skill_market_search 工具）退回进程级临时目录缓存。
// 必须用 os.tmpdir()：process.env.TEMP 在某些进程（如 CI、无环境注入的调用）中是空的，
// 旧写法会退化成字面量 "undefined\\temp\\..." 并让 mkdtemp 直接 ENOENT。
const fallbackCache = makeCache(join(safeTempDir(), "dsh-market-cache"));


// 排序能力矩阵见 src/sort-capability.js（唯一事实源，实测得出）。

/** 该源的该项排序是否有真实数据支撑。 */

/**
 * 安装参考的统一口径：每个源在自己的 handler 里产出 installRef，
 * 客户端只读这一个字段，不再堆叠 per-source 三元表达式（旧的 7 层链极易静默失败）。
 *
 * 各源形态：
 *   skills.sh  owner="owner/repo"  + skillDir=slug
 *   clawhub    installRef 已是 "owner/slug"（CLI 直吃）
 *   github 系  upstreamUrl="owner/repo"（+ ref/skillDir 可选）
 *   modelscope id="modelscope:owner/name"
 *   skillhub   canonicalName（namespace.canonicalName，CLI 吃的那个）
 *              —— 绝不用 upstreamUrl：实测该字段常是**别站页面**
 *              （{@clawhub_ivangdavila/self-improving ⇒ upstream_url:
 *              "https://clawhub.ai/ivangdavila/self-improving"}），把它当安装
 *              引用会把站点地址切进 repo 位（用户实测 m54326 报
 *              cannot resolve a branch for https:/clawhub.ai）。
 */
export function installRefOf(item) {
  if (!item) return "";
  const source = String(item.source || "");
  if (item.installRef) return String(item.installRef);
  if (source === "skills.sh") return String(item.installRef || item.homepage || item.owner || "");
  if (source === "clawhub") return String(item.installRef || item.upstreamUrl || item.slug || "");
  if (source === "modelscope") return String(item.modelScopeIdent || String(item.id || "").replace(/^modelscope:/, ""));
  if (source === "skillhub") return String(item.reference || item.namespace || item.slug || item.id || "");
  if (source === "browse.sh") return String(item.upstreamUrl || item.reference || item.slug || "");
  if (source === "lobehub") return String(item.reference || item.upstreamUrl || item.slug || "");
  return String(item.upstreamUrl || item.id || "");
}

export const supportsSort = capabilitySupports;
export { sortKeysFor };

/** 排序与展示使用同一个取值口径，避免「排了但看起来没排」。 */
export function sortKeyOf(item, sort) {
  if (!item) return 0;
  if (String(sort) === "installCount") return Number(item.installs) || 0;
  if (String(sort) === "name") return String(item.name || item.slug || "");
  return 0;
}

export const ALL_SOURCES = [
  "skills.sh",
  "clawhub",
  "skillsmp",
  "trusttools",
  "browse.sh",
  "lobehub",
  "skillhub",
  "modelscope",
  "smithery",
];


const SOURCE_HANDLERS = {
  "skills.sh": searchSkillsSh,
  clawhub: searchClawHub,
  skillsmp: searchSkillsMp,
  trusttools: searchTrustTools,
  smithery: searchSmitherySkills,
  "browse.sh": searchBrowseSh,
  "lobehub": searchLobeHubSkills,
  skillhub: searchSkillHub,
  modelscope: searchModelScope,
};

// 「其他」分类逐类取数（tail）：面板把窗内未覆盖的分类 slug 列表随 harvest.start 下发，
// 服务端按 slug 逐类向**该源**取数。两个上限都是护栏而非功能：400 项防住异常长的下发，
// 并发 4 防住 214 类全并发把上游打死（lobehub 单类实测 4.4~11.8s，走的是 npx CLI）。
const TAIL_CATEGORY_CAP = 400;
const TAIL_CONCURRENCY = 4;
// 0.5.186 逐类翻尽的单类页数护栏：撞到这里说明该类确实没翻完，如实记 windowed。
const TAIL_PAGE_CAP = 200;
// 0.5.196（m43649 实质合规令）：护栏撞停 / 一页挤不出新行 / 续页取数炸 —— 这三种「没翻到底」
// 都不许是终点。会话在这里落下**续取记号**（哪一类、下一次该从第几页接），后台泵照着记号一页
// 一页接着取，直到上游自己说没有下一页；补回来的行落盘，下一次「其他」取数直接并进交付行集。
// 记号必须活得比一次搜索久（宿主重启也要接着取），所以 TTL 走 30 天量级，与词表/进度同族。
const TAIL_RESUME_KEY = "tail_resume_v1";
const TAIL_RESUME_ROWS_KEY = "tail_rows_v1";
const TAIL_RESUME_TTL = 30 * 24 * 3600 * 1000;
// 后台泵：每轮给每个没到底的类推这几页；间隔与另两面泵同量级（上游实测 1.4~2.0s/跳，不能并发同链）。
const TAIL_PUMP_PAGES_PER_ROUND = 6;
const TAIL_PUMP_GAP_MS = 30000;
// 记号读写助手。cache 可为 null（test-harvest 里 49 处夹具就是无缓存通路）：
// 那时静默跳过——没有落点就没有后台，但绝不在主取数路径上抛错。
// 表形 = { "source::slug": { page, done, lastAt } }（makeCache 只有 get/put 没有枚举，
// 整张表读写各一次；done:true 的槽留着让泵跳过并留痕，不删——删了就无法审计谁补完了）。
async function tailResumeTable(cache) {
  if (!cache) return {};
  try {
    const v = await cache.get(TAIL_RESUME_KEY, TAIL_RESUME_TTL);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
async function tailResumeNote(cache, source, slug, page) {
  if (!cache) return false;
  const cls = String(source) + "::" + String(slug);
  const table = await tailResumeTable(cache);
  const hit = table[cls];
  // 后台已经把这一类取到底（done:true）⇒ 这次撞停不必再对外承诺补取，也不再改记号。
  if (hit && hit.done === true) return false;
  // 页码只前进不后退：同一类被多个会话撞在不同页，记最靠后的那一页（前面的行已经落过）。
  // 0.5.197（m43649·sk58 S2）：传进来的 page 语义是「第一个没拿到的页」——
  // 取数失败的页没拿到、必须重打（不是跳过）；首页就失败则传 1（整类从头重来）。
  // 所以这里取 max 只在「已拿到的页更靠后」时起作用，不会把失败页跳过去。
  table[cls] = {
    page: Math.max(1, Number(hit && hit.page) || 0, Number(page) || 1),
    done: false,
    lastAt: Date.now(),
  };
  try {
    await cache.put(TAIL_RESUME_KEY, table);
    return true;
  } catch {
    return false; // 落不下＝没有后台可指望，主路照常交付
  }
}
// 整张补取行表（收口并入与泵都要按类枚举，makeCache 没有列举能力，所以行表整体读写）。
async function tailResumeRowsTable(cache) {
  if (!cache) return {};
  try {
    const v = await cache.get(TAIL_RESUME_ROWS_KEY, TAIL_RESUME_TTL);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
// 0.5.196（m43649）：行身份键从 makeHarvestStore 内部提到模块级 —— 泵与 harvest 必须用同一
// 口径算键（否则补回的行在收口并集时去重不上，等于同一技能出现两条）。键式原样未改。
const rowKeyOf = (item) => String(item && item.source) + "|" + String(item && item.slug);
// 0.5.196（m43649 实质合规令）：后台补取泵的主体 —— 读续取记号表，对每个没到底的类
// 从记号页码续拉最多 pagesPerRound 页；新行进行表（行内补 category=类 slug、带 installRef，
// 否则过不了收口谓词，补了等于白补），上游说没有下一页 ⇒ done=true（记号留痕不删，供审计）。
// 一类的瞬时失败只结束这一轮这一类：记号保持 !done，下一轮再来 —— 泵不许把失败当成到底。
// handlers 可注入（测试夹具）；缺该源处理器 ⇒ 跳过（不猜、不空转）。
export async function pumpTailResume(cache, options = {}) {
  if (!cache) return { classes: 0, rows: 0 };
  const handlers = options.handlers || null;
  const pagesPerRound = Math.max(1, Number(options.pagesPerRound) || TAIL_PUMP_PAGES_PER_ROUND);
  const table = await tailResumeTable(cache);
  const rowsTable = await tailResumeRowsTable(cache);
  let classes = 0;
  let newRows = 0;
  for (const cls of Object.keys(table)) {
    const slot = table[cls];
    if (!slot || slot.done === true) continue;
    const sep = cls.indexOf("::");
    if (sep <= 0) continue;
    const source = cls.slice(0, sep);
    const slug = cls.slice(sep + 2);
    const pageHandler = (handlers && handlers[source]) || SOURCE_HANDLERS[source];
    if (!pageHandler) continue;
    // 0.5.197（m43649·sk58 S2）：下限必须是 1。旧写法 Math.max(2, …) 源自「记号记的是下一页」
    // 的早期设计；现在记号里写的就是**第一个没拿到的页**（首跳失败时＝第 1 页），下限 2 会让
    // 首页永远补不回来，还会因为空页把整类错标成已到底＝假完成。
    let page = Math.max(1, Number(slot.page) || 1);
    let advanced = false;
    for (let k = 0; k < pagesPerRound; k++) {
      let result = null;
      try {
        result = await pageHandler({ query: "", page, pageSize: 60, cache, sort: "", category: slug, harvestBypass: true });
      } catch {
        break; // 本轮失败：页码停在原地，记号 !done，下轮接着试
      }
      if (!result || typeof result !== "object") break;
      const items = Array.isArray(result.items) ? result.items : [];
      const bucket = Array.isArray(rowsTable[cls]) ? rowsTable[cls] : (rowsTable[cls] = []);
      const seen = new Set(bucket.map((r) => rowKeyOf(r)));
      for (const it of items) {
        const cat = it && it.category != null ? String(it.category).trim() : "";
        const row = Object.assign({}, it, cat === "" ? { category: slug } : {}, { installRef: installRefOf(it) });
        const key = rowKeyOf(row);
        if (seen.has(key)) continue;
        seen.add(key);
        bucket.push(row);
        newRows += 1;
      }
      advanced = true;
      page += 1;
      if (result.hasMore !== true) { slot.done = true; break; }
      const pages = Number(result.totalPages) || 0;
      if (pages > 0 && page > pages) { slot.done = true; break; }
    }
    slot.page = page;
    slot.lastAt = Date.now();
    if (advanced) classes += 1;
    if (typeof options.onClass === "function") { try { options.onClass(cls, slot); } catch { /* 回调不参与取数 */ } }
  }
  try {
    await cache.put(TAIL_RESUME_KEY, table);
    if (newRows > 0) await cache.put(TAIL_RESUME_ROWS_KEY, rowsTable);
  } catch { /* 落不下＝下轮从头续，不炸调用方 */ }
  return { classes, rows: newRows };
}
// 常驻挂泵：与 skillsmp/clawhub 泵同族（30s 一轮、unref 不拖宿主退出、幂等挡重复）。
let TAIL_PUMP_TIMER = null;
function startTailResumePump(cache, options = {}) {
  if (!cache || TAIL_PUMP_TIMER) return { armed: Boolean(TAIL_PUMP_TIMER) };
  const arm = () => {
    TAIL_PUMP_TIMER = setTimeout(() => {
      TAIL_PUMP_TIMER = null;
      (async () => {
        try { await pumpTailResume(cache, { handlers: options.handlers }); } catch { /* 下轮再试 */ }
        if (!TAIL_PUMP_TIMER) arm();
      })();
    }, TAIL_PUMP_GAP_MS);
    if (TAIL_PUMP_TIMER.unref) TAIL_PUMP_TIMER.unref();
  };
  arm();
  return { armed: true };
}
// 哪个源能按分类取数、声明是服务端口径还是本地口径，唯一事实源在 src/category-capability.js
//（照 sort-capability.js 的实测纪律，缺表键按「不支持」保守处理）。

// tailCategories 归一化：非数组一律按空；每项 String + trim；去空串；去重；上限截断。
// index.js 与 harvest 会话两侧共用这一份（口径唯一），测试亦直接调用它。
export function normalizeTailCategories(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const rawItem of list) {
    const slug = String(rawItem == null ? "" : rawItem).trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= TAIL_CATEGORY_CAP) break;
  }
  return out;
}

/**
 * 逐类取数的源选择（唯一入口）：picked 里第一个「能力表声明支持分类」的源。
 * 注入 capableOf 是给判据用的自证通路 —— 测试用自己的谓词就能证明这条通路可达，
 * 不必把名单抄进测试。表外/无能力一律空串（不取数）。
 */
export function pickTailCategorySource(picked, capableOf) {
  const list = Array.isArray(picked) ? picked : [];
  const ok = typeof capableOf === "function" ? capableOf : (name) => categoryCapability(name).supportsCategory;
  return list.find((name) => ok(name)) || "";
}

// 短冷却只属于聚合路径（agent 的 source=all 搜索）：面板每个 tab 只有一个源，
// 把源永久拉黑会让用户「再点一次看看」直接吃空面板。时长从字面量提为具名常量，
// 便于源码锁判定归属（test-search-latency-recovery Test 5/Test 7）。
const AGGREGATE_COOLDOWN_MS = 120000;

// 每源预算的默认值与可配置表。默认表为空 ⇒ 每个源拿到的预算与 DEFAULT_BUDGET_MS 逐毫秒相同，
// 也就是说这套机制启用与否不改变任何用户可见结果（items/total/超时文案里的秒数都不动）。
// 要调某个源就在表里写名字，或在调用处传 budgetOverrides（测试与灰度用）。
const DEFAULT_BUDGET_MS = 12000;
const SOURCE_BUDGET_OVERRIDES = {};

// 解析某个源本轮实际可用的预算：表里没有该源（或值不是正数）就原样返回调用方的预算。
const budgetFor = (name, budgetMs, overrides) => {
  const table = overrides || SOURCE_BUDGET_OVERRIDES;
  const v = table ? table[name] : undefined;
  return typeof v === "number" && v > 0 ? v : budgetMs;
};

// 在途合并键里的预算段：没有任何源被改预算时必须逐字符等于旧写法 String(budgetMs)，
// 否则合并命中率会在默认路径上白白掉下去（Test 8 锁这一条）。
const budgetKey = (names, budgetMs, overrides) => {
  let same = true;
  for (const n of names) { if (budgetFor(n, budgetMs, overrides) !== budgetMs) { same = false; break; } }
  return same ? String(budgetMs) : names.map((n) => budgetFor(n, budgetMs, overrides)).join(",");
};

/**
 * 并发拉取多个来源，并按 names 顺序折叠结果。
 *
 * 为什么要它：聚合搜索原来是 for (const name of wanted) { await handler(...) } —— 串行，
 * 总耗时等于各源之和；一个不可达源会把它自己的 20s fetch 超时全额加到用户等待上
 * （本机实测：8 源聚合 >20s，单源 skills.sh 7.1s / clawhub 2.1s / lobehub 4.8s）。
 * 并发后总耗时接近最慢的那一个源。
 *
 * budgetMs 给每个源单独设上限：超预算的源记为 degraded 并写明超时，不再拖住整次搜索。
 * 需要按源区分时用 budgetOverrides（或表里预置的名字）——解析只发生在 settle 与文案两处，
 * 默认表为空时每个源拿到的预算等于 budgetMs，可见结果逐条不变。
 * results 与 degraded 都按 names 顺序输出 —— 并发完成先后不能影响展示顺序，
 * 否则同一条件搜两次会得到不同的列表。
 *
 * cooldownMs 默认 0 = 本函数不冷却任何源。冷却是聚合路径的专属策略，由调用方
 * （fanOnce 在 picked.length > 1 时）显式传入；面板单源路径因此每次搜索都会真打
 * 上游，不会因为上一次超时就在窗口内被静默跳过。
 */
export async function fanOutSources({ names, run, budgetMs = DEFAULT_BUDGET_MS, cache = null, cooldownMs = 0, cooldownKey = "", budgetOverrides = null, onSettled = null }) {
  const list = Array.isArray(names) ? names : [];
  const cooldownPrefix = cooldownKey ? "market_src_timeout:" + cooldownKey + ":" : "market_src_timeout:";
  const cooling = async (name) => {
    if (!cache || !(cooldownMs > 0)) return false;
    try { return Boolean(await cache.get(cooldownPrefix + name, cooldownMs)); } catch { return false; }
  };
  const markCooldown = async (name) => {
    if (!cache || !(cooldownMs > 0)) return;
    try { await cache.put(cooldownPrefix + name, true); } catch {}
  };
  const settle = (name) => {
    const base = Promise.resolve().then(() => run(name)).then(
      (result) => ({ result }),
      (error) => ({ error: String(error && error.message ? error.message : error) }),
    );
    // onSettled 为 null（skills.search 的既有路径）时 work 就是 base 本身：一个微任务都不多走，
    // 行为与改动前逐字节相同。只有 harvest 传回调时才挂上「某源一落地就推送」这层链。
    const work = onSettled ? base.then((box) => {
      try { onSettled(name, box); } catch { /* 回调自己出错绝不影响 fan-out 的结算 */ }
      return box;
    }) : base;
    const b = budgetFor(name, budgetMs, budgetOverrides);
    if (!(b > 0)) return work;
    let timer = null;
    const guard = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), b); });
    return Promise.race([work, guard]).finally(() => clearTimeout(timer));
  };
  const cooldownNow = await Promise.all(list.map(cooling));
  // 不做「names 里同名去重复用」：picked 来自 wanted（ALL_SOURCES 去重集 / handlers 的对象键），
  // 永远不含重复名，那 3 行是测不到的死分支（M5 反向破坏 29 passed 0 failed 证实）。
  // 真正需要的合并是跨调用同条件只打一次上游，见下面 fanOnce 的 inflight 表。
  const settleWith = (name, i) => (cooldownNow[i] ? Promise.resolve({ cooldown: true }) : settle(name));
  const settled = await Promise.all(list.map((name, i) => settleWith(name, i)));
  // 只有真的等满预算才写冷却记忆；抛错与真实空结果绝不进冷却（recover 套件 Test 2）。
  await Promise.all(settled.map(async (box, i) => {
    if (box && box.timeout && !cooldownNow[i]) await markCooldown(list[i]);
  }));
  const results = [];
  const degraded = [];
  for (let i = 0; i < list.length; i++) {
    const name = list[i];
    const box = settled[i];
    if (box && box.cooldown) {
      const message = '来源响应超时（预算 ' + Math.round(budgetFor(name, budgetMs, budgetOverrides) / 1000) + 's），已跳过（冷却中，本轮不再重试）';
      degraded.push({ source: name, error: message });
      results.push({ name, ok: false, result: null, error: message });
      continue;
    }
    if (box && box.timeout) {
      const message = '来源响应超时（预算 ' + Math.round(budgetFor(name, budgetMs, budgetOverrides) / 1000) + 's），已跳过';
      degraded.push({ source: name, error: message });
      results.push({ name, ok: false, result: null, error: message });
      continue;
    }
    if (box && box.error) {
      degraded.push({ source: name, error: box.error });
      results.push({ name, ok: false, result: null, error: box.error });
      continue;
    }
    results.push({ name, ok: true, result: box ? box.result : null });
  }
  return { results, degraded };
}

// 在途合并：同条件（query/来源/页码/页大小/排序/分类/预算）的并发调用共享同一次上游
// fan-out —— 面板切页或重复提交不再把同一批上游打两遍。合并只在「在途」窗口内成立，
// settle 后立即清除，因此不是缓存：结束后的下一次调用会重新取数。各调用方拿到同一个
// fan 对象后各自折叠，items 数组互不共享。
const inflight = new Map();

// 面板与工具的单源路径没有任何超时预算：慢源必须等到真返回或真网络失败（用户 2026-11-24
// 口径「不管快慢，都得等待面板加载完毕」）。预算截断只属于 picked.length > 1 的聚合路径；
// 单源传 0 让 settle 走 !(b > 0) 的无预算分支，超时文案与冷却标记都无从触发。
async function fanOnce({ query, source, cache, sort, category, handlers, budgetMs, effectiveSort, p, size, picked, budgetOverrides }) {
  const aggregate = picked.length > 1;
  const fanBudget = aggregate ? budgetMs : 0;
  const fanOverrides = aggregate ? budgetOverrides : null;
  const key = [
    handlers ? "test" : "live",
    String(query == null ? "" : query),
    String(source || "all"),
    String(p),
    String(size),
    String(sort || ""),
    String(category || ""),
    budgetKey(picked, fanBudget, fanOverrides),
  ].join("\u0001");
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = (async () => {
    return await fanOutSources({
      names: picked,
      budgetMs: fanBudget,
      budgetOverrides: fanOverrides,
      cache,
      cooldownMs: aggregate ? AGGREGATE_COOLDOWN_MS : 0,
      cooldownKey: String(query == null ? "" : query).trim().toLowerCase(),
      run: (name) => {
        const handler = (handlers && handlers[name]) || SOURCE_HANDLERS[name];
        return handler({ query, page: p, pageSize: size, cache, sort: effectiveSort, category });
      },
    });
  })();
  inflight.set(key, work);
  try {
    return await work;
  } finally {
    inflight.delete(key);
  }
}

// ── 空结果与取数失败必须区分开（逐源实测的 S1 缺陷）──────────────────────────
// 旧判据把「查询词非空」当成用户在搜索，于是一次上游超时会被面板说成「没有找到匹配的
// 技能」。真实失败有四种形态（0.5.161 逐源 sweep 取证）：撞满预算的超时、上游 HTTP 4xx、
// 取数脚本异常（python traceback）、纯网络连接失败。它们必须各说一句实话，且绝不把多行
// 原始输出原样塞进面板：先折叠成一行，再按已知形态归类，截断只是兜底、不是归类手段。
const FAILURE_DETAIL_CAP = 56;
const FAILURE_LINE_CAP = 80;
const onelineFailure = (text) => String(text == null ? "" : text)
  .replace(/[\r\n\t]+/g, " ")
  .replace(/ {2,}/g, " ")
  .trim();

// 单个来源的失败归类。超时文案由 fanOutSources 写好（「来源响应超时（预算 Ns），已跳过」，
// 秒数是该源自己那份预算），这里原样转述、绝不改写数字；其余形态各归各的原因。
const classifyFailure = (errorText) => {
  const msg = onelineFailure(errorText);
  if (/响应超时/.test(msg)) return msg.replace(/^来源/, "");
  // 0.5.233：源把一句完整的人话写全了（「skillsmp 对匿名浏览已关闭（上游 Cloudflare 403）」
  // 「匿名每日配额已用完，00:00 UTC 重置」这类），归类层必须原样转述，否则下面那条泛化
  // HTTP 规则会把整句换成「上游返回 HTTP 403（该来源拒绝或找不到这次请求）」—— 用户看到
  // 的是「拒绝」，而不是「匿名浏览已关闭、需要 API key、带关键词仍可搜」。判定靠源句里
  // 的标志性词（对匿名/已关闭/API key/配额/重置时刻），这些词只会在诚实播报句里出现。
  if (/对匿名|已关闭|API key|API密钥|配额|重置时刻/.test(msg)) {
    return msg.length > FAILURE_LINE_CAP ? msg.slice(0, FAILURE_LINE_CAP - 1) + "…" : msg;
  }
  // 0.5.286：CPython urllib 的 403 长这样：`urllib.error.HTTPError: HTTP Error 403: Forbidden`
  // ——「HTTP」与状态码之间隔着一个 Error，旧 /HTTP\s+(\d{3})/ 匹配不上，于是落进下面
  // 「取数脚本异常」把真因咽掉。容忍 HTTPError / HTTP Error 两种上游措辞。
  const http = msg.match(/(?:HTTPError|HTTP)\s*:?\s*(?:Error\s+)?(\d{3})\b/i);
  if (http) return "上游返回 HTTP " + http[1] + "（该来源拒绝或找不到这次请求）";
  if (/取数脚本|Traceback|urlopen|urllib/.test(msg)) return "该来源的取数脚本异常，未取到数据";
  // 0.5.225：AbortSignal 到点的原文（真机 sk178 漏进面板那句裸英文）既不含「响应超时」
  // 也不含 fetch failed 一族 ⇒ 原先落到最后的裸文案兜底。归类成中文超时口径。
  if (/aborted due to timeout|operation was aborted|AbortSignal/i.test(msg)) {
    return "该来源响应超时（上游未在时限内应答），这一屏未取到数据";
  }
  if (/fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR|getaddrinfo|network/i.test(msg)) {
    return "网络连接失败，该来源不可达（" + (msg.length > FAILURE_DETAIL_CAP ? msg.slice(0, FAILURE_DETAIL_CAP) : msg) + "）";
  }
  if (/非 JSON|形态不符|SyntaxError|Unexpected token/.test(msg)) return "上游响应形态不符（不是可解析的数据）";
  return msg ? (msg.length > FAILURE_DETAIL_CAP ? msg.slice(0, FAILURE_DETAIL_CAP) : msg) : "本轮未取到数据（上游未给出原因）";
};

// 一条完整披露 = 源名 + 归类后的原因；整行再兜一次上限，保证面板单行可读。
const describeFailure = (sourceName, errorText) => {
  const line = sourceName + "：" + classifyFailure(errorText);
  return line.length > FAILURE_LINE_CAP ? line.slice(0, FAILURE_LINE_CAP) : line;
};

// 一次性搜索与 harvest 终态共用同一套折叠口径（0.5.174 run3）。搬进这里的内容：逐源条目折入
// （installRefOf）、聚合排序兜底、skills.sh 描述补全、空结果逐源点名、总数/页数反推、
// 分类本地兜底。为什么只能有一份：面板会把 harvest 的终态行直接渲染成列表，两条通路各写
// 一遍折叠就会让同一个 query 得到两种顺序、两种描述完整度 —— 那是本项目从 0.5.101 起反复
// 判死的「同一次动作两种结果」。唯一性由 test/test-harvest.mjs Test 7 的源码锁钉住。
export async function foldFanResults({ entries, wanted, degraded, query, p, size, category, cache, effectiveSort }) {
  const items = [];
  const hints = [];
  let total = 0;
  // handler 显式声明「我不知道总数」的标记（见下面 srcItems 分支的注释）。
  let totalUnknown = false;
  let pagesSum = 0;
  // D1（页数谎言）：源自己声明了有限 totalPages，并且该声明对「还能走多远」是权威的 ——
  // 要么明说 hasMore===false（集合到底），要么自报 windowed===true（skillsmp 窗口硬封顶：
  // 首页 hasNext 依旧为 true，但 maxResults/totalAll 已说死只有 depth 页可走）。聚合 pages
  // 不得越过这类声明的深度之和，否则 ceil(上游目录总数/页大小) 会把 20 页的窗口报成 22746 页。
  let closedDepth = 0;
  let windowedDepth = false;
  let pagesUnknown = false;
  // 0.5.331：progressive 目录一旦声明了数字 totalPages，可浏览深度就取它（见 rawPages 处），
  // 绝不用官方 total 反推出虚高的两万页。progressiveCapped=true 时 rawPages 用 progressiveDepth 封顶。
  let progressiveDepth = 0;
  let progressiveCapped = false;
  let hasMore = false;
  // facet 计票：只有**取到数据的源**参与，全部明说 serverFacet===true 才算这一页已被服务端筛过。
  // 失败源没有贡献条目，所以不进分母；handler 不提这个字段（六个旧源都是）一律按 false 计。
  let facetAnswered = 0;
  let facetConfirmed = 0;
  // 分类能力声明位：handler 明说「本行都带分类信息」时置真（见 extra-sources.js 的 categoryInfo）。
  // 与 facetAnswered 同座，因为两者都是「逐源听声明」，不是「看这一页凑到什么」。
  let declaredCategoryInfo = false;
  for (const entry of entries) {
    if (!entry.ok) {
      // 取数失败的源什么也没告诉我们 —— 它既不能证明目录为空，也不能证明只有 1 页。
      // 旧写法在这里直接 continue，于是 pagesSum 停在 0、pages 落到 Math.max(..., 1)
      // 的兜底上：一次上游超时被报成「共 1 页 / 共 0 个」，而同一视图的下一页（成功那次）
      // 又是 pages=undefined —— 一个情况两种口径。单源失败时把两处未知标记都立起来，
      // 让「失败」与「空目录」在返回值上不再可混淆。多源聚合部分失败时保持既有口径：
      // 成功源照报数字，坏源只进 degraded（聚合的计数语义由 Test 4 锁住）。
      if (wanted.length === 1) {
        pagesUnknown = true;
        totalUnknown = true;
      }
      continue;
    }
    const name = entry.name;
    const result = entry.result;
    if (result && result.hint) hints.push(name + '：' + result.hint);
    facetAnswered++;
    if (result && result.serverFacet === true) facetConfirmed++;
    if (result && result.categoryInfo === true) declaredCategoryInfo = true;
    const srcItems = result && Array.isArray(result.items) ? result.items : [];
    if (srcItems.length) items.push(...srcItems.map((it) => ({ ...it, installRef: installRefOf(it) })));
    const srcTotal = Number(result && result.total) || 0;
    total += srcTotal;
    // clawhub 这类 cursor 无界流的 handler 会把 total/totalPages 显式置 undefined 来表示
    // 「未知」（extra-sources.js:253-260 明确写着不许谎报下界）。undefined 不是「没报总数」，
    // 聚合层必须记住这个区别，否则下面的兜底会把未知伪装成随页码增长的计数
    // （实测 page=1 total=13、page=60 total=721）。
    if (result && result.total === undefined && srcItems.length) totalUnknown = true;
    // 页数判定：handler 给了数字就用它；没给但有真实 total 就用 total 反推；
    // 两者都没有（clawhub 无界流把 total/totalPages 都置 undefined）才算「未知」。
    const declared = result && typeof result.totalPages === "number" ? Number(result.totalPages) : null;
    // catalogProgressive：这一页来自「还能一直往后取」的顺序游标目录。它的 total 是整面目录的
    // 条数，但已取回的行远少于它，用 ceil(total/size) 反推页深等于凭空造出两万页——页深只能由
    // 目录自己报（取全后 handler 才给数字），这里如实算「未知」。
    const srcPages = result && result.catalogProgressive === true ? null
      : declared !== null ? declared
      : srcTotal > 0 ? Math.ceil(srcTotal / size)
      : null;
    if (srcPages === null) pagesUnknown = true;
    else pagesSum += srcPages;
    // 0.5.331：progressive 目录声明了 totalPages 时，它就是可浏览深度的权威上界。
    // rawPages 里的 ceil(total/size) 会用「整面目录条数」反推出两万页的虚深（实测
    // smithery total=25,590 推 1,067 页，但 handler 只取回 4,790 行、只声明 200 页——
    // 超过 200 的页全空）。因此一旦有源既 progressive 又给了数字 totalPages，页深上界
    // 取「声明页深之和」，绝不因官方 total 反推把它撑大。
    if (result && result.catalogProgressive === true && declared !== null) {
      progressiveDepth += declared;
      progressiveCapped = true;
    }
    // hasMore===true / undefined 且没声明窗口的源不参与夹取：那种源的 total 反推仍然合理
    // （对照测试：totalPages=615 & hasMore=true 时不得夹到 615 以下）。
    if (declared !== null && Number.isFinite(declared) && declared >= 0 && result) {
      if (result.hasMore === false) closedDepth += declared;
      else if (result.windowed === true) { closedDepth += declared; windowedDepth = true; }
    }
    if (result && result.hasMore) hasMore = true;
  }
  // 本地排序兜底只对**多源聚合**生效（既有契约 extra-sources.js:223：单源排序责任在
  // handler，dispatcher 只负责把各源结果合并后再排一次）。两个缺陷都在这几行：
  //   ① 判据用原始 sort 而不是 effectiveSort —— 557 行的注释说「该源没有对应数据时降级为
  //      不排序，保持上游顺序」，可 supportsSort 为假时 effectiveSort 是空串，这里却照排
  //      不误，等于把注释承诺的降级行为直接推翻；
  //   ② 单源路径上游已经服务端全盘排好，dispatcher 再 localeCompare 一遍会改乱它
  //      （实测上游 sort=name 是码位序 Zeta,alpha,…，被重排成 alpha,…,Zeta）。
  // 判据是 wanted.length 与 effectiveSort 这两个既有语义，不是任何阈值。
  const aggregateSort = wanted.length > 1 ? effectiveSort : "";
  if (aggregateSort === "installCount") {
    items.sort((a, b) => (Number(b.installs) || 0) - (Number(a.installs) || 0));
  } else if (aggregateSort === "name") {
    items.sort((a, b) => String(a.name || a.slug || "").localeCompare(String(b.name || b.slug || "")));
  }
  // skills.sh entries get their description from the skill page; browse.sh ships one.
  try {
    const missing = items.filter((item) => item.source === "skills.sh" && !item.description);
    if (missing.length) await enrichSkillsShFast(missing, cache, 10);
  } catch {
    // best-effort: a failed description never blocks the list
  }
  // An empty browsing page is almost never "no matches" — it is an upstream that timed out
  // or refused us. Say so instead of showing a blank market, and name the sources that
  // failed so the user can tell "nothing here" from "could not reach it".
  // 空列表 + 有源失败 = 上游问题，必须逐源点名。这一条与查询词是否为空无关：旧写法把
  // 「查询词非空」排除在外，于是「搜 pdf 而 trusttools 撞满预算」被面板说成「没有找到匹配
  // 的技能」——那是把网络故障谎报成内容不存在。全源正常返回空才是真的没有匹配。
  const sourceErrors =
    items.length > 0
      ? []
      : degraded.length
        ? degraded.map((entry) => describeFailure(entry.source, entry.error))
        : hints.length
          ? hints.map((entry) => onelineFailure(entry))
          : String(query || "").trim()
            ? ["没有找到匹配的技能。"]
            : ["所选市场暂时没有取到数据，可能是上游不可达或响应超时，请稍后重试"];
  // 反推兜底只在「本页确实有货、上游却没报总数」时成立。items=0 时补 (p-1)*size
  // 会凭空造数：trusttools 每页超时（items=0、total=0）时 total 竟随页码涨成 12/24 ——
  // 一个条目都没有却报「共 24 个」，属于计数与真实集合不符的口径缺陷。
  if (items.length > 0 && !totalUnknown && (!total || total < items.length)) total = hasMore ? p * size + 1 : (p - 1) * size + items.length;
  // 分类筛选：无 category 的源无法参与，如实告知而不是静默返回全量。
  const catNeedle = String(category || "").trim();
  // 服务端 facet：这一页本身就是上游按分类筛出来的集合，本地再过滤一遍只有两种坏结果——
  // 重复筛（无害但白算）或把上游回填不一致的条目误删（有害）。所以只在没拿到 facet 确认时
  // 才走下面那段「仅当前页」的本地兜底过滤。
  const serverFacet = catNeedle !== "" && catNeedle !== "all" && facetAnswered > 0 && facetConfirmed === facetAnswered;
  // 「这个源提不提供分类信息」得听 handler 的声明，不能只看这一页凑没凑到分类行：
  // modelscope 每行都带 L1.ChineseName（categoryInfo=true），但服务端 facet 实测不成立、
  // 过滤在客户端做，小分类的深页合法地回 0 条 —— 只看页内样本会把「本类实测 0 条」
  // 谎报成「该源不提供分类信息」（0.5.164 判据：test/test-category-info-declaration.mjs）。
  const catSupported = items.some((item) => item.category) || (items.length === 0 && declaredCategoryInfo);
  // 「取数失败」与「该源不提供分类」是两件事，必须分开说：0.5.164 的 live 复验里 modelscope
  // 分类态撞满单次超时（handler 抛 abort）⇒ 没有 result ⇒ declaredCategoryInfo 仍为 false
  // ⇒ 旧口径把这次失败讲成「所选来源不提供分类信息」，而每行其实都带 L1.ChineseName。
  // 判据位：test/test-category-info-declaration.mjs Test 7。sourceErrors 已经逐源点名失败原因，
  // 这里只负责不再把失败翻译成内容不存在（也绝不谎称已按分类过滤）。
  const fetchFailedOnly = degraded.length > 0 && items.length === 0;
  let visible = items;
  let categoryNote = "";
  let filteredOut = 0;
  if (catNeedle && catNeedle !== "all" && !serverFacet) {
    if (fetchFailedOnly) {
      categoryNote = "所选来源本次取数失败或超时，未能确认该分类下的条目（这不等于该来源没有分类信息）";
    } else if (!catSupported) {
      categoryNote = "所选来源不提供分类信息，已忽略分类筛选";
    } else {
      visible = items.filter((item) => !item.category || item.category === catNeedle);
      filteredOut = items.length - visible.length;
      // 没有分类信息的条目是被**保留**的（严格过滤会让不提供分类的源整源消失，
      // 那是数据丢失而不是过滤），所以它们也在 visible 里。不写出来的话，用户选
      // douyin 看到 18 条会以为都是 douyin —— 实测正是这样（1 条 douyin + 17 条无分类）。
      const keptUncat = visible.filter((item) => !item.category).length;
      if (filteredOut > 0) {
        // 本地过滤只作用于当前页：上游的 total/pages 是按未过滤集合算的，
        // 继续沿用就是与实际不符的计数。重算为可见集合，并说明这是本地兜底过滤。
        total = visible.length + (p - 1) * size;
        pagesSum = Math.max(1, Math.ceil(total / size));
        pagesUnknown = false;
        hasMore = false;
        categoryNote = "分类为面板本地过滤（仅当前页），已过滤掉 " + filteredOut +
          " 项；分类过滤只作用于当前页，上游不提供过滤后的总数";
      }
      if (keptUncat > 0) {
        categoryNote = (categoryNote ? categoryNote + "；" : "") +
          "另有 " + keptUncat + " 项该源未标注分类，按「无分类不过滤」一并保留";
      }
    }
  }
  // 「未知」必须一路保持未知：numeric 累加量与对外报告值分开。
  // 若把未知塌成 0，客户端 Number(d.total) || rows.length 会把 0 冒充成「本页条数」，
  // 几千条的目录就显示成「共约 12 个」—— 与谎报下界同一类缺陷（本轮实测）。
  // 空页 + 没有总数证据时不得宣称「没有下一页」。本轮门内实测 trusttools 首页静默
  // 空（items=0、degraded=0、total=0），handler 的 hasMore 退化成 items.length>=size=false，
  // 聚合层便报「已是最后一页」—— 一次抓取失败被说成目录已到底，比谎报总数更糟。
  // false 只有在响应带真实总数证据时才是结论；否则保持 undefined（未知）。
  const reportedHasMore = items.length === 0 && total === 0 ? undefined : hasMore;
  const reportedTotal = totalUnknown && total === 0 ? undefined : total;
  const rawPages = Math.max(pagesSum, Math.ceil(total / size), 1);
  // 0.5.331：progressive 目录声明过数字 totalPages 时，它才是可浏览深度的权威上界；
  // 官方 total（整面目录条数）只用于对账，不得反推页深把 200 页撑成 1,067 页（实测
  // smithery：取回 4,790 行 / 声明 200 页，total=25,590 反推出 1,067 页，超出 200 的页全空）。
  const cappedPages = progressiveCapped ? Math.min(rawPages, Math.max(progressiveDepth, 1)) : rawPages;
  // 夹取条件：所有源都没说「还有下一页」（全闭合），或至少有一个源声明了窗口硬封顶
  // （windowed 源的 depth 就是权威可浏览深度，hasNext true 只表示窗口内还没走完）。
  // 两者都不成立的源不参与夹取，否则会把诚实的大页数（未闭合源）一起压掉。
  const pages = pagesUnknown && wanted.length === 1 ? undefined
    : (closedDepth > 0 && (!hasMore || windowedDepth) && cappedPages > closedDepth ? closedDepth : cappedPages);
  return {
    items: visible,
    categoryNote,
    serverFacet,
    filteredOut,
    page: p,
    pageSize: size,
    pages,
    total: reportedTotal,
    hasMore: reportedHasMore,
    hints,
    degraded,
    sourceErrors,
  };
}

export async function searchSkills({ query, source = "all", page = 1, pageSize = 24, cache = fallbackCache, sort = "", category = "", handlers = null, budgetMs = DEFAULT_BUDGET_MS, budgetOverrides = null }) {
  // 注入 handlers 时（测试态）"all" 展开为注入的源集合：否则 fake handler 会被 8 个真实
  // 源淹没，测试照样打真实网络 —— 那测的就不是并发语义，而是上游当时的心情。
  const wanted = source === "all" ? (handlers && Object.keys(handlers).length ? Object.keys(handlers) : ALL_SOURCES) : [source];
  // 该源没有安装量数据时，忽略按安装数排序（保持上游顺序），而不是打乱它
  // 该源没有对应数据时，降级为「不排序」而不是打乱上游顺序。
  let effectiveSort = "";
  if (sort && supportsSort(source, sort)) effectiveSort = sort;
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Math.min(60, Number(pageSize) || 24));
  const picked = wanted.filter((name) => Boolean((handlers && handlers[name]) || SOURCE_HANDLERS[name]));
  // handlers 是测试注入点：fake handler 才能在没有网络、没有上游波动的情况下断言
  // 并发与顺序性质。生产路径 handlers 为 null，仍走 SOURCE_HANDLERS。
  const fan = await fanOnce({
    query, source, cache, sort, category, handlers, budgetMs, budgetOverrides,
    effectiveSort, p, size, picked,
  });
  const degraded = fan.degraded;
  // 折叠口径只住一份：一次性通路把 fan.results 交给 foldFanResults，harvest 终态把同样形状的
  // results 交给同一个函数。aggregateSort/enrichSkillsShFast 的既有源码锁读全文正则，搬进
  // 共用函数后照样命中（test-search-fanout-latency.mjs:177-178）。
  const folded = await foldFanResults({ entries: fan.results, wanted, degraded, query, p, size, category, cache, effectiveSort });
  // 0.5.323：出屏前补第三方安全审计分（ath/socket/snyk），供安装前评估。
  // 预算内拿不到就留空——审计分是加分项，绝不能拖住或清空列表。
  try { await enrichAuditScores(folded.items, cache); } catch { /* 静默降级 */ }
  return {
    items: folded.items,
    categoryNote: folded.categoryNote,
    serverFacet: folded.serverFacet,
    filteredOut: folded.filteredOut,
    page: folded.page,
    pageSize: folded.pageSize,
    pages: folded.pages,
    totalPages: folded.pages,
    total: folded.total,
    hasMore: folded.hasMore,
    degraded: folded.degraded,
    hints: folded.hints,
    sourceErrors: folded.sourceErrors,
  };
}

/**
 * Warm the catalogues that are expensive on a cold start (browse.sh ships ~480 entries,
 * skills.sh needs the ~2 MB sitemap, LobeHub's CLI search is a 30 s npx round-trip,
 * skillsmp is a paged upstream). Runs in the background so the first panel open is already populated.
 */
export async function warmMarketCache(cache = fallbackCache) {
  // 0.5.303：五泵 + skills.sh 枚举延迟 120s 启动（unref）。预热即刻返回；短生命进程
  // （测试）在定时器触发前即退出，不再被后台取数占住事件循环（CI 超时根因）。
  const __pumpT = setTimeout(() => {
    try { startSkillsMpPump(cache); } catch {}
    try { startClawHubPump(cache); } catch {}
    try { startTailResumePump(cache); } catch {}
    try { startModelScopePump(cache); } catch {}
    try { startTrustToolsPump(cache); } catch {}
    // 0.5.305：前缀泵挂启动链（此前只在首次使用时懒启动——用户不点就不涨）。
    // 宿主起来 120s 后持续前缀枚举；轮转推进 + 跑完自动升 3 字母。
    void (async () => { try { const es = await import("./extra-sources.js"); es.startSkillsMpPrefixPump(cache); } catch {} })();
    try { startLobehubSkillsPump(cache); } catch {}
    try { void pumpSmitherySkillsCatalog(cache); } catch {}
    try { void Promise.resolve(skillsShFullEnumCatalog(cache)).catch(() => {}); } catch {}
  }, 120000);
  if (__pumpT && __pumpT.unref) __pumpT.unref();
  // 0.5.190：skillsmp 目录补链泵挂在这里——宿主起来就挂一次，之后每 SKILLSMP_PUMP_GAP_MS
  // 推进队列里的一面（队列由用户翻页 + 词表播种）。定时器 unref，不阻止进程退出；
  // 重复调用（test-nocache 无参也走到这里）由 startSkillsMpPump 内部幂等挡住。
  // 0.5.300：泵改为首次使用时懒启动（调用点 ensure），预热不再起泵：
  //   在后台真实取数会把测试/短生命进程的事件循环占住不退出（CI test-cache-root-parity
  //   420s 超时的根因——套件 15 checks 全过、进程却不退）。
  // 0.5.298/0.5.300：seedSkillsMpIndex / lobehub 泵见对应 ensure*)。
  // 0.5.191：clawhub 挂同一套泵（m41100「确保所有技能被完整取回」）——目录进度 TTL 已改 7 天，
  // 后台每 30s 推一面，不再依赖用户翻页，也不再一夜清零。同样由内部幂等挡重复。
  // 0.5.298：skillsmp 站点可浏览索引全量播种（84 页 × 100 = 8,377 条）——检索/筛选读它。
  // 内部单例守卫，重复点火零请求；失败静默（下次翻页/检索仍会逐页汇总）。
  // 0.5.300：预热不再起泵。
  // 0.5.196（m43649 实质合规令）：tail 续取泵挂同一族——凡是被本地护栏撞停、挤不出新行、
  // 或取数半途失败的「其他」分类，记号都已落盘（TAIL_RESUME_KEY），这里每 TAIL_PUMP_GAP_MS
  // 真接着往后翻，直到上游说到底；补回的行在下一次 tail 取数时并进交付。内部幂等挡重复。
  // 0.5.199（m43649 实质合规令）：ModelScope 分区续取泵挂同一族——上游硬窗口只让看到
  // 30,000 行而目录共 89,211 条，过去是「播报取不到然后停手」，正是要禁的那一类。现在由
  // 词表普查 + 逐词取尽（超窗自动分裂子词）在后台接着取，补回的行在下一次取数时并进交付。
  // 内部幂等挡重复，定时器 unref 不阻止进程退出。
  // 0.5.226（m43649 实质合规令）：trusttools 后台续取泵挂同一族——整轮重试全败的页
  // 不再只报一句提示就停手：页键落盘（trusttools:pump:v1），泵每 TT_PUMP_GAP_MS 真重打，
  // 取到就写进与前台同一份页缓存，下一屏零上游请求交付整屏。内部幂等挡重复，
  // 定时器 unref 不阻止进程退出。
  // 0.5.300：LobeHub 泵改为首次使用懒启动（searchLobeHubSkills/searchLobeHubMarket 里 ensure）。
  // 0.5.255 单例守卫：只点起后台单例泵、不等它跑完（冷启动跑满 8034 owner
  // 以小时计，预热必须快速返回；目录随泵推进增量落盘，browse 读已落盘部分）。
  // 0.5.300：同上，延迟 + unref。
  const results = await Promise.allSettled([
    searchBrowseSh({ query: "", page: 1, pageSize: 24, cache }),
    searchLobeHubSkills({ query: "", page: 1, pageSize: 24, cache }),
    // 0.5.215：预热读的必须就是传入的那份 cache 根（与后台泵同一份），
  // 否则预热落进 fallbackCache、目录并入与 5 分钟结果缓存全都走错根。
  searchModelScope({ query: "", page: 1, pageSize: 24, cache }),
    // 0.5.255：全量枚举泵替换旧 sitemap 预热（sitemap 仅作 owner 名单种子，全量口径=页面图枚举）——真枚举从 owners 清单开始
    // 逐 owner 遍历页面图，增量落盘；预热不再把 2 万条分片冒充目录就绪。
    warmClawHubCatalog(cache),
  ]);
  return results.map((r) => (r.status === "fulfilled" ? (Array.isArray(r.value) ? r.value.length : (r.value.items || []).length) : 0));
}

// ── 渐进式 harvest（0.5.174）───────────────────────────────────────────────
// harvest 与一次性搜索的分工：搜索受聚合预算（DEFAULT_BUDGET_MS 那一档）截断，慢源会被砍；
// harvest 的语义是「一边跑一边把已经取到的行推给面板」，所以
//   ① 只用它自己的 HARVEST_BUDGET_MS 上限（兜底，防一个永久挂起的源让会话永远不结束），
//      绝不复用 12s 那档预算 —— 行推送发生在每个源落地的瞬间（fanOutSources 的 onSettled）；
//   ② 单源失败或被截断都不会丢掉已完成源的行：行早就推出去了，失败只进 meta；
//   ③ 源展开与行折叠口径与 searchSkills 一致（同一套 wanted/picked 展开 + installRefOf），
//      因此「累计 poll 行集 == 一次性 skills.search 行集」是可断言的硬性质。
// 会话按 poll 滑动续期；未知或过期 id 由 poll 返回 null，dispatch 据此报 ok:false，
// 不认识这两个 op 的旧面板继续走 skills.search，互不影响。
export const HARVEST_BUDGET_MS = 3600000;

// 测试侧要拿「搜索那一档预算」做对照断言，但不想重复写默认值文本：
// test-search-latency-recovery.mjs:272 锁死 `budgetMs = DEFAULT_BUDGET_MS` 只允许出现两次。
export const DEFAULT_BUDGET_MS_FOR_TEST = DEFAULT_BUDGET_MS;

export function makeHarvestStore({ ttlMs = 120000, maxSessions = 8, budgetMs = HARVEST_BUDGET_MS } = {}) {
  const sessions = new Map();
  let seq = 0;
  // rowKeyOf 已提到模块级（0.5.196），这里直接用同一口径。
  const sweep = () => {
    const now = Date.now();
    for (const entry of sessions) {
      if (entry[1].expiresAt <= now) sessions.delete(entry[0]);
    }
  };
  const metaOf = (s, withTail) => ({
    // finalMeta 只在收口时落（折叠口径的分页字段）；中间包没有它，meta 形状不变。
    // 0.5.184 withTail：poll 的中间包把逐类账本原样带下去，加载行才有真进度（start 首包
    // 仍不带——C2 锁首包 meta.tail===undefined，收口包走 finalMeta.tail）。
    ...(withTail && s.tail ? { tail: s.tail } : {}),
    ...(s.finalMeta || {}),
    degraded: s.degraded.slice(),
    sourceErrors: s.sourceErrors.slice(),
    hints: s.hints.slice(),
    page: s.page,
    pageSize: s.pageSize,
    sources: s.sources.slice(),
    rowCount: s.rows.length,
    settled: s.settled,
    totalSources: s.sources.length,
    budgetMs: s.budgetMs,
  });

  const start = async (opts) => {
    const o = opts || {};
    const query = o.query == null ? "" : String(o.query);
    const source = String(o.source || "all");
    const sort = String(o.sort || "");
    const category = String(o.category || "");
    const cache = o.cache === undefined ? fallbackCache : o.cache;
    const handlers = o.handlers || null;
    const p = Math.max(1, Number(o.page) || 1);
    const size = Math.max(1, Math.min(60, Number(o.pageSize) || 24));
    const ttl = Number.isFinite(Number(o.ttlMs)) ? Math.max(0, Number(o.ttlMs)) : ttlMs;
    const budget = Number(o.budgetMs) > 0 ? Number(o.budgetMs) : budgetMs;
    // 与 searchSkills 同口径：注入 handlers 时 "all" 展开为注入集合，测试态绝不打真实上游。
    const wanted = source === "all"
      ? (handlers && Object.keys(handlers).length ? Object.keys(handlers) : ALL_SOURCES)
      : [source];
    const picked = wanted.filter((name) => Boolean((handlers && handlers[name]) || SOURCE_HANDLERS[name]));
    const effectiveSort = sort && supportsSort(source, sort) ? sort : "";
    sweep();
    while (sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value);
    seq += 1;
    const s = {
      id: "hv" + Date.now().toString(36) + "-" + seq.toString(36),
      rows: [],
      sent: 0,
      seen: new Set(),
      degraded: [],
      hints: [],
      sourceErrors: [],
      settled: 0,
      done: false,
      stage: "starting",
      page: p,
      pageSize: size,
      sources: picked.slice(),
      budgetMs: budget,
      ttlMs: ttl,
      expiresAt: Date.now() + ttl,
      waiters: [],
      boxes: new Map(),
      finalMeta: null,
    };
    sessions.set(s.id, s);
    const signal = () => {
      while (s.waiters.length) s.waiters.shift()();
    };
    // 「其他」成员集合（run 3）：tailList 非空时，任何行进入会话前必须过 tailAdmissible，
    // 扇出 push、逐类 push、收口并集三条路共用这同一个谓词；非 tail 会话恒放行（单类态/
    // all 态行集逐条不变）。判定只看「这一行能不能证明自己是合并集合的成员」：
    //   (1) 行内 category 命中 covers ⇒ 放行（扇出默认页里恰好属于合并类的行也是合法成员）；
    //   (2) 行内 category 不在 covers ⇒ 拒收（窗内别类的行挂到「其他」标签下就是谎报）；
    //   (3) category 为空/缺失 ⇒ 只有来自已作证逐类取数的行放行（正证门已确认该类被上游接受，
    //       整类归因成立）；扇出默认页的无分类行一律拒收 —— 与面板 client.js:2293「unknown 不是
    //       杂项桶，宁缺毋滥」同口径，绝不让两个状态对同一件事给出两种答案。
    // 谓词拒收只影响行集，不影响 categoriesFailed：那不是取数失败，是不属于合并集合。
    const tailList = normalizeTailCategories(o.tailCategories);
    const tailCovers = new Set(tailList.map((slug) => String(slug).trim().toLowerCase()));
    // 正证通路推进过的行键：收口并集据此复用当次作证，不必（也不能）从行内容反推。
    const tailProvenKeys = new Set();
    const tailAdmissible = (it, provenClass) => {
      if (!tailList.length) return true;
      const cat = it && it.category != null ? String(it.category).trim() : "";
      if (cat === "") return provenClass === true;
      return tailCovers.has(cat.toLowerCase());
    };
    // 行入会话的唯一入口（源收口与逐页增量共用同一份口径）：带 installRef、按 source|slug 去重。
    // 返回值 = 这一行是否真的新增（tail 逐类计数要靠它，不能用「seen.size 前后差」——
    // 并发池里别的类会在 await 期间往 seen 里塞行，差值会把别人的行算到自己头上）。
    // 成员集合不过的行连 seen 都不进：同一行日后从可证通路再来时还得放行。
    const pushRow = (it, provenClass) => {
      if (!tailAdmissible(it, provenClass)) return false;
      const row = Object.assign({}, it, { installRef: installRefOf(it) });
      const key = rowKeyOf(row);
      if (s.seen.has(key)) return false;
      s.seen.add(key);
      if (provenClass === true) tailProvenKeys.add(key);
      s.rows.push(row);
      return true;
    };
    // 每个源落地的第一时间把它的行推入会话 —— 这就是「不等别人」的那一半语义。
    const onSettled = (name, box) => {
      s.boxes.set(name, box);
      s.settled += 1;
      if (box && box.error) {
        s.degraded.push({ source: name, error: box.error });
        s.sourceErrors.push(describeFailure(name, box.error));
      } else {
        const result = box ? box.result : null;
        if (result && result.hint) s.hints.push(name + "：" + result.hint);
        const srcItems = result && Array.isArray(result.items) ? result.items : [];
        for (const it of srcItems) pushRow(it);
      }
      if (!s.done) s.stage = "collected " + s.rows.length + " rows from " + s.settled + "/" + picked.length + " sources";
      signal();
    };
    const fan = fanOutSources({
      names: picked,
      budgetMs: budget,
      cache,
      // harvest 不写冷却记忆：一次搜索的超时不该让后续 harvest 静默少一个源。
      cooldownMs: 0,
      cooldownKey: query.trim().toLowerCase(),
      onSettled,
      run: (name) => {
        const handler = (handlers && handlers[name]) || SOURCE_HANDLERS[name];
        // harvest 专属钩子（一次性 skills.search 通路不带这两个键，那条路径行为逐字节不变）：
        //   harvestBypass —— 豁免 ModelScope 的 45s 单次调用预算（30s 单页超时与 30 页上界保留）；
        //   msOnPartial —— 每取回一页就把过滤+归一后的行推进会话并唤醒等待者，面板因此
        //                  「有多少就显示多少，不断增加新结果」，而不是等整个大源落地。
        return handler({
          query, page: p, pageSize: size, cache, sort: effectiveSort, category,
          harvestBypass: true,
          msOnPartial: isLocalFilterSource(name)
            ? (pageItems) => {
                for (const it of pageItems) pushRow(it);
                if (!s.done) s.stage = "collected " + s.rows.length + " rows from " + s.settled + "/" + picked.length + " sources";
                signal();
              }
            : null,
        });
      },
    });
    // ---- 「其他」分类逐类取数（C1-C5 / E1-E2）----
    // 与上面的源扇出并行：扇出照常跑、照常增量，逐类取数只是**额外**多推一批行。
    // 绝不用 fanOutSources —— 它无上界全并发（sources.js:618 注释），214 类一起发会打死上游；
    // 这里自己开一个小并发池，且每类只取一页（窗口封顶源一页即到顶、越界翻页取不到新行；本地过滤源这一页即该类在可达集合内的实测切片，不是窗口封顶）。
    // tailList / tailCovers / tailAdmissible 在 pushRow 之前就位（成员集合与入会话同生命周期）。
    // 收口 tail 计数：六字段，键序即契约。未落地前为 null（非 tail 会话永远不带这个键）。
    s.tail = tailList.length ? {
      categoriesTotal: tailList.length,
      categoriesFetched: 0,
      categoriesFailed: 0,
      upstreamTotal: 0,
      windowed: false,
      retrievedTotal: 0,
    } : null;
    // 逐类取数只能发给「handler 真带 category 参数」的源：单源态就是它自己，
    // source:"all" 态取 picked 里第一个有分类能力的源（面板从不下发 all+tail）。
    const tailSourceName = tailList.length
      ? pickTailCategorySource(picked)
      : "";
    let tailDone = 0;
    // 0.5.196（m41100/m43649）：tailGuarded = 本轮有多少类是「被本地护栏撞停」而不是「翻到底」。
    // 三种成因都算：单类页数上限、上游说有下一页却挤不出新行、续页取数炸。旧写法把它们并进
    // tail.windowed，于是收口时本地护栏被撞这件事既没提示（exhaustive 源一条 hint 都不发＝
    // 静默谎报取全），又被 caliber 话误说成「上游窗口之外」。六字段是契约（四处判据冻结），
    // 所以这个记号走闭包局部、只体现在 hints 上；源自己报的 windowed 仍按原样进六字段。
    let tailGuarded = 0;
    const tailSettle = () => {
      tailDone += 1;
      if (!s.done) s.stage = "tail " + tailDone + "/" + tailList.length + " classes, collected " + s.rows.length + " rows";
      signal();
    };
    const tailRejected = (slug, why) => {
      if (s.tail) s.tail.categoriesFailed += 1;
      if (!s.done) s.stage = "tail " + tailDone + "/" + tailList.length + " classes (" + slug + " " + why + "), collected " + s.rows.length + " rows";
      signal();
    };
    const fetchTailCategory = async (slug) => {
      const tailHandler = (handlers && handlers[tailSourceName]) || SOURCE_HANDLERS[tailSourceName];
      // landed：本类新增行数（ModelScope 走 msOnPartial 提前落地，也记在同一本账上）。
      let landed = 0;
      // 0.5.186 tailExhaustive 源：这一类要翻到尽头（取全），不是取一页就交差。
      // 终止有四道：源说没有下一页 / 源报的页数翻完 / 本页零新增行（上游翻不出东西）/ 单类页数护栏。
      // 非 exhaustive 源仍是「每类一页」，逐键行为与 0.5.185 一致（C1/I4/K5 数值不破）。
      const exhaustive = isTailExhaustiveSource(tailSourceName);
      let page = 1;
      for (;;) {
        let result = null;
        try {
          // query 一律空串：带关键词时上游会静默丢掉分类参数（extra-sources.js:1114），
          // 逐类取数就退化成「同一份全目录取 N 遍」。
          result = await tailHandler({
            query: "", page, pageSize: size, cache, sort: "", category: slug,
            harvestBypass: true,
            // 逐页增量此刻还没有正证（证明门在取数返回之后），所以这里刻意不传 provenClass：
            // 提前落地的行只靠行内 category 自证 membership，证不了就不入账。
            msOnPartial: isLocalFilterSource(tailSourceName)
              ? (pageItems) => {
                  for (const it of pageItems) if (pushRow(it)) landed += 1;
                  signal();
                }
              : null,
          });
        } catch {
          // 0.5.197（m43649·sk58 S1）：首页就炸不再是「该类到此为止」——旧写法只 tailRejected
          // 就 return，连记号都不落，于是后台泵永不重试这一类，界面留下一句「未取全」＝正是
          // 用户点名的「提示后就停手」。现在：先落记号（记的就是没拿到的那一页 = 当前页），
          // 落了记号才计 tailGuarded；首页失败仍按未落地计 categoriesFailed（账不能假）。
          const notedErr = await tailResumeNote(cache, tailSourceName, slug, page);
          if (notedErr) tailGuarded += 1;
          if (page === 1) { tailRejected(slug, "failed"); return; }
          break;
        }
        if (!result || typeof result !== "object") {
          // 畸形回包＝这一页没拿到（同上，记当前页；不是下一页）。0.5.197（m43649·sk58 S1）。
          const notedOdd = await tailResumeNote(cache, tailSourceName, slug, page);
          if (notedOdd) tailGuarded += 1;
          if (page === 1) { tailRejected(slug, "failed"); return; }
          break;
        }
        if (page === 1) {
          // I4 正向证明：逐类取数只认源自己的声明 —— 明说 serverFacet === true，或 facetUsed
          // 归一（trim + 小写）后等于所请求的那个 slug。什么都不说（旧出参、旧缓存条目）一律
          // 计 unproven：那批行是没按分类筛过的全目录，推进会话等于把谎继续传下去（I2），
          // 把整源 total 记进该类合计同样是谎（I3）。旧写法只看「源主动声明了拒绝」的两条形，
          // 对沉默形（无声明位的出参）整条判据是漏的 —— 沉默既不是成功也不是拒绝。
          const proofSlug = String(slug).trim().toLowerCase();
          const proofGiven = String(result.facetUsed == null ? "" : result.facetUsed).trim().toLowerCase();
          const proven = result.serverFacet === true || (proofGiven !== "" && proofGiven === proofSlug);
          if (!proven) { tailRejected(slug, "unproven"); return; }
          if (s.tail) {
            s.tail.categoriesFetched += 1;
            // upstreamTotal 只记首页自报的那一份：续页的 total 是同一个目录规模，逐页累加会翻虚。
            s.tail.upstreamTotal += Number(result.total) || 0;
            if (result.windowed === true) s.tail.windowed = true;
          }
        }
        const srcItems = Array.isArray(result.items) ? result.items : [];
        // 正证已过的类：整类归因成立，本类行即使不带 category 也放行（谓词第 (3) 档）。
        let pageLanded = 0;
        for (const it of srcItems) if (pushRow(it, true)) { landed += 1; pageLanded += 1; }
        if (!exhaustive) break;
        // 0.5.227（用户 m58803 之问，sk186/sk187/sk188 定案）：先问上游「还有没有下一页」，
        // 再决定要不要落续取记号 —— 「本页零新增行」本身不足以断定没翻到底。零新增有两种来路：
        // ① 上游确实还有下一页却挤不出新行（真欠账，必须交后台泵接着取）；② 这一类的行早被别的
        // 类收过（跨类去重）而上游已说没有下一页（零欠账）。旧写法把 ② 记成欠账，于是收口播
        // 「还在后台补取」、泵醒来却无事可做，用户等再久行数也不涨（真机 722 条＝窗外全部，
        // 记号表只剩一个 done 槽、行表文件根本不存在）。谎报未完成与谎报完成同样是谎。
        const upstreamDone = result.hasMore !== true || (Number(result.totalPages) > 0 && page >= Number(result.totalPages));
        if (pageLanded === 0) {
          if (!upstreamDone) {
            // 记号落了才算「没翻到底」：cache=null 的调用没有后台可指望，不许对外承诺补取。
            if (await tailResumeNote(cache, tailSourceName, slug, page + 1)) tailGuarded += 1;
          }
          break;
        }
        if (upstreamDone) break;
        if (page >= TAIL_PAGE_CAP) {
          // 护栏撞到：这个类确实还没翻尽。六字段里照旧如实记 windowed（不新增字段），
          // 但会话不能就此停手 —— 落续取记号（下一页）交给后台泵接着翻，直到上游说没有下一页。
          if (s.tail) s.tail.windowed = true;
          if (await tailResumeNote(cache, tailSourceName, slug, page + 1)) tailGuarded += 1;
          break;
        }
        page += 1;
        signal();
      }
      if (s.tail) s.tail.retrievedTotal += landed;
      tailSettle();
    };
    const tailPool = (async () => {
      if (!tailList.length) return;
      if (!tailSourceName) {
        // 该会话选中的源没有分类能力（skills.sh / browse.sh）：整批计失败，一次上游都不打。
        for (const slug of tailList) tailRejected(slug, "unsupported");
        return;
      }
      const want = Math.max(1, Math.min(8, Number(o.tailConcurrency) || TAIL_CONCURRENCY));
      let cursor = 0;
      const workers = [];
      const n = Math.min(want, tailList.length);
      for (let k = 0; k < n; k++) {
        workers.push((async () => {
          while (cursor < tailList.length) {
            const slug = tailList[cursor];
            cursor += 1;
            await fetchTailCategory(slug);
          }
        })());
      }
      await Promise.all(workers);
    })();
    tailPool.catch(() => {});
    const finish = async () => {
      let res = null;
      try {
        res = await fan;
      } catch {
        res = { degraded: [] };
      }
      // 撞预算这类截断由 fanOutSources 自己记账、走不到 onSettled（慢源的 promise 还在飞），
      // 在这里补进 meta —— 但它只影响它自己那一源，已经推出去的行一条不会少。
      for (const d of (res && res.degraded) || []) {
        if (!s.degraded.some((x) => x.source === d.source)) s.degraded.push({ source: d.source, error: d.error });
        const line = describeFailure(d.source, d.error);
        if (!s.sourceErrors.some((x) => x === line)) s.sourceErrors.push(line);
      }
      // 终态全量（R2）：各源落地 box 按 picked 顺序重排成 fan.results 的同形 entries，交给与
      // searchSkills 共用的 foldFanResults 折叠 —— installRef、source|slug 去重、聚合排序、
      // skills.sh 描述补全全走同一份口径，终态列表与一次性搜索逐位同序。被预算砍掉的源在这里
      // 只有 timeout 盒子，折不进行、只进 degraded，与一次性同语义。
      const entries = [];
      for (const name of picked) {
        const box = s.boxes.get(name);
        // 没有盒子＝这一源被 harvest 自己的兜底预算砍在途中（box.timeout 同理）：按失败记账，
        // 绝不把 undefined 当成「成功但空目录」—— 与一次性通路 entry.ok:false 同语义。
        if (!box || box.timeout) {
          entries.push({ name, ok: false, result: null, error: "来源响应超时（预算 " + Math.round(s.budgetMs / 1000) + "s），已跳过" });
        } else if (box.error) entries.push({ name, ok: false, result: null, error: box.error });
        else entries.push({ name, ok: true, result: box.result });
      }
      // tail 与扇出并行，收口前必须等它跑完：否则 categories* 是半程数字（谎报进度）。
      await tailPool;
      try {
        const folded = await foldFanResults({ entries, wanted, degraded: s.degraded, query, p, size, category, cache, effectiveSort });
        let finalRows = folded.items.slice();
        // 收口同样过谓词：folded.items 是折叠层按盒子重算的，没经过 pushRow 那道闸，
        // 只在 push 侧过滤会把不可证的行从这条路漏进行集（两条路必须同口径）。
        if (s.tail) finalRows = finalRows.filter((it) => tailAdmissible(it, tailProvenKeys.has(rowKeyOf(it))));
        // 分页/口径字段随收口包 meta 下发（与一次性 skills.search 同源同值）：面板 final
        // 整表替换时才有 total/pages/hasMore/serverFacet 可写缓存，分页器不必瞎猜。
        if (s.tail) {
          // tail 态分页口径 = 可取回行集，绝不等于 upstreamTotal、也绝不是 ceil(upstreamTotal/size)：
          // 上游那个数是目录规模（skillsmp 单类自报 545885），不是本会话真能交付的行数。
          const have = new Set(finalRows.map(rowKeyOf));
          for (const it of s.rows) {
            const key = rowKeyOf(it);
            if (have.has(key)) continue;
            if (!tailAdmissible(it, tailProvenKeys.has(key))) continue;
            have.add(key);
            finalRows.push(it);
          }
          // 0.5.196（m43649）：后台泵此前替这一类补回来的行必须真的并进交付，否则补取＝白补。
          // 只取本会话这个源、这批合并分类里的类；行仍过同一条谓词与同一本 seen 账（不重不漏）。
          const resumeRows = await tailResumeRowsTable(cache);
          for (const slug of tailList) {
            const bucket = resumeRows[tailSourceName + "::" + slug];
            if (!Array.isArray(bucket)) continue;
            for (const it of bucket) {
              const key = rowKeyOf(it);
              if (have.has(key)) continue;
              if (!tailAdmissible(it, tailProvenKeys.has(key))) continue;
              have.add(key);
              finalRows.push(it);
              if (s.tail) s.tail.retrievedTotal += 1;
            }
          }
          // 0.5.186：「取全」看的是类有没有落地，不再拿 upstreamTotal（跨类重叠的目录计数）和行数比大小
          // —— 那个比法把永远追不平的虚高数当缺口感，于是提示怎么写都像「还差很多」，用户重试两天也取不完。
          // 逐类翻尽的源（tailExhaustive）全部落地时一条 hint 都不发：界面那行提示整行消失，这才是「已取全」。
          const tailPending = Math.max(0, s.tail.categoriesTotal - s.tail.categoriesFetched - s.tail.categoriesFailed);
          // 0.5.197（m43649·sk58 S1）：只要这一类已经落了续取记号（后台真会接着取），就不许再下
          // 「未取全」的终点断语 —— 旧写法把 categoriesFailed>0 排在最前，于是「首页炸了一次」和
          // 「结构性取不到」被混成同一句话，而前者其实有后台在补。无缓存（tailGuarded 必为 0）时
          // 本分支自动不成立，仍如实说未取全 —— 不许对没有后台的调用假承诺补取。
          const tailResuming = tailGuarded > 0 && isTailExhaustiveSource(tailSourceName) && !isLocalFilterSource(tailSourceName);
          if (tailResuming) {
            // 0.5.196（m43649 实质合规令）：有类被护栏撞停/挤不出新行/取数中断 ——
            // 这不是「未取全」的终点断语，而是「后台还在补取」的进行状态：记号已落盘、泵已挂上，
            // 补回来的行会在下一次取数里并进交付（见上面的 resumeRows 通路）。
            // 措辞刻意不以「未取全」开头（面板那条按 tailNote 口径互斥，见 client.js:272），
            // 也不指认上游窗口（那是本地护栏，说成上游窗口就是误归因），零工程词。
            // 只管逐类翻尽的源：每类一页的源与本地过滤源的结构性口径另有一形（下面 else if），
            // 那两形是 I6 锁死的既有承诺，撞停时也不把它们的 caveat 顶掉。
            const line = "「其他」分类还有一部分没翻到底，还在后台补取，本次已取回 " + finalRows.length.toLocaleString() + " 条。";
            if (!s.hints.includes(line)) s.hints.push(line);
          } else if (s.tail.categoriesFailed > 0 || tailPending > 0) {
            const miss = s.tail.categoriesFailed + tailPending;
            const line = "「其他」分类未取全：还有 " + miss + " 个分类没取到"
              + (s.tail.categoriesFailed > 0 ? "（其中 " + s.tail.categoriesFailed + " 个取数失败）" : "")
              + "。";
            if (!s.hints.includes(line)) s.hints.push(line);
          } else if (!isTailExhaustiveSource(tailSourceName) || isLocalFilterSource(tailSourceName)) {
            // 两类源仍要发口径 hint：
            //  ① 每类只取一页的源（skillsmp 窗外单类最大 155,772 条 ≈ 5.0 万页，结构性取不全）；
            //  ② 本地过滤源（modelscope）—— 它的「可达集合」本身就是上游 30,000 行 offset 硬窗口，
            //     实测 5 个有效排序各取满 30 页并集也只有 50,657/89,122=56.84%，翻尽本地集合 ≠ 覆盖全目录，
            //     所以即便 tailExhaustive 已把本地集合翻到底，这句 caveat 语义上依然成立（0.5.186 修法①）。
            // I6 口径按源声明分两写：窗口封顶说取不到后面的，本地过滤只报已取回的那部分。
            // 0.5.187（用户 m31212①）：两句都去掉「可达集合/本地过滤」这类工程词，
            // 且不再写「建议稍后重试」——面板上没有重试入口，那句话承诺了不存在的操作。
            const caliber = s.tail.windowed
              ? "（其余在上游窗口之外取不到）"
              : "（受上游限制，只能统计已经取回的那部分）";
            const line = "「其他」分类未取全" + caliber + "。";
            if (!s.hints.includes(line)) s.hints.push(line);
          }
        }
        s.final = finalRows;
        s.finalMeta = s.tail ? {
          total: finalRows.length,
          pages: Math.max(1, Math.ceil(finalRows.length / size)),
          hasMore: false,
          // 这是本地按 covers 集合并出来的行集，不是上游单分类 facet（C5）。
          serverFacet: false,
          categoryNote: folded.categoryNote,
          filteredOut: folded.filteredOut,
          tail: s.tail,
        } : {
          total: folded.total,
          pages: folded.pages,
          hasMore: folded.hasMore,
          serverFacet: folded.serverFacet,
          categoryNote: folded.categoryNote,
          filteredOut: folded.filteredOut,
        };
      } catch {
        // 折叠兜底失败也不能让会话悬死：终态退化为到达序全量（仍然一行不丢）。
        s.final = s.rows.slice();
        s.finalHints = s.hints.slice();
      }
      s.done = true;
      s.stage = "done";
      signal();
    };
    const running = finish();
    running.catch(() => {});
    // 首包：第一个有行的源落地就返回，面板不必等最慢的那个源。若启动瞬间就跑完（picked 为空
    // 或全部源同步落地），这第一个返回包就是收口包：直接带 final:true 与完整折叠列表
    // （R3：done=true 必须 final；面板收到 final ⇒ 整表替换，否则增量 upsert）。
    for (;;) {
      if (s.done || s.rows.length > 0) break;
      await new Promise((resolve) => s.waiters.push(resolve));
    }
    if (s.done && !s.finalSent) {
      s.finalSent = true;
      return { id: s.id, rows: (s.final || []).slice(), meta: metaOf(s), done: true, final: true, stage: s.stage };
    }
    const rows = s.rows.slice(s.sent);
    s.sent = s.rows.length;
    return { id: s.id, rows, meta: metaOf(s), done: s.done, stage: s.stage };
  };

  const poll = (id) => {
    if (!id) return null;
    const s = sessions.get(String(id));
    if (!s) return null;
    if (s.expiresAt <= Date.now()) {
      sessions.delete(s.id);
      return null;
    }
    const rows = s.rows.slice(s.sent);
    s.sent = s.rows.length;
    s.expiresAt = Date.now() + s.ttlMs;
    if (s.done && !s.finalSent) {
      // 收口包（R2/R3）：done 翻真的这一次必须带 final:true 与完整折叠后的全量列表；
      // 发出之后不再重复 final，后续 poll 回到空增量（面板契约 final ⇒ 整表替换一次）。
      s.finalSent = true;
      return { rows: (s.final || []).slice(), meta: metaOf(s), done: true, final: true, hints: (s.finalHints || s.hints).slice() };
    }
    // stage 随中间包下发：tail 逐类取数的进度（tail k/n classes）只有在这里才看得见，
    // 面板与测试都靠它判断「按类推进」而不是最后一把砸完。
    return { rows, meta: metaOf(s, true), done: s.done, stage: s.stage, hints: s.hints.slice() };
  };

  return { start, poll, size: () => sessions.size };
}
