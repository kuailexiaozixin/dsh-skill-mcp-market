// The second MCP market: LobeHub's plugin marketplace.
//
// LobeHub used to be reachable only by scraping its pages, which is why this plugin kept it
// as a last-resort fallback. It now ships a documented marketplace API, used through its own
// CLI (`@lobehub/market-cli`), which handles the OAuth client registration for us:
//
//   npx -y @lobehub/market-cli register --base-url https://market.lobehub.com --name "DSH Market" --source dsh
//   npx -y @lobehub/market-cli mcp search --q "playwright" --sort installCount --output json
//   npx -y @lobehub/market-cli mcp view  <identifier> --output json
//
// Search results carry name/author/description/category/installCount/ratingAverage, i.e. the
// same fields the reference desktop app renders. The per-plugin manifest (command, args, url,
// env schema) is served anonymously at /api/v1/plugins/<identifier>/manifest, so installs do
// not need the CLI at all.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getJson } from "./http.js";
import { putChunked, getChunked, appendChunked, readCacheEntryDisk } from "./sources.js";
import { childEnv } from "./home.js";

/** Marketplace origin; overridable for self-hosted or test instances. */
const LOBEHUB_MARKET_BASE = process.env.LOBEHUB_MARKET_BASE_URL || "https://market.lobehub.com";

/** Where the CLI keeps the registered client credentials. */
function lobehubCredentialsPath() {
  // 0.5.277：保留 homedir() 作为主路径（与 CLI 原生行为一致），但用 try/catch +
  // USERPROFILE/HOME 兜底：Electron 宿主裁剪环境让 homedir() 抛错时，
  // 回落 USERPROFILE（测试可重定向注入），不再让谓词直接崩。
  try {
    return join(homedir(), ".lobehub-market", "credentials.json");
  } catch {
    const home = process.env.USERPROFILE || process.env.HOME || "";
    return home ? join(home, ".lobehub-market", "credentials.json") : "";
  }
}

export function lobehubRegistered() {
  try {
    return existsSync(lobehubCredentialsPath());
  } catch {
    return false;
  }
}

/** Quote one argv item for a `cmd /c` command line. */
function quoteForCmd(value) {
  const text = String(value);
  if (!/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function runCli(args, timeoutMs = 90000) {
  // Windows cannot execFile a `.cmd` shim without a shell (EINVAL), so the CLI runs through
  // cmd.exe there with an explicitly quoted command line.
  //
  // 0.5.277: build the child env with childEnv(). A DSH host that spawns us with a trimmed
  // environment (Electron child) makes npx's grandchild expand %SystemDrive% etc. from
  // nothing, creating a literal `%SystemDrive%` tree under cwd and leaving the CLI unable to
  // locate ~/.lobehub-market/credentials.json — the user-visible "No credentials found.
  // Ru..." symptom. The 0.5.161/0.5.163 regressions are the same mechanism via npm config.
  const isWindows = process.platform === "win32";
  const baseEnv = childEnv({
    ...process.env,
    MARKET_BASE_URL: LOBEHUB_MARKET_BASE,
    NO_COLOR: "1",
    npm_config_yes: "true",
  });
  const file = isWindows ? process.env.ComSpec || "cmd.exe" : "npx";
  const argv = isWindows
    ? ["/d", "/s", "/c", ["npx", "-y", "@lobehub/market-cli", ...args].map(quoteForCmd).join(" ")]
    : ["-y", "@lobehub/market-cli", ...args];
  return new Promise((resolve, reject) => {
    execFile(
      file,
      argv,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsVerbatimArguments: true,
        windowsHide: true,
        env: baseEnv,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message || "")
            .split(/\r?\n/)
            .filter((line) => !/^npm notice/.test(line.trim()))
            .join(" ")
            .replace(/\s+/g, " ")
            .slice(0, 300);
          const wrapped = new Error(`LobeHub 市场命令失败：${detail}`);
          wrapped.code = error.code;
          reject(wrapped);
        } else {
          resolve(String(stdout || ""));
        }
      },
    );
  });
}

/** Register this plugin as a marketplace client once; the CLI stores the credentials itself. */
async function registerLobeHubClient(name = "DSH Market") {
  await runCli(["register", "--base-url", LOBEHUB_MARKET_BASE, "--name", name, "--source", "dsh"], 150000);
  return lobehubCredentialsPath();
}

function parseJsonOutput(text) {
  const start = String(text).indexOf("{");
  if (start < 0) throw new Error(`LobeHub 市场返回了非 JSON 内容：${String(text).slice(0, 120)}`);
  const parsed = JSON.parse(String(text).slice(start));
  // 0.5.340：CLI 对上游 429/配额耗尽回 {"success":false,"error":{...}} 信封时退出码仍为 0、
  // stdout 是合法 JSON ⇒ 旧 parseJsonOutput 解析成功、items=[] ⇒ 泵把限流当成「上游没有数据」
  // 照常 i++ 落进度（与 skillsmp 0.5.338 同型：truthy 错误体被当成成功）。现在照实抛错，
  // 调用方 catch 后 ok=false 停手，未处理前缀与进度留给下轮。
  if (parsed && parsed.success === false) {
    const err = parsed.error || {};
    const code = String(err.code || "UNKNOWN");
    const resetAt = String(err.resetAt || "");
    const retryAfter = err.retryAfter ? `；${err.retryAfter}s 后可重试` : "";
    const quota = code === "DAILY_QUOTA_EXCEEDED"
      ? `（匿名每日配额已用完，${resetAt ? resetAt + "（00:00 UTC）重置" : "00:00 UTC 重置"}${retryAfter}）`
      : retryAfter;
    const wrapped = new Error(`LobeHub 市场上游限流/错误：${code}${quota}`);
    wrapped.upstream = true;
    throw wrapped;
  }
  return parsed;
}

