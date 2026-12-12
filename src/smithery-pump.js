// 0.5.332：Smithery MCP 目录泵。实测 /servers 匿名封 5 页 × 100 条 = 500 可取；
// sortBy/sortOrder 被忽略、/namespaces 需 401。
// 0.5.357 实测穷尽（直连 api.smithery.ai 逐参数验证）：q= → HTTP 500；
// search/owner/namespace/category/tag/query/keyword/name/term/filter/text 全部被忽略（恒回默认第一条）；
// offset≥500 恒空（与 pageSize 无关，pageSize>100 直接 400）；POST /servers、/search 皆 404；
// 主站 /api/servers、/api/search 皆 404，官网 /servers 只服务端渲染 129 个精选（sitemap 同源）、
// 前端 chunks 无任何 API 路径（搜索必走登录会话）。⇒ 匿名列表面封顶 500（去重 263）。
// 唯一额外的完整通路：单条 GET /servers/{qualifiedName} 无封顶、字段完整（实测 129 种子全取回）。
// 故本泵新增「sitemap 种子单取并入」：sitemap 的 129 个精选 qualifiedName 逐个单取，
// 不在目录里才取（增量），与 5 页列表并集。这是匿名下唯一能超出 500 窗口的发现面。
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
    // 0.5.357：sitemap 种子单取并入（超出 500 窗口的唯一匿名发现面，逐个完整取回）。
    try {
      const smResp = await fetch("https://smithery.ai/sitemap.xml", { signal: AbortSignal.timeout(25000) });
      if (smResp.ok) {
        const smText = await smResp.text();
        const seedNames = [...new Set([...smText.matchAll(/<loc>https:\/\/smithery\.ai\/servers\/([^<]+)<\/loc>/g)].map((m) => m[1]))];
        if (seedNames.length) {
          const existing2 = (await getChunked(cache, SMITHERY_MCP_CATALOG_KEY, SMITHERY_MCP_CATALOG_TTL).catch(() => undefined)) || [];
          const known2 = new Set(existing2.map((r) => r.key));
          const missing = seedNames.filter((qn) => qn && !known2.has(qn));
          const freshSeeds = [];
          for (const qn of missing) {
            try {
              const one = await getJson(SMITHERY_API + "/servers/" + encodeURIComponent(qn), { timeoutMs: 20000 });
              if (one && one.qualifiedName) {
                freshSeeds.push({
                  key: String(one.qualifiedName),
                  slug: String(one.qualifiedName),
                  name: one.displayName || String(one.qualifiedName),
                  description: String(one.description || "").slice(0, 300),
                  installs: Number(one.useCount) || 0,
                  verified: Boolean(one.verified),
                  remote: Boolean(one.remote),
                  homepage: one.homepage || ("https://smithery.ai/server/" + String(one.qualifiedName)),
                  source: "smithery",
                });
              }
            } catch { /* 单条失败不影响其余种子 */ }
            await new Promise((r) => setTimeout(r, 120));
          }
          if (freshSeeds.length) {
            await appendChunked(cache, SMITHERY_MCP_CATALOG_KEY, freshSeeds, SMITHERY_MCP_CATALOG_TTL);
            added += freshSeeds.length;
          }
        }
      }
    } catch { /* sitemap 不可用则只用 5 页列表面 */ }
    // 0.5.358：官方 MCP Registry 种子并入（新方案：registry 收录了 ai.smithery/* 条目，
    // 其 remotes URL 直含精确 qualifiedName —— server.smithery.ai/@{qn}/mcp；逐个单取完整数据。）
    // 实测：search=smithery 约 290 条/210 个唯一 qualifiedName，单取命中率约 63%（404 为已下架）。
    try {
      const regQns = new Set();
      let regCursor = "";
      for (let rp = 0; rp < 30; rp += 1) {
        const regUrl = "https://registry.modelcontextprotocol.io/v0.1/servers?limit=100&search=smithery" + (regCursor ? "&cursor=" + encodeURIComponent(regCursor) : "");
        let regPage;
        try {
          const rr = await fetch(regUrl, { signal: AbortSignal.timeout(25000), headers: { accept: "application/json" } });
          if (!rr.ok) break;
          regPage = await rr.json();
        } catch { break; }
        const regServers = Array.isArray(regPage && regPage.servers) ? regPage.servers : [];
        if (!regServers.length) break;
        for (const s of regServers) {
          const remotes = (s.server && s.server.remotes) || [];
          for (const rm of remotes) {
            const m = rm && /\/@(.+)\/mcp(?:\?.*)?$/.exec(String(rm.url || ""));
            if (m) regQns.add(m[1]);
          }
        }
        regCursor = (regPage.metadata && regPage.metadata.nextCursor) || "";
        if (!regCursor) break;
      }
      if (regQns.size) {
        const existing3 = (await getChunked(cache, SMITHERY_MCP_CATALOG_KEY, SMITHERY_MCP_CATALOG_TTL).catch(() => undefined)) || [];
        const known3 = new Set(existing3.map((r) => r.key));
        const freshReg = [];
        for (const qn of regQns) {
          if (known3.has(qn)) continue;
          try {
            const one = await getJson(SMITHERY_API + "/servers/" + encodeURIComponent(qn), { timeoutMs: 20000 });
            if (one && one.qualifiedName) {
              freshReg.push({
                key: String(one.qualifiedName),
                slug: String(one.qualifiedName),
                name: one.displayName || String(one.qualifiedName),
                description: String(one.description || "").slice(0, 300),
                installs: Number(one.useCount) || 0,
                verified: Boolean(one.verified),
                remote: Boolean(one.remote),
                homepage: one.homepage || ("https://smithery.ai/server/" + String(one.qualifiedName)),
                source: "smithery",
              });
            }
          } catch { /* 已下架(404)跳过 */ }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (freshReg.length) {
          await appendChunked(cache, SMITHERY_MCP_CATALOG_KEY, freshReg, SMITHERY_MCP_CATALOG_TTL);
          added += freshReg.length;
        }
      }
    } catch { /* registry 不可用则只用列表+sitemap 面 */ }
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
