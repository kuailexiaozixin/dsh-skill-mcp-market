// Smithery（https://smithery.ai）MCP 注册表通路。
// 0.5.321 新增：插件此前只有 registry + lobehub 两个 MCP 市场；Smithery 是第三个独立市场
// （HarnessKit 项目证实这些端点公开可用：GET api.smithery.ai/servers?pageSize=&page=）。
//
// 上游实测（2026-12-10，真机）：
//   · `pagination.totalCount = 20,729`（官方宣称的服务器总数，面板 total 以此为准）
//   · pageSize 上限 100（500/1000 直接 400 too_big）
//   · 分页深度封 5 页：page 1–5 各 100 条，page 6 起回空数组 ⇒ 匿名清单只服务前 500 条
//   · `sortBy` / `sortOrder` 被忽略（五种取值首条恒为 brave）⇒ 不能靠换序扩面
//   · `q=` 直接 500 ⇒ 搜索只能本地筛已取回的 500 条
//   连接路由未证实（api.smithery.ai/servers/{name}/mcp 与 /sse 均 404，
//   www.smithery.ai/api/mcp/{name} 404）⇒ 绝不臆造安装命令，卡片如实标 installable:false。
import { getJson } from "./http.js";
import { appendChunked, getChunked, readCacheEntryDisk } from "./sources.js";

const SMITHERY_API = "https://api.smithery.ai";
const SMITHERY_PAGE_SIZE = 100;
const SMITHERY_MAX_PAGES = 5;
export const SMITHERY_CATALOG_KEY = "smithery_servers_catalog";
const SMITHERY_CATALOG_TTL = 7 * 24 * 3600 * 1000;
const SMITHERY_TOTAL_KEY = "smithery_servers_total";

async function fetchPage(page) {
  const url = `${SMITHERY_API}/servers?pageSize=${SMITHERY_PAGE_SIZE}&page=${page}`;
  const payload = await getJson(url, { timeoutMs: 25000 });
  const servers = Array.isArray(payload && payload.servers) ? payload.servers : [];
  const pagination = (payload && payload.pagination) || {};
  return { servers, totalCount: Number(pagination.totalCount) || 0 };
}

function mapServer(raw) {
  const qn = String(raw.qualifiedName || `${raw.namespace || ''}${raw.slug ? '/' + raw.slug : ''}`);
  return {
    id: `smithery:${qn}`,
    slug: qn,
    name: raw.displayName || qn,
    description: String(raw.description || '').slice(0, 300),
    category: '',
    transport: raw.remote ? 'streamable-http' : 'stdio',
    envRequired: [],
    envHints: {},
    // 连接路由未证实 ⇒ 不假装能一键装（见文件头实测记录）
    installable: false,
    homepage: raw.homepage || `https://smithery.ai/server/${qn}`,
    owner: raw.namespace || '',
    installs: Number(raw.useCount) || 0,
    verified: Boolean(raw.verified),
    source: 'smithery',
  };
}