function mapItem(raw) {
  const connectionType = String(raw.connectionType || "").toLowerCase();
  const transport = connectionType === "local" || connectionType === "stdio"
    ? "stdio"
    : raw.haveCloudEndpoint || connectionType === "remote" || connectionType === "http"
      ? "streamable-http"
      : "stdio";
  return {
    id: `lobehub:${raw.identifier}`,
    slug: raw.identifier,
    name: raw.name || raw.identifier,
    description: raw.description || "",
    category: raw.category || "",
    transport,
    envRequired: Array.isArray(raw.envRequired) ? raw.envRequired : [],
    installable: Boolean(raw.identifier),
    homepage: raw.homepage || raw.github?.url || `https://market.lobehub.com/s/plugins/${raw.identifier}`,
    owner: raw.author || "",
    installs: Number(raw.installCount) || 0,
    rating: Number(raw.ratingAverage) || 0,
    ratingCount: Number(raw.ratingCount) || 0,
    stars: Number(raw.github?.stars) || 0,
    createdAt: raw.createdAt || "",
    featured: Boolean(raw.isFeatured),
    validated: Boolean(raw.isValidated),
    source: "lobehub",
    sourceLabel: "LobeHub",
    manifestUrl: raw.manifestUrl || "",
  };
}

/**
 * Search the LobeHub marketplace. Registered credentials are reused; a first run without any
 * registers this plugin automatically so the tab is never dead on arrival.
 */
// 0.5.296：MCP 目录拼装泵（与技能侧同法：换方案取全）。上游浏览只服务前 5 页，
// 而分类词表端点给出全部规范分类（81 行、76 个有效 slug、条数和 138,830 ≈ 全量）。
// 逐分类取齐（每类至多 5 页 × 40 条）按 identifier 去重增量落盘；默认浏览读拼装集。
const LOBEHUB_MCP_CATALOG_KEY = "lobehub_mcp_catalog";
const LOBEHUB_MCP_CATALOG_TTL = 7 * 24 * 3600 * 1000;
const LOBEHUB_MCP_CATEGORIES_URL = "https://market.lobehub.com/api/v1/plugins/categories";
async function flushMcpDelta(byId, flushed, cache) {
  const delta = [];
  for (const r of byId.values()) {
    if (!r || !r.identifier || flushed.has(r.identifier)) continue;
    flushed.add(r.identifier);
    delta.push(r);
  }
  if (!delta.length) return 0;
  return appendChunked(cache, LOBEHUB_MCP_CATALOG_KEY, delta, LOBEHUB_MCP_CATALOG_TTL);
}

let __lobehubMcpPumpFlight = null;

async function fetchLobehubMcpPage(catSlug, page, size, run, cache) {
  const key = `lobehub_mcp_up:${catSlug || "all"}:${page}`;
  if (cache) {
    const hit = await cache.get(key, 10 * 60 * 1000).catch(() => undefined);
    if (hit && Array.isArray(hit.items)) return hit;
  }
  const args = ["mcp", "search", "--output", "json", "--page", String(page), "--page-size", String(size)];
  if (catSlug) args.push("--category", catSlug);
  let lastError;
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      const text = await run(args, 120000);
      const parsed = parseJsonOutput(text);
      const page = {
        items: Array.isArray(parsed.items) ? parsed.items : [],
        totalCount: Number(parsed.totalCount) || 0,
      };
      if (cache) await cache.put(key, page).catch(() => {});
      return page;
    } catch (err) {
      lastError = err;
      if (!/fetch failed|ETIMEDOUT|ECONNRESET|socket hang up/i.test(String(err.message || err))) break;
      await new Promise((r) => setTimeout(r, 400 * (tries + 1)));
    }
  }
  throw lastError;
}

export async function pumpLobehubMcpCatalog(cache, run = runCli) {
  if (!cache) return [];
  if (__lobehubMcpPumpFlight) return __lobehubMcpPumpFlight;
  __lobehubMcpPumpFlight = (async () => {
    let slugs = [];
    try {
      const payload = await getJson(LOBEHUB_MCP_CATEGORIES_URL);
      const rows = Array.isArray(payload) ? payload : (payload.categories || []);
      slugs = rows.map((r) => String((r && (r.category || r.slug)) || "").trim())
        .filter((s) => /^[a-z0-9-]+$/.test(s));
    } catch { /* 词表取不到本轮跳过 */ }
    if (!slugs.length) return [];
    const byId = new Map();
    const prior = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    const SIZE = 40;
    const MAX_PAGES = 5;
    let idx = 0;
    let sinceSave = 0;
    const flushed = new Set([...byId.keys()]);
    const worker = async () => {
      while (idx < slugs.length) {
        const catSlug = slugs[idx++];
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          const pg = await fetchLobehubMcpPage(catSlug, page, SIZE, run, cache).catch(() => null);
          if (!pg || !pg.items.length) break;
          for (const raw of pg.items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
          if (pg.items.length < SIZE) break;
        }
        sinceSave += 1;
        if (sinceSave >= 16) {
          sinceSave = 0;
          await flushDelta();
        }
      }
    };
    // 0.5.333：改只追加增量。旧实现每 16 个类别 putChunked(全表) 重写一次，
    // 任一次读丢中间行就把 37,026 行的目录写小（与 lobehub 技能侧 0.5.306 同型事故）。
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_MCP_CATALOG_KEY, delta, LOBEHUB_MCP_CATALOG_TTL).catch(() => {});
    };
    await Promise.all(Array.from({ length: Math.min(4, slugs.length) }, worker));
    const all = [...byId.values()];
    await flushDelta();
    return all;
  })();
  try {
    return await __lobehubMcpPumpFlight;
  } finally {
    __lobehubMcpPumpFlight = null;
  }
}

/**
 * 0.5.304：MCP 侧前缀枚举泵。与技能侧同理——单分类只吃 5 页窗口（MCP 每页 40 = 200 条），
 * 而 MCP 分类自报条数和 138,830。搜索路径每查询可深翻 500 条，2 字母前缀 676 个即
 * 67.6 万容量，足够覆盖当前全库并留增长余量。断点续跑、轮转推进、懒启动。
 */
