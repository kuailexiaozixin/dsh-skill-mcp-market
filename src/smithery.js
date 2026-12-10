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