/** 取尽匿名可得的 500 条并落缓存（每页独立缓存，重复调用零请求）。 */
export async function loadSmitheryCatalog(cache, query = "", options = {}) {
  // 0.5.321：整份清单按 SMITHERY_CATALOG_TTL 缓存——每次浏览都重打 5 个上游请求既慢也没必要，
  // 上游这批内容本身是天级变动。缓存不可用时照常直取。
  if (cache) {
    const cachedAll = await cache.get(SMITHERY_CATALOG_KEY, SMITHERY_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(cachedAll) && cachedAll.length) {
      // 总数单独存一个键：数组属性过不了 JSON 往返，挂在数组上会丢。
      const cachedTotal = await cache.get(SMITHERY_TOTAL_KEY, SMITHERY_CATALOG_TTL).catch(() => undefined);
      const total = Number(cachedTotal) > 0 ? Number(cachedTotal) : cachedAll.length;
      return assemble(cachedAll, total, query, options);
    }
  }
  const pages = [];
  let totalCount = 0;
  for (let p = 1; p <= SMITHERY_MAX_PAGES; p += 1) {
    let page;
    try {
      page = await fetchPage(p);
    } catch {
      break;
    }
    if (!page.servers.length) break;
    totalCount = page.totalCount || totalCount;
    pages.push(...page.servers);
  }
  const seen = new Set();
  const all = [];
  for (const raw of pages) {
    const key = String(raw.qualifiedName || raw.id || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    all.push(raw);
  }
  if (cache && all.length) {
    // 清单与官方总数分两个键存：数组属性过不了 JSON 往返。
    await cache.put(SMITHERY_CATALOG_KEY, all, SMITHERY_CATALOG_TTL).catch(() => {});
    await cache.put(SMITHERY_TOTAL_KEY, totalCount, SMITHERY_CATALOG_TTL).catch(() => {});
  }
  return assemble(all, totalCount || all.length, query, options);
}

function assemble(all, totalCount, query, options) {
  const needle = String(query || '').trim().toLowerCase();
  const hit = needle
    ? all.filter((raw) => `${raw.qualifiedName || ''} ${raw.displayName || ''} ${raw.description || ''}`.toLowerCase().includes(needle))
    : all;
  // 0.5.321：本地切片分页——上游只服务前 5 页，取回的这批由我们自己分页交付，
  // 「翻下一页」必须能翻（面板分页导航的要求同其它市场）。
  const size = Math.max(1, Number(options.pageSize) || 40);
  const pageNumber = Math.max(1, Number(options.page) || 1);
  const start = (pageNumber - 1) * size;
  const cards = hit.slice(start, start + size).map(mapServer);
  const reachable = Math.min(totalCount, SMITHERY_MAX_PAGES * SMITHERY_PAGE_SIZE);
  return {
    total: totalCount || all.length,
    retrievedTotal: all.length,
    items: cards,
    page: pageNumber,
    pageSize: size,
    totalPages: Math.max(1, Math.ceil(hit.length / size)),
    canLoadMore: start + size < hit.length || (totalCount > all.length),
    categories: [],
    source: 'smithery',
    mcpDirs: [],
    catalogHint: totalCount > all.length
      ? `Smithery 官方共 ${totalCount.toLocaleString()} 个 MCP 服务器；匿名清单接口只服务前 ${reachable.toLocaleString()} 条（page 6 起回空、换序与 q 参数均不被上游支持），本机已取回 ${all.length.toLocaleString()} 条。需要更多请走 lobehub / 官方注册表。`
      : `Smithery 已取回全部 ${all.length.toLocaleString()} 条`,
  };
}

// ---------------------------------------------------------------- 技能侧（0.5.322）
// 实测（2026-12-10 真机）：
//   · /skills 官方 totalCount = 25,590；匿名分页同样封 5 页（page6 起空）
//   · sortBy/sortOrder/offset/cursor 均被忽略
//   · namespace= 与 category= 过滤真实生效且各自报 totalCount：
//       namespace=anthropics → total=95 一页取全；category=Design → total=2,219（仍封 500）
//   · 二部收敛实测：bootstrap 5 页 → 425 条 / 58 ns / 12 cats；
//     跑完 12 个分类 → 3,309 条 / 394 ns ⇒ 分类发现 namespace、namespace 再发现技能与新分类，
//     交替迭代可继续收敛（这是绕过 5 页封顶的唯一有效通路，同 skills.sh owner 枚举的路子）
//   · 每条带 gitUrl（完整 GitHub tree URL）、qualityScore、externalStars、categories
export const SMITHERY_SKILLS_CATALOG_KEY = "smithery_skills_catalog";
export const SMITHERY_SKILLS_PROGRESS_KEY = "smithery_skills_progress";
const SMITHERY_SKILLS_TTL = 30 * 24 * 3600 * 1000;
const SMITHERY_SKILLS_PAGE_SIZE = 100;
const SMITHERY_SKILLS_MAX_PAGES = 5;

async function fetchSmitherySkills(axis, value, page) {
  const base = SMITHERY_API + "/skills?pageSize=" + SMITHERY_SKILLS_PAGE_SIZE + "&page=" + page;
  const url = axis ? base + "&" + axis + "=" + encodeURIComponent(value) : base;
  const payload = await getJson(url, { timeoutMs: 25000 });
  const rows = Array.isArray(payload && payload.skills) ? payload.skills : [];
  const totalCount = Number(payload && payload.pagination && payload.pagination.totalCount) || 0;
  return { rows, totalCount };
}

/** 沿某条轴取尽可达页（空页/短页即停）。 */
async function drainSmitheryAxis(axis, value, absorb) {
  // 0.5.343：返回 {n, got}——got 表示是否真从上游取到过任意一页。调用方据此决定
  // 能否把该轴值标记为完成（先取数、成功后才标，失败不标）。
  let n = 0;
  let got = false;
  for (let p = 1; p <= SMITHERY_SKILLS_MAX_PAGES; p += 1) {
    let page;
    try { page = await fetchSmitherySkills(axis, value, p); } catch { break; }
    if (!page.rows.length) break;
    got = true;
    absorb(page.rows, page.totalCount);
    n += page.rows.length;
    if (page.rows.length < SMITHERY_SKILLS_PAGE_SIZE) break;
  }
  return { n, got };
}

let __smitherySkillsFlight = null;

/** 二部收敛枚举：交替消耗 namespace / category 两条队列，直到两轴都空或预算耗尽。 */
export async function pumpSmitherySkillsCatalog(cache, { maxMs = 240000 } = {}) {
  if (!cache) return 0;
  if (__smitherySkillsFlight) return __smitherySkillsFlight;
  __smitherySkillsFlight = (async () => {
    const prior = await getChunked(cache, SMITHERY_SKILLS_CATALOG_KEY, SMITHERY_SKILLS_TTL).catch(() => undefined);
    const seen = new Set((Array.isArray(prior) ? prior : []).map((r) => r.key));
    const pending = (await readCacheEntryDisk(cache, SMITHERY_SKILLS_PROGRESS_KEY, SMITHERY_SKILLS_TTL).catch(() => undefined))
      || { ns: [], cats: [], doneNs: [], doneCat: [], total: 0 };
    const nsQueue = new Set(pending.ns || []);
    const catQueue = new Set(pending.cats || []);
    const doneNs = new Set(pending.doneNs || []);
    const doneCat = new Set(pending.doneCat || []);
    const seedTried = new Set(pending.seedTried || []);
    let officialTotal = Number(pending.total) || 0;
    let added = 0;
    let batch = [];

    const absorb = (rows, totalCount) => {
      if (totalCount > 0) officialTotal = Math.max(officialTotal, totalCount);
      for (const raw of rows) {
        const key = String(raw.namespace || '') + '/' + String(raw.slug || '');
        if (key === '/' || seen.has(key)) continue;
        seen.add(key);
        if (raw.namespace && !doneNs.has(raw.namespace)) nsQueue.add(raw.namespace);
        for (const c of (Array.isArray(raw.categories) ? raw.categories : [])) {
          const cc = String(c || '').trim();
          if (cc && !doneCat.has(cc)) catQueue.add(cc);
        }
        batch.push({
          key,
          id: 'smithery:' + key,
          slug: raw.slug || key,
          name: raw.displayName || raw.slug || key,
          description: String(raw.description || '').slice(0, 400),
          owner: raw.namespace || '',
          homepage: raw.gitUrl || ('https://smithery.ai/skills/' + key),
          gitUrl: raw.gitUrl || '',
          stars: Number(raw.externalStars) || 0,
          installs: Number(raw.totalActivations) || 0,
          quality: Number(raw.qualityScore) || 0,
          verified: Boolean(raw.verified),
          categories: (Array.isArray(raw.categories) ? raw.categories : []).map(String),
          source: 'smithery',
        });
      }
    };
    const flush = async () => {
      if (!batch.length) return;
      const fresh = batch;
      batch = [];
      await appendChunked(cache, SMITHERY_SKILLS_CATALOG_KEY, fresh, SMITHERY_SKILLS_TTL);
      added += fresh.length;
    };
    const saveProgress = async () => {
      await cache.put(SMITHERY_SKILLS_PROGRESS_KEY, {
        ns: [...nsQueue], cats: [...catQueue],
        doneNs: [...doneNs], doneCat: [...doneCat],
        seedTried: [...seedTried],
        total: officialTotal,
      }, SMITHERY_SKILLS_TTL).catch(() => {});
    };

    // 0.5.343 修正：bootstrap 触发条件必须是「两条队列都空」，不是「目录为空」。
    // 旧形在目录已有 365 行时直接跳过 bootstrap，而进度被清空后两条队列又都是空的，
    // while 条件为假 ⇒ 整个枚举什么都不做、added=0，泵永远收敛在目录当前规模（真机形态）。
    // 现在：只要两条队列空就先 bootstrap 拿种子轴值，与目录已有多少行无关。
    if (!nsQueue.size && !catQueue.size) {
      await drainSmitheryAxis(null, '', absorb);
      await flush();
      await saveProgress();
    }

    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 240000);
    // 0.5.362：外部 namespace 种子（Smithery 技能新发现面）。
    // 二部收敛后队列双空、5,609 为可达闭包（大分类单轴 500 封顶外的技能其 namespace 永不露面）。
    // 实测：LobeHub 技能 identifier 首段/author 作候选 namespace 命中率 7/12（gptomics=330 等）。
    // 探针命中 → 入 nsQueue 走正常 drain；未命中记 seedTried 永不重试（total=0 是确定答案）。
    let seedCandidates = null;
    const seedMore = async () => {
      if (!seedCandidates) {
        const lh = (await getChunked(cache, "lobehub_skills_catalog", 30 * 24 * 3600 * 1000).catch(() => undefined)) || [];
        const cand = new Set();
        for (const r of lh) {
          const idf = String(r.identifier || r.key || r.slug || "");
          const dash = idf.indexOf("-");
          if (dash > 0) cand.add(idf.slice(0, dash).toLowerCase());
          if (r.author) cand.add(String(r.author).toLowerCase());
        }
        seedCandidates = [...cand];
      }
      let enqueued = 0;
      let probedNow = 0;
      for (const o of seedCandidates) {
        if (!o || seedTried.has(o) || doneNs.has(o) || nsQueue.has(o)) continue;
        if (Date.now() > deadline - 5000) break;
        if (probedNow >= 80) break; // 每批上限：探针与 drain 交替（初种吃光预算会饿死 drain）
        let total = 0;
        try {
          const page = await fetchSmitherySkills("namespace", o, 1);
          total = page.totalCount || 0;
        } catch { continue; } // 探针失败不记，下轮重试
        seedTried.add(o);
        probedNow += 1;
        if (total > 0) { nsQueue.add(o); enqueued += 1; }
      }
      if (enqueued) await saveProgress();
      return enqueued;
    };
    await seedMore();
    while ((nsQueue.size || catQueue.size) && Date.now() < deadline) {
      const cats = [...catQueue]; catQueue.clear();
      for (const c of cats) {
        if (Date.now() > deadline) { catQueue.add(c); break; }
      // 0.5.343：先取数、成功后才标完成。旧形 doneCat.add(c) 在取数前，
      // 取数失败或被 deadline 打断时该分类已被标完成却一行没取 ⇒ 假进度
      // （真机：12 分类 + 396 namespace 全 done 而目录只有 365 行）。
      const rc = await drainSmitheryAxis("category", c, absorb);
      if (rc && rc.got) doneCat.add(c); else { catQueue.add(c); break; }
        if (batch.length >= 4000) await flush();
      }
      const nss = [...nsQueue]; nsQueue.clear();
      for (const n of nss) {
        if (Date.now() > deadline) { nsQueue.add(n); break; }
      // 0.5.343：同上——成功才标完成，失败留下轮重试。
      const rn = await drainSmitheryAxis("namespace", n, absorb);
      if (rn && rn.got) doneNs.add(n); else { nsQueue.add(n); break; }
        if (batch.length >= 4000) await flush();
      }
      await flush();
      await saveProgress();
      if (!cats.length && !nss.length) {
        // 本轮无队列元素：尝试外部种子续种，有命中继续收敛，否则真收敛退出
        if ((await seedMore()) > 0) continue;
        break;
      }
    }
    await flush();
    return added;
  })();
  try {
    return await __smitherySkillsFlight;
  } finally {
    __smitherySkillsFlight = null;
  }
}