const LOBEHUB_MCP_PREFIX_PROGRESS = "lobehub_mcp_prefix_progress";
// 0.5.345：上游浏览态自报的 totalCount 即官网规模（实测 140,338）。拼装目录分支不直接打
// 上游也能报官方口径；浏览路径命中时回填这份缓存（24h）。取不到 ⇒ 调用方退回本地行数。
const MCP_OFFICIAL_TOTAL_KEY = "lobehub_mcp_official_total";
// 0.5.345 修订：官方总数不能等浏览路径回填——拼装目录分支会先拦截，永远走不到上游浏览。
// 改用官方分类端点（market.lobehub.com/api/v1/plugins/categories）逐分类条数求和：
// 实测 82 类之和 = 139,825，与上游浏览态自报 totalCount=140,338 同量级（分类可多归属算重，
// 浏览数含未归类项）。缓存 24h，取不到回 0 ⇒ 调用方退回本地行数，绝不编数。
async function mcpOfficialTotal(cache) {
  if (!cache) return 0;
  const cached = await cache.get(MCP_OFFICIAL_TOTAL_KEY, 24 * 3600 * 1000).catch(() => undefined);
  if (Number(cached) > 0) return Number(cached);
  try {
    const payload = await getJson(LOBEHUB_MCP_CATEGORIES_URL);
    const rows = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.categories) ? payload.categories : []);
    let sum = 0;
    for (const r of rows) {
      const c = Number(r && (r.count != null ? r.count : r.totalAll)) || 0;
      if (c > 0) sum += c;
    }
    if (sum > 0) {
      await cache.put(MCP_OFFICIAL_TOTAL_KEY, sum, 24 * 3600 * 1000).catch(() => {});
      return sum;
    }
  } catch { /* 端点不可达时不编数 */ }
  return 0;
}
let __lobehubMcpPrefixFlight = null;
export async function pumpLobehubMcpPrefixes(cache, run = runCli, { maxMs = 240000, limit = 40, maxPages = 13 } = {}) {
  // 0.5.342：maxPages 13——CLI 实测 --q 的 page 13 是最后有数据的页（page14+ 一律空）。
  // 旧值 15 让每个前缀白打 2 次 npx（约 5-10s/次），676 + 3,666 个前缀累计浪费可观。
  if (!cache) return 0;
  if (__lobehubMcpPrefixFlight) return __lobehubMcpPrefixFlight;
  __lobehubMcpPrefixFlight = (async () => {
    const progress = (await readCacheEntryDisk(cache, LOBEHUB_MCP_PREFIX_PROGRESS, 7 * 24 * 3600 * 1000).catch(() => undefined)) || { next: 0 };
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const prefixes = [];
    for (const a of letters) for (const b of letters) prefixes.push(a + b);
    let i = Math.max(0, Number(progress.next) || 0);
    const byId = new Map();
    const prior = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL);
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    const flushedMcp = new Set([...byId.keys()]);
    const before = byId.size;
    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 240000);
    for (; i < prefixes.length; i += 1) {
      if (Date.now() > deadline) break;
      // 0.5.336：与技能侧 0.5.335 同型修复——取数失败不得当成「该前缀没有数据」。
      // 旧形 try/catch 后 text=null ⇒ items=[] ⇒ break，而外层照常 i++ 并落进度，
      // CLI 挂掉时进度猛涨、目录零落盘（真机实测）。现在失败即 ok=false 停手，
      // 未处理前缀与进度全部留给下轮。
      let ok = true;
      for (let page = 1; page <= maxPages; page += 1) {
        const args = ["mcp", "search", "--q", prefixes[i], "--page", String(page), "--page-size", String(limit), "--output", "json"];
        let text = null;
        let failed = false;
        try { text = await run(args, 120000); } catch { failed = true; }
        // 429/网络抖动退避重查一次（失败不等于没有数据）
        if (failed && Date.now() + 15000 < deadline + 15000) {
          await new Promise((r) => setTimeout(r, 15000));
          try { text = await run(args, 120000); failed = false; } catch { failed = true; }
        }
        if (failed) { ok = false; break; }
        const parsed = parseJsonOutput(text);
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        if (!items.length) break;
        for (const raw of items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
        if (items.length < limit) break;
      }
      if (!ok) break; // 取数失败：停手，未处理前缀与进度都留给下轮
      if (i % 10 === 9) {
        await flushMcpDelta(byId, flushedMcp, cache);
        await cache.put(LOBEHUB_MCP_PREFIX_PROGRESS, { next: i + 1 }).catch(() => {});
      }
    }
    const all = [...byId.values()];
    await flushMcpDelta(byId, flushedMcp, cache);
    await cache.put(LOBEHUB_MCP_PREFIX_PROGRESS, { next: i >= prefixes.length ? prefixes.length : i }).catch(() => {});
    return byId.size - before;
  })();
  try {
    return await __lobehubMcpPrefixFlight;
  } finally {
    __lobehubMcpPrefixFlight = null;
  }
}

/**
 * 0.5.342：MCP 侧自适应长前缀轴（与技能侧 0.5.341 同型）。
 *
 * CLI 实测（2026-12-11）：`mcp search --q <词>` 的 totalCount 钳位 500、page 13 是最后
 * 有数据的页；`mcp search` 无词浏览报真实 totalCount=140,338 但同样只服务前 13 页。
 * 排序轮换无效 ⇒ 唯一通路是更长前缀（枚举面=名称前缀，越长命中越窄）。
 * 候选从**已取回目录自己的名称**派生（每行取前 4 位），必然指向未取尽的长尾。
 */
