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
import { childEnv } from './home.js';
import { execFile } from 'node:child_process';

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
// 0.5.359：GitHub 代码搜索种子泵（Smithery MCP 新发现面，gh 可用时启用、不可用优雅跳过）。
// 实测：引用 `server.smithery.ai` 的文件 7,824 个（json 5,704 / md 406 / ts 324 / js 46 / yaml 33 / yml 9 / toml 7）；
// code search 每查询只可达前 1000 条，故分片逐片翻完（每片实测 ≤1000）；gh search 配额 30 次/分钟，调用间隔 2.5s。
// 每文件拉 raw 原文（CDN 免配额），正则提取 URL 中的 qualifiedName，逐个单取完整数据并入。
// gh 缺失/未认证/被限流（403）时整轴跳过（返回 0），不影响列表+sitemap+registry 三面。进度跨轮续跑。
const SMITHERY_GH_SHARDS = [
  '"server.smithery.ai" extension:json filename:mcp.json',
  '"server.smithery.ai" extension:md',
  '"server.smithery.ai" extension:ts',
  '"server.smithery.ai" extension:js',
  '"server.smithery.ai" extension:yaml',
  '"server.smithery.ai" extension:yml',
  '"server.smithery.ai" extension:toml',
  '"server.smithery.ai" extension:json path:packages',
  '"server.smithery.ai" extension:json',
  // 0.5.364：新查询池（实测 smithery.ai/@ 6,536 文件 / filename:smithery.yaml 6,872 文件）
  '"smithery.ai/@" extension:md',
  '"smithery.ai/@" extension:ts',
  '"smithery.ai/@" extension:js',
  '"smithery.ai/@" extension:yaml',
  '"smithery.ai/@" extension:json filename:mcp.json',
  '"smithery.ai/@" extension:json',
  'filename:smithery.yaml',
];
const SMITHERY_GH_PROGRESS_KEY = 'smithery_mcp_github_progress';
const SMITHERY_GH_PROGRESS_TTL = 30 * 24 * 3600 * 1000;
function ghApi(pathname, timeoutMs = 30000, accept = null) {
  return new Promise((resolve, reject) => {
    const argv = ['api', pathname];
    if (accept) argv.push('-H', accept);
    execFile('gh', argv, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: childEnv() }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || '') }));
      else resolve(String(stdout || ''));
    });
  });
}
function extractSmitheryQns(text) {
  const out = new Set();
  const body = String(text || '');
  for (const m of body.matchAll(/server\.smithery\.ai\/@([^\s"'`<>()?]+)/g)) {
    const qn = m[1].replace(/\/mcp$/, '').replace(/\/$/, '').replace(/[.,;:]+$/, '');
    if (qn) out.add(qn);
  }
  // 无 @ 形式：server.smithery.ai/{qn}/mcp?query（如 e2b）——单取 404 由调用方跳过
  for (const m of body.matchAll(/server\.smithery\.ai\/(?!@)([^\s"'`<>()?]+?)\/mcp(?:[?#\s"'`<>()]|$)/g)) {
    const qn = m[1].replace(/\/$/, '').replace(/[.,;:]+$/, '');
    if (qn) out.add(qn);
  }
  for (const m of body.matchAll(/smithery\.ai\/@([^\s"'`<>()?]+)/g)) {
    const qn = m[1].replace(/\/mcp$/, '').replace(/\/$/, '').replace(/[.,;:]+$/, '');
    if (qn) out.add(qn);
  }
  for (const m of body.matchAll(/smithery\.ai\/server\/([^\s"'`<>()?]+)/g)) {
    const qn = m[1].replace(/\/$/, '').replace(/[.,;:]+$/, '');
    if (qn && !qn.startsWith('http')) out.add(qn);
  }
  return out;
}
function smitheryRowFromRaw(one) {
  if (!one || !one.qualifiedName) return null;
  return {
    key: String(one.qualifiedName),
    slug: String(one.qualifiedName),
    name: one.displayName || String(one.qualifiedName),
    description: String(one.description || "").slice(0, 300),
    installs: Number(one.useCount) || 0,
    verified: Boolean(one.verified),
    remote: Boolean(one.remote),
    homepage: one.homepage || ("https://smithery.ai/server/" + String(one.qualifiedName)),
    source: "smithery",
  };
}
async function fetchRawText(repo, pathname) {
  // 走 gh contents API（Accept raw）取原文：raw.githubusercontent.com 在部分网络环境 DNS 不可达，
  // 而 api.github.com 经 gh 可达（实测 0.5.359：raw 域名 getaddrinfo 失败、contents API 正常）。
  const path = 'repos/' + repo + '/contents/' + pathname.split('/').map(encodeURIComponent).join('/');
  return ghApi(path, 30000, 'Accept: application/vnd.github.raw+json');
}
/** 有界批次：从进度分片/页继续，处理有限页文件并单取缺失并入。gh 不可用返回 0。 */
async function pumpSmitheryMcpGitHub(cache) {
  const { appendChunked, getChunked } = await import('./sources.js');
  let progress = {};
  try { progress = (await cache.get(SMITHERY_GH_PROGRESS_KEY, SMITHERY_GH_PROGRESS_TTL)) || {}; } catch { progress = {}; }
  let shard = Number(progress.shard) || 0;
  let page = Number(progress.page) || 1;
  const saveProgress = async () => {
    try { await cache.put(SMITHERY_GH_PROGRESS_KEY, { shard, page }, SMITHERY_GH_PROGRESS_TTL); } catch { /* 进度存不下不影响本轮 */ }
  };
  let added = 0;
  const MAX_PAGES = 100000; // 单次跑到底（宿主只在启动点火一次）；配额错误存档停轮、断点续跑
  let pagesDone = 0;
  while (shard < SMITHERY_GH_SHARDS.length && pagesDone < MAX_PAGES) {
    // code search 每查询只可达前 1000 条（page>10 必 422）：超限直接推进下一分片
    if (page > 10) { shard += 1; page = 1; await saveProgress(); continue; }
    const q = SMITHERY_GH_SHARDS[shard];
    let search;
    try {
      const out = await ghApi('search/code?q=' + encodeURIComponent(q) + '&per_page=100&page=' + page, 30000, 'Accept: application/vnd.github.text-match+json');
      search = JSON.parse(out);
    } catch (e) {
      const em = String((e && (e.stderr || e.message)) || e);
      if (/422|Cannot access beyond/i.test(em)) { shard += 1; page = 1; await saveProgress(); continue; }
      return added; // gh 缺失/未认证/限流：整轴跳过本轮
    }
    const items = Array.isArray(search && search.items) ? search.items : [];
    if (!items.length) { shard += 1; page = 1; await saveProgress(); continue; }
    const existing = (await getChunked(cache, SMITHERY_MCP_CATALOG_KEY, SMITHERY_MCP_CATALOG_TTL).catch(() => undefined)) || [];
    const known = new Set(existing.map((r) => r.key));
    const fresh = [];
    let contentFailures = 0;
    for (const it of items) {
      const repo = it.repository && it.repository.full_name;
      const branch = (it.repository && it.repository.default_branch) || 'main';
      if (!repo || !it.path) continue;
      // 先用搜索片段提取（免拉原文，提速两个数量级）；片段无结果才拉 contents 兜底
      const fragText = (Array.isArray(it.text_matches) ? it.text_matches : []).map((tm) => (tm && tm.fragment) || '').join('\n');
      let qns = extractSmitheryQns(fragText);
      if (!qns.size) {
        let content = '';
        try { content = await fetchRawText(repo, it.path); contentFailures = 0; }
        catch {
          contentFailures += 1;
          // contents 配额耗尽等连败：落盘已收集新行 + 存档当前页（不推进）停轮，下次续跑（防整页被跳过丢数据）
          if (contentFailures >= 5) {
            if (fresh.length) { await appendChunked(cache, SMITHERY_MCP_CATALOG_KEY, fresh, SMITHERY_MCP_CATALOG_TTL); added += fresh.length; }
            await saveProgress();
            return added;
          }
          continue;
        }
        qns = extractSmitheryQns(content);
      }
      // smithery.yaml 分片：仓库 owner/repo 本身即候选 qualifiedName（单取验证，404 跳过）
      if (SMITHERY_GH_SHARDS[shard].includes('smithery.yaml') && repo) qns.add(repo);
      for (const qn of qns) {
        if (known.has(qn)) continue;
        known.add(qn);
        try {
          const one = await getJson(SMITHERY_API + "/servers/" + encodeURIComponent(qn), { timeoutMs: 20000 });
          const row = smitheryRowFromRaw(one);
          if (row) fresh.push(row);
        } catch { /* 单条 404/失败跳过 */ }
        await new Promise((r) => setTimeout(r, 120));
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    if (fresh.length) {
      await appendChunked(cache, SMITHERY_MCP_CATALOG_KEY, fresh, SMITHERY_MCP_CATALOG_TTL);
      added += fresh.length;
    }
    pagesDone += 1;
    page += 1;
    await saveProgress();
    if (pagesDone < MAX_PAGES) await new Promise((r) => setTimeout(r, 2500)); // search 配额 30/min，间隔 2.5s
  }
  await saveProgress();
  return added;
}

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
    // 0.5.359：GitHub 代码搜索种子（gh 可用时的大发现面；不可用静默跳过）。
    try { added += await pumpSmitheryMcpGitHub(cache); } catch { /* GitHub 面不可用不影响其余 */ }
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
