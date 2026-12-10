// 0.5.332：Smithery MCP 500 条目录泵。
// 实测 /servers 匿名封 5 页 × 100 条 = 500 可取；sortBy/sortOrder 被忽略、/namespaces 需 401。
// 每 4h 轮转一次、跑完间隔 60s，TTL 7 天。只追加不重写（appendChunked）。
import { getJson } from './http.js';

const SMITHERY_API = 'https://api.smithery.ai';
export const SMITHERY_MCP_CATALOG_KEY = 'smithery_mcp_catalog';
const SMITHERY_MCP_CATALOG_TTL = 7 * 24 * 3600 * 1000;
const SMITHERY_MCP_ROUND_MS = 4 * 60 * 1000;
const SMITHERY_MCP_GAP_MS = 60 * 1000;
let __timer = null;
let __running = null;

async function fetchPage(p) {
  const url = SMITHERY_API + '/servers?pageSize=100&page=' + p;
  const payload = await getJson(url, { timeoutMs: 25000 });
  return Array.isArray(payload && payload.servers) ? payload.servers : [];
}

/** 取尽匿名 5 页并追加到本地目录。 */
export async function pumpSmitheryMcpCatalog(cache) {
  if (!cache) return 0;
  if (__running) return __running;
  __running = (async () => {
    const { appendChunked, getChunked } = await import('./sources.js');
    let added = 0;
    for (let p = 1; p <= 5; p += 1) {
      let rows;
      try { rows = await fetchPage(p); } catch { break; }
      if (!rows.length) break;
      const existing = (await getChunked(cache, SMITHERY_MCP_CATALOG_KEY, SMITHERY_MCP_CATALOG_TTL).catch(() => undefined)) || [];
      const known = new Set(existing.map((r) => r.key));
      const fresh = rows
        .map((raw) => ({
          key: String(raw.qualifiedName || raw.id || ''),
          slug: String(raw.qualifiedName || ''),
          name: raw.displayName || String(raw.qualifiedName || ''),
          description: String(raw.description || '').slice(0, 300),
          installs: Number(raw.useCount) || 0,
          verified: Boolean(raw.verified),
          remote: Boolean(raw.remote),
          homepage: raw.homepage || ('https://smithery.ai/server/' + String(raw.qualifiedName || '')),
          source: 'smithery',
        }))
        .filter((r) => r.key && !known.has(r.key));
      if (fresh.length) {
        await appendChunked(cache, SMITHERY_MCP_CATALOG_KEY, fresh, SMITHERY_MCP_CATALOG_TTL);
        added += fresh.length;
      }
      if (rows.length < 100) break;
    }
    return added;
  })();
  try { return await __running; } finally { __running = null; }
}

/** 宿主启动链用：延迟 3min 首次点火，之后每 4h 一轮，60s 后重试。unref 不占事件循环。 */
export function startSmitheryMcpPump(cache) {
  if (__timer) return;
  if (process.env.DSH_MARKET_NO_AUTO_PUMP === '1') return;
  const runOnce = async () => {
    try { await pumpSmitheryMcpCatalog(cache); } catch { /* 下轮再试 */ }
    __timer = setTimeout(runOnce, SMITHERY_MCP_GAP_MS);
    __timer.unref();
  };
  const first = setTimeout(runOnce, SMITHERY_MCP_ROUND_MS - 60000);
  first.unref();
  __timer = first;
}

export function stopSmitheryMcpPump() {
  if (__timer) { clearTimeout(__timer); __timer = null; }
}

// 面板用：读本地目录 + 官方 totalCount + 本地切片分页（0.5.331 progressive 契约）。
export async function loadSmitheryMcpCatalog(cache, query = "", options = {}) {
  const { getChunked } = await import("./sources.js");
  const rows = (await getChunked(cache, SMITHERY_MCP_CATALOG_KEY, SMITHERY_MCP_CATALOG_TTL).catch(() => undefined)) || [];
  const all = Array.isArray(rows) ? rows : [];
  const needle = String(query || "").trim().toLowerCase();
  const hit = needle
    ? all.filter((r) => (String(r.key) + " " + String(r.name) + " " + String(r.description)).toLowerCase().includes(needle))
    : all;
  const size = Math.max(1, Number(options.pageSize) || 40);
  const p = Math.max(1, Number(options.page) || 1);
  const start = (p - 1) * size;
  const official = 20729; // 2026-12-10 官方 totalCount（/servers 分页）
  return {
    source: "smithery",
    items: hit.slice(start, start + size),
    total: Math.max(hit.length, official),
    totalPages: Math.max(1, Math.ceil(Math.max(1, hit.length) / size)),
    canLoadMore: start + size < hit.length,
    catalogProgressive: official > hit.length,
    categories: [],
    mcpDirs: [],
    catalogHint: official > all.length
      ? "Smithery 官方共 " + official.toLocaleString() + " 个 MCP 服务器；匿名清单接口只服务前 500 条，本机已取回 " + all.length.toLocaleString() + " 条。更多请走 LobeHub MCP / 官方注册表。"
      : "Smithery 已取回全部 " + all.length.toLocaleString() + " 条",
  };
}