export async function pumpLobehubMcpPrefixes4(cache, run = runCli, { maxMs = 240000 } = {}) {
  if (!cache) return 0;
  if (__mcpPrefix4Flight) return __mcpPrefix4Flight;
  __mcpPrefix4Flight = (async () => {
    const KEY = "lobehub_skill_prefix4_progress";
    const DONE = "lobehub_mcp_prefix4_done";
    const TTL = 7 * 24 * 3600 * 1000;
    const prior = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL).catch(() => undefined);
    const byId = new Map();
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    const done = new Set(((await readCacheEntryDisk(cache, DONE, TTL).catch(() => undefined)) || {}).list || []);
    const cand = new Set();
    for (const r of byId.values()) {
      // 0.5.349：只取 name/slug 前 4 位作候选——identifier（owner-name-slug）前 4 位
      // 未必是 CLI 搜索真正匹配的字段，identifier 仅作兜底去重键。
      const nm = String(r.name || r.slug || "").toLowerCase();
      const p4 = nm.slice(0, 4);
      if (p4.length === 4 && /^[a-z0-9-]+$/.test(p4) && !done.has(p4)) cand.add(p4);
    }
    const list = [...cand].sort();
    // 0.5.348：去掉位置游标（同技能侧 0.5.348 的缺陷）—— 候选集每轮重算，位置游标会
    // 跳到新排序的错位位置、把新出现的候选直接跳过。done 就是全部进度，每轮全量重取未
    // done 的候选、sorted 顺序跑、预算用完停手下轮接着做。
    let i = 0;
    const flushed = new Set([...byId.keys()]);
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_MCP_CATALOG_KEY, delta, LOBEHUB_MCP_CATALOG_TTL).catch(() => {});
    };
    const saveProgress = async () => {
      // 0.5.348：不写位置游标（KEY）—— done 就是全部进度。
      const curDone = (await readCacheEntryDisk(cache, DONE, TTL).catch(() => undefined)) || {};
      const merged = new Set([...(Array.isArray(curDone.list) ? curDone.list : []), ...done]);
      await cache.put(DONE, { list: [...merged].slice(0, 20000) }, TTL).catch(() => {});
    };
    const before = byId.size;
    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 240000);
    for (; i < list.length && Date.now() < deadline; i += 1) {
      const q = list[i];
      let ok = true;
      for (let page = 1; page <= 13; page += 1) {
        const args = ["mcp", "search", "--q", q, "--page", String(page), "--page-size", "40", "--output", "json"];
        let text = null;
        let failed = false;
        try { text = await run(args, 120000); } catch { failed = true; }
        if (failed && Date.now() + 15000 < deadline + 15000) {
          await new Promise((r) => setTimeout(r, 15000));
          try { text = await run(args, 120000); failed = false; } catch { failed = true; }
        }
        if (failed) { ok = false; break; }
        const parsed = parseJsonOutput(text);
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        if (!items.length) break;
        for (const raw of items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
        if (items.length < 40) break;
      }
      if (ok) done.add(q); // 失败不进 done：下轮重试，不制造假进度
      if (i % 10 === 9) { await flushDelta(); await saveProgress(); }
      if (!ok) break;
    }
    await flushDelta();
    await saveProgress();
    return byId.size - before;
  })();
  try { return await __mcpPrefix4Flight; } finally { __mcpPrefix4Flight = null; }
}
let __mcpPrefix4Flight = null;

/**
 * 0.5.347：MCP 侧排序轮换轴。
 *
 * CLI 实测（2026-12-11，与技能侧 0.5.347 同批测的对照结论）：**无 --q 的浏览态
 * 排序轮换有效**——installCount:desc / createdAt:desc / createdAt:asc / name:asc / stars:desc
 * 五种排序各返回不同的窗口，并集 750 条，其中目录里没有的新数据 **690 条**。
 *（技能侧同轴 yielded 0：28.5 万行已把那些窗口覆盖；MCP 侧覆盖率仅 7.6%，仍有大量增量。）
 *
 * 这是与名称前缀正交的第二个枚举轴，7 个排序字段 × 升降序 ≈ 14 组，理论增量 ~4k 行。
 */
export async function pumpLobehubMcpSortRotation(cache, run = runCli, { maxMs = 240000 } = {}) {
  if (!cache) return 0;
  if (__mcpSortRotFlight) return __mcpSortRotFlight;
  __mcpSortRotFlight = (async () => {
    const KEY = "lobehub_mcp_sort_progress";
    const DONE = "lobehub_mcp_sort_done";
    const TTL = 7 * 24 * 3600 * 1000;
    const prior = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL).catch(() => undefined);
    const byId = new Map();
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    const done = new Set(((await readCacheEntryDisk(cache, DONE, TTL).catch(() => undefined)) || {}).list || []);
    const progress = (await readCacheEntryDisk(cache, KEY, TTL).catch(() => undefined)) || { next: 0 };
    const FIELDS = ["createdAt", "stars", "installCount", "name", "ratingAverage", "commentCount", "updatedAt"];
    const combos = [];
    for (const field of FIELDS) { combos.push(field + ":desc"); combos.push(field + ":asc"); }
    const list = combos.filter((c) => !done.has(c));
    let i = Math.max(0, Number(progress.next) || 0);
    const flushed = new Set([...byId.keys()]);
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_MCP_CATALOG_KEY, delta, LOBEHUB_MCP_CATALOG_TTL).catch(() => {});
    };
    const saveProgress = async () => {
      // 0.5.348：不写位置游标（KEY）—— done 就是全部进度。
      const curDone = (await readCacheEntryDisk(cache, DONE, TTL).catch(() => undefined)) || {};
      const merged = new Set([...(Array.isArray(curDone.list) ? curDone.list : []), ...done]);
      await cache.put(DONE, { list: [...merged].slice(0, 20000) }, TTL).catch(() => {});
    };
    const before = byId.size;
    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 240000);
    for (; i < list.length && Date.now() < deadline; i += 1) {
      const combo = list[i];
      const [field, order] = combo.split(":");
      let ok = true;
      for (let page = 1; page <= 13; page += 1) {
        const args = ["mcp", "search", "--page", String(page), "--page-size", "40", "--sort", field, "--order", order, "--output", "json"];
        let text = null;
        let failed = false;
        try { text = await run(args, 120000); } catch { failed = true; }
        if (failed && Date.now() + 15000 < deadline + 15000) {
          await new Promise((r) => setTimeout(r, 15000));
          try { text = await run(args, 120000); failed = false; } catch { failed = true; }
        }
        if (failed) { ok = false; break; }
        const parsed = parseJsonOutput(text);
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        if (!items.length) break;
        for (const raw of items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
        if (items.length < 40) break;
      }
      if (ok) done.add(combo);
      if (i % 2 === 1) { await flushDelta(); await saveProgress(i + 1); }
      if (!ok) break;
    }
    await flushDelta();
    await saveProgress(i >= list.length ? list.length : i);
    return byId.size - before;
  })();
  try { return await __mcpSortRotFlight; } finally { __mcpSortRotFlight = null; }
}
let __mcpSortRotFlight = null;
/**
 * 0.5.360：LobeHub MCP 新发现源——官方 MCP Registry 全量游标枚举（绕开 CLI 500/查询封顶）。
 * registry.modelcontextprotocol.io 的 /v0.1/servers 用游标分页（limit≤100、nextCursor 无封顶深翻），
 * LobeHub 的 140,395 即对其镜像。逐条映射为目录行按 identifier 去重并入 lobehub_mcp_catalog，
 * 进度 {cursor,done} 落盘跨轮续跑；条目多版本按 identifier 只留首见。
 * identifier 映射：`ai.smithery/<slug>` → `<slug>`；其余命名空间取末段为 owner → `<owner>-<server>`。
 */