/** Smithery 技能浏览/检索：读本地二部收敛目录，总数报官方口径。 */
export async function searchSmitherySkills({ query = '', page = 1, pageSize = 24, category = '', cache } = {}) {
  const rows = cache
    ? (await getChunked(cache, SMITHERY_SKILLS_CATALOG_KEY, SMITHERY_SKILLS_TTL).catch(() => undefined)) || []
    : [];
  const all = Array.isArray(rows) ? rows : [];
  const needle = String(query || '').trim().toLowerCase();
  const cat = String(category || '').trim().toLowerCase();
  const hit = all.filter((r) => {
    if (cat && !(r.categories || []).some((c) => String(c).toLowerCase() === cat)) return false;
    if (!needle) return true;
    return (String(r.key) + ' ' + String(r.name) + ' ' + String(r.description) + ' ' + String(r.owner)).toLowerCase().includes(needle);
  });
  const size = Math.max(1, Number(pageSize) || 24);
  const p = Math.max(1, Number(page) || 1);
  const start = (p - 1) * size;
  const progress = cache
    ? await readCacheEntryDisk(cache, SMITHERY_SKILLS_PROGRESS_KEY, SMITHERY_SKILLS_TTL).catch(() => undefined)
    : undefined;
  const official = Number(progress && progress.total) || 0;
  const pure = !needle && !cat;
  const total = pure ? Math.max(hit.length, official) : hit.length;
  return {
    source: 'smithery',
    items: hit.slice(start, start + size),
    total,
    retrievedTotal: all.length,
    totalPages: Math.max(1, Math.ceil(Math.max(1, hit.length) / size)),
    hasMore: start + size < hit.length,
    serverFacet: false,
    // 0.5.331：这是「官方 total vs 本机已取回目录」的渐进目录。total 报官方口径（对账），
    // 但可浏览深度只能到本地目录——必须声明 progressive，聚合层才不得用官方 total 反推出
    // 两万空页（实测 total=25,590 反推 1,067 页，实际只取回 200 页）。
    catalogProgressive: official > hit.length,
    hint: pure && official > all.length
      ? 'Smithery 技能目录官方共 ' + official.toLocaleString() + ' 条，本机已枚举取回 ' + all.length.toLocaleString() + ' 条（namespace×category 二部收敛枚举中，翻页会继续往后取）'
      : 'Smithery 本地目录 ' + hit.length.toLocaleString() + ' 条命中',
  };
}

// Smithery MCP 泵：每 4h 取尽匿名 500 条目录（/servers 封 5 页×100），
// 追加到本地分片供面板秒开。与 LobeHub MCP 泵并行但独立键（smithery_mcp_catalog）。
import { startSmitheryMcpPump as _startSmitheryMcpPump, pumpSmitheryMcpCatalog as _pumpSmitheryMcpCatalog } from './smithery-pump.js';
export const startSmitheryMcpPump = _startSmitheryMcpPump;
export const pumpSmitheryMcpCatalog = _pumpSmitheryMcpCatalog;

import { loadSmitheryMcpCatalog as _loadSmitheryMcpCatalog } from "./smithery-pump.js";
export const loadSmitheryMcpCatalog = _loadSmitheryMcpCatalog;