const MCP_REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0.1/servers";
const MCP_REGISTRY_PROGRESS_KEY = "lobehub_mcp_registry_progress";
function registryToIdentifier(name) {
  const s = String(name || "");
  const slash = s.lastIndexOf("/");
  if (slash < 0) return s;
  const ns = s.slice(0, slash);
  const server = s.slice(slash + 1);
  if (ns === "ai.smithery") return server;
  const owner = ns.split(".").pop();
  return owner ? `${owner}-${server}` : server;
}
let __lobehubMcpRegistryFlight = null;
export async function pumpLobehubMcpRegistry(cache, { maxPages = 100000 } = {}) {
  if (!cache) return 0;
  if (__lobehubMcpRegistryFlight) return __lobehubMcpRegistryFlight;
  __lobehubMcpRegistryFlight = (async () => {
    let progress = {};
    try { progress = (await cache.get(MCP_REGISTRY_PROGRESS_KEY, LOBEHUB_MCP_CATALOG_TTL)) || {}; } catch { progress = {}; }
    if (progress.done) return 0;
    let cursor = String(progress.cursor || "");
    const prior = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL).catch(() => undefined);
    const byId = new Map();
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    const flushed = new Set(byId.keys());
    let added = 0;
    for (let p = 0; p < maxPages; p += 1) {
      const url = MCP_REGISTRY_URL + "?limit=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      let page;
      try { page = await getJson(url, { timeoutMs: 30000 }); } catch { break; }
      const servers = Array.isArray(page && page.servers) ? page.servers : [];
      if (!servers.length) { cursor = ""; break; }
      for (const entry of servers) {
        const srv = entry && entry.server;
        if (!srv || !srv.name) continue;
        const identifier = registryToIdentifier(srv.name);
        if (!identifier || byId.has(identifier)) continue;
        byId.set(identifier, {
          identifier,
          key: identifier,
          name: srv.title || srv.name,
          description: String(srv.description || "").slice(0, 300),
          homepage: srv.websiteUrl || (srv.repository && srv.repository.url) || "",
          author: "",
          category: "",
          source: "lobehub",
        });
      }
      const delta = [];
      for (const r of byId.values()) {
        if (r && r.identifier && !flushed.has(r.identifier)) { flushed.add(r.identifier); delta.push(r); }
      }
      if (delta.length) {
        await appendChunked(cache, LOBEHUB_MCP_CATALOG_KEY, delta, LOBEHUB_MCP_CATALOG_TTL).catch(() => {});
        added += delta.length;
      }
      cursor = (page.metadata && page.metadata.nextCursor) || "";
      try { await cache.put(MCP_REGISTRY_PROGRESS_KEY, { cursor, done: !cursor }, LOBEHUB_MCP_CATALOG_TTL); } catch { /* 进度存不下不影响本轮 */ }
      if (!cursor) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    return added;
  })();
  try { return await __lobehubMcpRegistryFlight; } finally { __lobehubMcpRegistryFlight = null; }
}
export function startLobehubMcpPump(cache, run = runCli) {
  if (!cache || __lobehubMcpPumpFlight) return { armed: Boolean(__lobehubMcpPumpFlight) };
  // 0.5.300：首跑延迟 + unref——预热时即刻跑真网络会把测试/短生命进程占住不退出
  // （CI test-cache-root-parity 420s 超时的根因）。
  const t = setTimeout(() => {
    void pumpLobehubMcpCatalog(cache, run).catch(() => {});
    void pumpLobehubMcpPrefixes4(cache, run).catch(() => {});
    void pumpLobehubMcpSortRotation(cache, run).catch(() => {});
    void pumpLobehubMcpRegistry(cache).catch(() => {});
  }, 30000);
  if (t && t.unref) t.unref();
  return { armed: true };
}

let __mcpPumpLazyStarted = false;
function __ensureMcpPumpLazy(cache, run) {
  if (!cache || __mcpPumpLazyStarted || process.env.DSH_MARKET_NO_AUTO_PUMP === '1') return;
  __mcpPumpLazyStarted = true;
  const t = setTimeout(() => { void pumpLobehubMcpCatalog(cache, run).catch(() => {}); }, 120000);
  if (t && t.unref) t.unref();
}
export async function searchLobeHubMarket({ query = "", pageSize = 24, category = "", sort = "", page = 1, cache, run = runCli } = {}) {
  __ensureMcpPumpLazy(cache, run);
  // The API rejects `--page-size 60` with "Bad Request"; 40 answers reliably.
  const size = Math.max(1, Math.min(40, Number(pageSize) || 24));
  const pageNumber = Math.max(1, Number(page) || 1);
  const hasQuery = Boolean(String(query).trim());
  // 0.5.297：检索/分类筛选读拼装目录（「检索/筛选须返回所有结果」）——目录攒够时在整份
  // 已取回目录上本地筛并按页切片，命中数不被上游 500/查询、5 页浏览封顶截断；显式排序
  // 与目录不足时回落上游路径。
  if (cache && !sort) {
    const catalog = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(catalog) && catalog.length > 500) {
      const q = String(query || "").trim().toLowerCase();
      const catLower = String(category || "").trim().toLowerCase();
      const scoped = catalog.filter((raw) => {
        if (catLower && String(raw.category || "").toLowerCase() !== catLower) return false;
        if (!q) return true;
        const hay = `${raw.identifier || ""} ${raw.name || ""} ${raw.description || ""} ${raw.author || ""}`.toLowerCase();
        return hay.includes(q);
      });
      const start = (pageNumber - 1) * size;
      // 0.5.345：total 报上游官方口径（与官网一致），totalPages/hasMore 仍按本机已取回
      // 行数收敛——否则面板显示 2,109 而官网 140,338，属「计数与网站不一致」。
      // 官方数由浏览路径回填（见下方 MCP_OFFICIAL_TOTAL_KEY 写入），取不到时退回本地行数。
      const mcpOfficial = await mcpOfficialTotal(cache);
      const mcpTotal = Math.max(scoped.length, mcpOfficial);
      return {
        source: "lobehub",
        sourceLabel: "LobeHub",
        items: scoped.slice(start, start + size).map(mapItem),
        total: mcpTotal,
        totalPages: Math.max(1, Math.ceil(scoped.length / size)),
        hasMore: start + size < scoped.length,
        windowed: true,
        categories: [],
        catalogProgressive: mcpOfficial > scoped.length,
        hint: mcpOfficial > scoped.length
          ? "LobeHub 官网目录共 " + mcpOfficial.toLocaleString() + " 个 MCP 服务器，本机已枚举取回 " + catalog.length.toLocaleString() + " 条（本视图命中 " + scoped.length.toLocaleString() + " 条，翻页会继续往后取）"
          : "LobeHub 目录正在后台累积（本视图 " + scoped.length.toLocaleString() + " 条命中，目录共 " + catalog.length.toLocaleString() + " 条，接着翻页会继续往后取）",
      };
    }
  }
  const key = `lobehub_market:${String(query).toLowerCase()}:${category}:${sort}:${pageNumber}:${size}`;
  // 结果缓存只服务搜索态；浏览态走下方大页切片通路（逐上游页缓存），
  // 不读这里的旧面板页结果（口径已变，0.5.294）。
  if (cache && hasQuery) {
    const hit = await cache.get(key, 10 * 60 * 1000);
    if (hit) return hit;
  }

  // 取数助手（含瞬时重试与凭证自愈两腿），搜索与浏览共用；参数由调用方拼。
  const runSearch = async (args) => {
    const attempt = async (timeoutMs) => {
      // "fetch failed" from the CLI is a transient reachability error on this network (the same
      // class of flakiness GitHub shows here), so a couple of retries turn it into a success.
      let lastError;
      for (let tries = 0; tries < 3; tries += 1) {
        try {
          return await run(args, timeoutMs);
        } catch (error) {
          lastError = error;
          if (!/fetch failed|ETIMEDOUT|ECONNRESET|socket hang up/i.test(String(error.message || error))) throw error;
          await new Promise((resolve) => setTimeout(resolve, 400 * (tries + 1)));
        }
      }
      throw lastError;
    };
    let text;
    try {
      text = await attempt(90000);
    } catch (error) {
      // A missing or rejected registration is the one failure worth repairing automatically.
      // 0.5.277: also self-heal the "No credentials found" symptom: the CLI keeps its client
      // credentials under ~/.lobehub-market/credentials.json; a stale, partial, or unreadable
      // file makes the CLI refuse to answer, so re-registering (which rewrites it) is the fix.
      const msg = String((error && error.message) || error);
      const noCreds = /no credentials found/i.test(msg);
      if (!noCreds && lobehubRegistered()) throw error;
      await registerLobeHubClient();
      text = await attempt(120000);
    }
    return parseJsonOutput(text);
  };

  const buildArgs = (pg, sz) => {
    const a = ["mcp", "search", "--output", "json", "--page", String(pg), "--page-size", String(sz)];
    if (hasQuery) a.push("--q", String(query).trim());
    if (category) a.push("--category", category);
    // `--sort` without a query is rejected ("Bad Request"), so browsing keeps the API order
    // and the requested ordering is applied to the returned page locally.
    if (sort && hasQuery) a.push("--sort", sort);
    return a;
  };

  // 0.5.294：浏览（无 --q）改大页取数切片。MCP 浏览端上限页大小 40（60 被拒），
  // 上游只服务前 5 页 ⇒ 可达窗口 5×40=200 条。按上游页取数、逐页缓存、跨页拼接
  // 本地切片到面板页大小，窗口内真浏览序；搜索路径不受影响。
  // 0.5.296：默认浏览（无 --q）优先读分类拼装目录（攒够后覆盖面远大于单窗口）。
  if (!hasQuery && cache && !category && !sort) {
    const catalog = await getChunked(cache, LOBEHUB_MCP_CATALOG_KEY, LOBEHUB_MCP_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(catalog) && catalog.length > 500) {
      const start = (pageNumber - 1) * size;
      // 0.5.345：total 报官方口径，页深按本地已取回行数收敛。
      const mcpOfficial = await mcpOfficialTotal(cache);
      return {
        source: "lobehub",
        sourceLabel: "LobeHub",
        items: catalog.slice(start, start + size).map(mapItem),
        total: Math.max(catalog.length, mcpOfficial),
        totalPages: Math.max(1, Math.ceil(catalog.length / size)),
        hasMore: start + size < catalog.length,
        windowed: true,
        categories: [],
        catalogProgressive: mcpOfficial > catalog.length,
        hint: mcpOfficial > catalog.length
          ? "LobeHub 官网目录共 " + mcpOfficial.toLocaleString() + " 个 MCP 服务器，本机已枚举取回 " + catalog.length.toLocaleString() + " 条（后台持续取全，翻页会继续往后取）"
          : "LobeHub 目录正在后台累积（已取回 " + catalog.length.toLocaleString() + " 条，接着翻页会继续往后取）",
      };
    }
  }
  const MCP_BROWSE_FETCH_SIZE = 40;
  const MCP_BROWSE_MAX_PAGES = 5;
  if (!hasQuery) {
    const upKey = (up) => `lobehub_mcp_up:${category || "all"}:${up}`;
    const fetchUp = async (up) => {
      if (cache) {
        const hit = await cache.get(upKey(up), 10 * 60 * 1000).catch(() => undefined);
        if (hit && Array.isArray(hit.items)) return hit;
      }
      const d = await runSearch(buildArgs(up, MCP_BROWSE_FETCH_SIZE));
      const page = {
        items: Array.isArray(d.items) ? d.items : [],
        totalCount: Number(d.totalCount) || 0,
        categories: Array.isArray(d.categories) ? d.categories : [],
      };
      if (cache) await cache.put(upKey(up), page).catch(() => {});
      return page;
    };
    const start = (pageNumber - 1) * size;
    const end = start + size;
    const firstUp = Math.floor(start / MCP_BROWSE_FETCH_SIZE) + 1;
    const lastUp = Math.max(firstUp, Math.floor((end - 1) / MCP_BROWSE_FETCH_SIZE) + 1);
    const windowRaw = [];
    let browseTotal = 0;
    let browseCategories = [];
    for (let up = firstUp; up <= lastUp; up += 1) {
      const page = await fetchUp(up);
      browseTotal = page.totalCount || browseTotal;
      // 0.5.345：上游浏览态自报的 totalCount 就是官网规模，落一份供拼装目录分支使用。
      if (browseTotal > 0 && cache) await cache.put(MCP_OFFICIAL_TOTAL_KEY, browseTotal, 24 * 3600 * 1000).catch(() => {});
      if (page.categories.length) browseCategories = page.categories;
      windowRaw.push(...page.items);
    }
    const offset = start - (firstUp - 1) * MCP_BROWSE_FETCH_SIZE;
    const sliced = windowRaw.slice(offset, offset + size);
    const items = sliced.map(mapItem);
    if (sort) {
      const byInstalls = (a, b) => (b.installs || 0) - (a.installs || 0);
      const byRating = (a, b) => (b.rating || 0) - (a.rating || 0) || (b.ratingCount || 0) - (a.ratingCount || 0);
      const byNewest = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
      items.sort(sort === "ratingAverage" ? byRating : sort === "createdAt" ? byNewest : byInstalls);
    }
    const reachable = browseTotal > 0 ? Math.min(browseTotal, MCP_BROWSE_MAX_PAGES * MCP_BROWSE_FETCH_SIZE) : 0;
    const UPSTREAM_TOTAL_CAP_MCP = 500;
    const cappedMcp = browseTotal === UPSTREAM_TOTAL_CAP_MCP;
    const result = {
      source: "lobehub",
      sourceLabel: "LobeHub",
      items,
      total: !cappedMcp && browseTotal > 0 ? browseTotal : undefined,
      categories: [...new Set(browseCategories.filter((code) => typeof code === "string" && /^[a-z0-9-]+$/.test(code)))],
      page: pageNumber,
      pageSize: size,
      totalPages: reachable > 0 ? Math.max(1, Math.ceil(reachable / size)) : undefined,
      hasMore: sliced.length >= size && end < reachable,
      windowed: true,
      ...(cappedMcp ? { totalCapped: true } : {}),
      hint: "匿名浏览仅提供前 5 页（按每页 40 条共 200 条），切换排序或输入关键词可取到其他条目（搜索上限 500 条）",
    };
    return result;
  }

  const data = await runSearch(buildArgs(pageNumber, size));
  const items = (data.items || []).map(mapItem);
  if (!hasQuery && sort) {
    const byInstalls = (a, b) => (b.installs || 0) - (a.installs || 0);
    const byRating = (a, b) => (b.rating || 0) - (a.rating || 0) || (b.ratingCount || 0) - (a.ratingCount || 0);
    const byNewest = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
    const order = sort === "ratingAverage" ? byRating : sort === "createdAt" ? byNewest : byInstalls;
    items.sort(order);
  }
  // 0.5.144（D3）：缺失/0/NaN 都算「上游没说规模」，宁可 undefined 也不编数（0.5.140 起全仓同规）。
  const totalCount = Number(data.totalCount);
  const totalPagesNum = Number(data.totalPages);
  // 0.5.282：totalCount 命中上游固定钳位值 500 时不是精确规模。
  // 上游实测（2026-12-08，market.lobehub.com）：
  //   --q test        → totalCount 500 / totalPages 100（pageSize 5）
  //   --q playwright  → totalCount 500 / totalPages 100（与上一行逐字相同）
  //   --q zzzznonexistent → totalCount 0 / totalPages 0
  //   分类浏览 facet  → totalCount 3074 / totalPages 615（真实规模）
  //   无 --q 浏览      → totalCount 138114（真实目录规模）
  // 两个互不相干的查询词回同一个 500 ⇒ 500 是「这次搜索最多能翻到 500 条」的钳位，
  // 不是命中总数。报成 total 等于告诉用户/agent「正好 500 个」，真实命中数不可知。
  // 判据取**值本身**而不是「有没有查询词」：分类/多词搜索确实会回真实规模（3074 等），
  // 那些必须照常透传；只有恰好命中钳位值才退回未知（宁可少说，不编数）。
  const UPSTREAM_TOTAL_CAP = 500;
  const cappedByUpstream = totalCount === UPSTREAM_TOTAL_CAP;
  const totalIsExact = !cappedByUpstream && Number.isFinite(totalCount) && totalCount > 0;
  const pagesIsExact = !cappedByUpstream && Number.isFinite(totalPagesNum) && totalPagesNum > 0;
  // 0.5.287：浏览/分类（无 --q）上游**只服务前 5 页**（2026-12-08 实测：pageSize 1/3/24/100
  // 第 5 页有条目、第 6 页起 items=[]，与页大小/排序/分类无关；totalPages 却按
  // totalCount/pageSize 报到上万）。照单全收等于让面板把用户导向 15085 页的空页
  //（用户截图原样：跳第 15085 页 → 「暂时没有取到数据」）。钳到可达页数：
  // total 仍是真实目录规模（138446），只是翻不到那么多页；hasMore 在第 5 页封口。
  // 带 --q 的搜索路径不受影响（深翻到 500 条上限，页页是不同条目）。
  const BROWSE_REACHABLE_PAGES = 5;
  const currentPageNum = Number(data.currentPage) || 1;
  const browsePages = !hasQuery && pagesIsExact ? Math.min(totalPagesNum, BROWSE_REACHABLE_PAGES) : undefined;
  const shownTotalPages = pagesIsExact ? (browsePages ?? totalPagesNum) : undefined;
  const result = {
    source: "lobehub",
    sourceLabel: "LobeHub",
    items,
    total: totalIsExact ? totalCount : undefined,
    // Upstream mixes display names ("Finance") with real filter codes ("finance"); only the
    // lowercase codes are valid `--category` values, so they are what the panel offers.
    categories: Array.isArray(data.categories)
      ? [...new Set(data.categories.filter((code) => typeof code === "string" && /^[a-z0-9-]+$/.test(code)))]
      : [],
    page: currentPageNum,
    pageSize: Number(data.pageSize) || size,
    totalPages: shownTotalPages,
    // 0.5.144（D3）：本页取满即「后面可能还有」——规模未知时下一页不能因 totalPages 缺失被永久禁用。
    // 0.5.287：浏览态还要被可达页数封口（第 5 页取满也不能再放行到空页）。
    hasMore: items.length >= size && (browsePages === undefined || currentPageNum < browsePages),
    // 0.5.282：钳位本身也是事实，明确说出来，别让调用方以为 total 缺失是上游出错。
    ...(cappedByUpstream ? { totalCapped: true } : {}),
    // 0.5.288：浏览被上游截在前 5 页时把出路说出来（切换排序/关键词搜索取其他窗口，
    // 搜索上限 500 条）——只在浏览路径给（带 --q 的搜索不给，避免噪声）。
    ...(browsePages !== undefined ? { hint: "匿名浏览仅提供前 5 页，切换排序（如按安装数）或输入关键词可取到其他条目（搜索上限 500 条）" } : {}),
  };
  if (cache) await cache.put(key, result);
  return result;
}

/** Turn one manifest deployment option into the plugin's MCP definition shape. */
function definitionFromManifest(manifest, identifier) {
  const options = Array.isArray(manifest.deploymentOptions) ? manifest.deploymentOptions : [];
  const usable = options.filter((option) => option && option.connection && (option.connection.command || option.connection.url));
  // The market marks the vendor-recommended recipe; prefer it, then any runnable one.
  const chosen = usable.find((option) => option.isRecommended) || usable[0] || options[0] || {};
  const connection = chosen.connection || {};
  const schema = connection.configSchema && connection.configSchema.properties ? connection.configSchema.properties : {};
  const required = new Set(
    Array.isArray(connection.configSchema && connection.configSchema.required) ? connection.configSchema.required : [],
  );
  const env = {};
  // Literal values declared by the entry are kept as-is (they are real defaults, not secrets).
  for (const [name, spec] of Object.entries(connection.env || {})) {
    env[name] = typeof spec === "string" ? spec : String((spec && (spec.default ?? spec.value)) ?? "");
  }
  // Schema-declared settings: a concrete default is honoured, a required-but-unset secret
  // becomes a ${VAR} placeholder so the value stays in the user's environment.
  for (const [name, spec] of Object.entries(schema)) {
    if (env[name] !== undefined) continue;
    const fallback = spec ? spec.default ?? spec.example : undefined;
    if (fallback !== undefined && fallback !== null && String(fallback) !== "") env[name] = String(fallback);
    else if (required.has(name)) env[name] = `\${${name}}`;
  }
  const isHttp = Boolean(connection.url);
  return {
    title: manifest.name || identifier,
    description: manifest.description || "",
    transport: isHttp ? "streamable-http" : "stdio",
    command: isHttp ? "" : connection.command || "",
    args: Array.isArray(connection.args) ? connection.args : [],
    url: connection.url || "",
    env,
    envRequired: Object.keys(env).filter((name) => env[name] === `\${${name}}`),
    headers: connection.headers && typeof connection.headers === "object" ? connection.headers : {},
    homepage: manifest.homepage || "",
    category: manifest.category || "",
    source: "lobehub",
    slug: identifier,
    envHints: Object.fromEntries(
      Object.entries({ ...schema }).map(([name, spec]) => [name, String((spec && (spec.description || spec.title)) || "")]),
    ),
  };
}

// 0.5.277：把「成功构造 CLI 详情」抽成内层函数，主 catch 才能对 no-credentials 症状
// 走「重新注册 → 重试一次」的自愈支路，不重复成功路径（避免 Test 6 / Test 12 的行号
// 锁与判据漂移；行为上等价于内层成功 + 外层重试）。
function viewOutFromCliData(data, identifier) {
  const out = {
    identifier,
    slug: identifier,
    name: data.name || data.identifier || identifier,
    description: data.description || "",
    category: data.category || "",
    rating: data.ratingAverage ?? data.rating ?? null,
    installs: data.installCount ?? null,
    envRequired: Array.isArray(data.envRequired) ? data.envRequired : [],
    envHints: data.envHints || {},
    homepage: data.homepage || data.url || "https://market.lobehub.com/" + encodeURIComponent(identifier),
    owner: data.owner || "",
    detailSource: "lobehub-cli",
  };
  return out;
}

/** Read one plugin manifest (public endpoint) and reduce it to a runnable definition. */
export async function viewLobeHubMcp(identifier, { cache, timeoutMs = 90000 } = {}) {
  const key = "lobehub_mcp_view:" + String(identifier).toLowerCase();
  if (cache) {
    const hit = await cache.get(key, 30 * 60 * 1000);
    if (hit) return hit;
  }
  const cliOnce = async () => {
    const raw = await runCli(["mcp", "view", identifier, "--output", "json"], timeoutMs);
    const parsed = JSON.parse(raw.slice(raw.indexOf("{")));
    return viewOutFromCliData(parsed.data || parsed, identifier);
  };
  try {
    const out = await cliOnce();
    if (cache) await cache.put(key, out);
    return out;
  } catch (error) {
    const msg = String((error && error.message) || error);
    const noCreds = /no credentials found/i.test(msg);
    if (noCreds && !lobehubRegistered()) {
      // 0.5.277: self-heal "No credentials found" by re-registering the client, then
      // retry once through the CLI.
      await registerLobeHubClient();
      try {
        const out = await cliOnce();
        if (cache) await cache.put(key, out);
        return out;
      } catch {
        // fall through to the manifest fallback below
      }
    }
    const fallback = await lobehubManifestDefinition(identifier);
    return {
      identifier,
      slug: identifier,
      name: fallback.title || identifier,
      description: fallback.description || "",
      category: "",
      rating: null,
      installs: null,
      envRequired: fallback.envRequired || [],
      envHints: fallback.envHints || {},
      homepage: "https://market.lobehub.com/" + encodeURIComponent(identifier),
      owner: fallback.owner || "",
      detailSource: "lobehub-manifest",
      note: "CLI view 不可用（" + String((error && error.message) || error).slice(0, 80) + "），已回退到 manifest",
    };
  }
}

export async function lobehubManifestDefinition(identifier) {
  // Cards carry the market prefix in their id (`lobehub:<slug>`) while the manifest route
  // wants the bare slug, so the prefix is stripped here instead of at every call site.
  const slug = String(identifier || "").trim().replace(/^lobehub:/i, "");
  if (!slug) throw new Error("缺少 LobeHub 条目标识");
  const url = `${LOBEHUB_MARKET_BASE}/api/v1/plugins/${encodeURIComponent(slug)}/manifest`;
  const manifest = await getJson(url, { timeoutMs: 25000 });
  if (!manifest || manifest.error) {
    throw new Error(`LobeHub 找不到条目 "${slug}"：${(manifest && manifest.error) || "清单为空"}`);
  }
  const definition = definitionFromManifest(manifest, slug);
  if (!definition.command && !definition.url) {
    throw new Error(`LobeHub 条目 "${slug}" 没有声明可用的启动方式（既无命令也无远程地址）`);
  }
  return definition;
}
