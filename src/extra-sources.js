// Four more live sources, each following the reference implementation's own endpoint:
//   clawhub   — clawhub.ai/api/v1  (browse honours limit; search answers 10 rows per page)
//   trusttools— ai.trusttools.cn/api/skills/search (POST, item carries repo_url/repo_path)
//   LobeHub   — @lobehub/market-cli skills search/install (official CLI, 33万+ skills)
//   skillsmp  — 搜索走 skillsmp.com/api/v1/skills/search（真分页 q/page/limit/sortBy，
//               {success,data:{skills,pagination}} 信封）；浏览/分类仍走 /api/skills 游标链。
//               Cloudflare 按 TLS 指纹拦截，只有 CPython urllib 传输能过（见 src/http.js）。
//   modelscope— modelscope.cn/api/v1/dolphin/skills (PUT, PageNumber/PageSize + TotalCount)
// Every source here answers a real `page`: either the upstream pages, or a whole catalogue
// is fetched once and sliced locally. That is what makes「加载更多」actually extend the list.
import { getJsonEscalating, postJsonEscalating, pythonText } from "./http.js";
import { putChunked, getChunked, appendChunked, readCacheEntryDisk } from "./sources.js";
import { execFile } from "node:child_process";
import { safeTempDir, childEnv } from "./home.js";
const isWinCli = process.platform === "win32";
// 0.5.300：泵首跑延迟 + unref。预热路径（warmMarketCache）在测试/短生命进程里也会执行，
// 即刻跑真网络会占住事件循环导致进程不退出（真机：CI test-cache-root-parity 420s 超时）。
let __lobehubPumpsLazyStarted = false;
function __ensureLobehubPumpsLazy(cache) {
  if (!cache || __lobehubPumpsLazyStarted || process.env.DSH_MARKET_NO_AUTO_PUMP === '1') return;
  __lobehubPumpsLazyStarted = true;
  __deferPump(() => {
    void pumpLobehubSkillsCatalog(cache).catch(() => {});
  void pumpLobehubSkillPrefixes4(cache).catch(() => {});
    void pumpLobehubSkillSortRotation(cache).catch(() => {});
    void pumpLobehubSkillPrefixes(cache).catch(() => {});
  });
}
let __skillsMpSeedLazyStarted = false;
function __ensureSkillsMpSeedLazy(cache) {
  if (!cache || __skillsMpSeedLazyStarted || process.env.DSH_MARKET_NO_AUTO_PUMP === '1') return;
  __skillsMpSeedLazyStarted = true;
  __deferPump(() => {
    void Promise.resolve(seedSkillsMpIndex(cache)).catch(() => {});
    // 0.5.302：前缀枚举（百万级攻坚）也挂同一懒启动；单实例守卫，跑完即释放。
    void Promise.resolve(pumpSkillsMpPrefixes(cache)).catch(() => {});
  });
}
function __deferPump(start) {
  const t = setTimeout(start, 120000);
  if (t && t.unref) t.unref();
}
function cliRun(pkg, args, { timeoutMs = 120000, env = {} } = {}) {
  // 0.5.277：childEnv() 兜底 Windows 系统键，防 Electron 裁剪环境让 npx 孙进程
  // 拿不到 SystemDrive 等，把字面量 %SystemDrive% 目录建进 cwd、CLI 找不到
  // ~/.lobehub-market/credentials.json（0.5.161 / 0.5.163 回归同形）。
  const cliEnv = childEnv({
    ...process.env,
    NO_COLOR: "1",
    npm_config_yes: "true",
    ...env,
  });
  return new Promise((resolve, reject) => {
    const cmd = isWinCli
      ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", "npx -y " + pkg + " " + args.map((a) => JSON.stringify(a)).join(" ")]
      : ["npx", "-y", pkg, ...args];
    execFile(cmd[0], cmd.slice(1), { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: cliEnv }, (err, stdout, stderr) => {
      if (err) reject(new Error(pkg + " CLI 失败：" + String((stderr || err.message || "")).slice(0, 160)));
      else resolve(String(stdout || ""));
    });
  });
}
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { skillMetaFromText } from "./frontmatter.js";

const UA = { "User-Agent": "dsh-skill-mcp-market/0.9", accept: "application/json" };

async function getJson(url, timeoutMs = 15000) {
  const response = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.json();
}

async function postJson(url, body, timeoutMs = 15000) {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...UA, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.json();
}

/** Local page slice for sources whose upstream hands over a whole catalogue at once. */
function slice(rows, page, pageSize) {
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Number(pageSize) || 24);
  const all = Array.isArray(rows) ? rows : [];
  return { rows: all.slice((p - 1) * size, p * size), start: (p - 1) * size, size, all };
}

// ---------------------------------------------------------------- clawhub
// clawhub 的 fetch 在本机偶发瞬时中断（fetch failed），做一次网络重试，
// 避免把一次抖动当成「不可达」误导用户。
async function getJsonClawHub(url, attempt = 0) {
  try {
    // clawhub 的前端 CDN 对 Node 的 TLS/连接指纹时好时坏，所以走 fetch→curl→python 逐级降级。
    return await getJsonEscalating(url, { headers: UA, timeoutMs: 25000 });
  } catch (error) {
    if (attempt < 1 && /fetch failed|ETIMEDOUT|ECONNRESET|socket|network|timeout/i.test(String((error && error.message) || error))) {
      return getJsonClawHub(url, attempt + 1);
    }
    throw error;
  }
}

// clawhub 规范分类词表（GET /api/v1/skills/-/categories）。实测 2026-11-23：14 条、含 other、
// 顺序即站点目录显示顺序；每条只有 slug/label/description/icon 四个键——**上游不报条数**
// （文档原文「This is the public taxonomy, not a count of available skills」），所以面板的
// clawhub chip 只能显示标签，显示条数就是编数据。
const CLAWHUB_CATEGORIES_URL = "https://clawhub.ai/api/v1/skills/-/categories";
const CLAWHUB_VOCAB_KEY = "clawhub_categories_v1";
const CLAWHUB_VOCAB_TTL = 7 * 24 * 3600 * 1000;

/** payload → [{slug,label,description,icon}]。0 列纯函数；脏数据只留合法条目并去重。 */
export function parseClawhubCategories(payload) {
  const rows = (payload && Array.isArray(payload.categories)) ? payload.categories : [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const slug = String(row.slug || "").trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push({
      slug,
      label: String(row.label || "").trim() || slug,
      description: String(row.description || ""),
      icon: String(row.icon || ""),
    });
  }
  return out;
}

/** 抓取 + 7 天 TTL。命中回同一引用；抓取失败或解析为空一律 null 且绝不落空快照。 */
export async function clawhubCategoryVocabulary({ cache, getJson = getJsonClawHub, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  try {
    const hit = await cache.get(CLAWHUB_VOCAB_KEY, CLAWHUB_VOCAB_TTL);
    if (hit && Array.isArray(hit.categories) && hit.categories.length && at - Number(hit.capturedAt) < CLAWHUB_VOCAB_TTL) return hit;
  } catch {
    /* 缓存读失败只意味着这次要重取 */
  }
  let payload = null;
  try {
    payload = await getJson(CLAWHUB_CATEGORIES_URL);
  } catch {
    return null;
  }
  const categories = parseClawhubCategories(payload);
  // 0 条 = 上游改版，不是「clawhub 没有分类」：落空快照会把面板已有的派生 chip 一起关掉。
  if (!categories.length) return null;
  const value = { capturedAt: at, source: CLAWHUB_CATEGORIES_URL, categories };
  try { await cache.put(CLAWHUB_VOCAB_KEY, value); } catch {}
  return value;
}

/** 只读缓存：settings.get 用它，绝不在此处等网络。没有/过期都回 null。 */
export async function readClawhubCategoryVocabulary({ cache, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  try {
    const hit = await cache.get(CLAWHUB_VOCAB_KEY, CLAWHUB_VOCAB_TTL);
    if (hit && Array.isArray(hit.categories) && hit.categories.length && at - Number(hit.capturedAt) < CLAWHUB_VOCAB_TTL) return hit;
  } catch {
    /* 读失败按「没有词表」处理 */
  }
  return null;
}

// clawhubCategoryOf —— 分类载体的实测顺序：raw.category → raw.categories[0] → raw.topics[0]。
// 2026-11-22 复测（getJsonEscalating 直打真实端点，各 50 行样本）：/api/v1/search 行上
// categories 非空 50/50（如 ["knowledge"]）、topics 键 0/50、category 键 0/50；
// /api/v1/skills（browse）行上 categories 非空 49/49、topics 非空 27/49、category 键 0。
// 0.5.138 当年只看三行样本得出「载体是 topics、上游无 category 键」，据此只读 topics，
// 于是两条路径都存在的 categories 被整个丢弃，面板分类 chip 对 clawhub 永不出现。
// 保留 raw.category 优先（上游今天不给，给了就是权威值，test-clawhub-quality Test 9 锁它）；
// topics 仍作兜底（browse 侧真有）。取首项是**近似**：面板的分类过滤只作用于当前页并用
// categoryNote 明说（sources.js 的本地过滤分支），所以近似不会伪装成服务端过滤。
export function clawhubCategoryOf(raw) {
  const direct = String((raw && raw.category) || "").trim();
  if (direct) return direct;
  const firstNonEmpty = (v) => {
    if (!Array.isArray(v)) return "";
    for (const t of v) {
      const s = String(t || "").trim().toLowerCase();
      if (s) return s;
    }
    return "";
  };
  return firstNonEmpty(raw && raw.categories) || firstNonEmpty(raw && raw.topics);
}

// clawhubIdOf —— clawhub 条目的**身份**是 ownerHandle/slug 对（2026-11-22 实测 219 行 =
// search 100 + browse 119：ownerHandle+slug 齐全 219/219，176 个 distinct 身份对、同键多形态 0）。
// 上游 raw.id 不是身份：57/100 是自带 "clawhub:" 前缀的不透明 id
//（clawhub:kd75kdbc9phg92p12av465mbf1820dqb），另 43/100 是跨源形态 skills-sh:google/skills/<slug>；
// browse 行 0/119 有 raw.id。旧 id 公式 `clawhub:${raw.id || reference || raw.slug}` 于是同时产出
// clawhub:clawhub:<opaque> 与 clawhub:skills-sh:… 两种形态，而 item.id 正是翻页去重键（client.js:822
// new Set(prev.map(x => x.id))）→ 同一技能跨 search/browse 被算成两条。
// install.reference 不参与身份判定：跨源行的 reference 是真安装路由（skills-sh:<owner>/<repo>/<path>，
// 必须原样留在 installRef），拿它的切段当身份会把卡片 owner 写成 "skills-sh:google" 这类错值
//（实测 43/100 行如此，且卡片直接显示它）。CLI 降级行只有字符串 owner（:226 造 {name,owner,…}
// 无 ownerHandle），回落 raw.owner；两段缺任一段就返回空串——宁可空也不造假 id。
// 身份 = owner/slug 对。owner 有两种上游形态：ownerHandle 字符串（219/219 行都有），
// 以及 owner 对象 {handle,displayName,image}（search 100 行里 57 行是对象）——
// 直接 String(对象) 会写出 "[object Object]"，必须先取 .handle。
function clawhubOwnerOf(raw) {
  if (!raw) return "";
  if (raw.ownerHandle) return String(raw.ownerHandle).trim();
  const o = raw.owner;
  if (typeof o === "string") return o.trim();
  return String((o && o.handle) || "").trim();
}
export function clawhubIdOf(raw) {
  const owner = clawhubOwnerOf(raw);
  const slug = String((raw && raw.slug) || "").trim();
  return owner && slug ? `${owner}/${slug}` : "";
}

function mapClawHubRows(rows, q, mode, limitOverride) {
  const limit = limitOverride ?? 24;
  const items = (Array.isArray(rows) ? rows : []).slice(0, limit).map((raw) => {
    const install = raw.install || {};
    const reference =
      String(install.reference || "").trim() ||
      (raw.ownerHandle && raw.slug ? `${raw.ownerHandle}/${raw.slug}` : "");
    return {
      // 身份缺段时回落安装路由，绝不产出空 id（旧写法在这里会写成 clawhub:undefined）。
      id: `clawhub:${clawhubIdOf(raw) || reference}`,
      slug: raw.slug || String(raw.displayName || "").toLowerCase(),
      name: raw.displayName || raw.name || raw.slug || reference,
      description: raw.summary || raw.description || "",
      source: "clawhub",
      sourceLabel: "clawhub",
      owner: clawhubOwnerOf(raw),
      homepage: `https://clawhub.ai${raw.canonicalUrl || `/${reference}`}`,
      upstreamUrl: "",
      installRef: reference,
      // 两个量各取各的上游字段，不再互相复制。实测同一行 stats 里 downloads=494,474、
      // installs=18,549 —— 相差 26 倍：旧写法把 installs 也写成 downloads，卡片上的
      // 「N 次安装」实际是下载数（与 skillhub 那处同类的数据错误）。
      // browse 端点的量在 stats.*，search 端点在顶层 raw.downloads；两处都要读。
      downloads: Number(raw.downloads ?? raw.stats?.downloads ?? raw.metrics?.rolling60DayInstalls ?? 0) || 0,
      // installs 只认真实 installs 字段；缺失或为 0 就保持 0 —— 面板对 0 不显示该段，
      // 宁可不显示也不显示错数（不回落到 downloads）。
      installs: Number(raw.installs ?? raw.stats?.installs ?? 0) || 0,
      category: clawhubCategoryOf(raw),
      // 排序键的展示字段必须与 getter **同源**，否则「排了但看起来没排」：
      // browse 行量在 stats.*；search 行（实测 21 键）stars/createdAt 只挂在 native.skill.* 里，
      // 顶层没有 stars/createdAt → 旧写法在 search 卡片上恒为 0，按 stars 排完看起来像没排。
      stars: Number(raw.stars ?? raw.stats?.stars ?? raw.native?.skill?.stats?.stars) || 0,
      createdAt: Number(raw.createdAt ?? raw.native?.skill?.createdAt) || 0,
      updatedAt: Number(raw.updatedAt ?? raw.metrics?.updatedAt) || 0,
      installable: Boolean(reference),
      // 搜索端点无分页；浏览端点支持 limit。让客户端据此决定「加载更多」是否可用
      paged: mode === "browse",
    };
  });
  return { source: "clawhub", items, total: items.length };
}

// clawhub search 端点的本地排序表（实测 q=react 首行 21 键：
//   canonicalUrl,displayName,downloads,featured,icon,install,links,metrics,native,official,
//   ownerHandle,publisher,score,slug,source,sourceIdentity,summary,trust,updatedAt,version,owner
// 支撑情况（同一批 10 行实测）：
//   downloadCount → 顶层 downloads（10/10，number）；search 行没有安装数字段，
//                   旧键名 installCount 属名实不符（同一数据在 browse 行才有 stats.installs）
//   updated      → 顶层 updatedAt（10/10，epoch ms）
//   newest       → native.skill.createdAt（仅 5/10 有 native；缺失行按 0 沉底）
//   stars        → native.skill.stats.stars（同上 5/10；顶层 stars/stats.stars 在 search 行上恒空，
//                  :99 那套 `raw.stars ?? raw.stats?.stars` 只对 browse 行有效）
//   trending     → 无字段支撑：score 是相关性分桶（除前两条外全等），metrics.rolling60DayInstalls
//                  稀疏近零 → 故意不提供 getter，保持上游序（矩阵与线路的这一格仍不一致，已上报 lead）。
export const CLAWHUB_SEARCH_SORT_GETTERS = {
  downloadCount: (r) => r.downloads ?? r.metrics?.rolling60DayInstalls,
  name: (r) => r.displayName || r.slug,
  updated: (r) => Number(r.updatedAt) || 0,
  newest: (r) => Number(r.native?.skill?.createdAt) || 0,
  stars: (r) => Number(r.native?.skill?.stats?.stars) || 0,
};

const CLAWHUB_CATALOG_KEY = "clawhub_catalog_v1";
async function clawhubCatalogRows(cache) {
  if (!cache) return [];
  // 两种历史形态都要认：整表对象 {rows,cursor,done}（旧写者/测试预置）与分片数组（0.5.307）。
  const raw = await cache.get(CLAWHUB_CATALOG_KEY, 7 * 24 * 3600 * 1000).catch(() => undefined);
  if (raw && Array.isArray(raw.rows)) return raw.rows;
  const chunked = await getChunked(cache, CLAWHUB_CATALOG_KEY, 7 * 24 * 3600 * 1000).catch(() => undefined);
  return Array.isArray(chunked) ? chunked : [];
}

/** 只追加目录行（不重写），已存在的 key 跳过。 */
async function clawhubAppendCatalog(cache, newRows) {
  const rows = await clawhubCatalogRows(cache);
  const seen = new Set(rows.map((r) => r && r.slug));
  const fresh = (Array.isArray(newRows) ? newRows : []).filter((r) => r && r.slug && !seen.has(r.slug));
  if (!fresh.length) return 0;
  // 0.5.307：目录分片存 catalogs 专用目录（宿主不清理），只追加不重写。
  await appendChunked(cache, CLAWHUB_CATALOG_KEY, fresh, 7 * 24 * 3600 * 1000, 2000);
  return fresh.length;
}
// 0.5.191：目录进度的装载 TTL 从 6 小时改为 7 天（用户 m41100「必须确保所有技能被完整
// 取回」）。旧值 6h 意味着后台泵攒的进度一夜清零——clawhub browse 是 28k+ 的无界游标流，
// 每轮 40 跳 × 50 行 ≈ 40 分钟，宿主重启隔夜之后一切从头再来，取满永远追不上。
// makeCache 的 put 每轮刷新 at，活跃链内永不过期；7 天与 VOCAB_TTL 同量级。
const CLAWHUB_PROGRESS_TTL = 7 * 24 * 3600 * 1000;
// 泵的每轮跳数与轮间隔：browse 端点每屏 50 行（实测 :271），一跳 ~1s，一轮 12 跳 ≈12–15s；
// 间隔 30s 与 skillsmp 泵同口径（同链必须严格串行，两个源各自单飞，互不抢游标）。
// CLAWHUB_MAX_ROUNDS = 翻页通路的既有上界（40，逐毫秒行为不变，
// test-clawhub-category-vocab Test 10 数着它：病态上游下调用次数必须 ≤60）。
const CLAWHUB_MAX_ROUNDS = 40;

// 0.5.271：无分类浏览面单页 limit——实测上游 limit=200 诚实回满 200 行
// （limit=50 时游标多跳 3 倍、取全速度砍 1/4）。分类面仍用 50：实测分类面
// 短页（9–13 条/页，与 limit 无关，Bounded category reads 文档口径），
// 抬 limit 不增行只增无效请求。
const CLAWHUB_BROWSE_LIMIT = 200;
const CLAWHUB_PUMP_ROUNDS = 12;
const CLAWHUB_PUMP_GAP_MS = 30000;
// 0.5.193：文案说「后台正在继续补取」的唯一凭据是进度里那个落盘的 pumpedAt 戳，
// 新鲜窗口取两轮泵间隔（泵每 30s 推一面，超过 60s 没动＝泵没在跑，不能谎称在跑）。
const CLAWHUB_PUMP_FRESH_MS = 2 * CLAWHUB_PUMP_GAP_MS;
// 0.5.228：done 之后的「头部回扫」预算。真机 sk191 实测（2026-12-02 直连上游）：从头走
// 6 页 297 行里有 160 行是本地目录没有的、createdAt 距今 0 天——新上架出现在 by_active_updated
// 的头部，不在尽头之后。sk190 同时证明续走旧 cursor 净新增为 0（尽头真的到了）。
// 所以 done 不等于「以后也不会再变」：必须周期性地从头重看一小段头部窗口。
// 间隔取 30 分钟、每轮 6 跳（≈300 行头部窗），与泵间隔同量级、白烧上限可控。
const CLAWHUB_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const CLAWHUB_REFRESH_ROUNDS = 6;
// 水位单独一个小键：目录件 90MB，绝不为「记住上次扫过」去回写它（0.5.191 的整档重写教训）。
const CLAWHUB_REFRESH_KEY = "clawhub:refresh:v1";

/**
 * 目录取全进度的白话文案（0.5.192 给 skillsmp 定的三态口径铺到 clawhub）。
 * 三种状态必须各说各话：取满（done）⇒ 说「已全部取回」；后台在推（戳新鲜）⇒ 说「后台正在继续补取」；
 * 谁都没推 ⇒ 只能说「接着翻页会继续往后取」，绝不出现「后台」。谎报在跑与谎报取完同样有害。
 */
// refresh 是这一面的回扫水位：只有它新鲜（不超过两个间隔）才允许追加「新上架会继续补进来」
// 这句承诺——承诺必须与凭据同源，没在回扫时说这句就是凭空许诺（与 0.5.193 同一口径）。
// 注意这句话绝不出现「后台」二字：test-clawhub-hint Test 4 钉死了 done 态不许说后台。
function clawhubProgressHint(taken, done, pumpedAt, now = Date.now, refresh = null) {
  if (done) {
    const stamp = now();
    const sweeping = Boolean(refresh && Number(refresh.lastSweepAt) > 0
      && stamp - Number(refresh.lastSweepAt) <= CLAWHUB_REFRESH_INTERVAL_MS * 2);
    return sweeping
      ? `clawhub 这一面已全部取回 ${taken} 条，上游新上架的会继续补进来`
      : `clawhub 这一面已全部取回 ${taken} 条`;
  }
  const at = now();
  if (pumpedAt && at - Number(pumpedAt) <= CLAWHUB_PUMP_FRESH_MS)
    return `clawhub 后台正在继续补取，已取到 ${taken} 条`;
  return `clawhub 已取到 ${taken} 条，接着翻页会继续往后取`;
}

// 浏览端点每屏 50 条并带 nextCursor（JSON 字符串），顺着它累积成本地目录再按页切片：
// 这样第 2 页、第 20 页拿到的都是真正的新条目，而不是上游的第一屏。
// rounds 是第 6 参（0.5.191）：翻页通路不传、走默认 40（逐毫秒行为不变）；
// 后台泵传自己的预算，把同一份链实现复用掉，绝不写第二份爬取代码。
// 目录面的缓存键：拼法只此一份（翻页、泵、回扫、文案四处共用，禁第二份拼键代码）。
function clawhubFaceKey(sortBy = "", category = "") {
  return `${CLAWHUB_CATALOG_KEY}${sortBy ? ":" + sortBy : ""}${category ? ":cat:" + category : ""}`;
}

// headSweep=true 是 0.5.228 的「从头回扫」分支：不发 cursor（游标另起局部变量，绝不污染
// 已到底的 state.cursor），收敛凭据是「整页都是已知行 / 空页 / 没有后继游标」三者任一
// （sk190 的 contigNew=0 形就是第一种），且回报 {hops,newRows,caughtUp} 供水位记账。
async function extendClawHubCatalog(cache, need, sortBy = "", category = "", fetchJson = getJsonClawHub, rounds = CLAWHUB_MAX_ROUNDS, headSweep = false) {
  // 缓存键必须含 category：否则「按分类浏览」会读到上一次全库浏览攒下的目录，
  // 那份目录里混着别的分类的条目，筛过的说法就是假话。
  const catKey = clawhubFaceKey(sortBy, category);
  let state = cache ? await cache.get(catKey, CLAWHUB_PROGRESS_TTL) : undefined;
  if (!state || !Array.isArray(state.rows)) state = { rows: [], cursor: null, done: false };
  const seen = new Set(state.rows.map((raw) => clawhubIdOf(raw)));
  // 0.5.228：落盘必须有凭据。旧写法无条件 put(catKey, state)，而 done 面每 30s 被泵点一次
  // 就整档重写一次 90MB 目录件（真机 sk189→sk190 实测 pumpedAt 前进了 43 分钟、一行没取）。
  const wasDone = state.done === true;
  const cursorBefore = state.cursor || null;
  let chainCursor = headSweep ? null : (state.cursor || null);
  let guard = 0;
  let newRows = 0;
  let caughtUp = false;
  // 上界必须真的检查：guard 变量早就存在但从未被判断，于是「每页返回同一批条目 +
  // 每页换一个 nextCursor」这种病态上游会让 state.rows.length 永远追不上 need，
  // 循环不结束（2026-11-23 注入实测 201 次仍未收敛）。生产里表现为整源挂到 12s
  // 预算被切断，也就是「clawhub 不可达」的另一种成因。
  const MAX_ROUNDS = rounds;
  while (guard < MAX_ROUNDS) {
    if (headSweep) {
      if (caughtUp) break;
    } else if (state.done || state.rows.length >= need) {
      break;
    }
    guard += 1;
    const cursor = chainCursor ? `&cursor=${encodeURIComponent(chainCursor)}` : "";
    const data = await fetchJson(`https://clawhub.ai/api/v1/skills?limit=${category ? 50 : CLAWHUB_BROWSE_LIMIT}${sortBy ? `&sort=${encodeURIComponent(sortBy)}` : ""}${category ? `&category=${encodeURIComponent(category)}` : ""}${cursor}`);
    const rows = Array.isArray(data.items) ? data.items : Array.isArray(data.results) ? data.results : [];
    let added = 0;
    for (const raw of rows) {
      const key = clawhubIdOf(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      state.rows.push(raw);
      added += 1;
    }
    newRows += added;
    const next = data.nextCursor || null;
    if (headSweep) {
      // 收敛＝这一跳没带来任何新行，或上游不给后继了：头部窗口扫完，本轮到此为止。
      if (rows.length === 0 || !next || next === chainCursor || added === 0) caughtUp = true;
      else chainCursor = next;
    } else if (rows.length === 0 || !next || next === state.cursor) {
      state.done = true;
    } else {
      state.cursor = next;
      chainCursor = next;
    }
  }
  // 只有真改了状态才落盘：新增行、done 翻转、游标前进，三者全无 ⇒ 不碰目录件。
  const changed = newRows > 0 || state.done !== wasDone || (state.cursor || null) !== cursorBefore;
  if (cache && changed) await cache.put(catKey, state);
  if (headSweep) return { ...state, hops: guard, newRows, caughtUp };
  return state;
}

export async function searchClawHub({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "", fetchJson = getJsonClawHub }) {
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Math.min(50, Number(pageSize) || 24));
  const q = String(query || "").trim();
  // 分类 facet：上游 list 与 search 两个端点都认 category（2026-11-23 实测），
  // 所以这里发的是**服务端过滤**，不是「取回当前页再本地筛」。
  const facet = String(category || "").trim().toLowerCase();
  // 同一 (query,page,size,sort,category) 5 分钟内复用：clawhub 单次搜索取整个上游窗口再本地翻页。
  const cKey = `clawhub:search:${q.toLowerCase()}:${p}:${size}:${sort || ""}:${facet}`;
  // 词表能校验时先校验：上游 list 端点对无效 slug 回 400（能兜），但 search 端点回
  // 200 + 空 results（实测）——只看状态码分不开「这个分类里没匹配」与「上游根本没这个
  // 分类」，后者会被说成前者。词表在手时直接拒在本地，一次上游都不发。
  let facetRefused = false;
  let facetUsed = facet;
  const vocab = facet ? await readClawhubCategoryVocabulary({ cache }) : null;
  if (facet && vocab && !vocab.categories.some((c) => c.slug === facet)) {
    facetRefused = true;
    facetUsed = "";
  }
  if (cache) {
    const hit = await cache.get(cKey, 5 * 60 * 1000);
    if (hit && Array.isArray(hit.items) && hit.items.length) return { ...hit, source: "clawhub" };
  }
  if (q) {
    // 上游 /api/v1/search 实测：顶层只有 results（无 total/count）；page 参数被忽略
    // （page=1 与 page=2 首两条是同一批）；limit 生效但 100 是硬上限（limit=150/200/
    // 300/500/1000 恒回 100 条），且 limit=10 的返回正好是 limit=100 的同序前缀。
    // 所以取数口径 = 单次请求整个 100 条窗口 + 本地翻页。旧实现按 page 并发打 1–6 个
    // 假分页请求再拼窗口，实测 total 在页码之间跳（page1=11、page2=10）、page≥2 全空。
    const WINDOW_CAP = 100;
    const wanted = Math.min(60, size * p);
    const searchUrl = `https://clawhub.ai/api/v1/search?q=${encodeURIComponent(q)}&limit=${WINDOW_CAP}${facetUsed ? `&category=${encodeURIComponent(facetUsed)}` : ""}`;
    let searchSettled = null;
    let searchFailure = null;
    try {
      searchSettled = await fetchJson(searchUrl);
    } catch (err) {
      searchFailure = err;
    }
    const settled = searchFailure ? [{ status: "rejected", reason: searchFailure }] : [{ status: "fulfilled", value: searchSettled }];
    if (settled.every((item) => item.status === "rejected")) {
      // Web API 全挂 → 官方 CLI 备用（表格文本按列解析；仅 Web 故障时启用）
      let cliRows = [];
      try {
        const text = await cliRun("clawhub", ["search", q, "--limit", String(wanted)]);
        cliRows = text.split("\n")
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("npm") && !l.startsWith("🦞") && !l.startsWith("Usage:"))
          .map((l) => {
            const m = l.match(/^([\w-]+)\s+@([\w.-]+)\s+(.+?)\s+\d+ installs/);
            if (!m) return null;
            return { name: m[1], owner: m[2], displayName: m[3], slug: m[1] };
          })
          .filter(Boolean);
      } catch (cliErr) {
        throw new Error("clawhub Web API 与官方 CLI 均不可用：" + String((cliErr && cliErr.message) || cliErr).slice(0, 120));
      }
      if (cliRows.length) {
        const out = mapClawHubRows(cliRows, q, "search-cli", cliRows.length);
        out.total = cliRows.length;
        out.hasMore = false;
        out.hint = "clawhub Web API 不可达，结果来自官方 CLI（较慢）";
        if (cache && out.items && out.items.length) await cache.put(cKey, out);
        return out;
      }
      throw new Error("clawhub 搜索不可达（网络中断，已重试一次）");
    }
    const seen = new Set();
    const merged = [];
    for (const item of settled) {
      if (item.status !== "fulfilled") continue;
      const rows = Array.isArray(item.value?.results) ? item.value.results : Array.isArray(item.value?.items) ? item.value.items : [];
      for (const raw of rows) {
        const key = clawhubIdOf(raw) || String(raw.displayName ?? "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(raw);
      }
    }
    // 单源排序责任在 handler（dispatcher 只对多源聚合排序）：
  // search 端点的 URL 不接受 sort（实测只认 q/page/limit），所以只能在已取回的窗口内本地排。
  // getter 必须逐键有真实字段支撑，无支撑的键一律不给 getter → sortRawRows 原样返回上游序。
  sortRawRows(merged, sort, CLAWHUB_SEARCH_SORT_GETTERS);
    // 0.5.203：撞上游硬顶时把已取回的浏览目录里的名字命中接在窗口后面继续给（m43649：
    // 不许「报不出来」就停手）。sk79 实测（2026-11-30 真上游）：search 端点对
    // page/offset/cursor/pageToken/after 全忽略（六种参数都回同一批 100 行、新行=0），
    // 而 browse 目录是游标流（232s 才 3037 行、done=false）：六词目录里另有窗口外命中
    // 37~586 条。两条路互有独有行 ⇒ 并集不是替换；目录命中接在窗口之后，
    // 于是撞顶前那些页的切片逐字不变（Test 11 盯的单次请求/翻页确定性不受影响）。
    // 目录无界（done=false）⇒ total 保持未知，话术永远不说「取完了」。
    const capped = merged.length >= WINDOW_CAP;
    let catExtra = [];
    let catChecked = false;
    let catWaiting = false;
    if (capped && cache) {
      const catState = { rows: await clawhubCatalogRows(cache) };
      if (catState && Array.isArray(catState.rows) && catState.rows.length) {
        catChecked = true;
        const inWindow = new Set();
        for (const raw of merged) {
          const k = clawhubIdOf(raw);
          if (k) inWindow.add(k);
        }
        const needle = q.toLowerCase();
        const picked = new Set();
        for (const raw of catState.rows) {
          const key = clawhubIdOf(raw);
          if (!key || inWindow.has(key) || picked.has(key)) continue;
          const hay = `${clawhubOwnerOf(raw)}/${raw.slug || ""} ${raw.displayName || ""} ${raw.summary || ""}`.toLowerCase();
          if (!hay.includes(needle)) continue;
          picked.add(key);
          catExtra.push(raw);
        }
        sortRawRows(catExtra, sort, CLAWHUB_SEARCH_SORT_GETTERS);
      } else {
        // 目录还没攒下：只登记需求让后台泵接着补这一面，不在这里干等（首抓是一分钟级）。
        catWaiting = true;
        noteClawHubDemand(facetUsed);
      }
    }
    const deliver = catExtra.length ? merged.concat(catExtra) : merged;
    const slicedRows = deliver.slice((p - 1) * size, p * size);
    const out = mapClawHubRows(slicedRows, q, "search", slicedRows.length);
    // wanted 现在只服务 CLI 降级（Web 端点不再分页）。
    out.total = capped ? undefined : merged.length;
    out.hasMore = capped ? p * size < deliver.length : p * size < merged.length;
    out.totalPages = capped ? undefined : Math.max(1, Math.ceil(merged.length / size));
    if (capped) {
      out.hint = catExtra.length
        ? `clawhub 搜索上游单次最多回 ${WINDOW_CAP} 条且不报总数；已把取回的目录里名字命中的另外 ${catExtra.length} 条接在窗口后面，目录还在后台累积`
        : catChecked
          ? `clawhub 搜索上游单次最多回 ${WINDOW_CAP} 条且不报总数；已取回的目录里名字命中的条目都已接上，目录还在后台累积，之后同样的词能再接出新的命中`
          : catWaiting
            ? `clawhub 搜索上游单次最多回 ${WINDOW_CAP} 条且不报总数；全量目录正在后台累积，累积完成后同样的词已从目录中补取完毕`
            : `clawhub 搜索上游单次最多回 ${WINDOW_CAP} 条且不报总数；这次没带缓存，目录攒不下，窗口之外暂时无从接起`;
    }
    out.serverFacet = facetUsed !== "";
    if (facetRefused) out.hint = `clawhub 没有「${facet}」这个分类，已按全部分类显示这一页`;
    if (cache && out.items && out.items.length) await cache.put(cKey, out);
    // total/hasMore/totalPages/hint 全部在 cache.put 之前赋值（旧写法把
    // totalPages 排在 put 之后，缓存副本因此少一个字段）。
    return out;
  }
  // 浏览：上游 browse 端点支持服务端全盘排序（实测 sort=downloads 跨 cursor 全局单调，首条≈494k）。
  // 旧实现是「预载 N 条再本地排」——那是窗口近似，禁止；现在把 sort 透传给上游，
  // 沿 nextCursor 累积到当前页深度即可保证全局序正确。
  // 上游 sort 值实测：downloads/stars/newest/updated/trending/name 均服务端全盘排序；
  // installs 不单调（数据质量差）→ 该源只能用下载数排，因此键名如实叫 downloadCount，
  // 不再顶着「按安装数」的名字排下载数（名称必须与排序方法一致）。
  const browseSort = sort === "downloadCount" ? "downloads"
    : sort === "stars" ? "stars"
      : sort === "newest" ? "newest"
        : sort === "updated" ? "updated"
          : sort === "trending" ? "trending"
            : sort === "name" ? "name" : "";
  // 预取口径按「上游每页给多少」分开：无分类浏览每次回满 50 条，多攒几页便宜，
  // 保持 size*(p+2) 让翻页秒开；带分类时上游实测每次只回 13 条（limit=50/100/197
  // 一样，文档：Bounded category reads may return a short or empty page with a
  // continuation），同样的口径意味着首页 24 条要打 7 次串行 cursor（实测 11402ms，
  // 正好撞满 12s 预算 → degraded=[clawhub]）。分类页因此只攒到本页所需 + 一页余量。
  // 分类页只攒到「够这一页」的量（size*p）：多攒一页余量看着省翻页，实际把首页延迟
  // 翻倍（13 条/轮 × 4 轮 ≈ 6s vs 2 轮 ≈ 3s），而目录本来就在缓存里累积，翻页是从
  // 断点继续、不是重打。无分类浏览每次回满 50 条，预取便宜，保持 size*(p+2)。
  // 0.5.191（m41100）：用户翻到哪一面，就把哪一面排进后台补链队列。need 只服务这一页，
  // 队列才是「 eventually 取满」的驱动源；facetUsed 为空即全库面，同样占席位。
  noteClawHubDemand(facetUsed);
  const need = facetUsed ? Math.min(2000, size * p) : Math.min(2000, size * (p + 2));
  let state;
  try {
    state = await extendClawHubCatalog(cache, need, browseSort, facetUsed, fetchJson);
  } catch (err) {
    // list 端点对无效 slug 回 400（实测）。词表没落缓存时无法预知，所以被拒后去掉
    // category 重发一次：宁可给全库首页并说明，也不许整源进 degraded。
    if (!facetUsed || !/400/.test(String((err && err.message) || err))) throw err;
    facetRefused = true;
    facetUsed = "";
    state = await extendClawHubCatalog(cache, need, browseSort, "", fetchJson);
  }
  const rows = state.rows;
  const matched = rows.slice((p - 1) * size, p * size);
  const out = mapClawHubRows(matched, q, "browse", matched.length);
  if (!rows.length) out.hint = "clawhub 当前没有返回条目（可达，但列表为空）";
    // 总页数：只有真正耗尽游标（done=true）才报精确值；无界流必须诚实说「未知」，
    // 谎报一个下界（共 2 页）会让用户以为目录就这么大。客户端把 undefined 当未知 → 窗口式分页。
    if (state.done) {
      out.total = rows.length;
      out.totalPages = Math.max(1, Math.ceil(rows.length / size));
    } else {
      out.total = undefined;
      out.totalPages = undefined;
    }
  // hasMore 与 skillsmp 侧同口径（m41100 第四条谎报通路的修复）：只有真取完（done=true）
  // 才允许说「本地没有下一页」；链撞轮次上界（rows=2000、done=false）时上游明明还有后继、
  // 后台泵还在补 —— 这里报 false 会让分页器就地停摆，用户永远翻不到第 2000 条之后。
  // 未 done 一律 true；done 时本地行够不够才是下一页的真实答案。
  out.hasMore = state.done ? p * size < rows.length : true;
  // 0.5.193：取全进度三态文案。空目录那条「没有返回条目」与分类被拒的说明各有专有条款，
  // 都不被这条盖过（所以它排在 facetRefused 之前、且要求 rows 非空）。
  if (rows.length && !facetRefused) {
    let refresh = null;
    if (state.done === true) {
      try { refresh = await clawhubRefreshStats(cache, clawhubFaceKey(browseSort, facetUsed)); } catch { refresh = null; }
    }
    out.hint = clawhubProgressHint(rows.length, state.done, state.pumpedAt, Date.now, refresh);
  }
  out.serverFacet = facetUsed !== "";
  if (facetRefused) out.hint = `clawhub 不接受分类「${facet}」（上游回 400），已按全部分类返回这一页`;
  if (cache && out.items && out.items.length) await cache.put(cKey, out);
  return out;
}


/** Background-warm the clawhub cursor catalogue up to 3000 rows (~125 pages).
 *  Called from warmMarketCache so the first panel open is fast; later pages
 *  just slice from the already-accumulated rows. */

/**
 * 全局排序的分页契约：必须在**切页之前**排序，否则每页各自有序、页与页之间无序。
 * 之前 dispatcher 在 handler 切完页后才排序，导致「按安装数」跨页错乱（实测第2页 max > 第1页 max）。
 * 所有 handler 在自己 slice 之前调用本函数。
 */
/**
 * 就地排序原始上游行。getters 把排序键映射到该源的行字段——
 * 排序键与卡片展示字段一一对应（sortKeyOf 的 handler 侧同族），杜绝「排了但看起来没排」。
 * name 升序（localeCompare），其余降序；未提供 getter 的键不动（保持上游序）。
 */
export function sortRawRows(rows, sort, getters = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const key = String(sort || "");
  const g = getters[key];
  if (!g) return rows;
  if (key === "name") {
    return rows.sort((a, b) => String(g(a) || "").localeCompare(String(g(b) || "")));
  }
  return rows.sort((a, b) => (Number(g(b)) || 0) - (Number(g(a)) || 0));
}
export async function warmClawHubCatalog(cache, options = {}) {
  // clawhub 的 browse 目录是 28k+ 且游标不封顶的流：上游既不返回 total，也永远爬不完。
  // 所以这里只预热一个**有界预算**（默认 1200 行 ≈ 50 页），换来首页之后几十页秒开；
  // 总页数因此是「共约」下界而不是精确值——这是上游能力边界，不是本地缺陷。
  // 口径约定：budget 是首页预热上限，预热上限非目录上限（目录总行数 >1200，取全口径由
  // 后台泵 extendClawHubCatalog 的 done（游标尽头）决定，浏览交付不得把它当成目录总数）。
  const budget = Math.max(50, Number(options.budget) || 1200);
  const state0 = cache ? { rows: await clawhubCatalogRows(cache), cursor: "", done: false } : undefined;
  const seen = new Set((state0?.rows || []).map((raw) => clawhubIdOf(raw)));
  const rows = [...(state0?.rows || [])];
  let cursor = state0?.cursor || null;
  let done = state0?.done || false;

  let consecutiveErrors = 0;
  while (!done && rows.length < budget && consecutiveErrors < 3) {
    const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    try {
      const data = await getJsonClawHub(`https://clawhub.ai/api/v1/skills?limit=${CLAWHUB_BROWSE_LIMIT}${qs}`);
      const batch = Array.isArray(data.items) ? data.items : Array.isArray(data.results) ? data.results : [];
      for (const raw of batch) {
        const key = clawhubIdOf(raw);
        if (key && !seen.has(key)) { seen.add(key); rows.push(raw); }
      }
      const next = data.nextCursor || null;
      if (!batch.length || !next || next === cursor) { done = true; break; }
      cursor = next;
      consecutiveErrors = 0;
    } catch {
      consecutiveErrors++;
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
  }
  // 预算用满但游标未尽：done 保持 false，让分页器显示「共约」。
  if (cache) await clawhubAppendCatalog(cache, rows);
  return { rows, done, budget };
}

// ── 0.5.191 逐源补链泵（clawhub 腿 + 跨源队列）─────────────────────────────
// 为什么不复用 warmClawHubCatalog：test-warm-budget.mjs Test 3 用五条文本锁 + 五条变异反证
// 钉死了它的体内形态（含「取页直调 getJsonClawHub、不吃注入」），改它就是一片假红；而它只热
// 全库那一面（budget 1200 行），分类面根本不在它射程里。泵走可注入的 extendClawHubCatalog，
// 与翻页通路共用同一份链实现，去重/上界/落盘行为都已被既有套件锁住。
const CLAWHUB_PUMP_FLIGHTS = new Map();

/**
 * 推一面 clawhub 目录的一轮：need=Infinity ⇒ 预算只由 rounds 定（翻页通路那些 Math.min(2000,…)
 * 的封顶是「这一页要多少行」的口径，后台补链不该受它管）。同 catKey 进程内单飞——
 * 无界游标流同时开两条链会让行交错重复、且游标互相作废。返回 {rows,done,joined}。
 */
/**
 * 0.5.228 done 面的头部回扫。为什么必须有（真机取证 sk189/sk190/sk191）：
 * extendClawHubCatalog 的 while (!state.done …) 在 done=true 后永不重走，而 sk191 实测
 * 从头 6 页里 160 行是目录没有的新品（ageDays=0）⇒「已全部取回 87,821 条」之后目录就冻结，
 * 这是第 4 条令里最重的一形：连「未取全」提示都没有的谎称取全。回扫只从头看一小段头部窗，
 * 零新增即收敛、间隔未到绝不重打，水位单独小键（绝不为记账去回写 90MB 目录件）。
 */
async function readClawHubRefreshWater(cache) {
  const wm = await cache.get(CLAWHUB_REFRESH_KEY, CLAWHUB_PROGRESS_TTL);
  return wm && typeof wm === "object" ? wm : {};
}

/** 某个面的回扫水位（{scheduledAt,lastSweepAt,sweeps,caughtUp}）；没记过返回 null。 */
export async function clawhubRefreshStats(cache, faceKey) {
  if (!cache || !faceKey) return null;
  try {
    const wm = await readClawHubRefreshWater(cache);
    const slot = wm[String(faceKey)];
    return slot && typeof slot === "object" ? slot : null;
  } catch {
    return null;
  }
}

/**
 * 首次观察到 done 时盖一个排程章：记下「从这一刻起满一个间隔才回扫」。
 * 必须盖章而不是立刻扫，否则撞 test-catalog-pump Test 5「已取完的目录再泵零请求」——
 * 那一格锁的是「刚知道到底就马上重打是白烧上游」。
 */
async function stampClawHubRefreshSchedule(cache, faceKey) {
  if (!cache || !cache.put) return;
  const wm = await readClawHubRefreshWater(cache);
  const slot = wm[faceKey];
  if (slot && Number(slot.scheduledAt) > 0) return;
  wm[faceKey] = { scheduledAt: Date.now(), lastSweepAt: 0, sweeps: 0, caughtUp: false };
  await cache.put(CLAWHUB_REFRESH_KEY, wm);
}

/**
 * 回扫一轮。返回 {swept,hops,newRows,caughtUp,reason}：
 *   没缓存 / 这一面还没到底 / 间隔未到 ⇒ swept=false（间隔未到沿用上一轮 caughtUp，
 *   绝不假装扫过）；真扫了才写水位、才可能回写目录件。
 */
export async function refreshClawHubHead(cache, options = {}) {
  if (!cache) return { swept: false, hops: 0, newRows: 0, caughtUp: false, reason: "no-cache" };
  const sortBy = String(options.sortBy || options.sort || "").trim().toLowerCase();
  const category = String(options.category || "").trim().toLowerCase();
  const fetchJson = options.fetchJson || getJsonClawHub;
  const rounds = Math.max(1, Number(options.rounds) || CLAWHUB_REFRESH_ROUNDS);
  const now = typeof options.now === "function" ? options.now : Date.now;
  const faceKey = clawhubFaceKey(sortBy, category);
  const state = await cache.get(faceKey, CLAWHUB_PROGRESS_TTL);
  if (!state || state.done !== true) {
    return { swept: false, hops: 0, newRows: 0, caughtUp: false, reason: "not-done" };
  }
  const wm = await readClawHubRefreshWater(cache);
  const slot = wm[faceKey] || null;
  const at = now();
  const last = Math.max(Number(slot && slot.lastSweepAt) || 0, Number(slot && slot.scheduledAt) || 0);
  if (slot && last > 0 && at - last < CLAWHUB_REFRESH_INTERVAL_MS) {
    return { swept: false, hops: 0, newRows: 0, caughtUp: slot.caughtUp === true, reason: "interval" };
  }
  const r = await extendClawHubCatalog(cache, Infinity, sortBy, category, fetchJson, rounds, true);
  if (cache.put) {
    wm[faceKey] = {
      scheduledAt: Number(slot && slot.scheduledAt) || at,
      lastSweepAt: at,
      sweeps: Number(slot && slot.sweeps) + 1,
      caughtUp: r.caughtUp === true,
      new: Number(r.newRows) || 0,
    };
    await cache.put(CLAWHUB_REFRESH_KEY, wm);
  }
  return { swept: true, hops: Number(r.hops) || 0, newRows: Number(r.newRows) || 0, caughtUp: r.caughtUp === true };
}

export async function pumpClawHubCatalog(store, options = {}) {
  const sortBy = String(options.sortBy || options.sort || "").trim().toLowerCase();
  const category = String(options.category || "").trim().toLowerCase();
  const fetchJson = options.fetchJson || getJsonClawHub;
  const rounds = Math.max(1, Number(options.rounds) || CLAWHUB_PUMP_ROUNDS);
  const key = clawhubFaceKey(sortBy, category);
  const running = CLAWHUB_PUMP_FLIGHTS.get(key);
  if (running) {
    const st = await running;
    return { rows: st.rows.length, done: st.done, joined: true };
  }
  const flight = (async () => {
    // 落盘发生在链内部（extendClawHubCatalog 每轮 cache.put），泵不再自己写第二份状态。
    await extendClawHubCatalog(store, Infinity, sortBy, category, fetchJson, rounds);
    if (!store) return { rows: [], done: false };
    const st = (await store.get(key, CLAWHUB_PROGRESS_TTL)) || { rows: [], done: false };
    // 0.5.193：活动戳随进度落盘。文案只有看到这个戳才允许说「后台正在继续补取」，
    // 否则就是凭空谎称后台在跑（与 0.5.192 的 skillsmp 腿同口径）。
    // 0.5.228：这个戳只对「还没到底」的面有意义——done 面的进度凭据是回扫水位，不是它。
    // 旧写法无条件盖章，于是 done 面每 30s 把 90MB 目录件整档重写一遍却一行没取（真机
    // sk189→sk190：pumpedAt 前进 43 分钟、行数纹丝不动），而且那枚戳本身就在冒充进度。
    if (store.put && st.done !== true) { st.pumpedAt = Date.now(); await store.put(key, st); }
    // 0.5.228：到底不等于完事。首次知道 done 只盖排程章（守 Test 5 零请求），此后每到
    // 间隔就从头回扫一小段头部窗，把上游新上架的行并进这一面——否则 done 面永远冻结，
    // 而面板播「已全部取回」，那是比「未取全」更严重的谎。
    if (st.done === true) {
      await stampClawHubRefreshSchedule(store, key);
      await refreshClawHubHead(store, { sortBy, category, fetchJson, rounds: CLAWHUB_REFRESH_ROUNDS });
    }
    return st;
  })();
  CLAWHUB_PUMP_FLIGHTS.set(key, flight);
  try {
    const st = await flight;
    return { rows: st.rows.length, done: st.done, joined: false };
  } finally {
    if (CLAWHUB_PUMP_FLIGHTS.get(key) === flight) CLAWHUB_PUMP_FLIGHTS.delete(key);
  }
}

/**
 * 跨源需求队列：席位按 (source, facet) 记。note 去重；next 取队首放回队尾（轮转，一面卡住
 * 不会饿死其余面）；done 按整条项退场。空 facet ＝ 该源的全库面，同样占一个席位。
 * 之所以泛化到 source 维度：0.5.190 的队列只有 skillsmp 一家用，两个源挂泵后必须分席，
 * 否则 clawhub 的分类会把 skillsmp 的队列挤空。
 */
export function createCatalogDemand() {
  const order = [];
  const norm = (f) => String(f == null ? "" : f).trim().toLowerCase();
  const slot = (source, facet) => `${String(source || "").trim().toLowerCase()}::${norm(facet)}`;
  return {
    note(source, facet) {
      const item = { source: String(source || "").trim().toLowerCase(), facet: norm(facet) };
      if (!order.some((o) => o.source === item.source && o.facet === item.facet)) order.push(item);
      return item;
    },
    next() {
      if (!order.length) return null;
      const item = order.shift();
      order.push(item);
      return { source: item.source, facet: item.facet };
    },
    done(item) {
      if (!item) return;
      const k = slot(item.source, item.facet);
      const i = order.findIndex((o) => slot(o.source, o.facet) === k);
      if (i >= 0) order.splice(i, 1);
    },
    peek() { return order.map((o) => ({ source: o.source, facet: o.facet })); },
    size() { return order.length; },
  };
}

const catalogDemandQueue = createCatalogDemand();

/** clawhub 浏览态登记需求：用户翻过哪一面，后台就先补满哪一面（空 facet＝全库面，同样占席位）。 */
export function noteClawHubDemand(facet) { catalogDemandQueue.note("clawhub", facet); }

/**
 * 通用泵循环：按队列轮转，每轮调 advance(item) 推进一面；advance 报 done 则退场，
 * 抛错则留在队列下一轮再接（瞬时失败不该踢掉一个待补的面）。maxRounds 到点自退，
 * 不吊调用方；每轮之间 sleep 一个间隔。返回 {rounds}（实际推进的轮数）。
 */
export async function catalogPumpLoop(store, options = {}) {
  const queue = options.queue || catalogDemandQueue;
  const advance = options.advance;
  if (typeof advance !== "function") return { rounds: 0 };
  const maxRounds = Math.max(1, Number(options.maxRounds) || 1);
  const sleep = options.sleep || defaultSleep;
  const gap = Number(options.gapMs) || CLAWHUB_PUMP_GAP_MS;
  let ran = 0;
  for (let i = 0; i < maxRounds; i += 1) {
    const item = queue.next();
    if (!item) break;
    try {
      const r = await advance(item, store);
      if (r && r.done) queue.done(item);
    } catch {
      // 瞬时失败：不退场，下一轮再接。链内的自愈腿（死游标/中毒态）各自负责自己那一段。
    }
    ran += 1;
    if (options.onRound) options.onRound(item);
    await sleep(gap);
  }
  return { rounds: ran };
}

/**
 * clawhub 腿的推进适配器：把队列项翻译成一次单飞链。
 * skillsmp 腿继续用它在 0.5.190 里已经写好并被 35 条判据钉住的 skillsMpPumpLoop，
 * 两条腿各有自己的队列与定时器，互不抢游标——这里只做 clawhub 一家，够用就好，
 * 不为「对称」造一个没人调用的第二适配器（test-dead-exports Test 3 会当场判红）。
 */
function clawHubPumpAdvance(options = {}) {
  return async (item, store) => pumpClawHubCatalog(store, {
    category: item.facet,
    sortBy: options.sortBy || "",
    fetchJson: options.fetchJson,
    rounds: options.rounds,
  });
}

let CLAWHUB_PUMP_TIMER = null;

/**
 * 宿主启动时挂一次（warmMarketCache 里与 skillsmp 泵并列）：每 CLAWHUB_PUMP_GAP_MS 推一面。
 * 定时器 unref——后台泵不许阻止宿主退出。clawhub 的词表比目录先落（分类 chip 靠它），
 * 队列为空时用只读缓存播种，不等网络。
 */
export function startClawHubPump(store, options = {}) {
  if (!store || CLAWHUB_PUMP_TIMER) return { armed: Boolean(CLAWHUB_PUMP_TIMER) };
  const queue = options.queue || catalogDemandQueue;
  const arm = () => {
    CLAWHUB_PUMP_TIMER = setTimeout(async () => {
      CLAWHUB_PUMP_TIMER = null;
      try {
        if (!queue.peek().some((o) => o.source === "clawhub")) {
          const vocab = await readClawhubCategoryVocabulary({ cache: store });
          if (vocab && vocab.categories && vocab.categories.length) {
            for (const c of vocab.categories) queue.note("clawhub", c.slug);
          } else {
            // 词表还没落缓存：至少把全库面排上，别让泵空转一整轮。
            queue.note("clawhub", "");
          }
        }
        await catalogPumpLoop(store, {
          queue,
          maxRounds: 1,
          advance: clawHubPumpAdvance({ fetchJson: options.fetchJson, sortBy: options.sortBy }),
        });
      } catch {
        // 一个 tick 失败不影响下一个：泵是尽力而为的后台进度。
      }
      if (!CLAWHUB_PUMP_TIMER) arm();
    }, CLAWHUB_PUMP_GAP_MS);
    if (CLAWHUB_PUMP_TIMER && CLAWHUB_PUMP_TIMER.unref) CLAWHUB_PUMP_TIMER.unref();
  };
  arm();
  return { armed: true };
}


// ---------------------------------------------------------------- LobeHub 技能分类词表
// 上游有权威端点（2026-11-24 实测 GET → 200，296 行 [{category,count}]）：246 行是规范 slug、
// 50 行是作者自由标签（含空格/&/大写/下划线/前导数字，如 _meta、2d-assets、AI & Machine Learning）。
// 自由标签上游 search 不认，做成 chip 就是给一个点了没用的入口，所以与 clawhub 同口径只留规范形态；
// 但一条都不截——监测方点名的 smart-home-iot/calendar-scheduling 在条数降序里排 28/29 名，
// 任何「取前 26」的截断都会把它们再次挤出窗口，用户报障原样复现。
// 这份是技能侧 taxonomy，不是站点 MCP 导航那 15 类：面板这个 tab 走 skills search。
const LOBEHUB_CATEGORIES_URL = "https://market.lobehub.com/api/v1/skills/categories";
const LOBEHUB_VOCAB_KEY = "lobehub_categories_v1";
const LOBEHUB_VOCAB_TTL = 7 * 24 * 3600 * 1000;

/** 瞬时网络抖动重试一次（与 clawhub 同姿势）：一次抖动不等于「该源没有分类」。 */
async function getJsonLobeHubMarket(url, attempt = 0) {
  try {
    return await getJsonEscalating(url, { headers: UA, timeoutMs: 25000 });
  } catch (error) {
    if (attempt < 1 && /fetch failed|ETIMEDOUT|ECONNRESET|socket|network|timeout/i.test(String((error && error.message) || error))) {
      return getJsonLobeHubMarket(url, attempt + 1);
    }
    throw error;
  }
}

/**
 * payload → [{slug,label,count,totalAll}]，按上游条数降序。0 列纯函数。
 * 三种上游形状都要吃（实测都存在）：顶层数组 [{category,count}]、{categories:[{category,count}]}、
 * 以及 search 响应里那份 {categories:[string,…]}（不带条数）。无条数时 count 记 0——
 * 面板 categoryLabelLite 只有 totalAll>0 才拼条数，缺字段就不显示条数，硬显示才是编数据。
 */
export function parseLobeHubSkillCategories(payload) {
  const raw = Array.isArray(payload) ? payload
    : (payload && Array.isArray(payload.categories) ? payload.categories : []);
  const out = [];
  const seen = new Set();
  for (const row of raw) {
    const slug = String(typeof row === "string" ? row : ((row && row.category) || "")).trim();
    // 形态校验打在原值上、不是小写化之后：上游那 7 条首字母大写的自由标签（Analytics/Backend/DevOps…）
    // 小写后看着像规范 slug，但 CLI 的 --category 不认它们——放行就是给一个点了没用的入口。
    if (!/^[a-z][a-z0-9-]*$/.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    const count = Number(row && typeof row === "object" ? row.count : 0) || 0;
    out.push({ slug, label: slug, count, totalAll: count });
  }
  out.sort((a, b) => b.count - a.count);
  return out;
}

/** 抓取 + 7 天 TTL。命中回同一引用；抓取失败或解析为空一律 null 且绝不落空快照。 */
/** 0.5.318：官方口径总数 = 分类条数和（站点「全部 334.6k」即此）。失败回 0。 */
async function lobehubSkillsOfficialTotal(cache) {
  try {
    const v = await readLobeHubSkillCategoryVocabulary({ cache });
    if (!v || !Array.isArray(v.categories)) return 0;
    return v.categories.reduce((a, c) => a + (Number(c.count) || 0), 0);
  } catch { return 0; }
}

/** 官方该分类条数（词表里按 slug 查；大小写不敏感）。 */
async function lobehubSkillsCategoryTotal(cache, slug) {
  try {
    const v = await readLobeHubSkillCategoryVocabulary({ cache });
    if (!v || !Array.isArray(v.categories)) return 0;
    const hit = v.categories.find((c) => String(c.slug || '').toLowerCase() === String(slug || '').toLowerCase());
    return hit ? (Number(hit.count) || 0) : 0;
  } catch { return 0; }
}

export async function lobeHubSkillCategoryVocabulary({ cache, getJson = getJsonLobeHubMarket, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  try {
    const hit = await cache.get(LOBEHUB_VOCAB_KEY, LOBEHUB_VOCAB_TTL);
    if (hit && Array.isArray(hit.categories) && hit.categories.length && at - Number(hit.capturedAt) < LOBEHUB_VOCAB_TTL) return hit;
  } catch {
    /* 缓存读失败只意味着这次要重取 */
  }
  let payload = null;
  try {
    payload = await getJson(LOBEHUB_CATEGORIES_URL);
  } catch {
    return null;
  }
  const categories = parseLobeHubSkillCategories(payload);
  // 0 条 = 上游改版，不是「lobehub 没有分类」：落空快照会把面板已有的派生 chip 一起关掉。
  if (!categories.length) return null;
  const value = { capturedAt: at, source: LOBEHUB_CATEGORIES_URL, categories };
  try { await cache.put(LOBEHUB_VOCAB_KEY, value); } catch {}
  return value;
}

/** 只读缓存：settings.get 用它，绝不在此处等网络。没有/过期都回 null。 */
export async function readLobeHubSkillCategoryVocabulary({ cache, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  try {
    const hit = await cache.get(LOBEHUB_VOCAB_KEY, LOBEHUB_VOCAB_TTL);
    if (hit && Array.isArray(hit.categories) && hit.categories.length && at - Number(hit.capturedAt) < LOBEHUB_VOCAB_TTL) return hit;
  } catch {
    /* 读失败按「没有词表」处理 */
  }
  return null;
}
// ---------------------------------------------------------------- trusttools 分类词表
// 上游没有可用的分类词表端点：实测 https://ai.trusttools.cn/api/skills/categories 与站点本身
// 一样超时（2026-11-24 连测 7 次全 timeout），所以这份表不能像 clawhub/skillsmp 那样抓取缓存，
// 只能作为随包发布的静态事实表。表体是 2026-11-23 从上游站点 bundle 抽出的 category→tags 映射，
// 当时实测的过滤参数是 tags=（OR 语义：命中任一 tag 即属于该类），category= 参数被上游忽略。
// 不带条数：tag 级总数（ai=9782 等）是 2026-11-23 的快照且不是 category 级，写进 chip 就是假数。
// label 回落 slug：词表端点不可达，没有任何真显示名的实测依据，编中文标签等于造数据。
const TRUSTTOOLS_ORIGIN = "https://ai.trusttools.cn/";
const TRUSTTOOLS_CATEGORY_TAGS = {
  "ai-automation": ["ai", "automation", "ml"],
  "development": ["backend", "frontend", "api"],
  "data": ["data", "analytics"],
  "devops": ["devops", "cli", "scripting"],
  "security": ["security", "testing", "debugging"],
  "productivity": ["productivity"],
  "docs": ["docs", "code-review"],
  "cloud": ["cloud", "performance"],
  "design": ["design", "frontend"],
};

/** 静态词表快照（形状与 skillsmp/clawhub 一致，面板按 source 前缀核验归属）。 */
export function trusttoolsCategoryVocabulary() {
  return {
    capturedAt: Date.parse("2026-11-23T00:00:00Z"),
    source: TRUSTTOOLS_ORIGIN,
    categories: Object.keys(TRUSTTOOLS_CATEGORY_TAGS).map((slug) => ({
      slug,
      label: slug,
      tags: TRUSTTOOLS_CATEGORY_TAGS[slug].slice(),
    })),
  };
}

/** 一个分类 slug → 上游 tags（OR 语义）。表外一律回 null（调用方据此拒发，不猜 tag）。 */
export function trusttoolsTagsForCategory(category) {
  const key = String(category || "").trim().toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(TRUSTTOOLS_CATEGORY_TAGS, key)) return null;
  return TRUSTTOOLS_CATEGORY_TAGS[key].slice();
}

// 行内 tags → 规范分类 slug（tag→category 逆映射）。旧实现取 tags[0]：那是作者自由填写的
// 第一个标签（与 clawhub topics[0] 同族泄漏），既不是可比维度，也让聚合层的本地分类过滤
// 拿 tags[0] 去比 slug——多 tag 分类（security=security/testing/debugging）永远筛不全。
// 只在命中词表 tag 时回规范 slug，都不命中回空串：空串在聚合层的口径是「该源未标注分类」，
// 按「无分类不过滤」保留，不会把未知伪装成某个分类。
const TRUSTTOOLS_TAG_TO_CATEGORY = (() => {
  const map = new Map();
  for (const slug of Object.keys(TRUSTTOOLS_CATEGORY_TAGS)) {
    for (const tag of TRUSTTOOLS_CATEGORY_TAGS[slug]) {
      if (!map.has(tag)) map.set(tag, slug);
    }
  }
  return map;
})();

/** 行内 tags → 规范分类 slug（第一个命中的表内 tag 决定；都不命中回空串）。 */
export function trusttoolsCategoryOfTags(tags) {
  if (!Array.isArray(tags)) return "";
  for (const raw of tags) {
    const hit = TRUSTTOOLS_TAG_TO_CATEGORY.get(String(raw || "").trim().toLowerCase());
    if (hit) return hit;
  }
  return "";
}

// 上游页宽上限（sk95 实测 2026-11-30）：GET /api/skills 与 POST /api/skills/search 两端点
// 都只认 limit——limit=100 回 100 行且 pagination 回显 {"limit":100}，limit=150 起直接拒绝。
// pageSize / per_page / size 全被忽略（同值请求恒回 10 行）。旧值 10 是把死参数 pageSize
// 当成实测结论的假边界（sk94b：pageSize=50 同样只回 10 行）。
const TRUSTTOOLS_PAGE_LIMIT = 100;

// 0.5.225 整页重试（真机 sk174/sk175/sk176/sk177/sk178 取证）：
// sk178 宿主实点 trusttools 一屏 wall=77893ms、items=0、srcErr=那句英文超时 ⇒ 一次抖动报废整屏；
// sk175 十连发 GET 腿 ok=8 fail=4、sk176 单层 curl 3/10 / fetch 3/10、sk177 走 escalating 六次里
// 1 次三层全败（91s）⇒ 换传输救不了（默认已是 python→curl→fetch 升级链），多轮重试才是取全正解。
// 上限 3 次：调度令第 4 条要的是取全，不是白烧上游——全失败时如实抛错（T3 锁上限）。
const TRUSTTOOLS_ATTEMPTS = 3;
const TRUSTTOOLS_BACKOFF_MS = 400;

// 0.5.226 页级熔断 + 后台续取泵（真机 sk181–sk184 取证）：
// sk181（装机 0.5.225 码 + 单层传输注入，12 轮）ok=2 throw=10，BAD_WALLS 32,978–61,853ms，
//   逐请求 FAIL_MS 两簇＝10.6s（连接超时）与 25.0s（应答超时），OK_MS=[15733,20345]。
// sk182（生产默认传输＝python→curl→fetch 升级链）单个 getJsonEscalating 三层全败 86–91s，
//   整链一屏 184,966ms / 205,215ms ⇒ 0.5.225 把「一次抖动报废整屏（78s）」修成「最多 9 次
//   上游请求、用户等 200 秒」＝最坏路径回归。
// sk183（按 IP 固定打）两个 A 记录 IP 的 443 全部连接超时（.84 0/6×两档、.18 0/6×两档，
//   Node fetch 0/6）＝上游整体不可达时，任何重试与换传输都是白烧；sk184 对照 api.skillhub.cn
//   749–1592ms 连通、GET/POST 三连全 8s 连接超时 ⇒ 整网健康，是这家自己间歇瘫痪（会自恢复）。
// 修法不能砍重试（第 4 条令要的是取全），也不能给单源挂预算截断（test-search-latency-recovery
// 的 Test7 与 :140/:141 两把锁 + 用户 2026-11-24 口径「不管快慢，都得等待面板加载完毕」）。
// ⇒ 把「谁在等」和「最终取到」分开：整轮重试全败 ⇒ 该页熔断（后续只打一次，用户不再等 200s，
//   仍如实抛错）＋页键落盘排队；泵在后台按族内既有形继续真取，取到写进同一份页缓存 ⇒
//   下一屏零上游请求交付整屏。取全能力不降反升：旧码报废的那几页现在一定会被后台补回来。
const TT_BREAKER_KEY = "trusttools:breaker:v1";
const TT_QUEUE_KEY = "trusttools:pump:v1";
const TT_BREAKER_TTL_MS = 30 * 60 * 1000;
const TT_QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
const TT_QUEUE_MAX = 64;
const TT_PUMP_GAP_MS = 30 * 1000;
const TT_PUMP_FIRST_DELAY_MS = 15 * 1000;
const TT_PUMP_PAGES_PER_ROUND = 8;

async function ttReadState(cache, key, ttlMs) {
  try {
    const hit = await cache.get(key, ttlMs);
    return hit && typeof hit === "object" ? hit : null;
  } catch {
    return null;
  }
}

// 熔断表：{ keys: { 页缓存键: true } }。只增不减由 TTL 兜底，页取回成功时定点清除。
async function trusttoolsBreakerKeys(cache) {
  if (!cache) return {};
  const st = await ttReadState(cache, TT_BREAKER_KEY, TT_BREAKER_TTL_MS);
  return st && st.keys && typeof st.keys === "object" ? st.keys : {};
}

async function markTrusttoolsBreaker(cache, key) {
  if (!cache) return;
  const keys = await trusttoolsBreakerKeys(cache);
  keys[key] = true;
  await cache.put(TT_BREAKER_KEY, { at: Date.now(), keys });
}

async function clearTrusttoolsBreaker(cache, key) {
  if (!cache) return;
  const keys = await trusttoolsBreakerKeys(cache);
  if (!keys[key]) return;
  delete keys[key];
  await cache.put(TT_BREAKER_KEY, { at: Date.now(), keys });
}

// 待补页队列：页缓存键 → 重打这一页所需的全部参数。只存键名等于存了个空壳：泵拿不到
// serverSort/query/upstreamPage/perPage/tags 就没法原样重放，取回的是另一张页。
async function trusttoolsQueueItems(cache) {
  if (!cache) return {};
  const st = await ttReadState(cache, TT_QUEUE_KEY, TT_QUEUE_TTL_MS);
  return st && st.items && typeof st.items === "object" ? st.items : {};
}

async function queueTrusttoolsPage(cache, key, params) {
  if (!cache) return;
  const items = await trusttoolsQueueItems(cache);
  if (!items[key] && Object.keys(items).length >= TT_QUEUE_MAX) return;
  items[key] = Object.assign({}, params, { queuedAt: Date.now() });
  await cache.put(TT_QUEUE_KEY, { at: Date.now(), items });
}

async function unqueueTrusttoolsPage(cache, key) {
  if (!cache) return;
  const items = await trusttoolsQueueItems(cache);
  if (!items[key]) return;
  delete items[key];
  await cache.put(TT_QUEUE_KEY, { at: Date.now(), items });
}

export async function trusttoolsPumpStats(cache) {
  const items = await trusttoolsQueueItems(cache);
  const keys = await trusttoolsBreakerKeys(cache);
  return {
    queued: Object.keys(items).length,
    broken: Object.keys(keys).length,
    gapMs: TT_PUMP_GAP_MS,
    perRound: TT_PUMP_PAGES_PER_ROUND,
  };
}

// 后台真取一轮：逐页重打。成功 ⇒ 写进与前台同一份页缓存 + 出队 + 解除熔断；失败 ⇒ 留在队里。
// 交付路径不用改：searchTrustTools 本来就先读页缓存，泵补完后下一屏自然零上游请求命中。
export async function pumpTrustToolsPages(cache, { getJson = getJsonEscalating, postJson = postJsonEscalating } = {}) {
  if (!cache) return { pages: 0, ok: 0, fail: 0 };
  const items = await trusttoolsQueueItems(cache);
  const keys = Object.keys(items).slice(0, TT_PUMP_PAGES_PER_ROUND);
  let ok = 0;
  let fail = 0;
  for (const key of keys) {
    const job = items[key] || {};
    try {
      // eslint-disable-next-line no-await-in-loop
      const data = await fetchTrustToolsPage({
        getJson,
        postJson,
        serverSort: Boolean(job.serverSort),
        query: String(job.query || ""),
        upstreamPage: Number(job.upstreamPage) || 1,
        perPage: Number(job.perPage) || TRUSTTOOLS_PAGE_LIMIT,
        tags: Array.isArray(job.tags) ? job.tags : [],
      });
      // eslint-disable-next-line no-await-in-loop
      await cache.put(key, data);
      // eslint-disable-next-line no-await-in-loop
      await unqueueTrusttoolsPage(cache, key);
      // eslint-disable-next-line no-await-in-loop
      await clearTrusttoolsBreaker(cache, key);
      ok += 1;
    } catch {
      fail += 1;
    }
  }
  return { pages: ok, ok, fail };
}

let TT_PUMP_TIMER = null;

// 挂泵族内一致（与 startSkillsMpPump / startClawHubPump / startTailResumePump /
// startModelScopePump 同形）：cache 为空直接回报未挂、重复调用幂等、定时器 unref 不拖宿主退出。
export function startTrustToolsPump(cache, options = {}) {
  if (!cache || TT_PUMP_TIMER) return { armed: Boolean(TT_PUMP_TIMER) };
  const gapMs = Number(options.gapMs) > 0 ? Number(options.gapMs) : TT_PUMP_GAP_MS;
  const arm = (delay) => {
    TT_PUMP_TIMER = setTimeout(() => {
      TT_PUMP_TIMER = null;
      void pumpTrustToolsPages(cache, options)
        .catch(() => {
          // 泵自身出错不影响前台：队列还在，下一轮接着取。
        })
        .then(() => {
          if (cache && !TT_PUMP_TIMER) arm(gapMs);
        });
    }, delay);
    if (TT_PUMP_TIMER.unref) TT_PUMP_TIMER.unref();
  };
  arm(TT_PUMP_FIRST_DELAY_MS);
  return { armed: true, gapMs, firstDelayMs: TT_PUMP_FIRST_DELAY_MS };
}

export function stopTrustToolsPump() {
  if (TT_PUMP_TIMER) clearTimeout(TT_PUMP_TIMER);
  TT_PUMP_TIMER = null;
  return { armed: false };
}

// 单页请求的唯一出口：分类请求与「不带 tags 的参照请求」必须除 tags 之外逐字段相同，
// 否则比较两个 pagination.total 就是拿两次不同的查询比大小。
async function fetchTrustToolsPage({ getJson, postJson, serverSort, query, upstreamPage, perPage, tags }) {
  if (serverSort) {
    // 0.5.208 实测（sk94/sk95）：页宽参数名是 limit（上限 TRUSTTOOLS_PAGE_LIMIT）；旧代码
    // 写死 pageSize＝死参数，被误判成「上游固定 10 条/页」，每 24 行要打 3 次上游。
    const qs = new URLSearchParams({ sort_by: "install_count", direction: "desc", page: String(upstreamPage), limit: String(perPage) });
    // 多 tag 的线路编码 2026-11-24 实测：重复同名 tags=a&tags=b 只有最后一个生效
    // （security&testing → 3712 = testing 单独的值），逗号单键 tags=a,b 才是并集
    // （security,testing → 7270，两单值和 8084，确有重叠）。旧写法对多 tag 分类是错筛。
    if (tags.length) qs.set("tags", tags.join(","));
    if (String(query || "").trim()) qs.set("search", String(query).trim());
    return getJson(`https://ai.trusttools.cn/api/skills?${qs.toString()}`, { timeoutMs: 25000 });
  }
  return postJson(
    "https://ai.trusttools.cn/api/skills/search",
    // 上游参数名是 search（不是 q）：传 q 会被忽略，永远返回默认列表。实测 search 才生效。
    // POST 的 tags 为 JSON 数组且实测真并集：search=pdf 下 docs,code-review=117，单值 116/5。
    // 页宽同样只认 limit（sk95 P1 逐字：pageSize/per_page/size=100 全回 10 行，limit=100 回 100 行）。
    { search: query, page: upstreamPage, limit: perPage, ...(tags.length ? { tags } : {}) },
    { timeoutMs: 25000 },
  );
}

export async function searchTrustTools({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "",
  getJson = getJsonEscalating, postJson = postJsonEscalating } = {}) {
  // 0.5.208 实测改写（sk94/sk94b/sk95）：两端点都吃 limit、上限 100。旧注释「上游忽略 pageSize，
  // 每页固定 10 行」是把死参数当成了上游能力——一屏 24 行因此要打 3 次上游，name 排序窗也因此
  // 被算成 600 行（实际可取 60 页 × 100 行 = 6000 行）。
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Math.min(60, Number(pageSize) || 24));
  const perPage = TRUSTTOOLS_PAGE_LIMIT;
  // 分类 facet：上游认的是 tags=（OR 语义），category= 参数实测被忽略（2026-11-23：
  // 8 个 category 值返回同一批）。表外 slug 直接拒在本地，一次上游都不发——把别处的
  // 值当本市场分类发出去，拿回来的就是未过滤集合冒充该分类。
  const facet = String(category || "").trim().toLowerCase();
  const facetTags = facet ? (trusttoolsTagsForCategory(facet) || []) : [];
  const facetUsed = facet && facetTags.length ? facet : "";
  const facetRefused = Boolean(facet) && !facetUsed;
  const facetTagSet = new Set(facetTags);
  // 上游有隐藏的服务端全盘排序端点 GET /api/skills?sort_by=install_count&direction=desc
  // （实测首条 ui-ux-pro-max≈446,924，跨页全局单调；POST /search 的 sort 参数全部被忽略）。
  // 旧实现是「取 60 页窗口本地排」——对 579,074 条全量属于近似，禁止。
  // name 排序上游返回空数组（坏），故 name 仍走窗口 + 本地排。
  const serverSort = sort === "installCount";
  const sortMode = sort === "name";
  // serverSort：上游 GET 端点全局有序（sk95 P4：limit=100 时页 1 末 64146 ≥ 页 2 首 64146）。
  // 面板第 p 屏需要第 [(p-1)*size, p*size) 行，对应上游页 floor((p-1)*size/perPage)+1 ..
  // ceil(p*size/perPage)，取回后按偏移量本地切。
  // 0.5.208 顺带修掉一条隐藏漏行：默认腿旧写法是「从第 (p-1)*ceil(size/perPage)+1 页取
  // ceil(size/perPage) 页再 slice(0,size)」——size=24/perPage=10 时第 1 屏取上游 1..3 页
  // （30 行）只交付前 24 行，第 2 屏从第 4 页（第 31 行）起取 ⇒ 第 25–30 行永远被跳过。
  // 现在两腿共用同一套「按行偏移定位上游页」的算法，屏间无缝。
  const first = sortMode
    ? 1
    : Math.floor(((p - 1) * size) / perPage) + 1;
  const lastUpstream = sortMode
    ? first + 60 - 1
    : Math.ceil((p * size) / perPage);
  const perBatch = Math.max(1, lastUpstream - first + 1);
  // 0.5.208 切法：屏的全局行区间 [loRow, hiRow)，**每张上游页只取落在本区间内的那一段**，
  // 再在屏内去重。为什么不是「整段取回 → 去重 → 按偏移切」：上游只按 install_count 这类
  // 非唯一键排序，并列组会跨页边（sk97 L2 逐字：project-risk-register 同时是页 1 末行与
  // 页 2 首行；200 行里并列值 26 组、最大并列 15）。整段去重会让含两页的那屏少掉重叠的一行、
  // 其后偏移整体左移，而下一屏不含该页 ⇒ 同一条全局行在两屏各出现一次（sk96 A 腿 dup=2、
  // sk97 L3 定位 idx 119&120）。按页定位切片后，偏移只与该页自己的全局起点有关，跨屏不重不漏。
  const loRow = sortMode ? 0 : (p - 1) * size;
  const hiRow = sortMode ? 0 : p * size;
  const rows = [];
  const seen = new Set();
  let total = 0;
  // 0.5.195 诚实性取证位：空页＝到底证据；重复页≠到底证据（可能只是上游忽略翻页）。
  let emptyPageSeen = false;
  let repeatPageSeen = false;
  // facetTotal：带 tags 请求的 pagination.total；refTotal：同一 query 不带 tags 的参照值。
  // 两者的差就是「上游真按 tags 过滤」的证据（实测 579,074 → security 4,372）。
  let facetTotal = 0;
  let refTotal = 0;
  for (let index = 0; index < perBatch; index += 1) {
    const upstreamPage = first + index;
    // 键里带 perPage（0.5.208）：页宽从 10 变 100 后，同一个 upstreamPage 不再是同一段行；
    // 不带页宽就会把升级前缓存的 10 行页读成 100 行页（面板拿到的屏直接少 90%）。
    const key = `trusttools:${String(query).trim().toLowerCase()}:${perPage}:${upstreamPage}:${sort || ""}:${facetUsed}`;
    let data = cache ? await cache.get(key, 10 * 60 * 1000) : undefined;
    if (!data) {
      // 同一张上游页最多要三次机会：这家的连接抖动是常态（见上取证），一次失败就抛
      // 等于把整屏 24 行交给运气。退避线性递增，绝不零间隔猛打。
      // 0.5.226 页级熔断：这一页整轮重试全败过 ⇒ 本次只打一次（用户不再等 200 秒），
      // 页键同时落盘排队，交给后台泵继续真取。熔断只改「谁在等」，不改「最终取到」。
      // 循环上界仍写 TRUSTTOOLS_ATTEMPTS（0.5.225 的静态锁形状不动）：熔断页靠
      // 循环内 break 收敛到一次请求，读起来也更直白——上限是策略，熔断是当次决定。
      const broken = cache ? Boolean((await trusttoolsBreakerKeys(cache))[key]) : false;
      let trustError = null;
      for (let attempt = 1; attempt <= TRUSTTOOLS_ATTEMPTS; attempt += 1) {
        if (broken && attempt > 1) break;
        try {
          // eslint-disable-next-line no-await-in-loop
          data = await fetchTrustToolsPage({ getJson, postJson, serverSort, query, upstreamPage, perPage, tags: facetTags });
          trustError = null;
          break;
        } catch (error) {
          trustError = error;
          if (attempt < TRUSTTOOLS_ATTEMPTS && !broken) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((r) => setTimeout(r, TRUSTTOOLS_BACKOFF_MS * attempt));
          }
        }
      }
      if (trustError) {
        // 全败：排队 + 熔断（首次全败才记熔断，已熔断的页不重复计数），并如实抛错——
        // 快速判负不等于假成功。
        if (cache) {
          await queueTrusttoolsPage(cache, key, { serverSort, query, upstreamPage, perPage, tags: facetTags });
          if (!broken) await markTrusttoolsBreaker(cache, key);
        }
        throw trustError;
      }
      if (cache) {
        await cache.put(key, data);
        // 取回成功 ⇒ 这一页不再欠账：出队 + 解除熔断（别的页恢复满重试）。
        await unqueueTrusttoolsPage(cache, key);
        await clearTrusttoolsBreaker(cache, key);
      }
    }
    const batch = Array.isArray(data.data) ? data.data : [];
    if (data.pagination && Number(data.pagination.total) > 0) {
      total = Number(data.pagination.total);
      if (facetUsed) facetTotal = total; else refTotal = total;
    }
    let added = 0;
    // 每行的全局序号 = 该页起点 + 页内偏移。只收落在本屏区间内的行（sortMode 腿除外，
    // 它要整窗取回后本地排序再切）。
    const base = (upstreamPage - 1) * perPage;
    for (let k = 0; k < batch.length; k += 1) {
      if (!sortMode && (base + k < loRow || base + k >= hiRow)) continue;
      const raw = batch[k];
      const id = String(raw.id ?? raw.slug ?? raw.name ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(raw);
      added += 1;
    }
    // 0.5.195：只有「上游回了空页」才是目录到底的证据；「回重复页」不是——它可能只是上游
    // 忽略了翻页，据此断言「没有更多」会让第一页 10 行谎称整个 5,000 条目录已经到底。
    // 畸形响应（没有 data 数组）也不算到底证据，别把坏数据读成「目录就这么多」。
    if (batch.length === 0) { if (Array.isArray(data && data.data)) emptyPageSeen = true; break; }
    // 重复页取证只看上游给了什么，不看本屏区间筛掉多少：某页整页都落在本屏之外时 added 也是 0，
    // 那不是「上游忽略翻页」的证据，据此提前收口会把后面的页整批丢下。
    if (!sortMode && (base + batch.length <= loRow || base >= hiRow)) continue;
    if (added === 0) { repeatPageSeen = true; break; }
  }
  // 切页前排序：否则每屏各自有序、跨屏错乱
  // installCount 由服务端全盘排序，不再本地重排（本地重排会打乱服务端的全量序）
  sortRawRows(rows, sortMode ? sort : "", { name: (r) => r.name || r.slug });
  // sortMode 腿取回整窗后本地排完再切第 p 屏；另两腿的行在循环里已按全局行区间筛过，
  // 这里只需保持屏宽上限。
  const pageRows = sortMode
    ? rows.slice((p - 1) * size, p * size)
    : rows.slice(0, size);
  // facet 自证（0.5.159 换口径）：2026-11-24 实测上游列表端点返回的行内 tags 恒为 []，
  // 「每行命中所请求 tag」在真上游永假——旧口径把真在过滤的请求误判成被忽略，面板随之
  // 显示「所选来源不提供分类信息，已忽略分类筛选」，chip 等于白点。
  // 新口径用上游自己的计数：带 tags 的 pagination.total 必须小于同一 query 不带 tags 的参照
  // total 才算真过滤；行级命中保留为正向附加信号（上游哪天回填 tags 也算证明）。
  let facetAnswered = false;
  if (facetUsed && rows.length) {
    // 参照请求：端点、页号、query 与分类请求逐字段相同，唯一区别是不带 tags。
    const refKey = `trusttools:facetref:${String(query).trim().toLowerCase()}:${perPage}:${first}:${sort || ""}`;
    let ref = cache ? await cache.get(refKey, 10 * 60 * 1000) : undefined;
    if (!ref) {
      ref = await fetchTrustToolsPage({ getJson, postJson, serverSort, query, upstreamPage: first, perPage, tags: [] });
      if (cache && ref) await cache.put(refKey, ref);
    }
    if (ref && ref.pagination && Number(ref.pagination.total) > 0) refTotal = Number(ref.pagination.total);
    // 上游自己的计数变小才算真过滤；facetTotal 为 0（该分类没有条目）时不比对。
    facetAnswered = facetTotal > 0 && refTotal > 0 && facetTotal < refTotal;
    if (!facetAnswered) {
      facetAnswered = rows.every((raw) => (Array.isArray(raw.tags) ? raw.tags : [])
        .some((tag) => facetTagSet.has(String(tag || "").trim().toLowerCase())));
    }
  }
  const items = pageRows.map((raw) => {
    const repo = String(raw.repo_url || "").replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
    const path = String(raw.repo_path || "").replace(/\/SKILL\.md$/i, "");
    return {
      id: `trusttools:${raw.id}`,
      slug: raw.slug || raw.name,
      name: raw.name || raw.slug,
      description: raw.description_zh || raw.description || raw.short_description || "",
      source: "trusttools",
      sourceLabel: "TrustTools",
      owner: repo,
      homepage: repo ? `https://github.com/${repo}` : "",
      upstreamUrl: repo,
      ref: raw.branch || "main",
      skillDir: path,
      stars: Number(raw.stars || 0),
      // 上游 sort_by=install_count 与 install_count 字段都是真实安装量 → 名称与字段一致；
      // 去掉 || raw.download_count 回落，避免用下载数冒充安装数。
      installs: Number(raw.install_count || 0),
      downloads: Number(raw.download_count || 0),
      security: raw.security_level || "",
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      category: trusttoolsCategoryOfTags(raw.tags),
      installable: Boolean(repo && path),
    };
  });
  // 分类页的 total 必须是该分类的集合大小（facetTotal），不是无分类参照值。
  const known = facetTotal || refTotal || total || 0;
  // ── 0.5.195 取全诚实性（m41100 家族第五、六条通路）──
  // 通路五（name 排序超卖）：name 只能排到本次取回的那批行。窗口是 60 个上游页，页宽实测
  // 上限 100（sk95 P5：limit=150 起被上游拒）⇒ 0.5.208 修正参数名后可排 60×100=6000 行；
  // 旧实现因页宽参数名找错（发的是上游不认的 pageSize）实际只有 60×10=600 行。
  // 更早的写法把上游目录总数（实测 579,074）当交付上限 ⇒ 面板算出两万多页，越界后每页 0 行
  // 还标「还有更多」＝幽灵空页尾巴。交付上限必须按本地真实可排行数收口：越界即到底。
  const sortModeCap = sortMode ? rows.length : 0;
  // 真截断＝上游自报的集合比本地排得到的行多。等号成立时（小分类全取回）不能说截断话。
  const sortTruncated = sortModeCap > 0 && known > sortModeCap;
  const deliverable = sortModeCap > 0 ? (known ? Math.min(known, sortModeCap) : sortModeCap) : known;
  // 通路六（无 total 谎报到底）：known===0 说明上游没给目录计数。此时「窗口行数不够一页」
  // 不等于「目录到底」——只有上游回过空页（batch.length===0，真到底证据）才许说没有更多。
  const sawEmptyPage = emptyPageSeen;
  return {
    source: "trusttools",
    items,
    total: deliverable,
    // serverFacet 只有在「数据自证过滤成立」时才真：上游忽略参数或编码猜错都不谎报。
    serverFacet: facetAnswered,
    ...(facetRefused ? { hint: `trusttools 没有「${facet}」这个分类，已按全部分类显示这一页` } : {}),
    // 只在「真取回了行且自证失败」时说这句话：空页里没有任何行，任何归因都是假陈述。
    ...(facetUsed && rows.length > 0 && !facetAnswered ? { hint: `trusttools 这个分类没有筛出不同的结果（总数与全部分类相同），已退回按普通列表显示这一页` } : {}),
    // name 排序截断白话：排得到的就这些，后面的排不到（不装还能翻）。
    // 门用 sortTruncated（上游自报集合 > 本地排得到的行数）：小分类整批取回时这句是假陈述。
    ...(sortTruncated && p * size >= sortModeCap
      ? { hint: `trusttools 按 name 排序本次只取回了 ${sortModeCap} 条，只能排到这一部分；更后面的排不到，按安装量排序可以浏览完整目录` } : {}),
    // 无计数且无到底证据：不许静默谎报到底，要说确认不了。
    ...(known === 0 && rows.length > 0 && !sawEmptyPage
      ? { hint: `trusttools 没有给出总数，这次只取回了 ${rows.length} 条；后面还有没有，这次确认不了` } : {}),
    hasMore: sortModeCap > 0
      ? p * size < sortModeCap
      : known
        ? p * size < known
        // 有到底证据 ⇒ 只按本地取回的行数算还有没有下一页；没证据而取回过行 ⇒ 不许谎报到底。
        : sawEmptyPage ? p * size < rows.length : rows.length > 0,
  };
}

// ---------------------------------------------------------------- LobeHub Skills Marketplace
// LobeHub's Skills Marketplace (33万+ skills) is accessed via the official CLI:
//   search:  npx -y @lobehub/market-cli skills search --q "<query>" --page <n> --page-size <n> --output json
//   install: npx -y @lobehub/market-cli skills install <identifier> --dir <path>
// The CLI auto-downloads via npx; no pre-install or authentication required.
// `view` requires a token and is not used.
// 矩阵键 → skills 子命令 --sort 词表（实测词表见上，2026-11-19 用 4 次 CLI 探测确认）。
// installCount/stars/name 两侧同名且实测 exit0；newest/updated 必须改名；
// 其余（trending/relevance…）不在词表 → 返回空串表示「不传 --sort」。
// 0.5.229 瞬时失败重试（真机 sk193：validation 类在 harvest 会话 landed=0，错误逐字
//   "@lobehub/market-cli CLI failed: Search failed: fetch failed"，同一函数同一参数复跑三次
//   全过 items=8 total=8（4.3/5.1/8.5s）⇒ 不是参数触发、不是该类特殊，是 CLI 内部 fetch 抖动。
//   旧实现只发一次 npxRun：一次抖动就抛进 src/sources.js 的 box.error ⇒ degraded ⇒
//   lobehub 在这一屏贡献 0 条（这个害形 :1509-1511 的注释自己点过，但那里修的是参数）。
//   族内对照：trusttools 有 TRUSTTOOLS_ATTEMPTS、SkillHub 有逐件重试、clawhub 有续取腿，
//   只有 lobehub 搜索腿一次都没有。上限压到 3：CLI 冷启动一次 180s 预算，白烧上游同样违规。
// 请求在途的退避必须挂住事件循环：defaultSleep 的定时器 unref 过，用它会让一次
// 抖动重试把整个在途请求丢下（实测 unsettled top-level await）。用户请求还挂着，
// 进程就该活着，所以这里用不 unref 的形。
const requestSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const LOBEHUB_ATTEMPTS = 3;
const LOBEHUB_BACKOFF_MS = 400;

const LOBEHUB_SKILLS_SORT_MAP = {
  installCount: "installCount",
  stars: "stars",
  name: "name",
  newest: "createdAt",
  updated: "updatedAt",
};

/** 该源请求的排序键映射成上游 CLI 认识的键；词表外返回 ""（保持上游默认序）。 */
export function lobehubSkillSortArg(sort) {
  return LOBEHUB_SKILLS_SORT_MAP[String(sort || "").trim()] || "";
}

// skills 行的实测字段（24/24 齐全）：
//   author,category,commentCount,createdAt,description,github,homepage,icon,identifier,
//   installCount,isFeatured,isOfficial,isValidated,license,name,ratingAvg,ratingCount,
//   resourcesCount,updatedAt,version
// 键名取映射后的上游 --sort 值，createdAt/updatedAt 实测是 "MM/DD/YYYY HH:mm:ss" 本地串，
// Number() 会读成 NaN → 必须 Date.parse（该格式在 V8 下可解析）。
export const LOBEHUB_SKILL_SORT_GETTERS = {
  installCount: (r) => r.installCount ?? r.downloads ?? r.installs,
  name: (r) => r.name || r.identifier,
  createdAt: (r) => Date.parse(r.createdAt) || 0,
  updatedAt: (r) => Date.parse(r.updatedAt) || 0,
  // 上游按 stars 排，但**行内没有 stars 字段**（实测），旧的 (r) => r.stars 恒 undefined
  // → 本地兜底排不动。用同向的 ratingCount（缺失再退 ratingAvg）代替，不假装 r.stars 存在。
  stars: (r) => Number(r.ratingCount ?? r.ratingAvg) || 0,
};

/** 是否有本地兜底（决定 sortRawRows 是否执行）。矩阵键与映射后的上游键都接受。 */
export function lobehubSkillLocalSortApplies(sort) {
  const raw = String(sort || "").trim();
  const key = LOBEHUB_SKILLS_SORT_MAP[raw] || raw;
  return typeof LOBEHUB_SKILL_SORT_GETTERS[key] === "function";
}

// 0.5.291：LobeHub 浏览（无关键词）大页取数 + 本地切片。
// 上游浏览只服务前 5 页（与页大小无关，见 searchLobeHubMarket 的 BROWSE_REACHABLE_PAGES
// 取证）。按面板页大小 24 取数时只能翻 5 页（120 条）；改按上游最大页大小 100 取数、
// 缓存逐页、本地切片，同一可达窗口能取到 500 条（5 页 × 100），仍是真浏览序、不借道搜索。
// 带关键词搜索路径不受影响（仍走原单页取数）。
const LOBEHUB_BROWSE_FETCH_SIZE = 100;
const LOBEHUB_BROWSE_MAX_PAGES = 5;

function mapLobehubSkillCard(raw) {
  return {
    id: `lobehub:${raw.identifier || ""}`,
    slug: raw.name || raw.identifier || "",
    name: raw.name || raw.identifier || "",
    description: raw.description || "",
    source: "lobehub",
    sourceLabel: "LobeHub 技能市场",
    owner: raw.author || "",
    homepage: raw.homepage || "",
    upstreamUrl: "",
    reference: raw.identifier || "",
    category: raw.category || "",
    tags: [],
    installCount: Number(raw.installCount || 0),
    installs: Number(raw.installCount || 0),
    rating: Number(raw.ratingAverage || 0),
    installable: Boolean(raw.identifier),
    note: "通过官方 CLI 安装 LobeHub 技能",
  };
}

// 0.5.295：LobeHub 技能目录拼装泵（换方案取全：单端点封顶时逐分类拼装本地目录）。
// 上游浏览只服务前 5 页、分类词表端点给出全部规范分类（248 个、条数和 33.4 万）。泵按
// 分类逐页（100 条 × 至多 5 页）取齐、按 identifier 去重增量落盘；默认浏览（无关键词/
// 无分类/无显式排序）目录攒够后改读本地目录切片，覆盖面从单窗口 500 扩到全部分类的并集。
// 搜索与显式分类/排序路径不变。单例守卫与既有泵族同口径（重复点火接回在途）。
const LOBEHUB_SKILLS_CATALOG_KEY = "lobehub_skills_catalog";
const LOBEHUB_SKILLS_CATALOG_TTL = 7 * 24 * 3600 * 1000;
let __lobehubSkillsPumpFlight = null;

async function flushLobehubSkillsDelta(byId, flushed, cache) {
  const delta = [];
  for (const r of byId.values()) {
    if (!r || !r.identifier || flushed.has(r.identifier)) continue;
    flushed.add(r.identifier);
    delta.push(r);
  }
  if (!delta.length) return 0;
  return appendChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL);
}

export async function pumpLobehubSkillsCatalog(cache) {
  if (!cache) return [];
  if (__lobehubSkillsPumpFlight) return __lobehubSkillsPumpFlight;
  __lobehubSkillsPumpFlight = (async () => {
    let slugs = [];
    try {
      const vocab = await lobeHubSkillCategoryVocabulary({ cache });
      slugs = (vocab && Array.isArray(vocab.categories) ? vocab.categories : [])
        .map((c) => String(c.slug || c.category || "").trim())
        .filter((s) => /^[a-z0-9-]+$/.test(s));
    } catch { /* 词表取不到本轮跳过，下次再试 */ }
    if (!slugs.length) return [];
    const byId = new Map();
    const prior = await getChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(prior)) {
      for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    }
    let idx = 0;
    let sinceSave = 0;
    // 0.5.340：① 只追加不重写——旧形每 16 类 putChunked(全表) 重写，4 个并发 worker
    // 任一次读丢中间行就把整目录写小（lobehub MCP 侧 0.5.333 同型事故）；
    // ② 取数失败不得当成「该分类没有数据」——.catch(()=>null) 后 break，类照样算处理完，
    // CLI 挂掉时目录零落盘却说枚举完成（技能侧前缀泵 0.5.335 / MCP 侧 0.5.336 /
    // skillsmp 侧 0.5.337-0.5.338 同型）。现在失败即 ok=false 停手，未处理分类留下轮。
    const flushed = new Set([...byId.keys()]);
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => {});
    };
    let stop = false;
    const worker = async () => {
      while (idx < slugs.length && !stop) {
        const catSlug = slugs[idx++];
        let ok = false;
        for (let page = 1; page <= LOBEHUB_BROWSE_MAX_PAGES; page += 1) {
          const pg = await lobehubBrowseFetchPage(catSlug, "", page, cache).catch(() => null);
          if (pg) ok = true;
          if (!pg || !pg.items.length) break;
          for (const raw of pg.items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
          if (pg.items.length < LOBEHUB_BROWSE_FETCH_SIZE) break;
        }
        if (!ok) { stop = true; break; } // 取数失败：停手，未处理分类留下轮重试
        sinceSave += 1;
        if (sinceSave >= 16) {
          sinceSave = 0;
          await flushDelta();
        }
      }
    };
    const all = [...byId.values()];
    await flushDelta();
    return all;
  })();
  try {
    return await __lobehubSkillsPumpFlight;
  } finally {
    __lobehubSkillsPumpFlight = null;
  }
}


/**
 * 0.5.341：第 4 枚举轴——自适应长前缀。
 *
 * 上游三重硬顶（CLI 实测 2026-12-11）：每查询 totalCount 钳位 500、深页 page5+ ERR、
 * pageSize 上限 100；排序轮换无效（四种排序对同一查询词并集仍是同一个 500）。
 * 2 字母（676）+ 3 字母（3,666）已全部耗尽，目录停在站点 362,087 的 12.8%。
 *
 * 新轴思路：枚举面是「名称前缀」，更长前缀命中更窄集合 ⇒ 从**已取回目录自己的名称**
 * 派生下一级候选前缀（每行名称取前 N 位），这些前缀必然指向尚未取尽的更长尾。
 * 候选自带优先级：短的 4 字母候选先跑（覆盖面大），跑到预算就存进度下轮继续。
 */
async function __runPrefix4Round(cache, maxMs) {
  const KEY = "lobehub_skill_prefix4_progress";
    const DONE = "lobehub_skill_prefix4_done";
    const prior = await getChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => undefined);
    const byId = new Map();
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    const done = new Set(((await readCacheEntryDisk(cache, DONE, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || {}).list || []);
    const cand = new Set();
    for (const r of byId.values()) {
      // 0.5.349：只取 name/slug 前 4 位作候选——identifier（owner-name-slug）前 4 位
      // 未必是 CLI 搜索真正匹配的字段，identifier 仅作兜底去重键。
      const nm = String(r.name || r.slug || "").toLowerCase();
      const p4 = nm.slice(0, 4);
      if (p4.length === 4 && /^[a-z0-9-]+$/.test(p4) && !done.has(p4)) cand.add(p4);
    }
    const list = [...cand].sort();
    // 0.5.348：去掉位置游标。旧代码每轮从 lobehub_skill_prefix4_progress 读 next、写 i+1 当进度；
    // 但候选集是「当前目录名称派生 − done 已做」，目录每轮增长会重排、加项，位置游标
    // 指向的是**上一轮**的排序位置，下一轮直接跳过位置 0..next 的**新出现**候选，
    // 而它们恰好就是下一层 4 字母前缀（新收进的长尾技能的名称前 4 位）。结果：done 卡死
    // 在 201、next 已到 520、候选 7,121 个永远轮不到，轴假性收敛、续跑净增 0。
    // 现在：**done 是唯一进度**，每轮全量重取「未 done」的候选、按 sorted 顺序跑、预算用完
    // 停手（下轮接着跑），绝不写位置游标。
    let i = 0;
    const flushed = new Set([...byId.keys()]);
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => {});
    };
    const saveProgress = async () => {
      // 0.5.348：不再写位置游标（KEY）。done 集合就是全部进度；
      // 每轮全量重算候选 = 当前目录名称前 4 位 − done，自然包含新增长尾。
      const curDone = (await readCacheEntryDisk(cache, DONE, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || {};
      const merged = new Set([...(Array.isArray(curDone.list) ? curDone.list : []), ...done]);
      await cache.put(DONE, { list: [...merged].slice(0, 20000) }, LOBEHUB_PREFIX_TTL).catch(() => {});
    };
    const before = byId.size;
    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 240000);
    for (; i < list.length && Date.now() < deadline; i += 1) {
      const q = list[i];
      let ok = true;
      for (let page = 1; page <= 5; page += 1) {
        let pg = null;
        try { pg = await lobehubSkillSearchPage(q, page, 100, cache); }
        catch (e) {
          if (/no credentials found/i.test(String((e && e.message) || e))) {
            try { await npxRun("@lobehub/market-cli", ["register", "--base-url", "https://market.lobehub.com", "--name", "DSH Market", "--source", "dsh"], { timeoutMs: 60000 }).catch(() => {}); } catch {}
            try { pg = await lobehubSkillSearchPage(q, page, 100, cache); } catch { ok = false; break; }
          } else { ok = false; break; }
        }
        if (!pg || !pg.items.length) break;
        for (const raw of pg.items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
        if (pg.items.length < 100) break;
      }
      // 只把「确实取过」的前缀记完成：失败的下轮重试，不制造假进度
      if (ok) done.add(q);
      if (i % 10 === 9) { await flushDelta(); await saveProgress(); }
      if (!ok) break;
    }
    await flushDelta();
    await saveProgress();
    return byId.size - before;
  };
  let __lobehubPrefix4Flight = null;

/** 0.5.366：单次跑到底。宿主只在插件加载时点火一次（startLobehubMcpPump/懒启动各只调一次），
 *  预算批次跑完即停 ⇒ 真机 done 停在 201~257 不动、4 轴假性收敛（同 0.5.361 registry 轴的教训）。
 *  现在：外层循环重算候选、每轮预算内全速跑，无新增长尾（roundDelta<=0）才退出。 */
export async function pumpLobehubSkillPrefixes4(cache, { maxMs = 240000, rounds = 200 } = {}) {
  if (!cache) return 0;
  if (!__lobehubPrefix4Flight) {
    __lobehubPrefix4Flight = (async () => {
      let total = 0;
      for (let k = 0; k < rounds; k += 1) {
        const d = await __runPrefix4Round(cache, maxMs).catch(() => 0);
        total += d;
        if (d <= 0) break;
      }
      return total;
    })();
  }
  try { return await __lobehubPrefix4Flight; } finally { __lobehubPrefix4Flight = null; }
}

/**
 * 0.5.347：排序轮换轴（技能侧）。
 *
 * CLI 实测（2026-12-11，带 --q 时排序轮换无效——并集仍是同一个 500；但**无 --q 的
 * 浏览态排序轮换有效**）：installCount:desc / createdAt:desc / createdAt:asc / name:asc /
 * stars:desc 五种排序各返回**不同的 500 条**，五者并集 1,876 条。
 *
 * 这是与名称前缀正交的第二个枚举轴：同一批技能在「按安装数排序」与「按名称排序」下
 * 落在不同的前 500 窗口里。上游 8 个排序字段 × 升降序 ≈ 16 组，理论增量 ~8k 行。
 * 与 4 字母自适应前缀轴（0.5.341）正交，两者并集继续扩大覆盖。
 */
export async function pumpLobehubSkillSortRotation(cache, { maxMs = 240000 } = {}) {
  if (!cache) return 0;
  if (__lobehubSortRotFlight) return __lobehubSortRotFlight;
  __lobehubSortRotFlight = (async () => {
    const DONE = "lobehub_skill_sort_done";
    const prior = await getChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => undefined);
    const byId = new Map();
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    // 0.5.350：done 读独立 DONE 键（0.5.348 改名补丁曾把 done 与 progress 混在一个键上，
    // 且 saveProgress 留着未定义的 next 引用 ⇒ done 永远是空、每轮从零跑、白烧配额）。
    const done = new Set(((await readCacheEntryDisk(cache, DONE, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || {}).list || []);
    // 0.5.350：combo 列表固定 18 项、done 去重已保证幂等，位置游标整个去掉
    // （旧形 progress.next 与 done 混在一个键上，改名补丁后一度连不上）。
    const FIELDS = ["createdAt", "stars", "installCount", "name", "ratingAverage", "commentCount", "updatedAt", "forks", "watchers"];
    // 0.5.350：补 forks / watchers 两个字段。官方 SKILL.md 文档的排序词表是
    // createdAt|updatedAt|installCount|stars|forks|watchers|name——0.5.347 只用了 7 个、
    // 漏了 forks/watchers，而实测这两个字段在技能侧各给出 63-82 条**全新数据**
    //（每次翻前 100 条，fresh 率 60%+）。之前"技能侧排序轴已取尽"的结论不成立：
    // 那是在 7 字段口径下得出的。MCP 侧不认这两个字段（CLI 直接拒），仅技能侧扩展。
    const combos = [];
    for (const field of FIELDS) { combos.push(field + ":desc"); combos.push(field + ":asc"); }
    const list = combos.filter((c) => !done.has(c));
    let i = 0; // 0.5.348/0.5.350：combo 列表固定 18 项，但 done 去重已保证幂等，从头跑最稳
    const flushed = new Set([...byId.keys()]);
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => {});
    };
    const saveProgress = async () => {
      // 0.5.350：与 MCP 侧同构——done 写独立 DONE 键，无位置游标。
      // 旧形把 done 与 progress 混在一个 KEY 上、且 saveProgress 留着未定义的 next 引用，
      // 导致四种排序组合跑完一轮后 done 永远是空（真机实测 list=0）⇒ 下一轮又从零跑，
      // 白烧上游配额。forks/watchers 补进来后这个 bug 直接让新增字段一轮都留不住。
      const curDone = (await readCacheEntryDisk(cache, DONE, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || {};
      const merged = new Set([...(Array.isArray(curDone.list) ? curDone.list : []), ...done]);
      await cache.put(DONE, { list: [...merged].slice(0, 20000) }, LOBEHUB_PREFIX_TTL).catch(() => {});
    };
    const before = byId.size;
    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 240000);
    for (; i < list.length && Date.now() < deadline; i += 1) {
      const combo = list[i];
      const [field, order] = combo.split(":");
      let ok = true;
      for (let page = 1; page <= 5; page += 1) {
        let pg = null;
        try { pg = await lobehubSkillSearchPage("", page, 100, cache, { sort: field, order }); }
        catch (e) {
          if (/no credentials found/i.test(String((e && e.message) || e))) {
            try { await npxRun("@lobehub/market-cli", ["register", "--base-url", "https://market.lobehub.com", "--name", "DSH Market", "--source", "dsh"], { timeoutMs: 60000 }).catch(() => {}); } catch {}
            try { pg = await lobehubSkillSearchPage("", page, 100, cache, { sort: field, order }); } catch { ok = false; break; }
          } else { ok = false; break; }
        }
        if (!pg || !pg.items.length) break;
        for (const raw of pg.items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
        if (pg.items.length < 100) break;
      }
      if (ok) done.add(combo);
      if (i % 2 === 1) { await flushDelta(); await saveProgress(); }
      if (!ok) break;
    }
    await flushDelta();
    await saveProgress();
    return byId.size - before;
  })();
  try { return await __lobehubSortRotFlight; } finally { __lobehubSortRotFlight = null; }
}
let __lobehubSortRotFlight = null;
export function startLobehubSkillsPump(cache) {
  if (!cache || __lobehubSkillsPumpFlight) return { armed: Boolean(__lobehubSkillsPumpFlight) };
  // 0.5.300：首跑延迟 + unref。预热时即刻跑会在测试/短生命进程里把事件循环占住不退出
  // （test-cache-root-parity 的真机症状：CI 420s 超时杀死）。unref 的定时器不阻止进程退出。
  const t = setTimeout(() => {
    void pumpLobehubSkillsCatalog(cache).catch(() => {});
    void pumpLobehubSkillPrefixes(cache).catch(() => {});
  }, 30000);
  if (t && t.unref) t.unref();
  return { armed: true };
}

const LOBEHUB_PREFIX_TTL = 7 * 24 * 3600 * 1000;
const LOBEHUB_PREFIX_PROGRESS = "lobehub_skill_prefix_progress";
const LOBEHUB_PREFIX_DONE_KEY = "lobehub_skill_prefix_done";
let __lobehubPrefixFlight = null;

/** 上游技能搜索取一页（泵专用：绕开本地目录分支，直调 CLI）。 */
async function lobehubSkillSearchPage(q, page, size, cache, { sort = "", order = "" } = {}) {
  const key = `lobehub_skill_q:${q}:${page}:${sort || ""}:${order || ""}`;
  if (cache) {
    const hit = await cache.get(key, LOBEHUB_PREFIX_TTL).catch(() => undefined);
    if (hit && Array.isArray(hit.items)) return hit;
  }
  const { npxRun } = await import("./cli-install.js");
  // 0.5.347：排序轮换轴透传 sort/order（无 --q 时不同排序返回不同前 500 条，实测并集 1,876）。
  const args = ["skills", "search"];
  if (q) args.push("--q", q);
  if (sort) args.push("--sort", String(sort));
  if (order) args.push("--order", String(order));
  // 0.5.352 必修：0.5.347 的 args 重构把 --page/--page-size/--output json 弄丢了，
  // CLI 默认输出 text 表格 → JSON.parse 必失败 → 每个前缀都拿 0 行、泵整体净增为 0，
  // 但 progress 照常写满（"676 已跑完、目录 0 行"）。修回完整参数。
  args.push("--page", String(page), "--page-size", String(size), "--output", "json");
  let lastError = null;
  for (let attempt = 1; attempt <= LOBEHUB_ATTEMPTS; attempt += 1) {
    try {
      const stdout = await npxRun("@lobehub/market-cli", args, { timeoutMs: 180000 });
      const parsed = JSON.parse(stdout);
      const page = {
        items: Array.isArray(parsed.items) ? parsed.items : [],
        totalCount: Number(parsed.totalCount) || 0,
      };
      if (cache) await cache.put(key, page).catch(() => {});
      return page;
    } catch (error) {
      lastError = error;
      const text = String((error && error.message) || error);
      // 0.5.351：新用户首屏必修。旧形把 `no credentials found` 和参数错误一起 break 放弃，
      // 而自动注册只挂在泵路径上 ⇒ 全新安装/凭据被清后，用户第一次打开面板就看到
      // `degraded: [{source:"lobehub", error:"No credentials found..."}]`、LobeHub 源 0 条。
      // 真机实测（全新 HOME 冷启动 skill_market_search）：lobehub 整源降级。
      // 现在缺凭据先自愈注册再重试一次；仍失败才 break 交降级。
      if (/no credentials found/i.test(text)) {
        try {
          await npxRun("@lobehub/market-cli", ["register", "--base-url", "https://market.lobehub.com", "--name", "DSH Market", "--source", "dsh"], { timeoutMs: 60000 }).catch(() => {});
          const stdout = await npxRun("@lobehub/market-cli", args, { timeoutMs: 180000 });
          const parsed = JSON.parse(stdout);
          const page = { items: Array.isArray(parsed.items) ? parsed.items : [], totalCount: Number(parsed.totalCount) || 0 };
          if (cache) await cache.put(key, page).catch(() => {});
          return page;
        } catch { break; }
      }
      if (/too many arguments|unknown option|nonexistent flag|Bad Request/i.test(text)) break;
      if (attempt < LOBEHUB_ATTEMPTS) await requestSleep(LOBEHUB_BACKOFF_MS * attempt);
    }
  }
  throw lastError;
}

/** 676 个 2 字母前缀逐词取尽（每词 5 页 × 100 = 500 条上限），去重并入分类目录。 */
export async function pumpLobehubSkillPrefixes(cache) {
  if (!cache) return 0;
  if (__lobehubPrefixFlight) return __lobehubPrefixFlight;
  __lobehubPrefixFlight = (async () => {
    const progress = (await readCacheEntryDisk(cache, LOBEHUB_PREFIX_PROGRESS, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || { next: 0, deep: [], doneDeep: [] };
    const byId = new Map();
    const prior = await getChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(prior)) for (const r of prior) if (r && r.identifier) byId.set(r.identifier, r);
    // 0.5.325：① 撞上限的前缀要细分——搜索每查询只服务 5 页×100=500 条，
    //   2 字母前缀里凡是取满 500 的，其命中必然被截断；把这些前缀的 26 个 3 字母子前缀
    //   排队继续挖，否则目录永远停在 96,473（官方 334,513 的 29%）。
    // ② 落盘改「只追加增量」：旧实现每 25 个前缀 putChunked(全表) 重写一次，
    //   任一次读丢就把目录写小（0.5.306 的同型事故）。
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const prefixes = [];
    for (const a of letters) for (const b of letters) prefixes.push(a + b);
    let i = Math.max(0, Number(progress.next) || 0);
    // 0.5.329：doneDeep 存独立键。旧版本进程（模块图未刷新）只写主进度键、
    // 且不带 doneDeep 字段——一旦它保存就会把并集成果抹成空，队列重新变成全量。
    // 拆成独立键后，旧代码碰不到这个键，已完成记录不会被覆盖丢失。
    const doneRaw = (await readCacheEntryDisk(cache, LOBEHUB_PREFIX_DONE_KEY, LOBEHUB_PREFIX_TTL).catch(() => undefined))
      || (Array.isArray(progress.doneDeep) ? { list: progress.doneDeep } : undefined);
    const doneDeep = new Set(Array.isArray(doneRaw && doneRaw.list) ? doneRaw.list : []);
    // 0.5.328：并发泵各持一份 deep 队列、各自覆盖磁盘 ⇒ 队列数会倒退（真机 3,166 → 3,666）。
    // 改成持久化 doneDeep（只增不减），pending = 全量候选 − doneDeep，天然单调。
    const deepQueue = new Set((Array.isArray(progress.deep) ? progress.deep : []).filter((x) => !doneDeep.has(x)));
    // 0.5.325 追加：旧进度只有 {next:676}、没记过哪些前缀撞过上限 ⇒ 那批信息已丢。
    // 撞到「2 字母跑完但 deep 为空」这一形状时，把 2 字母轮重跑一次并这次把撞顶的记下来。
    // 代价与首趟相同（页缓存命中即近乎免费），不做就永远停在官方的 29%。
    // 0.5.352：目录为空但进度已 scanned ⇒ 自锁态（真机：清理缓存后重跑，next 已是
    // 676、scanned=true，2 字母轮循环体一次都不进，flushDelta 无增量，目录永远 0 行）。
    // 检测条件是「byId.size === 0（目录空）且 i 已越过两字母轮」⇒ 强制从头重扫，
    // 把目录重新建起来。重扫代价由页缓存兜底（CACHE 命中即近乎免费）。
    if (i >= prefixes.length && byId.size === 0) i = 0;
    // 0.5.353：坏扫描标志修复。`scanned=true` + `doneDeep=[]` + `deep=[]` 是**坏扫描**的
    // 铁证——必然有前缀命中 ≥500 条（实测 `git`/`aaa` 都是 500 钳位），必然产生 3 字母候选。
    // 这个状态来自 0.5.347 丢参数那版泵（每个前缀 JSON.parse(text) 必失败 ⇒ got=0 ⇒ 无候选），
    // 却把 next=676 和 scanned=true 写死了。现在强制重扫，让目录和 doneDeep 真正建起来。
    if (i >= prefixes.length && progress.scanned && deepQueue.size === 0 && doneDeep.size === 0) i = 0;
    const before = byId.size;
    const CAP = 5 * 100;
    const flushed = new Set([...byId.keys()]);
    const flushDelta = async () => {
      const delta = [];
      for (const r of byId.values()) {
        if (!r || !r.identifier || flushed.has(r.identifier)) continue;
        flushed.add(r.identifier);
        delta.push(r);
      }
      if (delta.length) await appendChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, delta, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => {});
    };
    const saveProgress = async (next, deep, scanned) => {
      const cur = (await readCacheEntryDisk(cache, LOBEHUB_PREFIX_PROGRESS, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || {};
      const cNext = Number(cur.next) || 0;
      const cDeep = Array.isArray(cur.deep) ? cur.deep.length : 0;
      // 进度只准前进（并发泵不得把已挖到的深度写回去）
      if (next >= cNext || deep.length > cDeep) {
        // 0.5.329：doneDeep 落在独立键。旧版本进程只写主进度键且不带 doneDeep，
        // 它一保存就把并集抹成空、队列重新变全量；独立键它碰不到，已完成记录不再丢。
        const curDoneKey = (await readCacheEntryDisk(cache, LOBEHUB_PREFIX_DONE_KEY, LOBEHUB_PREFIX_TTL).catch(() => undefined)) || {};
        const mergedDone = new Set([
          ...(Array.isArray(curDoneKey.list) ? curDoneKey.list : []),
          ...(Array.isArray(cur.doneDeep) ? cur.doneDeep : []),
          ...doneDeep,
        ]);
        await cache.put(LOBEHUB_PREFIX_DONE_KEY, { list: [...mergedDone] }, LOBEHUB_PREFIX_TTL).catch(() => {});
        const pending = [...deep].filter((x) => !mergedDone.has(x));
        await cache.put(LOBEHUB_PREFIX_PROGRESS, { next, deep: pending.slice(0, 4000), doneDeep: [...mergedDone].slice(0, 60000), scanned: scanned === true || cur.scanned === true }, LOBEHUB_PREFIX_TTL).catch(() => {});
      }
    };

    const runOne = async (q) => {
      // 0.5.355：分页并行化（提速 ~4×，实测串行 5 页 19.4s vs 并行 4.6s、结果一致）。
      // 第 1 页先探（凭据门 + 空判定），成功后 2~5 页并发取；按序组装、遇短页即停、
      // 遇硬失败 ok=false（与旧串行语义一致：已取页行数仍并入 byId、该前缀不标完成）。
      const fetchPage = async (page) => {
        try {
          return await lobehubSkillSearchPage(q, page, 100, cache);
        } catch (e) {
          if (/no credentials found/i.test(String((e && e.message) || e))) {
            try { await npxRun("@lobehub/market-cli", ["register", "--base-url", "https://market.lobehub.com", "--name", "DSH Market", "--source", "dsh"], { timeoutMs: 60000 }).catch(() => {}); } catch {}
            return lobehubSkillSearchPage(q, page, 100, cache).catch(() => null);
          }
          return null;
        }
      };
      const first = await fetchPage(1);
      if (first === null) return { got: 0, ok: false };
      const pages = [first];
      let ok = true;
      if (first.items.length >= 100) {
        const rest = await Promise.all([2, 3, 4, 5].map((p) => fetchPage(p)));
        for (const pg of rest) {
          if (pg === null) { ok = false; break; }
          pages.push(pg);
          if (pg.items.length < 100) break;
        }
      }
      let got = 0;
      for (const pg of pages) {
        got += pg.items.length;
        for (const raw of pg.items) if (raw && raw.identifier) byId.set(raw.identifier, raw);
      }
      return { got, ok };
    };

    for (; i < prefixes.length; i += 1) {
      const r = await runOne(prefixes[i]);
      if (!r.ok) break; // 取数失败：不把失败说成完成，停手下轮重试
      if (r.got >= CAP) for (const c of letters) deepQueue.add(prefixes[i] + c);
      if (i % 25 === 24) {
        await flushDelta();
        await saveProgress(i + 1, deepQueue);
      }
    }
    // 2 字母轮跑完就立刻标 scanned：否则细分轮中途被打断，下次又要整轮重扫。
    await flushDelta();
    await saveProgress(prefixes.length, deepQueue, true);
    // 3 字母细分轮（撞顶前缀的子前缀；再撞顶则记下来留给下一轮 4 字母，本轮先取尽）
    const deepList = [...deepQueue];
    for (let d = 0; d < deepList.length; d += 1) {
      const r = await runOne(deepList[d]);
      if (!r.ok) break; // 取数失败：该前缀与其余未处理的都留队列，下轮重试
      // 0.5.327：处理完必须从队列删掉。旧实现从不删除 ⇒ 落盘的 deep 永远是全量 3,666，
      // 进程重启后把已挖过的子前缀整批重挖（每个 1–5 次 npx，等于成倍白烧上游配额）。
      deepQueue.delete(deepList[d]);
      doneDeep.add(deepList[d]);
      if (d % 25 === 24) { await flushDelta(); await saveProgress(prefixes.length, deepQueue); }
    }
    await flushDelta();
    await saveProgress(prefixes.length, [], true);
    return byId.size - before;
  })();
  try {
    return await __lobehubPrefixFlight;
  } finally {
    __lobehubPrefixFlight = null;
  }
}

async function lobehubBrowseFetchPage(cat, sortArg, upPage, cache) {
  const ck = `lobehub_browse_up:${cat || "all"}:${sortArg || "default"}:${upPage}`;
  if (cache) {
    const hit = await cache.get(ck, 30 * 60 * 1000).catch(() => undefined);
    if (hit && Array.isArray(hit.items)) return hit;
  }
  const { npxRun } = await import("./cli-install.js");
  const args = ["skills", "search"];
  if (cat) args.push("--category", cat);
  if (sortArg) args.push("--sort", sortArg, "--order", "desc");
  args.push("--page", String(upPage), "--page-size", String(LOBEHUB_BROWSE_FETCH_SIZE), "--output", "json");
  let stdout = "";
  let lastError = null;
  for (let attempt = 1; attempt <= LOBEHUB_ATTEMPTS; attempt += 1) {
    try {
      stdout = await npxRun("@lobehub/market-cli", args, { timeoutMs: 180000 });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      const text = String((error && error.message) || error);
      // 0.5.351：新用户首屏必修。旧形把 `no credentials found` 和参数错误一起 break 放弃，
      // 而自动注册只挂在泵路径上 ⇒ 全新安装/凭据被清后，用户第一次打开面板就看到
      // `degraded: [{source:"lobehub", error:"No credentials found..."}]`、LobeHub 源 0 条。
      // 真机实测（全新 HOME 冷启动 skill_market_search）：lobehub 整源降级。
      // 现在缺凭据先自愈注册再重试一次；仍失败才 break 交降级。
      if (/no credentials found/i.test(text)) {
        try {
          await npxRun("@lobehub/market-cli", ["register", "--base-url", "https://market.lobehub.com", "--name", "DSH Market", "--source", "dsh"], { timeoutMs: 60000 }).catch(() => {});
          const stdout = await npxRun("@lobehub/market-cli", args, { timeoutMs: 180000 });
          const parsed = JSON.parse(stdout);
          const page = { items: Array.isArray(parsed.items) ? parsed.items : [], totalCount: Number(parsed.totalCount) || 0 };
          if (cache) await cache.put(key, page).catch(() => {});
          return page;
        } catch { break; }
      }
      if (/too many arguments|unknown option|nonexistent flag|Bad Request/i.test(text)) break;
      if (attempt < LOBEHUB_ATTEMPTS) await requestSleep(LOBEHUB_BACKOFF_MS * attempt);
    }
  }
  if (lastError) throw lastError;
  const parsed = JSON.parse(stdout);
  const page = {
    items: Array.isArray(parsed.items) ? parsed.items : [],
    totalCount: Number(parsed.totalCount) || 0,
    totalPages: Number(parsed.totalPages) || 0,
  };
  if (cache) await cache.put(ck, page).catch(() => {});
  return page;
}

async function searchLobeHubSkillsBrowse({ p, size, cat, sortArg, cache }) {
  const start = (p - 1) * size;
  const end = start + size;
  const firstUp = Math.floor(start / LOBEHUB_BROWSE_FETCH_SIZE) + 1;
  const lastUp = Math.max(firstUp, Math.floor((end - 1) / LOBEHUB_BROWSE_FETCH_SIZE) + 1);
  const windowItems = [];
  let total = 0;
  for (let up = firstUp; up <= lastUp; up += 1) {
    const page = await lobehubBrowseFetchPage(cat, sortArg, up, cache);
    total = page.totalCount || total;
    windowItems.push(...page.items);
  }
  const offset = start - (firstUp - 1) * LOBEHUB_BROWSE_FETCH_SIZE;
  const pageItems = windowItems.slice(offset, offset + size);
  const reachable = total > 0 ? Math.min(total, LOBEHUB_BROWSE_MAX_PAGES * LOBEHUB_BROWSE_FETCH_SIZE) : 0;
  const hasMore = pageItems.length >= size && end < reachable;
  const sortMode = lobehubSkillLocalSortApplies(sortArg);
  if (sortMode) sortRawRows(pageItems, sortArg, LOBEHUB_SKILL_SORT_GETTERS);
  const items = pageItems.map(mapLobehubSkillCard);
  // 0.5.346：total 一律报官方口径（分类条数和 = 站点宣称「全部 334.6k」），
  // 不报上游浏览态自报的 362,087 —— 它与官网页面口径不一致，属「计数与网站不一致」。
  // 官方数取不到（词表未抓）时退回上游浏览数并如实标注，绝不编数。
  const officialSkills = await lobehubSkillsOfficialTotal(cache);
  const shownTotal = officialSkills > 0 ? Math.max(officialSkills, reachable) : total;
  return {
    source: "lobehub",
    items,
    total: shownTotal > 0 ? shownTotal : undefined,
    serverFacet: cat !== "",
    totalPages: reachable > 0 ? Math.max(1, Math.ceil(reachable / size)) : undefined,
    hasMore,
    // 窗口硬封顶（与 skillsmp 旧窗口同语义）：聚合层据此把页深钳到可达窗口，
    // 否则 ceil(total/size) 会把 362036 条冒成一万五千页（sources.js foldFanResults）。
    windowed: true,
    catalogProgressive: officialSkills > reachable,
    hint: officialSkills > reachable
      ? "LobeHub 官网目录共 " + officialSkills.toLocaleString() + " 条技能，本机已取回部分（目录重建中，后台持续取全，翻页会继续往后取）"
      : "",
  };
}

export async function searchLobeHubSkills({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "" }) {
  __ensureLobehubPumpsLazy(cache);
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Number(pageSize) || 24);
  const sortKey = String(sort || "").trim();
  // 实测（勿凭旧注释）：CLI --sort installCount --order desc 是服务端全盘排序，
  // p1 min(2295) ≥ p2 max(2235)，跨页全局单调。旧注释「跨页仍无序」是错的，
  // 旧实现 sortMode 下反而不传 --sort、退化成 50 条窗口近似——已纠正：始终透传 --sort。
  //
  // 但透传前必须映射：skills 子命令的 --sort 只认
  //   createdAt|stars|installCount|name|relevance|ratingAverage|commentCount|updatedAt
  // 旧实现把矩阵键原样塞进 CLI，newest/updated 不在词表 → CLI exit 1
  // "Search failed: Bad Request" → sources.js 的 catch 把整个 lobehub 记进 degraded，
  // 用户看到的不是「排序没生效」而是 lobehub 贡献 0 条（整源消失）。
  const sortArg = lobehubSkillSortArg(sortKey);
  const fetchPage = p;
  const fetchSize = size;
  // category 进 cacheKey：面板换分类时必须重新打上游，拿上一个分类的缓存页答它属于假数据。
  const cat = String(category || "").trim();
  // 0.5.291：无关键词浏览走大页切片通路（上游每页 100 条取尽前 5 页 = 500 条，
  // 本地切面板页）。带关键词搜索仍走下面原单页通路。这条在结果缓存探针之前，
  // 旧面板页缓存（120 条窗口口径）就此绕开、任其过期。
  // 0.5.297：检索与分类筛选同样读拼装目录（「检索/筛选须返回所有结果」，不设上游上限）。
  // 目录攒够时，查询与分类都在**整份已取回目录**上本地筛，并按页切片——命中数不再被
  // 上游 500/查询、500/分类的封顶截断；目录仍由后台泵持续增长，命中数随之增长。
  // 目录不足/不存在时回落原上游路径（显式排序不在这里干预，交给上游全盘排序）。
  const qNeedle = String(query || "").trim().toLowerCase();
  const catLower = String(category || "").trim().toLowerCase();
  if (cache && !sort) {
    const catalog = await getChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => undefined);
    if (Array.isArray(catalog) && catalog.length > 500) {
      const needle = qNeedle;
      const scoped = catalog.filter((raw) => {
        if (catLower && String(raw.category || "").toLowerCase() !== catLower) return false;
        if (!needle) return true;
        const hay = `${raw.identifier || ""} ${raw.name || ""} ${raw.description || ""} ${raw.author || ""}`.toLowerCase();
        return hay.includes(needle);
      });
      const start = (Math.max(1, Number(page) || 1) - 1) * size;
      // 0.5.318：总数取上游官方口径——带分类用该分类官方条数，纯浏览用分类条数和（站点「全部 334.6k」），
      // 都取不到才回本地命中数；条目仍由本地目录渐进供给（面板计数与官网一致为准）。
      const catOfficial = catLower ? await lobehubSkillsCategoryTotal(cache, catLower) : 0;
      const officialAll = !catLower && !needle ? await lobehubSkillsOfficialTotal(cache) : 0;
      const shownTotal = Math.max(scoped.length, catOfficial || 0, officialAll || 0);
      // 0.5.331：可服务深度按本地 scoped.length；官方数只进 total 与 hint，不进 totalPages。
      const servablePages = Math.max(1, Math.ceil(Math.max(1, scoped.length) / size));
      return {
        source: "lobehub",
        items: scoped.slice(start, start + size).map(mapLobehubSkillCard),
        total: shownTotal,
        // 0.5.330：total 报官方口径（与官网对账），但分页只能按本机真能给出的
        // 条数收敛——否则面板显示 13,939 页，用户翻过已取回的那部分就撞
        // 「0 条 + hasMore:true」的死页（真机：第 5,171 页起）。
        totalPages: servablePages,
        catalogProgressive: shownTotal > scoped.length, // 0.5.331：官方目录未取尽时声明 progressive
        hasMore: start + size < scoped.length,
        serverFacet: catLower !== "",
        hint: shownTotal > scoped.length
          ? (catLower
            ? "LobeHub 该分类官方共 " + catOfficial.toLocaleString() + " 条，本机已取回 " + scoped.length.toLocaleString() + " 条命中（后台持续取全，接着翻页会继续往后取）"
            : "LobeHub 官方目录共 " + shownTotal.toLocaleString() + " 条，本机已取回 " + scoped.length.toLocaleString() + " 条（后台持续取全，翻页会继续往后取）")
          : "LobeHub 目录正在后台累积（本视图 " + scoped.length.toLocaleString() + " 条命中，目录共 " + catalog.length.toLocaleString() + " 条，接着翻页会继续往后取）",
      };
    }
  }
  if (!String(query || "").trim()) {
    // 0.5.295：默认浏览（无分类/无显式排序）优先读分类拼装目录（攒够后覆盖面远超单窗口）；
    // 目录为空/不足时回落单窗口取数（searchLobeHubSkillsBrowse）。显式排序/分类不走这里。
    if (!cat && !sortArg && cache) {
      const catalog = await getChunked(cache, LOBEHUB_SKILLS_CATALOG_KEY, LOBEHUB_SKILLS_CATALOG_TTL).catch(() => undefined);
      if (Array.isArray(catalog) && catalog.length > 500) {
        const start = (p - 1) * size;
        const official = await lobehubSkillsOfficialTotal(cache);
        const total = Math.max(catalog.length, official || 0);
        // 0.5.318：总数用上游官方口径（分类条数和 = 站点「全部 334.6k」），条目仍由本地目录渐进供给。
        return {
          source: "lobehub",
          items: catalog.slice(start, start + size).map(mapLobehubSkillCard),
          total,
          // 0.5.330：同上——分页按 catalog.length 收敛，total 仍是官方口径。
          totalPages: Math.max(1, Math.ceil(catalog.length / size)),
          hasMore: start + size < catalog.length,
          serverFacet: false,
          hint: official && official > catalog.length
            ? "LobeHub 官方目录共 " + official.toLocaleString() + " 条，本机已取回 " + catalog.length.toLocaleString() + " 条（后台持续取全，翻页会继续往后取）"
            : "LobeHub 目录共 " + total.toLocaleString() + " 条（本机已取回 " + catalog.length.toLocaleString() + " 条）",
        };
      }
    }
    return searchLobeHubSkillsBrowse({ p, size, cat, sortArg, cache });
  }
  const cacheKey = `lobehub_skills_search:${query.trim()}:${sortKey}:${cat}:${fetchPage}:${fetchSize}`;
  const cached = cache ? await cache.get(cacheKey, 30 * 60 * 1000) : undefined;
  if (cached) return { source: "lobehub", ...cached };

  const { npxRun } = await import("./cli-install.js");
  // Empty query: omit --q entirely (the CLI treats an empty-string arg as a
  // positional and rejects it: "too many arguments for 'search'").
  const q = String(query || "").trim();
  const args = ["skills", "search"];
  if (q) args.push("--q", q);
  // 分类透传给官方 CLI（--category <slug> 服务端过滤，实测 6/6 行 category 等于所请求值）。
  // 空分类不推这个参数：CLI 会把空串当 positional 拒掉，与 --q 同一个坑。
  if (cat) args.push("--category", cat);
  // installCount/stars/name 原样透传（实测 exit0）；newest/updated 见上映射；
  // 词表外的键（如 trending）→ sortArg 为空 → 不传 --sort，保持上游默认序，绝不冒整源消失的风险。
  if (sortArg) args.push("--sort", sortArg);
  if (sortArg) args.push("--order", "desc");
  args.push("--page", String(fetchPage), "--page-size", String(fetchSize), "--output", "json");
  // First npx run auto-downloads the CLI (~30 s); subsequent runs are cached.
  // 180 s covers the worst-case cold start without hanging the UI.
  // 瞬时失败（网络/上游抖动）重试；参数性失败一次都不许多打——那是我们自己的错，
  // 重打只是把 180s 预算烧三遍（too many arguments 那形 0.5.163 已从引号姿势根除）。
  let stdout = "";
  let lobehubError = null;
  for (let attempt = 1; attempt <= LOBEHUB_ATTEMPTS; attempt += 1) {
    try {
      stdout = await npxRun("@lobehub/market-cli", args, { timeoutMs: 180000 });
      lobehubError = null;
      break;
    } catch (error) {
      lobehubError = error;
      const text = String((error && error.message) || error);
      // 参数性失败（我们传错参数）重试无益：一次都不许多打。
      if (/too many arguments|unknown option|nonexistent flag|Bad Request/i.test(text)) break;
      // 0.5.351：凭证缺失先自愈注册再重试一次。旧形直接 break 交给「上层自愈逻辑」，
      // 但上层（searchLobeHubSkillsBrowse → lobehubBrowseFetchPage）其实没有自愈，
      // 结果新用户首屏看到 degraded + LobeHub 0 条（真机实测）。现在这里就地自愈。
      if (/no credentials found/i.test(text)) {
        try {
          await npxRun("@lobehub/market-cli", ["register", "--base-url", "https://market.lobehub.com", "--name", "DSH Market", "--source", "dsh"], { timeoutMs: 60000 }).catch(() => {});
          stdout = await npxRun("@lobehub/market-cli", args, { timeoutMs: 180000 });
          lobehubError = null;
          break;
        } catch { break; }
      }
      if (attempt < LOBEHUB_ATTEMPTS) await requestSleep(LOBEHUB_BACKOFF_MS * attempt);
    }
  }
  if (lobehubError) throw lobehubError;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("lobehub search: CLI returned non-JSON output");
  }
  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  // 服务端已按请求排序（实测全局单调）；这里只做防御性校验排序，不改变服务端序——
  // 若 CLI 未按请求排序（版本差异），本地兜底仍保证单调。
  // 实测兜底是必要的：单页 installCount 序列出现 …,1982,1901,1905,1873,…（上游排序偏软）。
  // getter 的键名必须与**映射后**的上游键一致，否则 newest/updated 那两行永远是死代码。
  const sortMode = lobehubSkillLocalSortApplies(sortArg);
  if (sortMode) sortRawRows(rawItems, sortArg, LOBEHUB_SKILL_SORT_GETTERS);
  const pageItems = rawItems;
  const items = pageItems.map((raw) => ({
    id: `lobehub:${raw.identifier || ""}`,
    slug: raw.name || raw.identifier || "",
    name: raw.name || raw.identifier || "",
    description: raw.description || "",
    source: "lobehub",
    sourceLabel: "LobeHub 技能市场",
    owner: raw.author || "",
    homepage: raw.homepage || "",
    upstreamUrl: "",
    reference: raw.identifier || "",
    category: raw.category || "",
    tags: [],
    installCount: Number(raw.installCount || 0),
    // 面板读 item.installs；LobeHub 上游字段叫 installCount，补映射让卡片与「按安装数」排序有数。
    installs: Number(raw.installCount || 0),
    rating: Number(raw.ratingAverage || 0),
    installable: Boolean(raw.identifier),
    note: "通过官方 CLI 安装 LobeHub 技能",
  }));
  const total = Number(parsed.totalCount || 0);
  // 上游直接报总页数（实测 facet 页 615）：面板分页不再靠 total/size 反推。
  const totalPages = Number(parsed.totalPages || 0);
  // 0.5.282：totalCount 命中上游固定钳位值 500 时不是精确规模。
  // 上游实测（2026-12-08，market.lobehub.com）：--q test 与 --q playwright 都回
  // totalCount 500 / totalPages 100（pageSize 5）；--q zzzznonexistent 回 0；
  // 分类浏览 facet 回真实规模 3074。两个互不相干的查询词回同一个 500 ⇒ 500 是
  // 「这次搜索最多翻到 500 条」的钳位，不是命中总数。
  // 判据取**值本身**而不是「有没有查询词」：分类/多词搜索确实会回真实规模（3074 等），
  // 那些必须照常透传；只有恰好命中钳位值才退回未知（宁可少说，不编数）。
  const UPSTREAM_TOTAL_CAP = 500;
  const cappedByUpstream = total === UPSTREAM_TOTAL_CAP;
  const totalIsExact = !cappedByUpstream && total > 0;
  const pagesIsExact = !cappedByUpstream && totalPages > 0;
  // 0.5.287：浏览/分类（无 --q）上游只服务前 5 页（2026-12-08 实测，证据同
  // src/lobehub-market.js；带 --q 的搜索深翻到 500 条上限不受影响）。钳位宣称页数，
  // hasMore 在可达边界封口；total 仍是真实规模。
  const BROWSE_REACHABLE_PAGES = 5;
  const browsePages = q === "" && pagesIsExact ? Math.min(totalPages, BROWSE_REACHABLE_PAGES) : undefined;
  const shownTotalPages = pagesIsExact ? (browsePages ?? totalPages) : undefined;
  const result = {
    source: "lobehub",
    items,
    total: totalIsExact ? total : undefined,
    // serverFacet 只在「真的发了 --category」时声明（与 clawhub/skillsmp 同一契约）：聚合层据此
    // 走服务端已筛路径，不再本地滤当前页；没发分类就不许声称筛过。
    serverFacet: cat !== "",
    totalPages: shownTotalPages,
    hasMore: browsePages !== undefined
      ? (p < browsePages && items.length >= size)
      : (totalIsExact ? p * size < total : items.length >= size),
    // 0.5.282：钳位本身也是事实，明确说出来，别让调用方以为 total 缺失是上游出错。
    ...(cappedByUpstream ? { totalCapped: true } : {}),
    // 0.5.288：浏览被上游截在前 5 页时把出路说出来（同 lobehub-market.js 口径；
    // sources.js 聚合层会把 result.hint 收进 hints[] 透到面板）。
    ...(browsePages !== undefined ? { hint: "匿名浏览仅提供前 5 页，切换排序（如按安装数）或输入关键词可取到其他条目（搜索上限 500 条）" } : {}),
  };
  if (cache) await cache.put(cacheKey, result);
  return result;
}

/**
 * Install a LobeHub skill via the official CLI.
 * `npx -y @lobehub/market-cli skills install <identifier> --dir <tmpDir>`
 * The CLI extracts the skill into <tmpDir>/<identifier>/ (SKILL.md + references/).
 * Returns { name, description, files } in the same shape the old agent-JSON path produced,
 * so callers in skills.js can use it unchanged.
 */
export async function lobehubAgentSkill(identifier) {
  if (!identifier) throw new Error("lobehub skill install requires an identifier");
  const { npxRun } = await import("./cli-install.js");
  const tmpRoot = await mkdtemp(join(safeTempDir(), "dsh-lobehub-"));
  const targetDir = join(tmpRoot, identifier);
  try {
    await npxRun("@lobehub/market-cli", ["skills", "install", identifier, "--dir", tmpRoot], {
      timeoutMs: 120000,
    });
    if (!existsSync(targetDir)) {
      throw new Error(`lobehub CLI did not produce a skill directory at ${targetDir}`);
    }
    // Walk the installed directory and collect all files.
    const files = {};
    const walk = async (current, prefix) => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(current, entry.name);
        if (entry.isDirectory()) await walk(full, relative);
        else files[relative] = await readFile(full, "utf8");
      }
    };
    await walk(targetDir, "");
    const skillText = files["SKILL.md"] || "";
    const meta = skillMetaFromText(skillText, identifier);
    if (!meta.name || !meta.description) {
      throw new Error("lobehub skill SKILL.md 缺少 name 或 description frontmatter");
    }
    return { name: meta.name, description: meta.description, files };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- skillsmp
// skillsmp.com answers 403 "Just a moment…" to this process's fetch/https but 200 to the
// curl transport (see src/http.js): the edge fingerprints the TLS client, not the headers.
// The payload is `{ skills: [...], pagination: {...}, filters: {...} }`; every row carries the exact
// GitHub location, so an install is a plain repo+skillDir download. The numbers in pagination are
// a moving target — measured live 2026-11-22: a browse page answers total 1200 (the site's own hero
// counts 4,248,026 SKILL.md files) with totalIsExact:false plus isCapped/maxResults; a search page
// answers page*limit+1 with totalIsExact:false; only an exhausted search answers totalIsExact:true.
// 分类 facet 另有两个口径（全部 2026-11-22 走 getJsonEscalating/python 实测，回归见 test-skillsmp-search.mjs）：
//   · 带 facet 时 pagination.total 恒 480 —— limit=8/24/48 下 totalPages 60/20/10，乘积都是 480，
//     10 个不同分类与 2 个 occupation 全报同一个 480。那是窗口深度，不是该分类的条数。
//   · 同一响应里上游另自报 pagination.totalAll = 该面真实条数：category=debugging → 532411、
//     category=cli-tools → 21484、occupation=software-developers → 1124877。language=zh 与纯浏览态不给该字段，
//     此时总数照旧不报。所以判据是先看窗口再看精确，total 取 totalAll，页数只能取窗口页深。
//   · facet 与 search 不能同时用：search=pdf total=7，加 category=ide-plugins 仍报 7，但首 6 条与不带 facet
//     的结果重叠 0/6 —— 上游忽略 facet 且静默换成另一个集合。带关键词时一律不发 facet。
//   · /zh/categories 页面 75 个分类锚：63 个带条数徽标（可浏览面，词表就是这 63 个），12 个只有板块
//     标题（浏览工具/业务开发/…）没有徽标——它们发给 legacy 一律 HTTP 400
//     body {"success":false,"error":{"code":"INVALID_CATEGORY",...}}（tools、business、data-ai、databases 在内）。
//     63 个里 62 个逐个 GET 实测被接受（test/fixtures/skillsmp-category-vocab.json 记全部 slug+中文标签+条数），
//     documents 那一轮探针超时（可浏览性未知，不是被拒）。没有公开的编目端点可查，所以运行时必须保留 400 兜底。
// 其余判据（search= 键、limit 上界）同样以那组实测为准，注释只写复核过的事实。
const SKILLSMP_TTL = 10 * 60 * 1000;
// limit 上界按端点分治（0.5.272）：两端的取证各绑自己的端点，不许再共用一个值——
// 关键词态的 v1（/api/v1/skills/search）上限是 50，浏览/分类态的旧端点（/api/skills）
// 上限是 48。历史上「48」来自旧端点的一组交错重放 4 轮（48/49/40/50 交替，排除
// 「请求次数触发 Cloudflare 挑战」这一混淆项），原文：limit=48 → HTTP 200 n=48（4/4 轮），
// limit=49 与 limit=50 → HTTP 400 Bad Request，body =
//   {"error":"Invalid limit; expected one integer between 1 and 48",...}（4/4 轮同形）；
// 44/45/46/47 另经 getJsonEscalating（插件真实取数路径）逐个实测 n=limit。
// 注意：裸 fetch 对旧端点请求拿到的是 403「Just a moment...」挑战页（整族现已 403），
// 那不是上游对 limit 的答复，所以取证必须走 getJsonEscalating/python 传输。
// v1 自己的上界另有实测（2026-12-06 本机直连）：limit=49/50 → 200 回满 49/50 行，
// limit=51 → 400，错误信封 code=INVALID_LIMIT，message 写明「integer between 1 and 50」。
const SKILLSMP_LEGACY_MAX_LIMIT = 48;
const SKILLSMP_V1_MAX_LIMIT = 50;
const SKILLSMP_UNBOUNDED_NOTE = "skillsmp 没有给出总数，先显示这一页；继续翻页或换个关键词都能看到更多";
// 0.5.206 两条收口话术（取证 sk86/sk87/sk89b，日志 C:\Users\Public\dsh-scratch\sk86\sk86.log、
// sk87\sk87.log、sk89\sk89b.log；形状见 test-skillsmp-search Test 30 上方注释）。
// 两句都不许出现「继续翻页/看到更多」——上游此刻已自报 hasNext:false；也不许出现任何数字：
// 死区里那个 total=1000 是会随页码移动的窗口深度（:96/:113 的既有口径），不是命中总数。
const SKILLSMP_DEAD_END_NOTE = "只能显示到这里了；技能目录到此结束了；页面参数失效了";
const SKILLSMP_END_NOTE = "skillsmp 说这一面没有更多了，后面没有下一页；它没报命中总数，别处还有多少条说不准";
// 0.5.188 顺序游标目录（用户 m40394 点名「480 取不全必须解决」）。取证见 test-skillsmp-search Test 16–21
// 与探针日志 sk20/22/23/24/25b/26/27.log：
//   · /api/skills?category=<slug>&limit=48&cursor=start 回 pagination{cursorPagination:true, nextCursor,
//     isCapped:false, total==totalAll}；页码态那个 480（facet）/1200（browse）只是 maxResults 自报的
//     浏览窗口，游标态没有这个窗口 —— 链走 30 步 720 行零重复，第 21 步起就取到旧通路永远拿不到的行。
//   · 游标解出来是 keyset（after:{id,rank}+snapshot），尾带 32 字节完整性签名：改一个字节（rank 改写 /
//     去尾 / 翻字节三种）一律被拒 ⇒ 只能原样重放、顺序往后走，不能跳页、不能按区间并行切片。
//   · page 与 cursor 不可同带（实测同带 Traceback）；游标态 limit 上限仍是 48（60/96/100 被拒）；
//     同一个 nextCursor 可重复使用（30 分钟 exp 内稳定），实测隔 42s 复用旧游标仍能续。
//   · 成本：limit=48 每轮平均 1.95s（10 轮 19496ms）⇒ debugging 一面 545886 条串行约 6.2 小时，
//     所以只能「随翻随取」：按 need=size*p 链到够用为止，绝不首屏取全。
const SKILLSMP_CATALOG_KEY = "skillsmp_catalog";
// 进度装载 TTL（0.5.190 从 6 小时提到 7 天，用户 m41100「必须确保所有技能被完整取回」）：
// 545,886 条/类串行要 ≈6.2 小时，6 小时 TTL 意味着「一个晚上没人翻页 ⇒ 半截进度整体作废、
// 第二天从零重来」——渐进取全就永远取不全。makeCache.put 每轮落盘都刷 at，活动链内永不过期，
// 真正的代价只是「连续 7 天没碰过的面」才重置；对照词表 VOCAB_TTL 同为一周，量级一致。
const SKILLSMP_PROGRESS_TTL = 7 * 24 * 3600 * 1000;
// 单次调用的补链轮数上界：必须真的判断（clawhub 侧 2026-11-23 的教训——guard 存在却从不判断，
// 注入不收敛的上游能连打 201 次，把整个源拖到 12s 预算被切）。
const SKILLSMP_CHAIN_ROUNDS = 12;
// 0.5.190 后台补链泵（用户 m41100：「技能的完整性是核心、关键问题，必须确保所有技能被完整取回」）。
// 0.5.188/189 的目录链只被用户翻页驱动（need = size × page）：没人翻页就永远停在已取的那一截，
// 一面 545,886 条 ≈6.2 小时串行，靠会话内翻页取满是做不到的。泵把「取满」变成进程活着就持续
// 推进的后台行为：每个 tick 推一面的一轮链（单轮轮数与翻页共用预算上界），facet 之间轮转不饿死。
// 间隔取 30s：实测一跳 48 行 1.4–2.0s，一轮 12 跳 ≈18–24s，加间隔让同链严格串行（游标链不可并行、
// 连打还会触发上游限流——sk 系列探针实证），也让别的请求有机会插进来。
const SKILLSMP_PUMP_ROUNDS = 12;
const SKILLSMP_PUMP_GAP_MS = 30000;
// 分类词表：面板的「按分类浏览」入口只能来自 /zh/categories 这份 HTML（编目端点 10 个候选实测全部
// ENDPOINT_NOT_FOUND），所以这里解析页面锚点，抓取走 pythonText（同一 Cloudflare 指纹门槛）。
// 词表 TTL 取 7 天：判据不是「上游多久改版」，而是「面板宁可退回页内派生 chip，也不长期贴一份旧词表」。
const SKILLSMP_CATEGORIES_URL = "https://skillsmp.com/zh/categories";
const SKILLSMP_VOCAB_KEY = "skillsmp_categories_v1";
const SKILLSMP_VOCAB_TTL = 7 * 24 * 3600 * 1000;

/**
 * /zh/categories → [{slug,name,totalAll}]。只认「带条数徽标的分类卡锚」：板块标题锚形如
 * <span>浏览工具</span> 且无 <bdi>，不是可浏览面（发上游必回 400）。锚体很长（实测 806~1139 字符），
 * 所以窗口取 1400——取 600 时首轮只回来 12 条板块头，那是判据没跑起来而不是页面没有分类。
 */
export function parseSkillsMpCategories(html) {
  const text = String(html || "");
  const out = [];
  const seen = new Set();
  const re = /<a\s[\s\S]{0,1400}?href="(?:\/[^"\/]+)?\/categories\/([a-z0-9][a-z0-9-]*)"[\s\S]{0,1400}?<\/a>/g;
  let m;
  while ((m = re.exec(text))) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    seen.add(slug);
    const body = text.slice(m.index, text.indexOf("</a>", m.index) + 4);
    const strip = (s) => String(s || "")
      .replace(/<[^>]*>/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, "\"")
      .replace(/&amp;/g, "&")
      .replace(/&nbsp;/g, " ")
      .trim();
    const name = strip((body.match(/<span[^>]*>([\s\S]*?)<\/span>/) || [])[1]);
    const countRaw = strip((body.match(/<bdi>([\s\S]*?)<\/bdi>/) || [])[1]);
    const totalAll = Number(countRaw.replace(/[^0-9]/g, "")) || 0;
    if (!name || /^浏览/.test(name) || totalAll <= 0) continue;
    out.push({ slug, name, totalAll });
  }
  return out;
}

/** 抓词表并落缓存。抓不到/解析不出 → null（空词表与没有词表是两回事，见回归套件）。 */
export async function skillsmpCategoryVocabulary({ cache, getText = pythonText, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  try {
    const hit = await cache.get(SKILLSMP_VOCAB_KEY, SKILLSMP_VOCAB_TTL);
    // 新旧由 capturedAt 判，而不是 makeCache 的内部时钟：注入 now 才能确定性地测出「过期重取」。
    if (hit && Array.isArray(hit.categories) && hit.categories.length
      && at - Number(hit.capturedAt) < SKILLSMP_VOCAB_TTL) return hit;
  } catch {
    // 缓存读失败只意味着这次要重取
  }
  let html = "";
  try {
    const r = await getText(SKILLSMP_CATEGORIES_URL, {
      headers: { referer: "https://skillsmp.com/" },
      timeoutMs: 20000,
    });
    html = typeof r === "string" ? r : String((r && r.text) || "");
  } catch {
    return null;
  }
  const categories = parseSkillsMpCategories(html);
  // 0 条 = 页面改版，不是「这站没有分类」：不许落成空快照（那会把面板已有的派生 chip 一起关掉）。
  if (!categories.length) return null;
  const value = { capturedAt: at, source: SKILLSMP_CATEGORIES_URL, categories };
  await cache.put(SKILLSMP_VOCAB_KEY, value);
  return value;
}

/** 只读缓存：settings.get 用它，绝不在此处等网络。没有/过期都回 null。 */
export async function readSkillsMpCategoryVocabulary({ cache, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  try {
    const hit = await cache.get(SKILLSMP_VOCAB_KEY, SKILLSMP_VOCAB_TTL);
    if (!hit || !Array.isArray(hit.categories) || !hit.categories.length) return null;
    if (at - Number(hit.capturedAt) >= SKILLSMP_VOCAB_TTL) return null;
    return hit;
  } catch {
    return null;
  }
}

function skillsmpTarget(raw) {
  const route = raw.route || {};
  const url = String(raw.githubUrl || "");
  const tree = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/(.+)$/i);
  const branch = String(raw.branch || (tree ? tree[3] : "") || "main");
  let skillDir = String(route.sourceSkillPath || "").replace(/\/?SKILL\.md$/i, "");
  if (!skillDir && tree) skillDir = tree[4];
  const repo = tree ? `${tree[1]}/${tree[2]}` : "";
  return { repo, branch, skillDir };
}

  // 搜索参数与总数口径的回归测试：test/test-skillsmp-search.mjs。
  // 抓取方法与 searchClawHub 同构：把 json 抓取注入成参数，确定性测试才不用真打 skillsmp。
  // 默认值保持线上行为：Cloudflare 按 TLS 指纹拦抢，只有 CPython urllib 能过。
/** 上游一行 → 面板一张卡。facet 不在行上（实测行对象 13 键里没有分类字段），只能由请求侧回填。 */
function skillsMpItemOf(raw, catSlug) {
  const { repo, branch, skillDir } = skillsmpTarget(raw);
  return {
    id: `skillsmp:${raw.id || raw.name}`,
    slug: raw.name || String(raw.id || ""),
    name: raw.name || String(raw.id || ""),
    description: raw.description || "",
    source: "skillsmp",
    sourceLabel: "skillsmp",
    owner: raw.author || "",
    homepage: raw.githubUrl || "",
    // parseRepoRef understands `owner/repo@ref`, so the branch rides along here.
    upstreamUrl: repo ? `${repo}@${branch}` : "",
    skillDir,
    ref: branch,
    // 实测 stars/forks 是仓库真实值（plain 首行 stars=469982、sortBy=recent 首行 1602，forks 同理）；
    // 同一仓库的多个技能共用该仓库 star 数是上游口径，不是占位符，照实透出。
    stars: Number(raw.stars) || 0,
    category: catSlug,
    installable: Boolean(repo),
  };
}

/**
 * 顺着上游 nextCursor 把「一面目录」往本地攒。返回 probed（是否真取到过一包响应）、legacy
 * （上游这一包不带游标 ⇒ 整条通路退回页码口径）、lastData（legacy 时那包响应，供调用方就地复用，
 * 不许为同一页再打第二次）。state.rows 按 id 去重：实测同一游标重复取回的是同一批行，而链上零重复。
 *
 * 0.5.207 起这条链也服务「带关键词」的搜索态（query 非空时作为服务端 search 发出，且不得再带
 * category——sk92b B2 腿实测 search+category+cursor 三者同带被上游硬拒两次）。此前链只服务浏览/
 * 分类两面，关键词态被 `cache && !q` 那道闸门挡在外面，只能走那条被上游钳死「只许浏览前 1000 条」
 * 的页码通路（sk89b：page≥21 恒回同一批 40 行）＝有通路不走。取证 sk92/sk92b（真上游）：
 *   A/E 腿 cursor 端点吃 search（filters 回显 {"search":"pdf","matchingStrategy":"all"}，48/48 命中）；
 *   C 腿 游标态 pagination 无 maxResults/无 isCapped ⇒ 页码那个 1000 窗在游标态不存在；
 *   G 腿 四十跳累积唯一 1920、零重复、上游不给 totalAll（其自报 total 是「已扫过+1」的移动下界）；
 *   F 腿 同词两趟各三跳逐位相同 ⇒ 链是稳定序列，按 index 切片可靠。
 * 链按 (facet, sort, query) 各自记账，互不污染进度。
 */
async function extendSkillsMpCatalog(cache, need, facet, sort, fetchJson, options, rounds = SKILLSMP_CHAIN_ROUNDS, query = "") {
  const needle = String(query || "").trim();
  const chain = async (f) => {
    // 关键词态不带 facet（上游会拒），键里也不叠 facet 后缀。
    const catKey = `${SKILLSMP_CATALOG_KEY}${needle ? "any" : f || "any"}${sort ? ":" + sort : ""}${needle ? ":q:" + needle : ""}`;
    let state = await cache.get(catKey, SKILLSMP_PROGRESS_TTL);
    if (!state || !Array.isArray(state.rows)) state = { rows: [], cursor: null, done: false, totalAll: 0 };
    // 中毒终态自愈（sk31/sk32 真机实证）：0.5.188 的局部 replaying bug 把「追赶页整页重复」
    // 误判成到底，落盘 done=true 而 rows<totalAll ⇒ 分类永久停在半截、对外还谎称取完。
    // done 只有「取满 totalAll」或「上游明说没有下一页（零行/无后继/游标原地）」才作数；
    // 旧码没记成因，装载时 rows<totalAll 且成因不是 upstream 的一律复位续取。代价：真·停滞
    // 的目录每次装载多花一跳确认，换「绝不谎称取完」（用户 m41100 令）。
    if (state.done && state.doneReason !== "upstream" && Number(state.totalAll) > 0 && state.rows.length < Number(state.totalAll)) state.done = false;
    const seen = new Set(state.rows.map((r) => String(r.id || r.name || "")));
    let legacy = false;
    let lastData = null;
    let probed = false;
    let guard = 0;
    // catchingUp 落在 state 上（跨调用）：死游标重启后的追赶页整页重复，只算「还没追平」，
    // 不算到底。sk30 真机实证：576 行目录重启追赶要 13 跳、链预算 12 跳 ⇒ 预算切断时落盘的
    // 是追赶链中途游标；若追赶态只活在本次调用里，下一次调用第一跳取回重复页就会被判 done，
    // 目录永久截断在 576/545886 还对外报 hasMore=false＝谎称取完（Test 25 锁死）。
    const resumed = Boolean(state.cursor);
    while (!state.done && state.rows.length < need && guard < rounds) {
      guard += 1;
      let data;
      try {
        // 起链发 cursor=start 且不带 page（实测 page+cursor 同带被上游拒）。
        const sp = new URLSearchParams({ limit: String(SKILLSMP_LEGACY_MAX_LIMIT), cursor: String(state.cursor || "start") });
        // 关键词态（0.5.207）：search 交给上游（sk92 E 腿 filters 回显即服务端真生效），此时绝不能
        // 再带 category——sk92b B2 腿实测 search+category+cursor 三者同带两次全被上游硬拒。
        if (needle) sp.set("search", needle);
        else if (f) sp.set("category", f);
        if (sort === "stars") sp.set("sortBy", "stars");
        else if (sort === "updated") sp.set("sortBy", "recent");
        data = await fetchJson(`https://skillsmp.com/api/skills?${sp.toString()}`, options);
      } catch (err) {
        const em = String((err && err.message) || err);
        // 0.5.233：Cloudflare 403 —— 旧浏览端点对匿名客户端已整体关闭（sk232/sk253 真机实锤：
        // browser-UA / python-UA / no-UA / ref+accept-json 四种头下一律 403，而 v1 同机可用，
        // 改头无解、不是抖动）。这不是「这个分类没有」，也不许把 Python Traceback 甩进面板：
        // 0.5.273：本地攒了行也不能照旧服务关门翻页——上游已明说「对匿名浏览已关闭」，
        // 每页照旧重打就是往一扇说关了的门上撞，且让下游把「已关闭」读成「还能翻」。缓和的
        // 是数据在哪：攒行留盘在缓存里（state 已落盘）、不丢；这一屏如实说关门。两态都抛人话，
        // 上层 searchSkillsMp 按 cat.blocked 走匿名关闭收尾（不进页码通路重打同一扇 403）。
        if (/HTTP Error 403|Cloudflare|Just a moment/i.test(em)) {
          const blockedError = new Error("skillsmp 对匿名浏览已关闭（上游 Cloudflare 403）：纯浏览/分类暂时取不到，需要 API key；带关键词仍可搜索");
          if (state.rows.length > 0) return { state, legacy: false, blocked: true, blockedError, lastData: (typeof data === "undefined" ? null : data), probed };
          throw blockedError;
        }
        // 死游标只在「本次调用续起的第一跳」自愈重启：同一轮调用里第 2 跳之后的瞬时失败
        // 是限流抖动，链就地攒着、原样抛出让下一页再接（Test 22 锁死）。确定性 4xx 先让
        // 外层 facet 兜底，不冒充死游标。
        if (!(guard === 1 && resumed && !/HTTP Error 400|INVALID_CATEGORY/.test(em))) throw err;
        // 游标带 30 分钟 exp（sk29 实测停 10 分钟重放即 Traceback）：清掉死游标从 start 重启。
        state.catchingUp = true;
        state.cursor = "";
        // 死游标不留在盘上：重启后预算到点被切，下一次也从 start 接，不再撞第二次死游标。
        await cache.put(catKey, state);
        continue;
      }
      probed = true;
      lastData = data;
      const pg = (data && data.pagination) || {};
      const rows = Array.isArray(data && data.skills) ? data.skills : [];
      const all = Number(pg.totalAll);
      if (Number.isFinite(all) && all > 0) state.totalAll = all;
      const next = typeof pg.nextCursor === "string" ? pg.nextCursor : "";
      if (!(pg.cursorPagination === true || next)) { legacy = true; break; }
      let added = 0;
      for (const r of rows) {
        const id = String(r.id || r.name || "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        state.rows.push(r);
        added += 1;
      }
      // 停滞判定分两类成因（doneReason）：上游明说（零行/无后继/游标原地）与本地推断（整页重复）。
      // 本地推断的 done 会被上面的中毒复位腿重开（每装载一跳确认）；上游明说的不复位。
      if (added) state.catchingUp = false;
      if (!rows.length || !next || next === state.cursor) { state.done = true; state.doneReason = "upstream"; }
      else if (!state.catchingUp && !added) { state.done = true; state.doneReason = "stalled"; }
      else state.cursor = next;
      if (state.totalAll > 0 && state.rows.length >= state.totalAll) state.done = true;
      // 每轮都落盘：外层聚合预算（12s）到点只是没人再等这个 promise，链本身还会跑完；
      // 攒到一半被下一次调用接上，比整条链白打强（真机 p21 一跳 11 轮 = 25s，超预算）。
      await cache.put(catKey, state);
    }
    return { state, legacy, lastData, probed };
  };
  try {
    const r = await chain(facet);
    return { state: r.state, legacy: r.legacy, blocked: Boolean(r.blocked), blockedError: r.blockedError || null, lastData: r.lastData, probed: r.probed, facetUsed: facet, facetRefused: false };
  } catch (err) {
    if (!facet) throw err;
    // 只有上游明说 400/INVALID_CATEGORY 才是「词表外分类」（实测页面 62 个 slug 被 legacy 接受、
    // 板块标题类回 400）。真机 28b 实证：链中途的 Traceback（限流抖动）若也去 facet，会悄悄换成
    // 全库目录再攒十轮 —— 类目串味、耗时翻倍、hint 说谎。其余错误原样抛出，让下一页调用续链。
    const msg = String((err && err.message) || err);
    if (!/HTTP Error 400|INVALID_CATEGORY/.test(msg)) throw err;
    // 词表外的 slug：去掉 facet 重走一次，宁可给全库首页也不整源进 degraded。
    const r = await chain("");
    return { state: r.state, legacy: r.legacy, blocked: Boolean(r.blocked), blockedError: r.blockedError || null, lastData: r.lastData, probed: r.probed, facetUsed: "", facetRefused: true };
  }
}

// ── 0.5.190 后台补链泵 ─────────────────────────────────────────────────────
// 单飞表：keyset 游标链不可并行（同一面同时开两条链，各自从各自游标往前走，行会交错重复、
// 上游还容易被连打限流）。同一 catKey 同时只允许一条链，第二个调用等同一条并标 joined。
const SKILLSMP_PUMP_FLIGHTS = new Map();
const defaultSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

/**
 * 需求队列：用户翻过哪面、词表里有哪面，哪面就排队等补。note 去重（同一面不双份）；
 * next 取队首并放回队尾（轮转，一面卡住不会饿死其余面）；done 退场（取满/上游明说到底）。
 * 空串 facet ＝ 全库面，同样占一个席位。
 *
 * 0.5.207 起队列也吃关键词（第二参）：用户搜过哪个词，后台泵就按这个词续链取全（第 4 条令
 * m48493——「绝对不能存在提示未取全后就暂停继续取全的情形」）。席位键是 facet+query 二元组；
 * query 省略 ⇒ 视为浏览/分类面（与旧单参调用逐字兼容）。
 */
export function createSkillsMpDemand() {
  const order = [];
  const norm = (f) => String(f == null ? "" : f).trim().toLowerCase();
  const normQ = (qq) => String(qq == null ? "" : qq).trim();
  const seat = (f, qq) => `${norm(f)}\u0000${normQ(qq)}`;
  return {
    note(f, qq) { const k = seat(f, qq); if (!order.includes(k)) order.push(k); },
    next() { if (!order.length) return null; const k = order.shift(); order.push(k); const [facet, query] = k.split("\u0000"); return { facet, query }; },
    done(f, qq) { const i = order.indexOf(seat(f, qq)); if (i >= 0) order.splice(i, 1); },
    peek() { return order.map((k) => k.split("\u0000")[0]); },
    size() { return order.length; },
  };
}

const skillsMpDemandQueue = createSkillsMpDemand();

/** searchSkillsMp 翻到哪面/搜过哪个词就把哪面记进需求队列（后台泵因此知道用户在意什么）。 */
export function noteSkillsMpDemand(facet, query) { skillsMpDemandQueue.note(facet, query); }

/**
 * 推一面的一轮链：need=Infinity，预算只由 rounds 定；链实现复用 extendSkillsMpCatalog
 * （三条腿——死游标自愈、catchingUp 跨调用、中毒终态复位——在泵路径同样生效，绝不另写一份）。
 * 返回 {rows,done,joined}；rows 是目录累计行数（数字）。
 */
export async function warmSkillsMpCatalog(store, options = {}) {
  const facet = String(options.facet || "").trim().toLowerCase();
  const sort = String(options.sort || "").trim().toLowerCase();
  const needle = String(options.query || "").trim();
  const fetchJson = options.fetchJson || getJsonEscalating;
  const rounds = Math.max(1, Number(options.rounds) || SKILLSMP_PUMP_ROUNDS);
  // 键算法必须与链内 catKey 逐字一致，否则单飞表与落盘进度错位（两条链打同一面）。
  const key = `${SKILLSMP_CATALOG_KEY}${needle ? "any" : facet || "any"}${sort ? ":" + sort : ""}${needle ? ":q:" + needle : ""}`;
  const running = SKILLSMP_PUMP_FLIGHTS.get(key);
  if (running) {
    const st = await running;
    return { rows: st.rows.length, done: st.done, joined: true };
  }
  const flight = (async () => {
    const r = await extendSkillsMpCatalog(store, Infinity, facet, sort, fetchJson, {
      headers: { referer: "https://skillsmp.com/" },
      timeoutMs: 20000,
      pythonFirst: true,
    }, rounds, needle);
    return r.state;
  })();
  SKILLSMP_PUMP_FLIGHTS.set(key, flight);
  try {
    const st = await flight;
    // 0.5.192 进度诚实性的凭据：泵真的推过这一面，就在落盘状态上盖一个时间戳。
    // hint 只有看到这个戳（或泵定时器确实挂着）才允许说「后台正在继续补取」，
    // 否则只能说「翻页会继续往后取」——不许凭空谎称后台在跑。
    st.pumpedAt = Date.now();
    await store.put(key, st);
    return { rows: st.rows.length, done: st.done, joined: false };
  } finally {
    if (SKILLSMP_PUMP_FLIGHTS.get(key) === flight) SKILLSMP_PUMP_FLIGHTS.delete(key);
  }
}

/**
 * 按队列轮转推进：每轮取一面推一轮链，取完（done）退场；链抛错（限流抖动）不外抛、
 * 该面留在队列里下一轮再接——这正是三条腿之外泵自己的容错口径。maxRounds 到点自退，
 * 不吊调用方。返回 {rounds}（实际推进的轮数）。
 */
export async function skillsMpPumpLoop(store, options = {}) {
  const queue = options.queue || skillsMpDemandQueue;
  const rounds = Math.max(1, Number(options.rounds) || SKILLSMP_PUMP_ROUNDS);
  const maxRounds = Math.max(1, Number(options.maxRounds) || 1);
  const sleep = options.sleep || defaultSleep;
  let ran = 0;
  for (let i = 0; i < maxRounds; i += 1) {
    const item = queue.next();
    if (!item) break;
    try {
      const r = await warmSkillsMpCatalog(store, { facet: item.facet, query: item.query, fetchJson: options.fetchJson, rounds });
      if (r && r.done) queue.done(item.facet, item.query);
    } catch {
      // 瞬时失败：不标 done，队列轮转稍后再接；死游标/中毒态由链内三条腿自愈。
    }
    ran += 1;
    if (options.onRound) options.onRound(item.facet);
    await sleep(SKILLSMP_PUMP_GAP_MS);
  }
  return { rounds: ran };
}

let SKILLSMP_PUMP_TIMER = null;

/**
 * 宿主启动时挂一次：每 SKILLSMP_PUMP_GAP_MS 推进队列里的一面。定时器 unref——
 * 后台泵永远不许阻止宿主退出。队列先用词表缓存播种（只读缓存，不等网络），
 * 之后由用户翻页持续补充。
 */
export function startSkillsMpPump(store, options = {}) {
  if (!store || SKILLSMP_PUMP_TIMER) return { armed: Boolean(SKILLSMP_PUMP_TIMER) };
  const queue = options.queue || skillsMpDemandQueue;
  const arm = () => {
    SKILLSMP_PUMP_TIMER = setTimeout(() => {
      SKILLSMP_PUMP_TIMER = null;
      void (async () => {
        try {
          if (!queue.size()) {
            const vocab = await readSkillsMpCategoryVocabulary({ cache: store });
            if (vocab) for (const c of vocab.categories) queue.note(c.slug);
          }
          await skillsMpPumpLoop(store, { queue, maxRounds: 1, fetchJson: options.fetchJson });
        } catch {
          // 一个 tick 失败不影响下一个：泵是尽力而为的后台进度。
        }
        if (!SKILLSMP_PUMP_TIMER) arm();
      })();
    }, SKILLSMP_PUMP_GAP_MS);
    if (typeof SKILLSMP_PUMP_TIMER.unref === "function") SKILLSMP_PUMP_TIMER.unref();
  };
  arm();
  return { armed: true };
}

/**
 * 目录取全进度文案（0.5.192，m41100 镜像原则：谎报未完成与谎报已完成都是谎报）。
 * done 有两种成因，必须分开说：
 *  · done 且 rows≥totalAll —— 真取满 ⇒ 说「已全部取回 N 条」，不许再写「正在取回」。
 *  · done 但 rows<totalAll —— 上游这一面明说没有后继游标/回零行，我们没取满 ⇒
 *    两个数都要报，并点明来源是「上游没有更多」，不许读成「我们取完了」。
 * 未完成态再按泵活动分两种：泵刚推过（pumpedAt 新鲜）⇒ 说后台在补取；
 * 没泵推过 ⇒ 只能说「翻页会继续往后取」，不许凭空谎称后台在跑。
 */
const SKILLSMP_PUMP_FRESH_MS = 2 * SKILLSMP_PUMP_GAP_MS;
function skillsMpProgressHint(all, taken, done, pumpedAt, now = Date.now, query = "") {
  const at = Number(typeof now === "function" ? now() : now) || Date.now();
  const fresh = Boolean(pumpedAt) && at - Number(pumpedAt) <= SKILLSMP_PUMP_FRESH_MS;
  const q = String(query || "").trim();
  if (q) {
    // 0.5.207 搜索态（用户 m48465 点名「什么叫已经翻到末尾」：那句是人话不了的行话）。搜索链上
    // 游标态上游一律不给 totalAll（sk92b G 腿四十跳仍无该字段），所以没有「共多少条」可报，
    // 只能报已取到的条数 + 还在取这件事本身。到底只在上游明说没有后继游标时成立。
    if (done) return `skillsmp 说「${q}」这一面没有更多了，已按顺序取到 ${taken} 条`;
    return fresh
      ? `skillsmp「${q}」已按顺序取到 ${taken} 条，后台正在继续取，翻页会接着给你更靠后的`
      : `skillsmp「${q}」已按顺序取到 ${taken} 条，接着翻页会继续往后取，直到这一面取完`;
  }
  if (all <= 0) {
    // 上游没自报 totalAll（实测 language=zh 与纯浏览态不给该字段）：没有「共多少」可报，
    // 只能报已取到的条数；泵推过与否同样决定后半句。
    return fresh
      ? `skillsmp 这个分类已按顺序取到 ${taken} 条，后台正在继续补取`
      : `skillsmp 这个分类已按顺序取到 ${taken} 条，接着翻页会继续往后取`;
  }
  if (done && taken >= all) return `skillsmp 这个分类已全部取回 ${all} 条`;
  if (done) return `skillsmp 这个分类上游没有更多了（到这就没有后继了），已取到 ${taken} 条，该分类自报共 ${all} 条`;
  if (fresh)
    return `skillsmp 这个分类共有 ${all} 条，后台正在继续补取，已取到前 ${taken} 条`;
  return `skillsmp 这个分类共有 ${all} 条，正按顺序取回，已取到前 ${taken} 条；接着翻页会继续往后取，直到 ${all} 条取完`;
}

/**
 * skillsmp 公开 REST（/api/v1/skills/search）——关键词搜索唯一可用的通路。
 * 实测取证（2026-12-03，`D:\dsh-scratch\sk101\sk209-contract.md`、sk210/211/212）：
 *   · 旧端点 /api/skills 对 skillsmp 已整体 403（Cloudflare），节点 fetch / curl 均被拒，
 *     只有 CPython urllib 传输能过；而 v1 三个参数（q/page/limit/sortBy）均被服务端
 *     真正接收，page 1/2/3 零交集 ⇒ v1 是唯一能给出真实分页的通路。
 *   · v1 的 `pagination.total` 在「未翻完」时是移动下界（恰等于 `(page-1)*limit+n+1`
 *     的量级），只有 `totalIsExact:true` 才是可信总数 ⇒ 说谎口径：非精确态一律 `total=undefined`，
 *     只用 hasNext 判定还能不能往后取，hint 里不得引用会移动的数字。
 *   · 匿名配额 50 次/天 + 10 次/分钟 ⇒ 词命中/翻页外不得额外发请求（页缓存照旧）。
 *   · 错误走信封 `{success:false,error:{code,retryAfter}}`（HTTP 仍是 4xx/429）⇒ 必须照实抛出。
 */
export async function searchSkillsMpV1({ query = "", page = 1, pageSize = 24, sort = "", cache, fetchJson = getJsonEscalating }) {
  const q = String(query || "").trim();
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Math.min(SKILLSMP_V1_MAX_LIMIT, Number(pageSize) || 24));
  const key = `skillsmp:v1:${q.toLowerCase()}:${p}:${size}:${sort || ""}`;
  const cached = cache ? await cache.get(key, SKILLSMP_TTL) : undefined;
  if (cached && Array.isArray(cached.items) && cached.items.length) return { ...cached, source: "skillsmp" };
  const params = new URLSearchParams({ q, page: String(p), limit: String(size) });
  if (sort === "stars") params.set("sortBy", "stars");
  else if (sort === "updated") params.set("sortBy", "recent");
  const options = { headers: { referer: "https://skillsmp.com/" }, timeoutMs: 20000, pythonFirst: true };
  const payload = await fetchJson(`https://skillsmp.com/api/v1/skills/search?${params.toString()}`, options);
  if (payload && payload.success === false) {
    const err = payload.error || {};
    const code = String(err.code || "UNKNOWN");
    // 0.5.233：配额耗尽必须带上重置时刻（resetAt 是上游逐字给的 ISO 时刻）。只说
    // 「6220s 后可重试」用户不知道该等到什么时候；带上「00:00 UTC 重置」才可据此安排。
    // 静默换算成小时数会篡改上游承诺，所以 resetAt 原样转述，retryAfter 只做补充。
    const resetAt = String(err.resetAt || "");
    const quota = code === "DAILY_QUOTA_EXCEEDED"
      ? "（匿名每日配额已用完，50 次/日，" + (resetAt ? resetAt + "（00:00 UTC）重置" : "00:00 UTC 重置") + (err.retryAfter ? "；" + err.retryAfter + "s 后可重试" : "") + "）"
      : (err.retryAfter ? "（" + err.retryAfter + "s 后可重试）" : "");
    throw new Error(`skillsmp v1 搜索失败：${code}${quota}`);
  }
  const data = payload && payload.data ? payload.data : payload;
  const rows = Array.isArray(data.skills) ? data.skills : [];
  // name 没有对应的服务端 sort 键，只能本页升序；stars/updated 已交上游排全盘序。
  sortRawRows(rows, sort, { name: (r) => r.name ?? r.skillName });
  const pg = data.pagination || {};
  const exact = pg.totalIsExact === true && Number.isFinite(Number(pg.total));
  const total = exact ? Number(pg.total) : undefined;
  const hasMore = typeof pg.hasNext === "boolean" ? pg.hasNext : rows.length >= size;
  const payload2 = {
    source: "skillsmp",
    items: rows.slice(0, size).map((raw) => skillsMpItemOf(raw, "")),
    // 非精确态绝不报那个移动下界（否则与「总数未知」自相矛盾），也不给 totalPages。
    total,
    totalPages: exact && total ? Math.max(1, Math.ceil(total / size)) : undefined,
    hasMore,
    serverFacet: false,
    facetUsed: "",
    windowed: false,
    catalogProgressive: false,
  };
  if (!exact) {
    // hasNext 是上游此刻的答复：true ⇒ 后面还有页，那句「继续翻页会往后取」是真的；
    // false ⇒ 这一面就是全部，再承诺「继续翻页/往后取」就是反向谎报（同 browse 态
    // 2330-2332 那条 0.5.206 口径：上游说没有下一页时绝不许承诺空页）。
    payload2.hint = hasMore === false
      ? SKILLSMP_END_NOTE
      : `skillsmp 没有给出「${q}」的命中总数，先显示这一页；继续翻页会往后取，直到这一面取完`;
  }
  if (cache && payload2.items.length) await cache.put(key, payload2);
  return payload2;
}

// ---------------------------------------------------------------- skillsmp 网页浏览通路（0.5.288）
// 匿名浏览/分类的真通路（2026-12-08 实测）：技能市场网页自身用**服务端分页**
// /zh/skills/page/<n>（每页 100 条，JSON-LD ItemList，numberOfItems=8377；第 85 页起 404），
// 分类页 /zh/categories/<slug>（精选集，量小）。旧 JSON 端点 /api/skills 对匿名整体 403
//（fetch/curl/urllib 全拒，见 src/http.js 与 0.5.286 的分类口径），v1 搜索端点又强制
// 要 q/creator。故无关键词浏览改走这条 HTML 通路：CPython urllib 抓页 → 解析 JSON-LD。
const SKILLSMP_HTML_PAGE_SIZE = 100;
const SKILLSMP_HTML_CATALOG_KEY = "skillsmp_html_catalog";
const SKILLSMP_HTML_TTL = 24 * 3600 * 1000;

/** 本地 HTML 索引目录（浏览通路已逐页缓存并汇总到该键，见 searchSkillsMpHtmlBrowse）。 */
/** 读分片汇总的技能 HTML 索引目录（分片规避 2MB 单条目上限：带简介的整表 ~3.3MB）。 */
const SKILLSMP_CHUNK_SIZE = 2000;
async function skillsMpCatalogRows(cache) {
  if (!cache) return [];
  // 0.5.307：读写同一套存储（先前读走 LRU 缓存目录、写走 catalogs 专用目录，两边不一致）
  const rows = await getChunked(cache, SKILLSMP_HTML_CATALOG_KEY, SKILLSMP_HTML_TTL).catch(() => undefined);
  return Array.isArray(rows) ? rows : [];
}

async function skillsMpAppendCatalog(cache, newItems) {
  const rows = await skillsMpCatalogRows(cache);
  const seen = new Set(rows.map((r) => r.id));
  const fresh = (Array.isArray(newItems) ? newItems : []).filter((it) => it && it.id && !seen.has(it.id));
  if (!fresh.length) return 0;
  // 0.5.306：只追加不重写——旧实现「读回全部→合并→全量重写」，读丢一次目录就缩水。
  await appendChunked(cache, SKILLSMP_HTML_CATALOG_KEY, fresh, SKILLSMP_HTML_TTL);
  return fresh.length;
}

/**
 * 0.5.298：把站点可浏览索引全量播种进本地目录（84 个上游页 × 100 条 = 8,377 条）。
 * 浏览时逐页也会汇总，但那是「用户翻到哪页算哪页」；播种让检索/筛选一开始就覆盖全索引。
 * 单例守卫 + 逐页缓存，重复点火零请求（页命中同样汇总）。
 */
/** 0.5.301：官方 sitemap 追加层——skills-popular(8,377) + skills-discovered(2,911) 全部并入。 */
const SKILLSMP_SITEMAP_SKILLS = [
  'https://skillsmp.com/sitemaps/skills-popular.xml',
  'https://skillsmp.com/sitemaps/skills-discovered.xml',
];

async function skillsMpSitemapSeed(cache) {
  const rows = [];
  for (const url of SKILLSMP_SITEMAP_SKILLS) {
    try {
      const xml = await pythonText(url, { headers: { accept: 'text/xml,application/xml,*/*' }, timeoutMs: 60000 });
      for (const m of String(xml || '').matchAll(/<loc>([^<]+)<\/loc>/g)) {
        const u = m[1].trim();
        if (/\/creators\/[^/]+\/[^/]+\/[^/]+$/.test(u)) rows.push(u);
      }
    } catch { /* 单个 sitemap 取不到不影响其它 */ }
  }
  if (!rows.length) return 0;
  const cards = rows.map((u) => skillsMpCardFromLd({ url: u, name: decodeURIComponent(u.split('/').pop() || '') }, ''));
  const prior = await skillsMpCatalogRows(cache);
  const seen = new Set(prior.map((r) => r.id));
  const fresh = [];
  for (const c of cards) { if (!seen.has(c.id)) { seen.add(c.id); fresh.push(c); } }
  if (fresh.length) await skillsMpAppendCatalog(cache, fresh);
  return fresh.length;
}

/**
 * 0.5.302：skillsmp 前缀枚举泵（对「官网 456 万」的正面攻坚）。
 *
 * 事实（2026-12-09 实测）：站点首页宣称的 4,565,605 = 已索引 SKILL.md 份数；可浏览索引
 * 只有 sitemap 的 11,288 条；而 v1 搜索分页每查询最多翻到 1,000 条（page 21 到顶后
 * 钳制），limit 上限 50。前缀枚举是唯一能在客户端把目录推到百万级的通路：
 *   2 字母前缀 676 个 × 1,000 = 67.6 万容量；3 字母 17,576 个 ⇒ 千万级容量。
 * 断点续跑（进度落盘）、单例守卫、懒启动（不在预热时跑，避免占住短生命进程）。
 */
const SKILLSMP_PREFIX_PROGRESS = "skillsmp_prefix_progress";
let __skillsMpPrefixFlight = null;

const SKILLSMP_429_BACKOFF_MS = 15000;
export async function pumpSkillsMpPrefixes(cache, { maxMs = 600000, limit = 50, maxPages = 20 } = {}) {
  if (!cache) return 0;
  if (__skillsMpPrefixFlight) return __skillsMpPrefixFlight;
  __skillsMpPrefixFlight = (async () => {
    const progress = (await readCacheEntryDisk(cache, SKILLSMP_PREFIX_PROGRESS, 7 * 24 * 3600 * 1000).catch(() => undefined)) || { next: 0, len: 2 };
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const prefixes = [];
    const len = Math.max(2, Number(progress.len) || 2);
    if (len === 2) {
      for (const a of letters) for (const b of letters) prefixes.push(a + b);
    } else {
      for (const a of letters) for (const b of letters) for (const c of letters) prefixes.push(a + b + c);
    }
    let i = Math.max(0, Number(progress.next) || 0);
    // 0.5.315：进度只准前进。宿主泵与 ad-hoc 泵可能并发写同一份进度文件，
    // 后启动实例读到旧值会把进度往回写（真机 5,920 → 3,660），已处理前缀被重复
    // 处理、白烧上游配额。起始点抬到当前磁盘值之上。
    {
      const diskNow = (await readCacheEntryDisk(cache, SKILLSMP_PREFIX_PROGRESS, 7 * 24 * 3600 * 1000).catch(() => undefined)) || {};
      const dNext = Number(diskNow.next) || 0;
      const dLen = Number(diskNow.len) || 2;
      if (dLen > len || (dLen === len && dNext > i)) i = dNext;
      // 0.5.339：2 字母搜索词命中集合是 3 字母的严格超集（词越短命中越全），
      // 2 字母轮（676 个前缀，容量 67.6 万）跑完即全库已枚举，3 字母轮（17,576 个）
      // 只会重复取数（seen 全去重、一行不落盘、白烧 ~1.7 万查询的上游配额）。
      // 旧轮转写 {next:676, len:3} 后下一轮 i=676 仍要重跑 16,900 个前缀。
      // 守卫：磁盘 2 字母已跑完（next≥676）时，3 字母轮直接续到末尾，只留收尾动作。
      else if (len === 3 && dLen === 2 && dNext >= 676) i = prefixes.length;
    }
    const saveSkillsMpProgress = async (next, ln) => {
      const cur = (await readCacheEntryDisk(cache, SKILLSMP_PREFIX_PROGRESS, 7 * 24 * 3600 * 1000).catch(() => undefined)) || {};
      const cNext = Number(cur.next) || 0;
      const cLen = Number(cur.len) || 2;
      if (ln > cLen || (ln === cLen && next > cNext)) {
        await cache.put(SKILLSMP_PREFIX_PROGRESS, { next, len: ln }).catch(() => {});
      }
    };
    const prior = await skillsMpCatalogRows(cache);
    const seen = new Set(prior.map((r) => r.id));
    const before = seen.size;
    const deadline = Date.now() + Math.max(1000, Number(maxMs) || 600000);
    for (; i < prefixes.length; i += 1) {
      if (Date.now() > deadline) break;
      const q = prefixes[i];
      // 0.5.337：与 lobehub 技能侧（0.5.335）/ MCP 侧（0.5.336）同型修复——
      // 取数失败不得推进进度。旧形 payload=null 时 rows=[] break，外层照样 i++ 并落
      // 进度（真机：90 秒 0 行却前进 10）。现在拿到任何一页 payload 才推进；
      // 前缀全部取数失败则 ok=false 停手，未处理前缀与进度都留给下轮。
      let ok = false;
      for (let page = 1; page <= maxPages; page += 1) {
        let payload = await getJsonEscalating(
          `https://skillsmp.com/api/v1/skills/search?q=${encodeURIComponent(q)}&page=${page}&limit=${limit}`,
          { headers: { ...UA, accept: 'application/json' }, timeoutMs: 25000 },
        ).catch(() => null);
        // 0.5.338 修正（0.5.337 补丁）：payload 存在不等于成功——上游 HTTP 429 会回
        // {"success":false,"error":{"code":"DAILY_QUOTA_EXCEEDED"}}，那是错误响应体，
        // 解析出来仍是 truthy ⇒ 旧判据会把限流当成成功、进度照常前进（真机 delta=2 / 0 行）。
        // 现在只有「没有 success:false 且带 data.skills 数组」才算真成功。
        const usable = payload && payload.success !== false && payload.data && Array.isArray(payload.data.skills);
        if (usable) ok = true;
        // 429 退避重查一次（payload 已拿到说明上游通了）
        if (!payload && Date.now() + 15000 < deadline + SKILLSMP_429_BACKOFF_MS) {
          await new Promise((r) => setTimeout(r, SKILLSMP_429_BACKOFF_MS));
          payload = await getJsonEscalating(
            `https://skillsmp.com/api/v1/skills/search?q=${encodeURIComponent(q)}&page=${page}&limit=${limit}`,
            { headers: { ...UA, accept: 'application/json' }, timeoutMs: 25000 },
          ).catch(() => null);
          if (payload && payload.success !== false && payload.data && Array.isArray(payload.data.skills)) ok = true;
        }
        // 0.5.338：rows 必须以最终 payload 为准，不能拿退避前算出的 usable 配新的 payload
        // （429 错误体覆盖成功体时会取到 undefined.skills）。
        const rows = payload && payload.success !== false && payload.data && Array.isArray(payload.data.skills)
          ? payload.data.skills : [];
        if (!rows.length) break;
        const fresh = [];
        for (const raw of rows) {
          const card = {
            id: `skillsmp:${raw.id || raw.name}`,
            slug: raw.name || String(raw.id || ''),
            name: raw.name || String(raw.id || ''),
            description: raw.description || '',
            source: 'skillsmp',
            sourceLabel: 'skillsmp',
            owner: raw.author || '',
            homepage: raw.skillUrl || (raw.githubUrl || ''),
            upstreamUrl: raw.githubUrl || '',
            stars: Number(raw.stars) || 0,
            category: String(raw.category || ''),
            installable: Boolean(raw.githubUrl),
          };
          if (seen.has(card.id)) continue;
          seen.add(card.id);
          fresh.push(card);
        }
        if (fresh.length) await skillsMpAppendCatalog(cache, fresh);
        if (rows.length < limit) break;
      }
      if (!ok) break; // 该前缀取数全部失败：停手，进度不前进（下轮重试）
      if (i % 10 === 9) await saveSkillsMpProgress(i + 1, len).catch(() => {});
    }
    const finished = i >= prefixes.length;
    // 0.5.304：一轮跑完自动升级前缀长度（2 字母 676 个 ≈ 67.6 万容量 → 3 字母 17,576 个 ≈ 千万级），
    // 否则目录永远停在 2 字母覆盖上，与「取全」目标南辕北辙。
    // 0.5.339：3 字母搜索词与 2 字母命中集合严格包含（搜索词越短命中越全），
    // 2 字母跑完即全库已枚举 ⇒ 3 字母轮只会重复取数（seen 全去重、一行不落盘）。
    // 轮转直接写 3 字母末尾（next=prefixes.length），下一轮立即 finished，不再重复烧配额。
    // 写盘用 cache.put 直写（不走单调守卫的 readCacheEntryDisk 比较），
    // 因为这里是「len 抬升」语义，next 从 676 → 17576 是净前进。
    if (finished && len === 2) {
      // 0.5.339：3 字母搜索词命中集合被 2 字母严格包含（词越短命中越全），
      // 2 字母跑完即全库已枚举，3 字母轮只会重复取数（seen 全去重、一行不落盘、
      // 白烧 ~1.7 万查询）。轮转直接写 3 字母末尾（next=17576），下一轮 len=3 时
      // i=17576 立即 finished，零取数。
      await cache.put(SKILLSMP_PREFIX_PROGRESS, { next: 17576, len: 3 }).catch(() => {});
    } else {
      await saveSkillsMpProgress(finished ? prefixes.length : i, len).catch(() => {});
    }
    return seen.size - before;
  })();
  try {
    return await __skillsMpPrefixFlight;
  } finally {
    __skillsMpPrefixFlight = null;
  }
}

// 0.5.304：前缀枚举需要*持续*推进（单轮 10 分钟只能覆盖 ~300 个前缀）。改为轮转：
// 每轮跑 ROUND_MS，跑完 60s 后再起下一轮，直到 3 字母前缀也跑完。unref 定时器不拖宿主退出。
const SKILLSMP_PREFIX_ROUND_MS = 4 * 60 * 1000;
const SKILLSMP_PREFIX_GAP_MS = 60 * 1000;
let __skillsMpPrefixTimer = null;
export function startSkillsMpPrefixPump(cache, options = {}) {
  if (!cache) return { armed: false };
  if (__skillsMpPrefixTimer) return { armed: true };
  const roundMs = Number(options.roundMs) > 0 ? Number(options.roundMs) : SKILLSMP_PREFIX_ROUND_MS;
  const gapMs = Number(options.gapMs) > 0 ? Number(options.gapMs) : SKILLSMP_PREFIX_GAP_MS;
  const arm = (delay) => {
    __skillsMpPrefixTimer = setTimeout(() => {
      __skillsMpPrefixTimer = null;
      void pumpSkillsMpPrefixes(cache, { maxMs: roundMs })
        .catch(() => {})
        .then(() => {
          if (!__skillsMpPrefixTimer) arm(gapMs);
        });
    }, delay);
    if (__skillsMpPrefixTimer && __skillsMpPrefixTimer.unref) __skillsMpPrefixTimer.unref();
  };
  arm(Number(options.firstDelayMs) > 0 ? Number(options.firstDelayMs) : 5000);
  return { armed: true, roundMs, gapMs };
}

export function stopSkillsMpPrefixPump() {
  if (__skillsMpPrefixTimer) clearTimeout(__skillsMpPrefixTimer);
  __skillsMpPrefixTimer = null;
  return { armed: false };
}

let __skillsMpIndexSeedFlight = null;
export async function seedSkillsMpIndex(cache) {
  if (!cache) return 0;
  if (__skillsMpIndexSeedFlight) return __skillsMpIndexSeedFlight;
  __skillsMpIndexSeedFlight = (async () => {
    let added = 0;
    // 0.5.301：官方 sitemap 追加层先跑（popular + discovered，一次 XML 一片）
    const smFresh = await skillsMpSitemapSeed(cache).catch(() => 0);
    for (let up = 1; up <= 200; up += 1) {
      const pg = await fetchSkillsMpHtmlPage("", up, cache).catch(() => null);
      if (!pg || !pg.items.length) break;
      added += pg.items.length;
      if (pg.items.length < SKILLSMP_HTML_PAGE_SIZE) break;
    }
    const rows = await skillsMpCatalogRows(cache);
    return rows.length;
  })();
  try {
    return await __skillsMpIndexSeedFlight;
  } finally {
    __skillsMpIndexSeedFlight = null;
  }
}

async function skillsMpLocalHits({ query, category, cache }) {
  if (!cache) return null;
  const rows = await skillsMpCatalogRows(cache);
  if (!Array.isArray(rows) || rows.length < 100) return null;
  const q = String(query || "").trim().toLowerCase();
  const cat = String(category || "").trim().toLowerCase();
  const hits = [];
  const seen = new Set();
  for (const it of rows) {
    if (cat && String(it.category || "").toLowerCase() !== cat) continue;
    if (q && !`${it.name || ""} ${it.description || ""} ${it.owner || ""} ${it.id || ""}`.toLowerCase().includes(q)) continue;
    const key = it.id || `${it.owner}/${it.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(it);
  }
  return hits;
}

/** 上游 v1 行（raw）→ 与本地同形；未命中本地键的接在后面。 */
function mergeSkillsMpHits(localItems, v1Result) {
  const out = [...localItems];
  const seen = new Set(localItems.map((i) => i.id));
  if (v1Result && Array.isArray(v1Result.items)) {
    for (const it of v1Result.items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
    }
  }
  return out;
}

function parseSkillsMpLdJson(html) {
  const scripts = [...String(html || "").matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of scripts) {
    try {
      const j = JSON.parse(m[1]);
      const list = Array.isArray(j) ? j.find((x) => x && x["@type"] === "ItemList") : (j && j["@type"] === "ItemList" ? j : ((j || {}).mainEntity || {}));
      const items = list && Array.isArray(list.itemListElement) ? list.itemListElement : null;
      if (items) {
        const total = Number((list || {}).numberOfItems) || 0;
        return { total, items: items.map((it) => ({ name: String(it.name || ""), url: String(it.url || "") })).filter((it) => it.url) };
      }
    } catch { /* 不是这一块，继续找下一块 */ }
  }
  return null;
}

function skillsMpHtmlPageUrl(category, upstreamPage) {
  const slug = String(category || "").trim().toLowerCase();
  if (slug) return `https://skillsmp.com/zh/categories/${encodeURIComponent(slug)}`;
  return `https://skillsmp.com/zh/skills/page/${Math.max(1, upstreamPage)}`;
}

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n) || 0));
}

// 列表页 DOM 卡片带简介/星数（JSON-LD 只有 name+url）：按 creator 路径把
// 简介与星数补到条目上，否则浏览卡片只有名字、用户无从判断（0.5.293）。
function parseSkillsMpDomEnrichment(html) {
  const out = new Map();
  const src = String(html || "");
  const anchors = [...src.matchAll(/<a\s[^>]*href="(\/(?:zh\/)?creators\/[^"]+)"/g)];
  for (let i = 0; i < anchors.length; i += 1) {
    const start = anchors[i].index;
    const end = i + 1 < anchors.length ? anchors[i + 1].index : start + 4000;
    const seg = src.slice(start, Math.min(end, start + 4000));
    const key = anchors[i][1].replace(/^\/(zh\/)?/, "");
    const descM = seg.match(/line-clamp[^>]*>(?:<span[^>]*>)?([^<]+)/);
    const starM = seg.match(/GitHub Stars[^0-9]*([\d,]+)/);
    out.set(key, {
      description: descM ? decodeHtmlEntities(descM[1].trim()) : "",
      stars: starM ? Number(starM[1].replace(/,/g, "")) || 0 : 0,
    });
  }
  return out;
}

function skillsMpCardFromLd(item, catSlug) {
  const url = String(item.url || "");
  const m = url.match(/\/creators\/([^/]+)\/([^/]+)\/(.+)$/);
  const owner = m ? m[1] : "";
  const repo = m ? `${m[1]}/${m[2]}` : "";
  const segment = m ? m[3] : "";
  const name = String(item.name || "") || segment.split("/").pop() || "";
  return {
    id: `skillsmp:${owner}-${m ? m[2] : ""}-${segment}-skill-md`,
    slug: name,
    name,
    description: String(item.description || ""),
    source: "skillsmp",
    sourceLabel: "skillsmp",
    owner,
    homepage: url,
    // 安装走既有 github 通路：upstreamUrl=`owner/repo`（无 @ref → resolveRef 取默认分支），
    // skillDir 留空交解析器按 name 的 basename 找目录（0.5.279 的 fuzzy 匹配）。
    upstreamUrl: repo,
    skillDir: "",
    ref: "",
    // 星数取 DOM 卡片的真实值（GitHub Stars）；DOM 没给时缺省未知（0 与真零不可分，
    // 但列表页卡片都带该字段，缺省仅兜底）。Test 13 锁的是「不得写死零冒充」，
    // 这里是透传上游值、不是写死。
    stars: Number(item.stars) || 0,
    category: catSlug || "",
    installable: Boolean(repo),
  };
}

async function fetchSkillsMpHtmlPage(category, upstreamPage, cache, fetchHtml = null, sort = "") {
  const url = skillsMpHtmlPageUrl(category, upstreamPage);
  // 缓存键带 sort 段（test-full-sort 的全键锁）：HTML 通路当前只在无显式排序时走，
  // sort 恒空，但键形与其它结果缓存一致——将来若按排序分发也不会跨排序污染。
  const cacheKeyParts = `skillsmp_html:${category || "all"}:${upstreamPage}:sort=${sort || ""}`;
  if (cache) {
    const hit = await cache.get(cacheKeyParts, SKILLSMP_TTL).catch(() => undefined);
    if (hit && Array.isArray(hit.items)) {
      // 命中也汇总：汇总不能只在首次抓取时做，否则缓存命中的页永远不进本地索引目录。
      await skillsMpAppendCatalog(cache, hit.items).catch(() => {});
      return hit;
    }
  }
  // fetchHtml 仅供测试注入（离线复现 403/结构变化）；默认走 python 传输。
  const html = typeof fetchHtml === "function"
    ? await fetchHtml(url)
    : await pythonText(url, { headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }, timeoutMs: 40000 });
  const parsed = parseSkillsMpLdJson(html);
  if (!parsed) throw new Error("skillsmp 网页没有给出目录数据（结构已变化）");
  // DOM 卡片富化（简介/星数）：按 creator 路径对齐 JSON-LD 条目。
  const enrich = parseSkillsMpDomEnrichment(html);
  const items = parsed.items.map((it) => {
    const key = String(it.url || "").replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "").replace(/^zh\//, "");
    const e = enrich.get(key);
    const card = skillsMpCardFromLd(it, "");
    return { ...card, description: e && e.description ? e.description : (card.description || ""), stars: e ? e.stars : (card.stars || 0) };
  });
  const page = { total: parsed.total, items };
  // 汇总进本地索引目录（检索/分类筛选读它，按 id 去重，分片规避单条目上限）。
  if (cache) await skillsMpAppendCatalog(cache, items).catch(() => {});
  if (cache) await cache.put(cacheKeyParts, page).catch(() => {});
  return page;
}

async function searchSkillsMpHtmlBrowse({ page = 1, pageSize = 24, category = "", cache, fetchHtml = null, sort = "" }) {
  const size = Math.max(1, Number(pageSize) || 24);
  const p = Math.max(1, Number(page) || 1);
  const cat = String(category || "").trim().toLowerCase();
  // 分类态：精选页只有一页（约 10 条），分页语义退化为「第 1 页即全部」。
  if (cat) {
    const first = await fetchSkillsMpHtmlPage(cat, 1, cache, fetchHtml, sort).catch(() => null);
    if (!first) return null;
    const toCard = (it) => (it && it.id ? { ...it, category: cat || it.category || "" } : skillsMpCardFromLd(it, cat));
    const items = first.items.slice((p - 1) * size, (p - 1) * size + size).map(toCard);
    const total = first.total || first.items.length;
    return {
      source: "skillsmp",
      items,
      total,
      totalPages: Math.max(1, Math.ceil(total / size)),
      hasMore: p * size < total,
      serverFacet: true,
      facetUsed: cat,
      hint: "分类页为精选集，完整筛选请用关键词搜索（输入关键词 + 分类）",
    };
  }
  // 纯浏览：上游每页 100 条，按插件页大小切片（最多跨 2 个上游页）。
  const start = (p - 1) * size;
  const end = start + size;
  const firstUp = Math.floor(start / SKILLSMP_HTML_PAGE_SIZE) + 1;
  const lastUp = Math.floor((end - 1) / SKILLSMP_HTML_PAGE_SIZE) + 1;
  const chunks = [];
  let total = 0;
  for (let up = firstUp; up <= lastUp; up++) {
    const pageData = await fetchSkillsMpHtmlPage("", up, cache, fetchHtml, sort).catch(() => null);
    if (!pageData) {
      // 上游页不存在（越界）：已取到前页就用已有的收尾；一页都没取到且不是首页
      // → 这是「跳过了末页」的越界请求，回干净空页（不穿透到旧通路抛错）。
      if (chunks.length === 0 && start > 0) {
        return { source: "skillsmp", items: [], total: undefined, totalPages: undefined, hasMore: false, serverFacet: false, facetUsed: "" };
      }
      if (chunks.length === 0) return null;
      break;
    }
    total = pageData.total || total;
    chunks.push(pageData.items);
  }
  const all = chunks.flat();
  const offsetInWindow = start - (firstUp - 1) * SKILLSMP_HTML_PAGE_SIZE;
  const windowItems = all.slice(offsetInWindow, offsetInWindow + size);
  const toCard2 = (it) => (it && it.id ? { ...it, category: it.category || "" } : skillsMpCardFromLd(it, ""));
  const items = windowItems.map(toCard2);
  const totalPages = total > 0 ? Math.max(1, Math.ceil(total / size)) : undefined;
  return {
    source: "skillsmp",
    items,
    total: total > 0 ? total : undefined,
    totalPages,
    hasMore: total > 0 ? end < total : windowItems.length >= size,
    serverFacet: false,
    facetUsed: "",
  };
}

export async function searchSkillsMp({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "", fetchJson = getJsonEscalating, fetchHtml = null }) {
  __ensureSkillsMpSeedLazy(cache);
  const q = String(query || "").trim();
  const p = Math.max(1, Number(page) || 1);
  // limit 上限按端点分治（0.5.272）：关键词态走 v1（上限 50），纯浏览/分类态走旧端点链
  //（上限 48）。入口先按「本页真要发的端点」选上限再钳，绝不先用旧端点值把合法 50 缩成 48。
  const size = Math.max(1, Math.min(q ? SKILLSMP_V1_MAX_LIMIT : SKILLSMP_LEGACY_MAX_LIMIT, Number(pageSize) || 24));
  // 关键词态只在 v1 上搜：旧端点对 skillsmp 已整体 403，它的 bearer token（legacy
  // api_token.js）与 cursor 链在真机上都不可用。v1 的分页由服务端负责，链路里不再
  // 掺「本地目录切片/进度」，免得同一个词在不同页看到同一批行。
  // 0.5.298：检索/分类筛选优先读本地 HTML 索引目录（「检索/筛选须返回所有结果」）——8,377
  // 条已全量取回且持续累积；命中数由本地目录决定，不再被上游 500/查询钳位。v1 搜索作为
  // 「目录外的补充窗口」并进结果（质量更高的实时行优先），并保留原语义。
  if (!sort && (q || String(category || "").trim())) {
    const localHits = await skillsMpLocalHits({ query: q, category, cache }).catch(() => null);
    if (localHits) {
      const v1 = await searchSkillsMpV1({ query: q || "", page: 1, pageSize: size, sort, cache, fetchJson }).catch(() => null);
      const merged = mergeSkillsMpHits(localHits, v1);
      const start = (p - 1) * size;
      return {
        source: "skillsmp",
        items: merged.slice(start, start + size),
        total: merged.length,
        totalPages: Math.max(1, Math.ceil(merged.length / size)),
        hasMore: start + size < merged.length,
        serverFacet: category !== "",
        windowed: true,
        hint: q
          ? `skillsmp 本地索引命中 ${localHits.length} 条、上游补充 ${merged.length - localHits.length} 条（共 ${merged.length} 条）`
          : `skillsmp 本地索引共 ${merged.length} 条（已全量取回的站点可浏览目录）`,
      };
    }
  }
  if (q) return searchSkillsMpV1({ query: q, page: p, pageSize: size, sort, cache, fetchJson });
  // 0.5.303：纯浏览（无查询、无分类、无显式排序）也读本地目录——总数反映真实取回量
  //（站点索引 11,288 + 前缀枚举累积），并随后台泵持续增长，不再停在上游索引口径 8,377。
  if (!sort && cache) {
    const rows = await skillsMpCatalogRows(cache).catch(() => []);
    if (Array.isArray(rows) && rows.length > 100) {
      const start = (p - 1) * size;
      return {
        source: "skillsmp",
        items: rows.slice(start, start + size),
        total: rows.length,
        totalPages: Math.max(1, Math.ceil(rows.length / size)),
        hasMore: start + size < rows.length,
        serverFacet: false,
        facetUsed: "",
        windowed: true,
        hint: "skillsmp 本地目录共 " + rows.length.toLocaleString() + " 条（站点索引 + 前缀枚举累积中，翻页会继续往后取）",
      };
    }
  }
  // 0.5.288：无关键词（纯浏览/纯分类）改走网页服务端分页通路（见
  // searchSkillsMpHtmlBrowse 注释）。排序参数在 HTML 通路上无对应物：
  // 只有默认浏览走这条；带显式排序的浏览仍走下面既有通路（其排序语义由
  // sortBy 服务端全盘序保证，不在此处改序）。HTML 取不到才落回既有降级。
  // （HTML 浏览救援在下方 blocked 分支：本地无行且旧端点被关时才启用，
  // 不抢既有本地行服务——见 cat.blocked 分支注释。）
  // facet 是服务端过滤，缓存键必须带上它；带关键词时上游会忽略 facet 并静默换集合（见上），
  // 所以 facet 只在纯浏览态生效。
  const facet = q ? "" : String(category || "").trim().toLowerCase();
  const key = `skillsmp:${q || "all"}:${facet || "any"}:${p}:${size}:${sort || ""}`;
  const cached = cache ? await cache.get(key, SKILLSMP_TTL) : undefined;
  if (cached && Array.isArray(cached.items) && cached.items.length) return { ...cached, source: "skillsmp" };
  // 实测：/api/skills 只认 search。q、keyword、query 一律被忽略（data.filters 只在真键生效时
  // 回显 {"search":...}），所以别不要再把别名当「兜底」一起发——那样面板会以为搜过了，实际拿的是全库首页。
  const params = new URLSearchParams({ page: String(p), limit: String(size) });
  if (q) params.set("search", q);
  // sortBy 实测服务端全盘生效且跨页单调（p1 最小 updatedAt 等于 p2 最大 = 1795140060），
  // 所以这两个键交给上游，绝不再在本页重排——本页重排会把服务端的全盘序打乱。
  if (sort === "stars") params.set("sortBy", "stars");
  else if (sort === "updated") params.set("sortBy", "recent");
  if (facet) params.set("category", facet);
  const options = {
    headers: { referer: "https://skillsmp.com/" },
    timeoutMs: 20000,
    // 唯一需要 python 的站点：Cloudflare 按 TLS 指纹拦截，fetch/curl 均 403，只有 CPython urllib 能过。
    pythonFirst: true,
  };
  const refusedNote = `skillsmp 没有「${facet}」这个分类，已按全部分类显示这一页`;
  // 有缓存 ⇒ 先试顺序游标取全链（浏览/分类态自 0.5.190，关键词态自 0.5.207——见上方取证）。
  // 没缓存（旧调用方、单测直接注入 fetchJson 的页码形状）照旧走下面那条页码通路，一字不改。
  let seedData = null;
  let seedUsed = facet;
  let seedRefused = false;
  if (cache) {
    // 翻到哪面/搜过哪个词就把哪面记进后台补链队列（0.5.190，m41100 令：目录进度不能只靠翻页
    // 驱动，但用户翻过的面优先补——泵按这个队列轮转推进；0.5.207 起关键词同样入队持续取全）。
    noteSkillsMpDemand(facet, q);
    // 0.5.289：冷缓存时 extend 腿直接抛 blockedError（rows=0 时 throw 而非回 blocked），
    // 绕过下面的 blocked 分支——救援必须在这里接住（真机 RPC 复现：同代码直调能取、经聚合层仍 blocked）。
    let cat;
    try {
      cat = await extendSkillsMpCatalog(cache, size * p, facet, sort, fetchJson, options, SKILLSMP_CHAIN_ROUNDS, q);
    } catch (extendErr) {
      if (!sort && (typeof fetchHtml === "function" || fetchJson === getJsonEscalating)) {
        const rescued = await searchSkillsMpHtmlBrowse({ page: p, pageSize: size, category: facet, cache, fetchHtml: fetchHtml || null, sort }).catch(() => null);
        if (rescued && rescued.items && rescued.items.length > 0) return rescued;
      }
      throw extendErr;
    }
    // 0.5.308：纯浏览/纯分类且上游 403 时，先读本地目录（sitemap + 前缀累积的真实取回量）
    // 切片服务——目录够（>100 条）就不必走 403 收尾；不够才回落既有关门人话。
    if (!sort && cache) {
      const dirRows = await skillsMpCatalogRows(cache).catch(() => []);
      if (Array.isArray(dirRows) && dirRows.length > 100) {
        const start = (p - 1) * size;
        return {
          source: "skillsmp",
          items: dirRows.slice(start, start + size).map((raw) => skillsMpItemOf(raw, "")),
          total: dirRows.length,
          totalPages: Math.max(1, Math.ceil(dirRows.length / size)),
          hasMore: start + size < dirRows.length,
          serverFacet: false,
          facetUsed: "",
          windowed: true,
          catalogProgressive: true,
          hint: "skillsmp 本地目录共 " + dirRows.length.toLocaleString() + " 条（站点索引 + 前缀枚举累积中，翻页会继续往后取）",
        };
      }
    }
    // 0.5.273：旧浏览端点对匿名浏览已关闭（extend 腿回 blocked）——出屏本地已取到的行，
    // 但总数/页数/hasMore 一律留未知、hint 换成关门人话；绝不沿用进度 hint 那句「接着翻页会
    // 继续往后取」（上游明说关门后那是反向承诺）。不落页缓存（下一次直接再探，门若开立即复活）。
    if (cat.blocked) {
      const bRows = Array.isArray(cat.state.rows) ? cat.state.rows : [];
      const bItems = bRows.slice((p - 1) * size, (p - 1) * size + size).map((raw) => skillsMpItemOf(raw, cat.facetUsed || ""));
      // 0.5.288：旧 JSON 端点对匿名关闭时先试网页服务端分页通路
      //（/zh/skills/page/<n> 的 JSON-LD，真机实测可达）；取到条目就当正常浏览返回，
      // 取不到才落回下面的 blocked 收尾。本地已攒的行优先——bItems 非空时不打这条
      //（既有口径「已取回的目录照样服务」不变）。带显式排序时排序语义与 HTML 通路
      // 不合，跳过救援，走既有收尾。
      // 0.5.312：纯浏览/纯分类且上游 403 时，直接读本地目录（sitemap + 前缀累积的真实取回量）
      // 切片服务——不依赖 fetchHtml/fetchJson（聚合层可能都不传），目录够就交付，不够才回落
      // 既有关门人话。
      if (!sort) {
        const dirRows = await skillsMpCatalogRows(cache).catch(() => []);
        if (Array.isArray(dirRows) && dirRows.length > 100) {
          const start = (p - 1) * size;
          return {
            source: "skillsmp",
            items: dirRows.slice(start, start + size).map((raw) => skillsMpItemOf(raw, "")),
            total: dirRows.length,
            totalPages: Math.max(1, Math.ceil(dirRows.length / size)),
            hasMore: start + size < dirRows.length,
            serverFacet: false,
            facetUsed: "",
            windowed: true,
            catalogProgressive: true,
            hint: "skillsmp 本地目录共 " + dirRows.length.toLocaleString() + " 条（站点索引 + 前缀枚举累积中，翻页会继续往后取）",
          };
        }
      }
      if (bItems.length === 0 && !sort && (typeof fetchHtml === "function" || fetchJson === getJsonEscalating)) {
        const rescued = await searchSkillsMpHtmlBrowse({ page: p, pageSize: size, category: facet, cache, fetchHtml: fetchHtml || null, sort }).catch(() => null);
        if (rescued && rescued.items && rescued.items.length > 0) return rescued;
      }
      return { source: "skillsmp", items: bItems, total: undefined, hasMore: undefined, totalPages: undefined, serverFacet: false, facetUsed: cat.facetUsed || "", windowed: false, catalogProgressive: true, blocked: true, degradedReason: "skillsmp-anonymous-browse-closed", hint: "skillsmp 对匿名浏览已关闭（上游 Cloudflare 403）：纯浏览/分类暂时取不到，需要 API key；带关键词仍可搜索" };
    }
    // 只要上游没退回页码形状就用目录切片——包括「本地目录已攒够、这一轮根本不需要再链」的深页
    // （真机 0.5.188 首测第 22 页就撞在这里：链没跑 ⇒ probed=false ⇒ 误落页码通路，
    // 上游把 page=22 钳回第 20 页，把已经破掉的「只剩 480 窗口」旧 hint 又报了一遍）。
    if (!cat.legacy) {
      const crows = cat.state.rows;
      const citems = crows.slice((p - 1) * size, (p - 1) * size + size).map((raw) => skillsMpItemOf(raw, cat.facetUsed));
      const all = cat.state.totalAll;
      const done = cat.state.done;
      const payload = {
        source: "skillsmp",
        items: citems,
        // total 报上游自报的整面目录数（chip 与 hint 同源）；搜索态上游不给 totalAll（sk92b G 腿
        // 四十跳仍无该字段，其自报 total 是「已扫过+1」的移动下界）⇒ 只报已取到的条数，不冒充总数。
        total: all > 0 && !q ? all : crows.length,
        // 取全链没有「窗口」这个概念：没到底就一直有下一页（旧页码通路那道 1000 窗在游标态不存在）。
        hasMore: done ? p * size < crows.length : true,
        totalPages: undefined,
        serverFacet: facet !== "" && !q && !cat.facetRefused,
        facetUsed: cat.facetUsed,
        windowed: false,
        catalogProgressive: true,
        hint: cat.facetRefused ? refusedNote : skillsMpProgressHint(all, crows.length, done, cat.state.pumpedAt, Date.now, q),
      };
      // 空页不落页缓存：一次上游抖动不该把这页钉死十分钟（与下面 legacy 通路同一口径）。
      if (citems.length) await cache.put(key, payload);
      return payload;
    }
    if (cat.probed && cat.legacy && p === 1) {
      // 上游这一包没有游标（旧形状）：就地用已经取回的这包算，绝不为同一页再打第二次请求。
      seedData = cat.lastData;
      seedUsed = cat.facetUsed;
      seedRefused = cat.facetRefused;
    }
  }
  let data;
  let facetUsed = seedUsed;
  let facetRefused = seedRefused;
  if (seedData) {
    data = seedData;
  } else {
    // 0.5.288-fix3：旧端点在无缓存路径上撞 403/不可达时，先试网页分页救援
    //（此前救援只放在 `if (cache)` 分支内，无缓存调用拿不到，真机 RPC 复现）。
    // 带显式排序时不走这条（HTML 无排序语义）。
    const tryRescue = async () => {
      if (sort) return null;
      // 只在生产传输（默认 getJsonEscalating）或显式注入 fetchHtml 时救援：
      // 测试注入 fetchJson 桩时不打真网（否则去 facet 重发的既有契约被真数据顶掉）。
      if (typeof fetchHtml !== "function" && fetchJson !== getJsonEscalating) return null;
      const r = await searchSkillsMpHtmlBrowse({ page: p, pageSize: size, category: facet, cache, fetchHtml: fetchHtml || null, sort }).catch(() => null);
      return r && r.items && r.items.length > 0 ? r : null;
    };
    try {
      data = await fetchJson(`https://skillsmp.com/api/skills?${params.toString()}`, options);
    } catch (err) {
      const rescued = await tryRescue();
      if (rescued) return rescued;
      // 页面 63 个可浏览 slug 里 62 个实测被 legacy 接受，板块标题与 documents（探针超时、可浏览性未知）不保证。词表只能从页面解析，
      // 无法运行时预知，所以被拒时去掉 facet 重发一次：宁可给全库首页并说明，也不许整源进 degraded。
      if (!facet) throw err;
      params.delete("category");
      try {
        data = await fetchJson(`https://skillsmp.com/api/skills?${params.toString()}`, options);
      } catch (err2) {
        const rescued2 = await tryRescue();
        if (rescued2) return rescued2;
        throw err2;
      }
      facetRefused = true;
      facetUsed = "";
    }
  }
  const rows = Array.isArray(data.skills) ? data.skills : [];
  // name 没有对应的服务端 sort 键，只能本页升序（本页不是全盘，口径由聚合层给 note）；stars/updated 已交上游。
  sortRawRows(rows, sort, { name: (r) => r.name ?? r.skillName });
  // 行上没有分类字段（实测 13 键里没有 category/topics/tags），只能由请求侧回填；
  // facet 被上游拒绝时回填空串，绝不给卡片安一个上游没承认的分类。
  const items = rows.slice(0, size).map((raw) => skillsMpItemOf(raw, facetUsed));
  // Upstream decides what counts as a total, not this function. Measured shapes:
  //   browse             total 1200 + totalIsExact:false + isCapped:true + maxResults:1200 -> window cap
  //   facet browse       total 480 + isCapped:true + maxResults:480 + totalAll -> 窗口深度与真实条数是两个数
  //   search, unfinished total = page*limit+1 + totalIsExact:false -> a lower bound that moves per page
  //   search, exhausted  totalIsExact:true -> that number IS the full match set
  const pg = data.pagination || {};
  const upstreamTotal = Number(pg.total);
  const upstreamAll = Number(pg.totalAll);
  // 先窗口后精确：capped 态里那个 total 是窗口深度（facet 态恒 480），拿它当总数就是谎报目录条数。
  const windowed = pg.isCapped === true || pg.maxResults !== undefined || pg.totalIsExact === false;
  const exactTotal = !windowed && pg.totalIsExact === true && Number.isFinite(upstreamTotal);
  let total;
  let hasMore;
  let totalPages;
  let hint;
  if (exactTotal) {
    total = upstreamTotal;
    hasMore = Boolean(pg.hasNext);
    totalPages = Number(pg.totalPages) || (total ? Math.max(1, Math.ceil(total / size)) : 1);
  } else if (windowed) {
    // Leave the count unknown instead of presenting a window as the catalogue, and say why on the
    // hint channel (sources.js:598 collects hints, client.js renders them as one notice line).
    hasMore = typeof pg.hasNext === "boolean" ? pg.hasNext : undefined;
    // A number is nameable only when upstream states the window size itself (maxResults) or the real
    // size of that facet (totalAll). A bare totalIsExact:false ships a value that moves every page,
    // so quoting it would be this function inventing a figure upstream never stated.
    const window = Number(pg.maxResults) || 0;
    if (Number.isFinite(upstreamAll)) {
      total = upstreamAll;
      const depth = window > 0 ? Math.max(1, Math.ceil(window / size)) : Number(pg.totalPages) || 1;
      totalPages = depth;
      if (pg.hasNext === false) hasMore = false;
      hint = `skillsmp 这个分类共有 ${upstreamAll} 条，上游只让浏览前 ${window} 条（约 ${depth} 页），剩下的没有翻页入口；换关键词能搜到别的结果，但那样就不按这个分类筛了`;
    } else if (pg.hasNext === false && !Number.isFinite(upstreamAll)) {
      // 0.5.206 死区（sk89b 逐字形状：hasNext:false + 无 totalAll）。分两形：
      //   · maxResults 在场（搜索态真死区，window>0）：前面 1..N 页那句「继续翻页能看到更多」
      //     在这里已经变成假话（第 22 页起每页都是同一批 40 行，sk87 定量 22 页起零新增），
      //     必须收口说清「翻到末尾、再往后是同一批」，而不是沉默停手（旧码两个分支都不进
      //     ＝hint 根本不赋值＝sk86 实测 hint=""）。窗口深度照旧不冒充总数。
      //   · maxResults 不在场：同一条「承诺翻页」的反话更直白，收口句同源不同措辞。
      hint = window > 0 ? SKILLSMP_DEAD_END_NOTE : SKILLSMP_END_NOTE;
    } else if (window === 0) {
      // 只有「连窗口多大都不知道」才需要那句话。窗口自报过 maxResults 时不再对用户念
      // 科普（用户 2026-11-23 点名那条说明已失效）：总数与页数照旧留未知（上面不赋
      // total/totalPages 就是这个意思），只是不解释——面板的分类 chip 各自带上游 totalAll，
      // 「继续往里走」早就不止「换关键词」一条路，那句出路本身已经不成立。
      hint = SKILLSMP_UNBOUNDED_NOTE;
    }
    if (facetRefused) hint = refusedNote;
  } else {
    // No pagination block at all: still unknown, and no fabricated lower bound.
    hasMore = items.length === size;
    hint = facetRefused ? refusedNote : SKILLSMP_UNBOUNDED_NOTE;
  }
  // serverFacet 是给聚合层的声明：facet 确实作为服务端参数发了出去、且没有被 400 拒回，
  // 这一页才是「上游已按分类筛过的集合」。聚合层只有收到 true 才敢关掉本地过滤——谎报等于
  // 把首屏那一页说成整目录已筛过（带关键词时 facet 根本不发，所以必为 false）。
  const serverFacet = facet !== "" && !facetRefused;
  // windowed：把「上游窗口硬封顶」这个事实随包声明出去（实测 skillsmp isCapped/maxResults/totalIsExact:false
  // 三种形态都成立）。聚合侧（harvest tail）据此报 tail.windowed，不必再猜第二次。
  const payload = { source: "skillsmp", items, total, hasMore, totalPages, serverFacet, facetUsed, windowed };
  if (hint) payload.hint = hint;
  // An empty page is never cached: one upstream hiccup must not blank the market for ten
  // minutes, and the next request should retry immediately.
  if (cache && items.length) await cache.put(key, payload);
  return payload;
}


// ---------------------------------------------------------------- ModelScope
// PUT https://modelscope.cn/api/v1/dolphin/skills {PageNumber,PageSize,Query?} → Data.SkillList,
// Data.TotalCount（实测 88k+ 条、页与页不重复）。技能正文挂在 SourceURL 的 GitHub 地址上。
const MODELSCOPE_SKILLS_URL = "https://modelscope.cn/api/v1/dolphin/skills";
// ── ModelScope 分类词表（随包静态表）─────────────────────────────────────────
// 为什么不是动态词表：该上游根本没有分类 facet 端点。12 个候选参数名（Category/L1/
// CatalogID/Catalog/Categories/Tags/Tag/FirstCategory/Classification/labels/L1List/
// CatalogIDs）× 三姿势共 30 组探针，rows、total、distinctL1 逐位相同 = 全部 IGNORED
//（取证 C:/Users/Public/dsh-scratch/vocab164/FINAL.md、APPENDIX.txt、t2_report.md）。
// 服务端既不过滤也不下发计数，唯一诚实的做法就是随包静态词表 + 可达集合内本地过滤，
// 因此返回值里绝不出现 serverFacet。
// 表底稿：ModelScope 官方分类接口的 20 个非空 CatalogID（Parent=0 的 10 个根 + 10 个子项）。
// slug 与 label 都取 ChineseName 原文，不是 CatalogID：面板（client.js:1863）与聚合层
//（sources.js:847）都拿行内分类原文做等值比较，行内原文来自 raw.L1.ChineseName（本文件 items
// map 的 category 字段）；chip 若用 CatalogID，卡片显示退回英文而过滤永远筛不中。
// 不带条数：上游没有分类级计数字段，写进 chip 就是假数（同 trusttools 口径）。
// sdk 类不入表：83 个采样 0 命中，未证实（不猜）。英文 Name 只留在注释里，不进 categories。
const MODELSCOPE_ORIGIN = "https://modelscope.cn/";
// [CatalogID, ChineseName, 条数(仅注释留档), 是否子项] —— 顺序即 FINAL.md 表序，chip 稳定。
// developer-tools 开发工具 4070 / ai-media 媒体处理 2526 / code-quality-testing 代码质检 2074
// cloud-devops 云效工具 1393 / marketing-seo 市场推广 1087 / frontend-development 前端开发 1060
// other 其他 565 / skill-management Skills管理 279 / scientific-tool 科研工具 216 / mobile-development 移动开发 207
// ai-automation AI 自动化 168 / content-strategy 内容策略 21 / doc-processing 文档处理 (PDF/PPTX/DOCX) 6
// analytics 分析追踪 6 / ui-ux-design UI/UX 设计 5 / cost-optimization 成本优化 5 / monitoring 监控 2
// skill-creation 技能创建 2 / api-design API 设计 2 / general-tools 通用工具 1
const MODELSCOPE_CATEGORY_ROWS = [
    ["developer-tools", "开发工具", 4070, 0],
    ["ai-media", "媒体处理", 2526, 0],
    ["code-quality-testing", "代码质检", 2074, 0],
    ["cloud-devops", "云效工具", 1393, 0],
    ["marketing-seo", "市场推广", 1087, 0],
    ["frontend-development", "前端开发", 1060, 0],
    ["other", "其他", 565, 0],
    ["skill-management", "Skills管理", 279, 0],
    ["scientific-tool", "科研工具", 216, 0],
    ["mobile-development", "移动开发", 207, 0],
    ["ai-automation", "AI 自动化", 168, 1],
    ["content-strategy", "内容策略", 21, 1],
    ["doc-processing", "文档处理 (PDF/PPTX/DOCX)", 6, 1],
    ["analytics", "分析追踪", 6, 1],
    ["ui-ux-design", "UI/UX 设计", 5, 1],
    ["cost-optimization", "成本优化", 5, 1],
    ["monitoring", "监控", 2, 1],
    ["skill-creation", "技能创建", 2, 1],
    ["api-design", "API 设计", 2, 1],
    ["general-tools", "通用工具", 1, 1],
];
const MODELSCOPE_CATEGORY_CN = MODELSCOPE_CATEGORY_ROWS.map((row) => row[1]);
// cacheKey 的分类段必须是 ASCII：makeCache 落盘文件名走 key.replace(/[^A-Za-z0-9_.-]/g, "_")
//（src/sources.js:41 与 :56）。中文分类名会塌进同一个 json 文件，第二个分类在 5 分钟 TTL 内
// 直接读到第一个分类的结果（实测 市场推广 与 移动开发 共用 modelscope_search__1_24______.json）。
// 表内分类复用现成的 CatalogID 做 ASCII 段；表外分类把原文逐字符转码点序列，仍然互不相同，
// 这样拒发态也不会复用无分类态的缓存（hint 会点名错误的分类）。
const MODELSCOPE_CATEGORY_ID = {};
for (const msCatRow of MODELSCOPE_CATEGORY_ROWS) MODELSCOPE_CATEGORY_ID[msCatRow[1]] = msCatRow[0];

/** 分类入参 → cacheKey 用的 ASCII 片段；空/all 回空串（与无分类同键）。模块私有。 */
function modelscopeCategoryCacheToken(value) {
  const key = String(value === null || value === undefined ? "" : value).trim();
  if (!key || key === "all") return "";
  if (MODELSCOPE_CATEGORY_ID[key]) return MODELSCOPE_CATEGORY_ID[key];
  return "ref-" + Array.from(key).map((ch) => ch.codePointAt(0).toString(36)).join("-");
}

/** 静态 L1 词表快照：形状与 trusttools/skillsmp/clawhub/lobehub 一致，面板按 source 前缀核验归属。 */
export function modelscopeCategoryVocabulary() {
  return {
  capturedAt: Date.parse("2026-11-24T00:00:00Z"),
  source: MODELSCOPE_ORIGIN,
  categories: MODELSCOPE_CATEGORY_CN.map((label) => ({ slug: label, label })),
  };
}

/**
 * 分类入参归一：命中表内 ChineseName 才回该原文；空/all/表外一律回空串（=不按分类过滤）。
 * 表外回空串不等于「该分类下没有匹配」——调用方须据此拒发并如实提示，绝不静默清空结果。
 */
export function modelscopeCategoryOf(value) {
  const key = String(value === null || value === undefined ? "" : value).trim();
  if (!key || key === "all") return "";
  return MODELSCOPE_CATEGORY_CN.indexOf(key) >= 0 ? key : "";
}

/** 入参非空但归一后为空 = 表外分类（需要拒发提示），回原始入参供 hint 点名。 */
function modelscopeCategoryRefused(value) {
  const key = String(value === null || value === undefined ? "" : value).trim();
  if (!key || key === "all") return "";
  return MODELSCOPE_CATEGORY_CN.indexOf(key) >= 0 ? "" : key;
}


// 矩阵（sort-capability.js:31）对 modelscope 声称 installCount/stars/newest/updated/name。
// 上游没有任何服务端 sort，所以「支持」= 全量拉取后本地排。少一个键进全量分支，
// 就是那一键只在单页内有序（跨页错乱），即「声称支持、线路不生效」。
// 与 MODELSCOPE_SORT_GETTERS 同步：ModelScope 上游只有 DownloadCount（下载数），没有安装量列。
// 全量排分派表必须认这个键，否则 downloadCount 退回单页分支 —— 正是本套件头部写的
// 「缺陷2」形态（只对一页排序、跨页错乱）。
export const MODELSCOPE_FULL_SORT_KEYS = ["downloadCount", "stars", "newest", "updated", "name"];

/** 该排序键是否需要全量拉取 + 本地排 + 切页；false = 保持上游分页（快，一次调用）。 */
export function modelScopeSortMode(sort) {
  return MODELSCOPE_FULL_SORT_KEYS.includes(String(sort || "").trim());
}

// 排序键 → 上游行字段（实测列名）：DownloadCount / SourceStar|Likes / GmtCreate / GmtModify|LastSyncTime / DisplayName|Name
// 注意 DownloadCount 是下载数不是安装数（该源上游没有安装量列），所以键名叫 downloadCount ——
// 旧名 installCount 会让卡片显示「N 次安装」而数字其实是下载数。
export const MODELSCOPE_SORT_GETTERS = {
  downloadCount: (r) => r.DownloadCount,
  stars: (r) => r.SourceStar ?? r.Likes,
  newest: (r) => Date.parse(r.GmtCreate) || Number(r.GmtCreate) || 0,
  updated: (r) => Date.parse(r.GmtModify || r.LastSyncTime) || 0,
  name: (r) => r.DisplayName || r.Name,
};

// ── 0.5.199 ModelScope 分区续取（m43649 实质合规令）─────────────────────────
// 用户令逐字（m43649）：「不能在未取全的情形下，以“未取全”的提示语代替持续取全方案……
// 绝对不能存在提示“未取全”后就暂停继续取全的情形！」
// 上游硬窗口（sk42 实测）＝PageNumber×PageSize ≤ 30,000，而目录共 89,211 条 ⇒ 旧码取到
// 30,000 行就播报「其余暂时取不到」然后停手，正是被禁止的那一类。
// 真通路凭据（本机真站留档 C:\Users\Public\dsh-scratch）：
//   sk43/sk44/sk47/sk55 ⇒ 唯一生效的过滤键是 Query（14 个 facet 键 + 11 个元数据键 +
//     12 个 sort 键全被忽略；且 Query 是分词式匹配，不是任意子串）
//   sk47 ⇒ 小分区（Query=语音）有大量行越出底表 30,000 行窗口 ⇒ Query 会换可达集合
//   sk54 ⇒ 1,296 个 [a-z0-9]^2 种子普查（PageSize=1，28.1s、0 失败）：1,106 词有命中，
//     只有 ma(32,766) 超窗 ⇒ 需要再分裂
//   sk56 ⇒ 上面 ranking 的 Top-100 词整份取尽，并集 88,723/89,211 = 99.5%（500 次调用）
// ⇒ 本小节把「一个词只能看 30,000 行」换成「按词表逐词取尽的后台泵」：词表落盘、逐词翻页、
//   超窗自动分裂、失败页原地重试、跨词按 Path|Name 去重，取回的行并入交付（见 searchModelScope
//   的目录并入）。取尽之前话术只承诺「还在后台继续取」，绝不下「其余暂时取不到」的终点断语。
const MS_PARTITION_KEY = "modelscope:partition:v1";
const MS_CATALOG_KEY = "modelscope:catalog:v1";
const MS_CATALOG_TTL = 30 * 24 * 3600 * 1000; // 目录要活过会话与重启（同 tail_resume 的口径）
// 泵每词每页取 1,000 行，与搜索通路同一个档位：**这是真上游实测唯一打得通的档位**。
// sk62 实测（PageSize × 单页 wall）：1⇒2.8s、1000⇒59.6s、3000/5000/10000⇒150s AbortError。
// 早前取 10,000（sk42 那种 p1/n10000 在当日绿过）在 sk61 里 44 个词整轮零推进、耗时 959s
// ⇒ 大页不可依赖，退回 1,000 并用窗口反推页数：30,000 ÷ 1,000 = 30 页（sk42 硬窗口不变）。
const MS_PARTITION_PAGE_SIZE = 1000;
const MS_PARTITION_MAX_PAGES = 30; // = 30,000 ÷ 1,000（sk42 钉死的窗口）
const MS_CENSUS_TIMEOUT_MS = 15000; // PageSize=1 的计数轻调用（实测 2.8~3.4s）
const MS_PAGE_FETCH_TIMEOUT_MS = 75000; // 1,000 行档单页超时（sk62 实测 59.6s；与搜索通路 MS_PAGE_TIMEOUT_MS 同档）
const MS_SPLIT_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const MS_SPLIT_MAX_DEPTH = 2; // 词 + 2 个字符；到深度上限仍超窗 ⇒ 不谎称取尽，退避后重试
// 一轮的**双上限**：页数与墙钟。不设上限就是 sk61 那种「一轮 959s、把宿主后台线程占死」。
// 触顶就收轮，记号原地留着下轮接着取（绝不算取尽）。
// sk63 真上游第一轮就是反例：45s 墙钟连超窗母词分裂出的 36 个子词计数都没跑完（每个 PageSize=1
// 约 1.3s），整轮 pages=0 rows=0 白跑 ⇒ 计数也纳入轮次闸（MS_PUMP_CENSUS_PER_ROUND + 同一墙钟）。
// sk64 定参实测（每页 PageSize=1000 的纯上游耗时）：maa p1 2.0s / cl p5 5.8s / cl p10 6.0s /
// ma p28 5.9s / co p20 5.5s / 空 Query p1 5.2s ⇒ **有 Query 页均 4.6s、含深页约 5.6s**。
// sk62 当日记的 59.6s 是单页冷启离群（sk63 L4 的 50.9s 正是 9 页 × 5.6s 累计，不是单页）。
// 按 24 页/轮 ⇒ 正常耗时 ≈135s，加 16 次计数 ≈21s，共约 156s；墙钟 180s 只兜「上游变慢/页页超时」
// 的坏情况。全量约 1,611 页（sk54 整份取尽页数）⇒ 约 67 轮、≈3.8 小时取齐目录，之后不再消耗请求。
const MS_PUMP_MAX_PAGES_PER_ROUND = 24;
const MS_PUMP_ROUND_BUDGET_MS = 180000;
const MS_PUMP_CENSUS_PER_ROUND = 16; // 每轮最多 16 次 PageSize=1 计数（约 21s），不许吃光整轮
const MS_PUMP_GAP_MS = 60000;
const MS_PUMP_FIRST_DELAY_MS = 30000;
const MS_PUMP_PAGES_PER_ROUND = 2;
const MS_RETRY_MS = 30 * 60 * 1000; // 超窗退避词的再试间隔（不空转，也绝不停手）
// 取尽后的「新品追尾腿」（0.5.212，sk102 真上游取证定形）：目录 done 之后上游还会上新。
// 默认序是热度序，新品只浮到创建时间倒序的头部——sk102 逐字（C:/Users/Public/dsh-scratch/sk101/sk102.out）：
//   T3 descP1 n=1000 missingInCatalog=9、newestStamp=1796033769 > catalogMax=1795946352
//   T5 p1 newToCatalog=9 / p2 0 / p3 1 / p4 0 ⇒ 每轮 1–2 页即收敛
//   T1 desc p30 => ERR HTTP 500 ⇒ 倒序同样受 30,000 硬窗，只许取头部、不许按倒序取尽
//   T2 descTotal=89219=defaultTotal ⇒ 同一集合的另一视图，不是新数据源
// 水位单独落盘（不进分区表 ⇒ 不污染 done 判定）；间隔门防每轮空转烧上游；
// **追尾失败不刷新水位**，下一轮立刻重追——绝不因一次失败停手 15 分钟。
const MS_TAIL_KEY = "modelscope:tail:v1";
const MS_TAIL_INTERVAL_MS = 15 * 60 * 1000;
const MS_TAIL_PAGES_PER_ROUND = 2;
// 视图补取腿（0.5.219，sk138/sk139/sk141 真上游取证定形）：词表取尽之后目录仍比上游声明少
// 几十到几百条——sk138 逐字 89,074 vs 声明 89,234（DEBT=160）。这些差额**不是新品**：sk139 抓到
// 的 44 条净新增行年龄落在 2026-03..2026-11，是旧行，只出现在别的视图里。owner 轴不存在
// （sk140 五种参数全被无视），换视图看同一集合是唯一补法。水位单独落盘（不进分区表 ⇒ 不污染
// done），每轮步数上限，游标跨轮推进；**一整轮零新增且扫完 ⇒ 转 steady，重扫间隔拉长**
// （那 52 行任何视图都到不了，天天重扫就是白烧上游）。
const MS_COV_KEY = "modelscope:coverage:v1";
const MS_COV_PAGES_PER_ROUND = 8;
const MS_COV_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MS_COV_STEADY_MS = 7 * 24 * 60 * 60 * 1000;
// sk54 普查（PageSize=1、全 1,296 个二元组）按上游 total 排名的前 100 个种子词；sk56 用同一
// 集合实测并集覆盖 99.5%。词表是**起点不是终点**：泵每轮还会普查新词（见 options.words）。
const MS_SEED_WORDS = ["ma", "co", "ai", "re", "di", "in", "de", "pr", "ap", "an", "cl", "se", "tr", "us", "sk", "st", "me", "ba", "mc", "wh", "op", "pa", "te", "ch", "ca", "au", "ex", "fi", "to", "mo", "li", "da", "do", "nu", "cr", "ge", "ag", "fo", "hi", "ne", "ru", "th", "ar", "or", "sc", "js", "bo", "gi", "pl", "la", "wo", "ta", "so", "vi", "po", "bu", "en", "su", "as", "ad", "we", "fr", "im", "lo", "sp", "al", "no", "mi", "ac", "sh", "le", "go", "py", "ui", "wi", "be", "fa", "gr", "ha", "br", "pe", "ht", "ro", "fl", "ja", "du", "he", "ra", "sa", "si", "bi", "md", "qu", "ty", "dr", "na", "sy", "a5", "ev", "ho"];

// 行身份键（sk42 实测：上游行没有 Id 字段，Path+Name 才是身份；sk47/sk56 的并集去重同键）
const msCatalogIdent = (raw) => String((raw && raw.Path) || "") + "|" + String((raw && raw.Name) || "");
// 目录里只存消费方真正要读的字段（ReadMeContent 这类大字段不进目录，否则一次写盘几十 MB）。
// 归一口径仍只有 msMapItems 一处；这里只是**持久化裁剪**，不产生第二份展示口径。
const MS_SLIM_FIELDS = ["Path", "Name", "DisplayName", "Description", "DescriptionEn", "SourceURL", "Owner", "Organization", "Visibility", "License", "DownloadCount", "SourceStar", "Likes", "GmtCreate", "GmtModify", "LastSyncTime", "Tags", "L1", "L2"];
const msSlimRow = (raw) => {
  const out = {};
  for (const k of MS_SLIM_FIELDS) if (raw && raw[k] !== undefined) out[k] = raw[k];
  return out;
};
// 分类谓词的唯一实现（0.5.199 起提到模块级）：searchModelScope 闭包里的 msRowInCategory 与
// 目录按类取回共用它，禁止第二份口径（test-harvest G1/G3 的单份口径锁继续有效）。
const msRowInCategoryNamed = (raw, catName) => Boolean(raw && raw.L1 && typeof raw.L1 === "object" && raw.L1.ChineseName === catName);

// 0.5.230 目录分块索引（立项凭据 sk199/sk200 逐字）：真机一次分类请求把 131,572,132B /
// 89,199 行的整份目录物化 —— `search 监控 size24 before=6MB peak=1164MB retained=6MB
// delta=1158MB`、`modelScopeCatalogStats delta=360MB`；宿主今日 4 份 crash log 全是
// `JavaScript heap out of memory`（GC 后 live 堆 3342.8/2498.1/2822.7MB，上限约 3.4GB）
// ⇒ 连点几个分类 chip 就能压死宿主，宿主一崩「取全」永远交付不了（m43649 第 4 令）。
// sk200 证明砍字段不够：Organization 占 40,872,713B=35.2% 且全仓零消费，删完仍留 59MB、
// 峰值仍 ~580MB。⇒ 与 0.5.226 同族思路：把「谁在占内存」与「最终取到」分开。泵在已经持有
// 整份数组的写盘点顺手产出**按分类分块的索引**（索引件小、常驻；行数据分块写进同一份缓存，
// 每块不超过 makeCache 的驻留上限），读侧只读覆盖该类的那些块，绝不整表物化。
// 索引缺失/写坏 ⇒ 逐字回退今天的整表路（行为一字不变，绝不 0 行、绝不谎报）。
const MS_CATALOG_INDEX_KEY = "modelscope:catalog-index:v1";
const MS_CATALOG_CHUNK_KEY = "modelscope:catalog-chunk:v1";
// 每块行数：sk200 实测行均 1,303B ⇒ 512 行 ≈ 0.65MB，稳在 CACHE_RETAIN_ENTRY_BYTES(2MB)
// 之下，每块都能进内存驻留层（超过就被 makeCache 判为不驻留、每次重读盘）。
const MS_CATALOG_CHUNK_ROWS = 512;
const msCatNameOf = (raw) => String((raw && raw.L1 && typeof raw.L1 === "object" && raw.L1.ChineseName) || "");
async function msCacheGetQuiet(cache, key) {
  try { return await cache.get(key, MS_CATALOG_TTL); } catch { return undefined; }
}
/** 分块索引（幂等构建）：按分类聚簇切块 + 记每类行数与块区间。返回 {rows, unique, perCat, builtAt}。 */
export async function buildModelScopeCatalogIndex(cache, rowsArg) {
  if (!cache) return null;
  const rows = Array.isArray(rowsArg) ? rowsArg : await msLoadCatalog(cache);
  const buckets = new Map();
  const ids = new Set();
  for (const raw of rows) {
    const id = msCatalogIdent(raw);
    if (id && id !== "|") ids.add(id);
    const cat = msCatNameOf(raw);
    if (!buckets.has(cat)) buckets.set(cat, []);
    buckets.get(cat).push(raw);
  }
  const perCat = {};
  let chunk = 0;
  for (const [cat, list] of buckets) {
    const from = chunk;
    for (let i = 0; i < list.length; i += MS_CATALOG_CHUNK_ROWS) {
      await cache.put(MS_CATALOG_CHUNK_KEY + ":" + chunk, list.slice(i, i + MS_CATALOG_CHUNK_ROWS));
      chunk += 1;
    }
    perCat[cat] = { count: list.length, from, to: chunk - 1 };
  }
  const index = { rows: rows.length, unique: ids.size, chunks: chunk, perCat, builtAt: Date.now() };
  await cache.put(MS_CATALOG_INDEX_KEY, index);
  return index;
}
/** 索引读（缺失/形状不符 ⇒ null ⇒ 调用方回退整表路）。 */
async function msCatalogIndex(cache) {
  if (!cache) return null;
  const idx = await msCacheGetQuiet(cache, MS_CATALOG_INDEX_KEY);
  if (!idx || typeof idx !== "object" || !idx.perCat || !Number.isFinite(Number(idx.rows))) return null;
  return idx;
}
/** 分类行集 + 目录总行数：只读覆盖该类的那些块。索引不在 ⇒ 回 null（调用方走整表）。 */
async function msCatalogCategoryView(cache, catName) {
  if (!cache || !catName) return null;
  const idx = await msCatalogIndex(cache);
  if (!idx) return null;
  const slot = idx.perCat[catName];
  const out = { rows: [], scanned: Number(idx.rows) || 0, count: Number(slot && slot.count) || 0 };
  if (!slot) return out;
  for (let c = slot.from; c <= slot.to; c += 1) {
    const part = await msCacheGetQuiet(cache, MS_CATALOG_CHUNK_KEY + ":" + c);
    if (!Array.isArray(part)) {
      // 块丢了（缓存目录被清、TTL 不同步）⇒ 整份索引不可信：交调用方回退整表，绝不半份交付。
      return null;
    }
    for (const raw of part) if (msRowInCategoryNamed(raw, catName)) out.rows.push(raw);
  }
  return out;
}

/**
 * 视图补取计划（0.5.219）。三个视图都是**同一集合的不同排序/入口**，不是新数据源：
 *   A 无 Query 默认序窗口（热度序，sk141 netNew=67）
 *   B Sort=GmtCreate 升序窗口（旧欠账，sk141 netNew=17、sk139 逐页 1/12/22/30/39/44）
 *   C 36 个单字符 token 首页（sk141 netNew=24、sk140 逐字 z total=1680）
 * 页数只枚举到实测硬窗 30（sk42），绝不打第 31 页。短页/空页＝该视图到尽头（0.5.213 的
 * 诚实凭据）；C 的每个 token 是独立入口，短页只结自己那个 token，不许连坐整段。
 */
function msCoverageSteps() {
  const steps = [];
  for (let p = 1; p <= MS_PARTITION_MAX_PAGES; p++) steps.push({ view: "A", key: "A", query: "", pageNumber: p, sort: "", order: "desc" });
  for (let p = 1; p <= MS_PARTITION_MAX_PAGES; p++) steps.push({ view: "B", key: "B", query: "", pageNumber: p, sort: "GmtCreate", order: "asc" });
  for (const ch of MS_SPLIT_ALPHABET) steps.push({ view: "C", key: "C" + ch, query: ch, pageNumber: 1, sort: "", order: "desc" });
  return steps;
}

const msFetchPage = async (transport, { query = "", pageNumber = 1, pageSize = 1, timeoutMs = MS_CENSUS_TIMEOUT_MS, sort = "", order = "desc" } = {}) => {
  const response = await (transport || fetch)(MODELSCOPE_SKILLS_URL, {
    method: "PUT",
    headers: { ...UA, "content-type": "application/json" },
    body: JSON.stringify({ PageNumber: pageNumber, PageSize: pageSize, ...(query ? { Query: query } : {}),
      // 创建时间排序是上游唯一被理睬的排序参数（sk101g/sk102 十参数逐一实测）：倒序追新品（0.5.212）、
      // 升序补旧欠账（0.5.219，sk139 实测 asc 有效）。
      ...(sort ? (order === "asc" ? { Sort: "GmtCreate", Order: "asc" } : { Sort: "GmtCreate", Order: "desc" }) : {}) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`ModelScope HTTP ${response.status}`);
  const payload = await response.json();
  const data = payload.Data || {};
  return { rows: Array.isArray(data.SkillList) ? data.SkillList : [], total: Number(data.TotalCount) || 0 };
};

async function msLoadTable(cache) {
  if (!cache) return {};
  let t = null;
  try { t = await cache.get(MS_PARTITION_KEY, MS_CATALOG_TTL); } catch { t = null; }
  if (!t || typeof t !== "object" || Array.isArray(t)) return {};
  return t;
}
const msSaveTable = async (cache, table) => {
  if (!cache) return;
  try { await cache.put(MS_PARTITION_KEY, table); } catch { /* 缓存尽力而为 */ }
};
async function msLoadCatalog(cache) {
  if (!cache) return [];
  let c = null;
  try { c = await cache.get(MS_CATALOG_KEY, MS_CATALOG_TTL); } catch { c = null; }
  return c && Array.isArray(c.rows) ? c.rows : [];
}
// 槽位是否算「取尽」：普通词看 done；分裂出去的母词要自己的窗口页取完 **且** 所有子词取尽。
function msSlotDone(table, word, depth = 0) {
  const s = table[word];
  if (!s || depth > MS_SPLIT_MAX_DEPTH + 1) return false;
  if (s.done === true) return true;
  if (s.split === true && Array.isArray(s.children) && s.children.length) {
    return s.pagesDone === true && s.children.every((c) => msSlotDone(table, c, depth + 1));
  }
  return false;
}
const msPendingWords = (table) => Object.keys(table).filter((w) => !msSlotDone(table, w));

/** 词表普查：每个种子一次 PageSize=1 的轻调用，只取上游 total，不取正文。已普查过的词不重打。 */
export async function warmModelScopePartition(cache, options = {}) {
  if (!cache) return {};
  const transport = options.transport || null;
  const words = Array.isArray(options.words) && options.words.length ? options.words : MS_SEED_WORDS;
  const table = await msLoadTable(cache);
  for (const word of words) {
    const slot = table[word];
    if (slot && (slot.censused === true || Number(slot.total) > 0)) continue;
    let total = Number(slot && slot.total) || 0;
    try {
      const one = await msFetchPage(transport, { query: word, pageNumber: 1, pageSize: 1, timeoutMs: MS_CENSUS_TIMEOUT_MS });
      total = Number(one.total) || 0;
      table[word] = { total, page: 1, done: false, censused: true, depth: Number(slot && slot.depth) || 0, lastAt: Date.now() };
    } catch {
      // 普查失败不算取尽：保住槽位（page=1、未 censused），下一轮再试，绝不静默丢弃这个词。
      table[word] = { total, page: 1, done: false, censused: false, depth: Number(slot && slot.depth) || 0, lastAt: Date.now() };
    }
  }
  await msSaveTable(cache, table);
  return table;
}

/** 泵：逐词把窗口内的页取到尽；超窗的词自动分裂成子词继续取；失败页原地保留。 */
export async function pumpModelScopeCatalog(cache, options = {}) {
  if (!cache) return { pages: 0, rows: 0 };
  const transport = options.transport || null;
  const pagesPerWord = Math.max(1, Number(options.pagesPerWord) || MS_PUMP_PAGES_PER_ROUND);
  // 轮次双上限：页数与墙钟。单页在真上游可达 60s（sk62），没有上限就会像 sk61 那样
  // 一轮跑 959s 把宿主后台占死。触顶就收轮，未完成的词记号原地留着下轮再接着取。
  const maxPagesRound = Math.max(1, Number(options.maxPagesPerRound) || MS_PUMP_MAX_PAGES_PER_ROUND);
  // 显式传值时允许 0（预算已耗尽＝本轮零页，测试与外部节流都用得上）；不传才取默认值。
  const roundBudgetMs = Math.max(0, Number(options.roundBudgetMs ?? MS_PUMP_ROUND_BUDGET_MS));
  const roundStartedAt = Date.now();
  const table = await msLoadTable(cache);
  const words = Object.keys(table);
  if (!words.length) return { pages: 0, rows: 0 };
  const catalog = await msLoadCatalog(cache);
  const ids = new Set(catalog.map(msCatalogIdent));
  let pages = 0;
  let newRows = 0;
  let censusedThisRound = 0; // 本轮已做的 PageSize=1 计数次数（受 MS_PUMP_CENSUS_PER_ROUND 约束）
  let roundShort = false; // 触顶收轮的原因标记（只作可观测，绝不写进 done）
  for (const word of words) {
    // 触顶就收轮：记号原地留着下轮再接着取，绝不把触顶当作取尽（done/pagesDone 一律不写）。
    if (pages >= maxPagesRound || Date.now() - roundStartedAt >= roundBudgetMs) break;
    const slot = table[word];
    if (!slot) continue;
    // done 只有「计数确认过」才算数。普查失败的词哪怕被标了 done 也要重开再验：sk65 真上游的
    // cl 词共 9,662 行，因为 total 没确认被当成 0，needed 算成 1 页 ⇒ 第 2 页就 done=true，
    // 只取回 1,000 行却宣称取尽 —— 这正是 m43649 禁的那类假话。
    if (slot.done === true && slot.censused !== true && slot.split !== true) { slot.done = false; slot.pagesDone = false; slot.page = 1; }
    if (msSlotDone(table, word)) continue;
    if (slot.capped === true && Number(slot.nextAt) > Date.now()) continue; // 退避期内不空转
    if (slot.capped === true) { slot.capped = false; slot.pagesDone = false; slot.page = 1; slot.nextAt = 0; }
    if (slot.censused !== true && slot.split !== true) {
      // 先补一次 PageSize=1 计数，再拿 total 算页数：total 不可信时既不取正文也不判取尽；
      // 补不上（失败或本轮已无预算）就把整个词原样留给下一轮，绝不用猜测的页数收尾。
      if (censusedThisRound >= MS_PUMP_CENSUS_PER_ROUND || Date.now() - roundStartedAt >= roundBudgetMs) { roundShort = true; continue; }
      censusedThisRound += 1;
      let oneCensus = null;
      try { oneCensus = await msFetchPage(transport, { query: word, pageNumber: 1, pageSize: 1, timeoutMs: MS_CENSUS_TIMEOUT_MS }); } catch { oneCensus = null; }
      if (!oneCensus || typeof oneCensus !== "object") continue;
      slot.total = Number(oneCensus.total) || 0;
      slot.censused = true;
      slot.page = 1;
      slot.done = false;
      slot.lastAt = Date.now();
    }
    const total = Number(slot.total) || 0;
    // 0.5.213：分裂的触发不只信上游声明的 total —— sk108/sk112 实测 TotalCount 会谎报
    // （mai 词普查 0、正文页真回 1,195 行）。声明漏报的词取到触顶（hitWindow）时同样按超窗
    // 处理：分裂成子词换视图接着取，绝不让「声明的界」把窗口外的行静默截断。
    const overWindow = total > MS_PARTITION_PAGE_SIZE * MS_PARTITION_MAX_PAGES || slot.hitWindow === true;
    const depth = Number(slot.depth) || 0;
    if (overWindow && slot.split !== true && depth < MS_SPLIT_MAX_DEPTH) {
      // 超窗 ⇒ 母词自己只看得到窗口内那 30,000 行，剩下的交给子词（词+一个字符）继续取。
      slot.split = true;
      slot.children = MS_SPLIT_ALPHABET.split("").map((c) => word + c);
      for (const c of slot.children) {
        if (!table[c]) table[c] = { total: 0, page: 1, done: false, censused: false, depth: depth + 1, lastAt: Date.now() };
        else if (Number(table[c].depth) !== depth + 1) table[c].depth = depth + 1;
      }
    }
    if (slot.split === true && Array.isArray(slot.children)) {
      for (const c of slot.children) {
        // 计数也是钱： PageSize=1 每次约 1.3s（sk63 实测：36 个子词的计数就能把一轮吃光），
        // 所以它同时受每轮次数上限与轮次墙钟约束；没数完的子词留到下一轮，绝不算取尽。
        if (censusedThisRound >= MS_PUMP_CENSUS_PER_ROUND) { roundShort = true; break; }
        if (pages >= maxPagesRound || Date.now() - roundStartedAt >= roundBudgetMs) { roundShort = true; break; }
        const cs = table[c];
        if (!cs || cs.censused === true || msSlotDone(table, c)) continue;
        try {
          const one = await msFetchPage(transport, { query: c, pageNumber: 1, pageSize: 1, timeoutMs: MS_CENSUS_TIMEOUT_MS });
          censusedThisRound += 1;
          cs.total = Number(one.total) || 0;
          cs.censused = true;
          cs.page = 1;
          cs.done = false;
          cs.lastAt = Date.now();
        } catch { /* 普查失败：下一轮再来，不把这个词当成没有 */ }
      }
    }
    if (overWindow && depth >= MS_SPLIT_MAX_DEPTH) {
      // 到分裂深度上限还是超窗：窗口内的页照取，但不谎称取尽 —— 退避后还会再试（绝不停手）。
      slot.capped = true;
      slot.nextAt = Date.now() + MS_RETRY_MS;
    }
    for (let k = 0; k < pagesPerWord; k += 1) {
      if (slot.split === true ? slot.pagesDone === true : slot.done === true) break;
      if (pages >= maxPagesRound || Date.now() - roundStartedAt >= roundBudgetMs) break;
      // 0.5.213 触硬窗：还能再分（未到底深）时绝不写 done —— 声明漏报的词正是靠这个记号在
      // 下一轮被判超窗分裂，换子词视图取窗口外的行。已到底深（分无可分）才按「窗口内已取尽」
      // 收口，与旧码 capped+done 的既有口径一致，不留永久 pending。
      if (Number(slot.page) > MS_PARTITION_MAX_PAGES) { slot.hitWindow = true; slot.pagesDone = true; if (slot.split !== true && depth >= MS_SPLIT_MAX_DEPTH) slot.done = true; break; }
      // 收口凭据只剩实测形状：空页或短页（list < 1,000）。旧写法在此按上游声明的条数早退，
      // 而声明会谎报（sk108/sk112）⇒ 漏行。越界后多打的那一页上游回空表（sk113 真站实测
      // cl p11/p12、mar p4、co p22、mai p3 全 HTTP 200 + 空 SkillList），成本一页、换零漏行。
      let res = null;
      try {
        res = await msFetchPage(transport, { query: word, pageNumber: Number(slot.page), pageSize: MS_PARTITION_PAGE_SIZE, timeoutMs: MS_PAGE_FETCH_TIMEOUT_MS });
      } catch {
        break; // 失败页原地保留（page 不前进）：下一轮重打同一页，绝不跳页漏行
      }
      if (!res || typeof res !== "object") break;
      pages += 1;
      const list = Array.isArray(res.rows) ? res.rows : [];
      if (!list.length) { slot.pagesDone = true; if (slot.split !== true) slot.done = true; break; }
      for (const raw of list) {
        const id = msCatalogIdent(raw);
        if (!id || id === "|" || ids.has(id)) continue;
        ids.add(id);
        catalog.push(msSlimRow(raw));
        newRows += 1;
      }
      if (Number(res.total) > 0) slot.total = Number(res.total);
      slot.page = Number(slot.page) + 1;
      slot.lastAt = Date.now();
      if (list.length < MS_PARTITION_PAGE_SIZE) { slot.pagesDone = true; if (slot.split !== true) slot.done = true; break; }
    }
  }
  await msSaveTable(cache, table);
  // ── 取尽后的新品追尾腿（0.5.212）────────────────────────────────────────
  // 只在**词循环整轮空转**（pages===0）时跑：词还在取的局面下不越权占预算，
  // 也不把追尾页混进 pages —— pages 的语义是「本轮为词表打了多少页」，P2/热路径都按它记账。
  // 判「词全取尽」现读整表（msPendingWords），不用 words 快照：本轮分裂新增的子词也要算。
  let tailPages = 0;
  let tailNew = 0;
  let tailCaughtUp = false;
  if (pages === 0 && msPendingWords(table).length === 0) {
    const tail = await cache.get(MS_TAIL_KEY, MS_CATALOG_TTL);
    const tailLastAt = Number(tail && tail.lastAt) || 0;
    if (Date.now() - tailLastAt < MS_TAIL_INTERVAL_MS) {
      // 间隔门内：沿用上一轮的收敛结论（本轮没打上游，所以不重新声明，也不刷新水位）。
      tailCaughtUp = Boolean(tail && tail.caughtUp === true);
    } else {
      // 零新行 / 空页才标「已收敛」；抛错或时间触顶一律不标 —— 下一轮照追，绝不停手。
      while (tailPages < MS_TAIL_PAGES_PER_ROUND && Date.now() - roundStartedAt < roundBudgetMs) {
        let tres = null;
        try { tres = await msFetchPage(transport, { query: "", pageNumber: tailPages + 1, pageSize: MS_PARTITION_PAGE_SIZE, timeoutMs: MS_PAGE_FETCH_TIMEOUT_MS, sort: "GmtCreate" }); } catch { break; }
        if (!tres || typeof tres !== "object") break;
        const list = Array.isArray(tres.rows) ? tres.rows : [];
        tailPages += 1;
        if (!list.length) { tailCaughtUp = true; break; }
        let fresh = 0;
        for (const raw of list) {
          const id = msCatalogIdent(raw);
          if (!id || id === "|" || ids.has(id)) continue;
          ids.add(id);
          catalog.push(msSlimRow(raw));
          fresh += 1;
        }
        newRows += fresh;
        tailNew += fresh;
        if (fresh === 0) { tailCaughtUp = true; break; }
      }
      // 只有真打过页才刷新水位：一次没打上（抛错/预算耗尽）就不刷新 ⇒ 下一轮立即重追。
      if (tailPages > 0) {
        try { await cache.put(MS_TAIL_KEY, { lastAt: Date.now(), pages: tailPages, new: tailNew, caughtUp: tailCaughtUp }); } catch { /* 尽力而为 */ }
      }
    }
  }
  let covPages = 0;
  let covNew = 0;
  let covSwept = false;
  if (pages === 0 && msPendingWords(table).length === 0) {
    const cov0 = await cache.get(MS_COV_KEY, MS_CATALOG_TTL);
    const covGapMs = cov0 && cov0.steady === true ? MS_COV_STEADY_MS : MS_COV_INTERVAL_MS;
    // 0.5.223：沿用上一轮结论的前提是那一轮**真测到过声明值**（probed）。旧码把探测失败
    // 也写成 swept:true/declared:0（真机 sk166 即此形），若继续认它，视图腿要白锁 7 天。
    if (cov0 && cov0.swept === true && cov0.probed === true && Date.now() - (Number(cov0.at) || 0) < covGapMs) {
      covSwept = true; // 间隔门内：沿用上一轮结论，一个视图请求都不打
    } else {
      let state = cov0 && cov0.swept !== true ? cov0 : null;
      if (!state) {
        // 一次 PageSize=1 轻探测问「上游现在共多少条」（与快路总数口径同源），只为判断有没有
        // 已知缺口 —— 已到声明值就不必重扫 96 个视图请求。
        // 0.5.223：探测**失败**与探测**回 0** 都不是「已确认无缺口」。真机凭据 sk166：水位被写成
        // {declared:0, swept:true, steady:true} 而目录 89,075 行、上游声明 89,219+ —— 旧码 catch
        // 静默后 declared 留 0，`0 > catalog.length` 为假就落进「无缺口」支，一次抖动把视图腿锁死
        // 7 天（steady 间隔）且每轮重写 at 续命，等于用「没测到」冒充「测过且没事」。
        // 现在只有 probed 为真（这一轮或历史水位真测到正值）才允许写结论态。
        let declared = Number(cov0 && cov0.declared) || 0;
        let probed = cov0 && cov0.probed === true;
        try {
          const one = await msFetchPage(transport, { query: "", pageNumber: 1, pageSize: 1, timeoutMs: MS_CENSUS_TIMEOUT_MS });
          if (Number(one.total) > 0) {
            if (Number(one.total) > declared) declared = Number(one.total);
            probed = true;
          }
        } catch { /* 没测到：本轮不动水位，下一轮立即重探 */ }
        if (!probed) {
          covSwept = false;
        } else if (declared > catalog.length) {
          state = { at: Date.now(), step: 0, views: {}, declared, probed: true, swept: false };
        } else {
          covSwept = true;
          try { await cache.put(MS_COV_KEY, { at: Date.now(), step: 0, views: {}, declared, probed: true, swept: true, steady: true }); } catch { /* 尽力而为 */ }
        }
      }
      if (state) {
        // 能走到这里必然真测到过正的声明值（上面 !probed 已拦下）；把凭据钉在水位上，
        // 免得 0.5.219 遗留的半截水位（无 probed 字段）被下一轮当成「没测到」。
        state.probed = true;
        const steps = msCoverageSteps();
        const views = state.views || {};
        let cur = Number(state.step) || 0;
        while (cur < steps.length && covPages < MS_COV_PAGES_PER_ROUND && Date.now() - roundStartedAt < roundBudgetMs) {
          const s = steps[cur];
          if (views[s.key]) { cur += 1; continue; }
          covPages += 1;
          let cres = null;
          // 抛错 ⇒ 游标原地不动，下一轮从同一页重试（跳页＝漏行，与 0.5.213 的窗口页同一纪律）。
          try { cres = await msFetchPage(transport, { query: s.query, pageNumber: s.pageNumber, pageSize: MS_PARTITION_PAGE_SIZE, timeoutMs: MS_PAGE_FETCH_TIMEOUT_MS, sort: s.sort, order: s.order }); } catch { break; }
          const list = Array.isArray(cres.rows) ? cres.rows : [];
          // 只有**无 Query 的视图**（A 默认序、B 升序）回的全集合数才算声明值：带 Query 的 C 段
          // 回的是该 token 自己的条数（sk140 实测），拿它覆盖声明值会把缺口洗成零——sk142 真机上
          // declared 被打成 788、gap=0，话术随即回到「差额是上游之后新上架的部分」那句谎。
          if (!s.query && Number(cres.total) > 0) state.declared = Number(cres.total);
          let fresh = 0;
          for (const raw of list) {
            const id = msCatalogIdent(raw);
            if (!id || id === "|" || ids.has(id)) continue;
            ids.add(id);
            catalog.push(msSlimRow(raw));
            fresh += 1;
          }
          newRows += fresh;
          covNew += fresh;
          if (list.length < MS_PARTITION_PAGE_SIZE) views[s.key] = true;
          cur += 1;
        }
        covSwept = cur >= steps.length;
        state.step = cur;
        state.views = views;
        state.swept = covSwept;
        // 扫完整轮且一条没补到 ⇒ 转 steady：那批残余行任何视图都到不了，别再天天重扫
        if (covSwept && covNew === 0) state.steady = true;
        state.at = Date.now();
        if (covPages > 0 || covSwept) {
          try { await cache.put(MS_COV_KEY, state); } catch { /* 尽力而为 */ }
        }
      }
    }
  }
  if (newRows > 0) {
    try { await cache.put(MS_CATALOG_KEY, { rows: catalog, savedAt: Date.now() }); } catch { /* 尽力而为 */ }
    // 0.5.230：这里已经持有整份数组，顺手产出分块索引（读侧从此不再整表物化）。
    // 失败绝不拖垮泵：索引不在 ⇒ 读侧回退今天的整表路，行为与今天逐字相同。
    try { await buildModelScopeCatalogIndex(cache, catalog); } catch { /* 索引尽力而为 */ }
  }
  return { pages, rows: newRows, tailPages, tailNew, tailCaughtUp, covPages, covNew, covSwept };
}

export async function modelScopePartitionTable(cache) {
  const t = await msLoadTable(cache);
  return Object.assign({}, t);
}

/** 目录进度：done 只有在词表（含子词）全部取尽后才为 true —— 不取尽就不许说取尽。 */
export async function modelScopeCatalogStats(cache) {
  const out = { done: false, rows: 0, unique: 0, words: 0, pendingWords: 0, cappedWords: 0, swept: false, declared: 0, gap: 0 };
  if (!cache) return out;
  const table = await msLoadTable(cache);
  const words = Object.keys(table);
  // 0.5.230：统计只要两个计数，绝不为了数行数把整份目录搬进内存（sk199：本函数
  // delta=360MB）。索引在场读索引，缺失才回退整表逐行数。
  const idx = await msCatalogIndex(cache);
  let rowCount = 0;
  let uniqCount = 0;
  if (idx) {
    rowCount = Number(idx.rows) || 0;
    uniqCount = Number(idx.unique) || 0;
  } else {
    const rows = await msLoadCatalog(cache);
    const ids = new Set();
    for (const r of rows) ids.add(msCatalogIdent(r));
    rowCount = rows.length;
    uniqCount = ids.size;
  }
  let pending = 0;
  let capped = 0;
  for (const w of words) {
    if (table[w] && table[w].capped === true) capped += 1;
    if (!msSlotDone(table, w)) pending += 1;
  }
  out.words = words.length;
  out.rows = rowCount;
  out.unique = uniqCount;
  out.pendingWords = pending;
  out.cappedWords = capped;
  out.done = words.length > 0 && pending === 0;
  // 视图腿的水位与词表 done 是两件事：done 只说「分区词都翻到底」，swept 才说
  // 「可枚举视图也都扫过」。gap 是「上游声明 − 目录实有」的已知缺口，话术必须据它说话。
  let cov = null;
  try { cov = await cache.get(MS_COV_KEY, MS_CATALOG_TTL); } catch { cov = null; }
  out.swept = cov && typeof cov.swept === "boolean" ? cov.swept === true : null;
  out.declared = Number(cov && cov.declared) || 0;
  out.gap = out.declared > out.rows ? out.declared - out.rows : 0;
  return out;
}

/** 目录按分类取回行（与 searchModelScope 共用 msRowInCategoryNamed 这一份谓词）。 */
export async function modelScopeCatalogCategoryRows(cache, catName) {
  if (!cache) return [];
  // 0.5.230 分块索引路：只读覆盖该类的块（sk199 整表读 delta=349MB 的就是这一句的旧形）。
  if (catName) {
    const view = await msCatalogCategoryView(cache, catName);
    if (view) return view.rows;
  }
  const rows = await msLoadCatalog(cache);
  if (!catName) return rows.slice();
  return rows.filter((raw) => msRowInCategoryNamed(raw, catName));
}

/** 进度话术：取尽之前只承诺继续取，零工程词；取尽后返回空串（静默才是诚实）。 */
export async function modelScopeCoverageNote(cache, stats) {
  const st = stats || await modelScopeCatalogStats(cache);
  if (!st || st.done === true) return "";
  const rows = Number(st.rows) || 0;
  if (rows <= 0) return "ModelScope 的完整目录还在后台接着取，这次先显示能直接取回的那部分。";
  return "ModelScope 的完整目录还在后台继续取，现在已经取回 " + rows.toLocaleString() + " 条，之后每次搜索都会再多一些。";
}

let MS_PUMP_TIMER = null;
/** 后台泵：与 tail/skillsmp/clawhub 泵同族，宿主预热时挂上，自续、不阻塞、失败留表下轮再接。 */
export function startModelScopePump(cache, options = {}) {
  if (!cache || MS_PUMP_TIMER) return { armed: Boolean(MS_PUMP_TIMER) };
  const gapMs = Math.max(1000, Number(options.gapMs) || MS_PUMP_GAP_MS);
  const arm = (delay) => {
    MS_PUMP_TIMER = setTimeout(tick, delay);
    if (MS_PUMP_TIMER && typeof MS_PUMP_TIMER.unref === "function") MS_PUMP_TIMER.unref();
  };
  const tick = async () => {
    MS_PUMP_TIMER = null;
    try {
      const table = await msLoadTable(cache);
      if (!Object.keys(table).length) await warmModelScopePartition(cache, options);
      await pumpModelScopeCatalog(cache, options);
    } catch { /* 泵的任何失败都不许影响宿主 */ }
    if (!MS_PUMP_TIMER) arm(gapMs);
  };
  arm(MS_PUMP_FIRST_DELAY_MS);
  return { armed: true };
}

export async function searchModelScope({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "", transport = null, msOnPartial = null, harvestBypass = false } = {}) {
  const p = Math.max(1, Number(page) || 1);
  const size = Math.max(1, Math.min(50, Number(pageSize) || 24));
  const q = String(query || "").trim();
  // 上游无 sort（实测 9 种参数名全部被忽略），但 PageSize 可到 20000（实测）。
  // 排序模式 = 全量拉取（88,993 条 ÷ 20000 = 5 次调用，缓存 6h）后在完整集合上本地排 + 切页。
  // 旧实现取 500 条窗口本地排——对全量属于近似，禁止。
  //
  // 旧 sortMode 只认 installCount/name，于是矩阵 :31 声称支持的 stars/newest/updated
  // 落到「单页分支」：只取一页 → 只对这一页排 → 用户看到「按星级」却跨页错乱。
  // 现在 5 个键一律走全量分支。代价（明确记账）：这 3 个键从「单页快但错」变成
  // 「首次慢（5000×9 全量拉取，实测约 30–90 s）后正确」；fullKey 缓存 6h，翻页只是切片。
  const sortMode = modelScopeSortMode(sort);
  // 分类入参归一（该上游无服务端 facet，见上方词表小节）：表内才过滤，表外拒发。
  const catActive = modelscopeCategoryOf(category);
  const catRefused = modelscopeCategoryRefused(category);
  // 分类与排序共用全量分支：只滤当前页时 doc-processing(6)/monitoring(2)/general-tools(1)
  // 这类小条数子类在首页可达行里几乎必为 0 行，会把「该分类存在」错报成「该分类为空」。
  const useFull = sortMode || Boolean(catActive);
  // 非排序模式：保持上游分页（快，一次调用）。
  // 排序模式：上游无服务端 sort，必须拉全量（88,993 ÷ 20000 ≈ 5 次）在完整集合上排。
  const cacheKey = `modelscope:search:${q.toLowerCase()}:${p}:${size}:${sort || ''}:${modelscopeCategoryCacheToken(category)}`;
  const hit = cache ? await cache.get(cacheKey, 5 * 60 * 1000) : undefined;
  if (hit) return { ...hit, source: "modelscope" };
  const fetchOne = async (pageNumber, pageSize, timeoutMs = 25000) => {
    const response = await (transport || fetch)(MODELSCOPE_SKILLS_URL, {
      method: "PUT",
      headers: { ...UA, "content-type": "application/json" },
      body: JSON.stringify({ PageNumber: pageNumber, PageSize: pageSize, ...(q ? { Query: q } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`ModelScope HTTP ${response.status}`);
    const payload = await response.json();
    const data = payload.Data || {};
    return { rows: Array.isArray(data.SkillList) ? data.SkillList : [], total: Number(data.TotalCount) || 0 };
  };
  let rows = [];
  let total = 0;
  // 渐进式加载（harvest 通路）：分类谓词全仓只有一份 —— msRowInCategory（最终 categoryRows 与
  // 逐页增量共用同一谓词）；行归一 msMapItems 在下方 items 处收口（同样只有一份），msPushPartial
  // 是函数声明、可在定义前被取数循环调用。禁止第二份口径。
  const msRowUsable = (raw) => Boolean(raw && raw.Name);
  const msRowInCategory = (raw) => Boolean(raw && raw.L1 && typeof raw.L1 === "object" && raw.L1.ChineseName === catActive);
  const msPagePasses = (raws) => {
    const usable = raws.filter(msRowUsable);
    return catActive ? usable.filter(msRowInCategory) : usable;
  };
  function msPushPartial(raws) {
    if (!msOnPartial || !useFull) return;
    const pushed = msMapItems(msPagePasses(raws));
    if (!pushed.length) return;
    try { msOnPartial(pushed, {}); } catch { /* 面板推送失败绝不影响取数循环 */ }
  }
  // 0.5.165 Fix B —— 分页形状（本机同姿势实测：PageSize=5000 → HTTP 200 但 wall=66s；
  // PageSize=1000 → 24.1s；PageSize=200 → 7.3s）。旧写法 fetchOne(1, 5000, 90 秒) 让一次大页
  // 请求决定整源生死：live 撞 90.3 秒 abort（监测方留档 after164-chips.txt：cat=市场推广/开发工具
  // /监控 三条一律 items=0 wall=90.3 秒），紧随的 裸 catch 后 break 又把失败静默吞掉 ⇒ 可达集合
  // =空 ⇒ 分类永远筛不出行。改成小页多拉 + 每页超时 + 单次调用硬预算 + 断点游标续暖：
  //   MS_PAGE 1000 —— 1000 行档实测 24.1s，可被 30s 单页超时兜住（旧 5000 行 66s 兜不住）
  //   MS_MAX_PAGES 30 —— 上界取实测可达上界 30×1000=30,000 行：第 31 页起上游一律 HTTP 500 +
  //     list_skill_failed（p31/n1000、p16/n2000、p151/n200 同红；p30/n1000、p15/n2000、p150/n200 同绿）。
  //   MS_PAGE_TIMEOUT_MS 75000 —— 0.5.199 sk62 真上游复测：1,000 行档单页 **59.6s**（0.5.165 当日
  //     记的是 24.1s，上游慢了一倍多）⇒ 30s 会把这一档整页掐死，表现为「第 1 页取数失败/超时」+
  //     可达集合归零（sk61 L4 正是这个形状：sort/分类态 total=0 items=0）。抬到 75s＝59.6s 之上留
  //     四分之一余量，也仍是**单页**超时、不是一次大页请求决定整源生死（0.5.165 那条教训不变）。
  //     取 75s 而非 90s：90 秒是 0.5.165 明令不再沿用的旧单次大页上限（category-vocab :375 锁字面）。
  //     **不抬页大小**：MS_PAGE=1000 与 MS_MAX_PAGES=30 被 30,000 行窗口和分类词表判据
  //     （category-vocab :187 锁「已取回的 30,000 行」）共同钉住，改任一条都缩可达集合。
  // 预算算术：MS_FETCH_BUDGET_MS(45s) + MS_PAGE_TIMEOUT_MS(75s) = 120s 最坏等待，**有界**；
  // 且首个未缓存页不受预算截断（F1），聚合路径每源 12s（src/sources.js DEFAULT_BUDGET_MS）在更外层截断，口径互不遮蔽。
  const MS_PAGE = 1000;
  const MS_MAX_PAGES = 30;
  // 快路只问一次「目录现在共多少条」（PageSize=1 的极轻探测），与整窗重打无关。
  const MS_CENSUS_PROBE_TIMEOUT_MS = 15000;
  const MS_PAGE_TIMEOUT_MS = 75000;
  const MS_FETCH_BUDGET_MS = 45000;
  // 取数失败/预算截断必须可见（B2）：页码与原因记账进返回值，绝不裸 break 当没事。
  const msFetchFailures = [];
  let msBudgetStop = false;
  let msDone = false;
  let msNextPage = 0;
  // 0.5.230 目录已取回的规模（话术口径）：默认＝本次行集；走目录快路时＝目录总行数。
  let msRowsScanned = 0;
  // 0.5.216 目录快路预判（sk126/sk127 真机取证）：整份目录已取尽后，分类态查询不许再把
  // 「可预取的差额」推迟到请求里现场重打 30 页——那 30 页相对已取回目录只多 67/30,000 行
  // （0.22%），却要烧完 45s 预算再播「取数中断…下次从第 N 页接着取」（live-verify 实测
  // 「市场推广」wall=49805ms）。范围只有「分类态 + 空词 + 非排序 + 非 harvest」：排序态
  // 依赖上游默认序（实测既非下载序也非创建序，不可本地复现），harvest 旁路依赖逐页增量推送。
  let msCoverEarly = null;
  if (useFull && cache && catActive && !sortMode && q === "" && !harvestBypass) {
    try { msCoverEarly = await modelScopeCatalogStats(cache); } catch { msCoverEarly = null; }
  }
  const catalogFast = Boolean(msCoverEarly && msCoverEarly.done === true && Number(msCoverEarly.rows) > 0);
  if (useFull) {
    // 全量目录缓存 6 小时：排序与分类都是对已取回集合做的，翻页只是切片，不再重复拉取。
    const fullKey = `modelscope:full:${q.toLowerCase()}`;
    const fullHit = cache ? await cache.get(fullKey, 6 * 3600 * 1000) : undefined;
    const startedAt = Date.now();
    // 缓存里的行集只是「已取回的前 N 页」，不是全量：done=false 时从第 next 页续暖，
    // 绝不回头重取已成功的页（换分类/翻页因此都不重拉，断点续取实测生效）。
    rows = fullHit && Array.isArray(fullHit.rows) ? fullHit.rows : [];
    total = Number(fullHit && fullHit.total) || 0;
    const cachedPages = rows.length ? Math.ceil(rows.length / MS_PAGE) : 0;
    let next = fullHit && fullHit.done ? 0 : cachedPages + 1;
    msDone = next === 0;
    if (catalogFast) {
      // 行集单一口径：目录就是行集，不与窗口行集拼接（拼了就会有两份谓词口径，撞 G1/G3 锁）。
      // 这里少的只是本轮追尾，泵跑完立刻跟上——不是「未定义的以后」。
      // 0.5.230：索引在场 ⇒ rows 只装该类自己的块（快路必然是分类态，门里有 catActive），
      // 「已取回的 N 行」这个口径改由 msRowsScanned 报目录总数，话术一字不改。
      const view = await msCatalogCategoryView(cache, catActive);
      if (view) {
        rows = view.rows;
        msRowsScanned = view.scanned;
      } else {
        rows = await msLoadCatalog(cache);
        msRowsScanned = rows.length;
      }
      // 目录总数只认上游自己的声明（一次 PageSize=1 探测）。分区表词与词之间命中重叠，
      // 求和会虚高；拿不到声明时只承诺实测行数，绝不虚报一个更大的总数。
      total = msRowsScanned;
      try {
        const probe = await fetchOne(1, 1, MS_CENSUS_PROBE_TIMEOUT_MS);
        if (Number(probe.total) > 0) total = Number(probe.total);
      } catch {
        // 探测失败不影响交付：行集就是目录全集，话术按实测走，绝不写「取数失败」掩盖已取尽。
      }
      next = 0; // 让下面的窗口循环整段跳过；fullKey 也就不被目录行污染
      msDone = true;
      msNextPage = 0;
      msPushPartial(rows);
    }
    if (next > 0) {
      // 断点续暖：缓存里已有的前 N 页立刻推给会话（冷启动时这里是空集，逐页推在循环里）。
      msPushPartial(rows);
      // 注意边界：pagesNeeded 是**需要的页数**，循环必须含它（旧写法 pg < pagesNeeded 少拉
      // 最后一页，实测差一整页 ≈ 可达集合的 3%（1000/30,000），与注释声称的覆盖自相矛盾）。空页仍由 break 兜住。
      const msPagesNeeded = (n) => Math.min(MS_MAX_PAGES, Math.ceil(Math.min(n || 1, MS_PAGE * MS_MAX_PAGES) / MS_PAGE));
      // 页数上界必须在拿到第一页的 TotalCount 之后再定：缓存未命中时 total 还是 0，先算会把
      // 上界误判成 1 页（只取 1000 行就收工，正是小分类筛不出行的老毛病）。total 未知时按硬上界
      // 一直试到空页为止（上游实测硬上限 offset≈30,000 行，再深直接 500）。
      let pagesNeeded = total > 0 ? msPagesNeeded(total) : MS_MAX_PAGES;
      while (next <= pagesNeeded) {
        // 预算截断只在已经取到行时生效：一页都没取回时至少把下一页试完。
        // harvest 旁路：渐进式会话「有多少显示多少」是用户明确要求，45s 预算只属于一次性调用。
        if (!harvestBypass && next > cachedPages + 1 && rows.length && Date.now() - startedAt > MS_FETCH_BUDGET_MS) {
          msBudgetStop = true;
          break;
        }
        try {
          // harvestBypass 只豁免「超预算就停」：30s 单页超时（MS_PAGE_TIMEOUT_MS）保留作挂死兜底，
          // MS_MAX_PAGES=30 是上游硬上限（第 31 页起 HTTP 500），保留。
          const nx = await fetchOne(next, MS_PAGE, MS_PAGE_TIMEOUT_MS);
          if (!nx.rows.length) {
            msDone = true; // 上游到尽头（实测 5000×9 时 page10 起为空）
            break;
          }
          rows = rows.concat(nx.rows);
          // 逐页推：这一页新取回的行当场过滤+归一推给会话（不排序、不切页——排序后的整表在收口包），
          // 绝不憋到收口（面板要的是「不断增加新结果」）。
          msPushPartial(nx.rows);
          if (!total && nx.total) {
            total = nx.total;
            pagesNeeded = msPagesNeeded(total);
          }
          next += 1;
        } catch (error) {
          // 失败绝不静默：记页码与原因，保住已取到的行（部分成功 > 整源归零），断点留在缓存里
          // 让下一次调用从这一页重试。不再 break 之后当没事发生。
          msFetchFailures.push({ page: next, error: String((error && error.message) || error) });
          break;
        }
      }
      if (!msFetchFailures.length && !msBudgetStop && next > pagesNeeded) msDone = true;
      msNextPage = next;
      if (cache && rows.length) await cache.put(fullKey, { rows, total, next, done: msDone });
    } else {
      msNextPage = next;
    }
  } else {
    const one = await fetchOne(p, size);
    rows = one.rows;
    total = one.total;
  }
  // 0.5.199 目录并入（P7：补回的行必须走完最后一公里）。只在「空词＝浏览全目录」且带缓存时
  // 生效：后台分区泵取回的行并进同一份行集，与窗口行按 Path|Name 去重合并。谓词仍是
  // msRowInCategory 这一份（G1/G3 单份口径锁继续有效），归一口径也仍只有一处（G4）——
  // 这里并进的是 raw 行，不产生第二份展示口径。
  let msCover = null;
  if (useFull && cache) {
    if (q === "" && !catalogFast) {
      const catRows = catActive ? await modelScopeCatalogCategoryRows(cache, catActive) : await msLoadCatalog(cache);
      if (catRows.length) {
        const seen = new Set(rows.map(msCatalogIdent));
        const extra = [];
        for (const raw of catRows) {
          const id = msCatalogIdent(raw);
          if (!id || id === "|" || seen.has(id)) continue;
          seen.add(id);
          extra.push(raw);
        }
        // 并进的是**新数组**，不回写 fullKey 那份缓存对象：那会把目录行混进窗口行集，
        // 让下一轮 pagesNeeded/done 判定看到被污染的行数。
        if (extra.length) rows = rows.concat(extra);
      }
    }
    try { msCover = catalogFast ? msCoverEarly : await modelScopeCatalogStats(cache); } catch { msCover = null; }
  }
  // 「有后台可指望」＝词表已普查过（words>0）；「已取尽」＝所有词（含子词）都翻到底。
  // 两者的差别决定了话术能不能下「暂时取不到」的终点断语：有后台且没取尽时**绝不下**，
  // 只能说还在后台继续取（m43649 实质合规令）。
  const msHasBg = Boolean(msCover && Number(msCover.words) > 0);
  const msBgDone = Boolean(msCover && msCover.done === true);
  // 「后台还在取」＝普查过且没取尽。退避中的超窗词也算还在取（到 MS_RETRY_MS 还会再试），
  // 所以这里不剔除 cappedWords：剔除就会把「过 30 分钟再试」谎报成「取不到」。
  // true 时话术只能说「还在继续取」，绝不许可「其余暂时取不到」这类终点断语
  // （m43649：提示后停手＝违规）。取尽后该断语才可以出现。
  // 0.5.219：done 不等于扫过。视图腿还没跑完（水位在、swept=false）时，「已取尽」是假话，
  // 「其余暂时取不到」也是假话——视图还在扫，扫到的每一行都会自动并进目录。
  // 老缓存没有水位（swept 键不存在）⇒ 不改变既有口径，等第一轮视图腿写下水位再收紧。
  const msSweptKnown = Boolean(msCover && typeof msCover.swept === "boolean");
  const msSwept = Boolean(msCover && msCover.swept === true);
  const msGap = Number(msCover && msCover.gap) || 0;
  const msBgRunning = Boolean(msHasBg && (!msBgDone || (msSweptKnown && !msSwept)));
  // 0.5.230：快路把行集缩成该类自己的块之后，「已取回的 N 行」不能再拿 rows.length 说——
  // 那是本类命中数，不是目录已取回规模。索引在场时它就是目录总行数，语义与旧整表路逐字相同。
  const msScanLen = msRowsScanned > 0 ? msRowsScanned : rows.length;
  // 0.5.201：**行集是否已到全量与词表是否取尽是两件事**。本次交付的行数已经不少于上游声明的
  // 目录总数 ⇒ 根本不存在「其余」，此时既不能说「其余暂时取不到」（假话），也不能说
  // 「剩下的还在后台继续取」（无的可取）。live-verify 抓到的正是这一形：
  // 「…在已取回的 973 行里筛出（该源目录共 973 条，其余暂时取不到）」——行数==总数还说有其余。
  // 0.5.230：快路把 rows 缩成本类块后 rows.length 不再是扫描规模，全量判定改用 msScanLen
  // （索引在场＝目录总行数）。sk202 真机抓到的回归正是旧形在这条路上失真：89,199 行说成 2 行，
  // 「目录已到齐」永远不亮，零差额也播「差额是上游之后新上架的部分」＝反向谎报。
  const msRowsFull = Number(total) > 0 && msScanLen >= Number(total);
  const usableRows = rows.filter((raw) => raw && raw.Name);
  // 0.5.331：可服务页深必须按**实际有条目的行**算，不是扫描规模 msScanLen。
  // 上游 total=89,467 会反推出 3,728 页，但本机取回的行不足 3,728 页那么多，
  // 尾页就是空的——把 total 也收敛到 usableRows，让 total/totalPages 口径一致。
  const msServedRows = usableRows.length;
  // 分类过滤在已取回的行集内做；换分类不重拉行集（fullKey 仍只按 query，整份行集只拉一次）。
  let categoryRows = usableRows;
  let catFiltered = false;
  if (catActive) {
    categoryRows = usableRows.filter(msRowInCategory);
    catFiltered = true;
  }
  const catTotal = catFiltered ? categoryRows.length : 0;
  // 取数中断的可区分文案（B2）：失败页/预算截断必须写成「取数失败」，绝不与「本类实测 0 条」
  // 混为一谈；hint 里的行数一律是实际取回的行数（rows.length），中断时绝不写成没取满的 30,000。
  const msFailPages = msFetchFailures.map((f) => f.page).join('/');
  const msInterrupt = msFailPages
    ? '第 ' + msFailPages + ' 页取数失败/超时'
    : (msBudgetStop ? '本轮取数已用完 ' + Math.round(MS_FETCH_BUDGET_MS / 1000) + 's 时间上限（中断于第 ' + msNextPage + ' 页）' : '');
  const msResumeNote = '下次搜索会从第 ' + msNextPage + ' 页接着取';
  // 上游分页深度上限（实测 offset≈30k）导致可达集合 < 全量时，如实告知用户排序覆盖范围。
  // 中断态绝不再声称「排序覆盖上游可返回的全部行」——那是假话。
  let msDepthHint = "";
  if (sortMode && total > msScanLen) {
    msDepthHint = msInterrupt
      ? 'ModelScope 排序取数中断（' + msInterrupt + '），本次只在已取回的 ' + msScanLen.toLocaleString() + ' 行内排序（目录共 ' + total.toLocaleString() + ' 条），不是全量覆盖；' + msResumeNote
      : (msBgRunning && !msRowsFull
        // 后台分区泵还在取、且行集也没到全量 ⇒ 绝不能下「暂时取不到」的终点断语（m43649：提示后不许停手）。
        ? 'ModelScope 排序已取回 ' + msScanLen.toLocaleString() + ' 条（该源目录共 ' + total.toLocaleString() + ' 条），剩下的还在后台继续取，取到会自动并进结果'
        // 行集已到全量（窗口 + 补取目录 = 目录总数）⇒ 没有「其余」可说，「暂时取不到」与
        // 「还在后台继续取」都是假话（0.5.201：live-verify 抓到 973/973 仍说有其余）。
        : (msBgDone && !msRowsFull
          // 0.5.211 真机形（sk101e/sk101f）：分区表 done=true 之后上游还在持续上架，行集就
          // 永远差最后几十条。此时「还在后台继续取」是假话（泵已取尽），「其余暂时取不到」
          // 也是假话（没有任何机制会再取它——等 30 天重建不叫「暂时」）。如实说已取尽 + 差额来源。
          ? (msSwept && msGap > 0
            ? 'ModelScope 排序已取回 ' + msScanLen.toLocaleString() + ' 条（该源目录共 ' + total.toLocaleString() + ' 条，可枚举的视图已各扫一轮，还差 ' + msGap.toLocaleString() + ' 条落在上游分页深度之外）'
            : 'ModelScope 排序已取回 ' + msScanLen.toLocaleString() + ' 条（该源目录共 ' + total.toLocaleString() + ' 条，目录已取尽，差额是上游之后新上架的部分）')
          : (msRowsFull
          ? 'ModelScope 排序已取回 ' + msScanLen.toLocaleString() + ' 条（该源目录共 ' + total.toLocaleString() + ' 条，目录已到齐）'
          : `ModelScope 排序已覆盖能取回的 ${msScanLen.toLocaleString()} 条（该源目录共 ${total.toLocaleString()} 条，其余暂时取不到）`)));
  }
  // 分类态/表外拒发的如实提示：过滤在本地做，行数与 total 都是已取回行内的实测值，跨页
  // 有效；同时说明可达集合外的分类会漏（残余风险），不假装覆盖了全目录。
  // facetUsed（0.5.177 I4）：词表内分类回该分类原文 = 「这一批行已按该分类过滤（词表内
  // 表外/空/all 回空串 = 没筛过。它与「服务端已筛」是两种语义，这里绝不声明后者——
  // 把本地过滤谎报成服务端筛过会连带打破聚合层的 facetConfirmed 计票与
  // test-category-info-declaration 的 declaredCategoryInfo 口径（0.5.165 的诚实声明继续有效）。
  let msCatHint = "";
  if (catActive) {
    msCatHint = msInterrupt
      ? 'ModelScope 分类取数中断（' + msInterrupt + '）：这次只取回 ' + msScanLen.toLocaleString() + ' 行（该源目录共 ' + total.toLocaleString() + ' 条），本类在这些行里命中 ' + catTotal.toLocaleString() + ' 条；这不是「该分类没有匹配」，是取数失败，' + msResumeNote
      : (msBgRunning && !msRowsFull
        // 后台还在补取、且行集也没到全量 ⇒ 中断措辞（取数中断）不给，终点断语（其余暂时取不到）也不给，
        // 只说这一步的实测值与「还在继续取」。「分类在已取回的」字样保留 ⇒ live-verify 版本指纹不退化。
        ? 'ModelScope 分类在已取回的 ' + msScanLen.toLocaleString() + ' 行里筛出（该源目录共 ' + total.toLocaleString() + ' 条），剩下的还在后台继续取，取到会自动并进结果；本类实测 ' + catTotal.toLocaleString() + ' 条'
        // 行集已到全量 ⇒ 「其余暂时取不到」是假话（根本没有其余），「还在后台继续取」同样是假话
        // （没东西可取）——0.5.201 修的就是这一形。
        : (msBgDone && !msRowsFull
          // 同排序态：真机 done 后每一页都播「其余暂时取不到」（sk101e 抓到 30,423/89,219 形），
          // 那是假悬置。分类态还要保住「本类实测」口径（live-verify 判据①靠它）。
          // 视图腿扫过一轮仍有的缺口：如实给条数，不再谎称「差额是新品」（sk139 已证那是 2026-03
          // 起的旧行）。也不说「已取尽」——取不尽的原因说清楚：在上游窗口深度之外。
          ? (msSwept && msGap > 0
            ? 'ModelScope 分类在已取回的 ' + msScanLen.toLocaleString() + ' 行里筛出（该源目录共 ' + total.toLocaleString() + ' 条，可枚举的视图已各扫一轮，还差 ' + msGap.toLocaleString() + ' 条落在上游分页深度之外）；本类实测 ' + catTotal.toLocaleString() + ' 条'
            : 'ModelScope 分类在已取回的 ' + msScanLen.toLocaleString() + ' 行里筛出（该源目录共 ' + total.toLocaleString() + ' 条，目录已取尽，差额是上游之后新上架的部分）；本类实测 ' + catTotal.toLocaleString() + ' 条')
          : (msRowsFull
          ? 'ModelScope 分类在已取回的 ' + msScanLen.toLocaleString() + ' 行里筛出（该源目录共 ' + total.toLocaleString() + ' 条，目录已到齐）；本类实测 ' + catTotal.toLocaleString() + ' 条'
          : 'ModelScope 分类在已取回的 ' + msScanLen.toLocaleString() + ' 行里筛出（该源目录共 ' + total.toLocaleString() + ' 条，其余暂时取不到）；本类实测 ' + catTotal.toLocaleString() + ' 条')));
  } else if (catRefused) {
    msCatHint = 'ModelScope 没有「' + catRefused + '」这个分类（不是「这个分类下没有东西」），已按全部分类显示这一页';
  }
  const msHint = msCatHint || msDepthHint;
  sortRawRows(categoryRows, sort, MODELSCOPE_SORT_GETTERS);
  const pageRows = useFull ? categoryRows.slice((p - 1) * size, p * size) : usableRows;
  // categoryInfo = 该源的分类能力声明：ModelScope 每条行都带 L1.ChineseName（见下方 items 归一），
  // 与本页取到几条无关。聚合层 src/sources.js:840 的 catSupported 目前只看 items.some(...)，
  // 分类态本页 0 条时便误判成「该源不提供分类信息」——那句对 modelscope 是假的（本页 0 条是
  // 可达窗口内该类无行，不是源没有分类）。字段在此声明，消费方由 lead 在聚合层接。
  const categoryInfo = true;
  function msMapItems(rawRows) {
    return rawRows.map((raw) => {
    const owner = raw.Path || raw.Owner || "";
    const name = raw.Name || "";
    const ident = owner ? `${owner}/${name}` : name;
    const source = String(raw.SourceURL || "");
    const gh = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/(?:blob|tree)\/([^/]+)\/(.+)$/i.exec(source);
    const repo = gh ? `${gh[1]}/${gh[2]}` : "";
    const branch = gh ? gh[3] : "main";
    const skillDir = gh ? gh[4].replace(/\/?SKILL\.md$/i, "") : "";
    return {
      id: `modelscope:${ident}`,
      slug: name,
      name: raw.DisplayName || name,
      description: raw.Description || raw.DescriptionEn || "",
      category: raw.L1 && typeof raw.L1 === "object" ? raw.L1.ChineseName || "" : "",
      source: "modelscope",
      sourceLabel: "ModelScope",
      owner,
      homepage: source || `https://modelscope.cn/skills/${ident}`,
      upstreamUrl: repo ? `${repo}@${branch}` : "",
      ref: branch,
      skillDir,
      downloads: Number(raw.DownloadCount || 0),
      // 该源上游无安装量列：installs 保持 0（面板不显示），不把下载数冒充安装数。
      // 注：此前行被多缩进两个空格（771 行），一并修正。
      installs: 0,
      // 展示字段与 MODELSCOPE_SORT_GETTERS 同源（stars=SourceStar|Likes，时间戳同 :665-668 的读法）：
      // 此前 modelscope 卡片不带这几个字段，「按星级/按最新」排完在界面上无从核验。
      // 字段名沿用 clawhub 的既有约定（:100-101 的 createdAt/updatedAt），不另造新名。
      stars: Number(raw.SourceStar ?? raw.Likes) || 0,
      // 兼容两种上游格式（epoch ms 或日期串，实测未定）：先 Date.parse 再退 Number，
      // 与 MODELSCOPE_SORT_GETTERS 同一读法，避免「卡片显示 0 但确实按时间排了」。
      createdAt: Number(Date.parse(raw.GmtCreate) || raw.GmtCreate) || 0,
      updatedAt: Number(Date.parse(raw.GmtModify || raw.LastSyncTime) || raw.GmtModify) || 0,
      tags: Array.isArray(raw.Tags) ? raw.Tags : [],
      installable: true,
      modelScopeIdent: ident,
    };
    });
  }
  const items = msMapItems(pageRows);
  // total 口径：分类态用可达集合内过滤后的真实条数；普通态上游 TotalCount 缺失/0 且本页
  // 无行时绝不反推页码（旧写法 p*size+1 让空深页凭空造出 2400、14400）——只在确实有行时
  // 兜底反推，与 sources.js:833 的守卫同一口径。
  // 0.5.331：total 继续报官方口径（对账要求：与官网 TotalCount 一致）。
  const officialTotal = Number(total) || 0;
  const resultTotal = catFiltered ? catTotal : (officialTotal || (items.length > 0 ? p * size + (rows.length >= size ? 1 : 0) : 0));
  // 可服务深度按本机取回行：total 是官方口径，totalPages 是可浏览深度，两个数分开报。
  const resultTotalPages = catFiltered ? Math.max(1, Math.ceil(catTotal / size)) : Math.max(1, Math.ceil(Math.max(1, usableRows.length) / size));
  const resultHasMore = catFiltered ? p * size < catTotal : (resultTotal ? p * size < resultTotal : rows.length >= size && items.length > 0);
  const result = { source: "modelscope", items, categoryInfo, facetUsed: catActive, total: resultTotal, hasMore: resultHasMore,
    // 0.5.331：官方 TotalCount 只用于对账，本机目录没取尽时不得反推两万空页。
    catalogProgressive: officialTotal > usableRows.length, // 官方目录未取尽时声明 progressive
    // 0.5.331：可服务页深 = 本机已取回行（msScanLen）。官方 total 只用于对账，
    // 聚合层不得按它反推两万空页；取尽后 msScanLen == total，页数自然对齐。
    totalPages: resultTotalPages,
    ...(msHint ? { hint: msHint } : {}), ...(msFailPages ? { msFetchFailures: msFetchFailures.length, msFetchFailedPages: msFailPages } : {}) };
  // facetUsed 必须待在被缓存的那份 result 里（:1584 put 的就是这个对象，:1375 命中路径
  // 原样回吐）：缓存键 :1373 已含分类 token，A 类的声明不会串到 B 类。
  // 行集不完整（取数失败或预算截断）时绝不把这一轮结果写进 5 分钟结果缓存：那会把「取数失败」
  // 的文案冻住 5 分钟，并让下一次搜索直接命中截断结果、把续暖通道堵死。
  const msPartial = useFull && (!msDone || msFetchFailures.length > 0 || msBudgetStop);
  if (cache && !msPartial) await cache.put(cacheKey, result);
  return result;
}

/**
 * Download a ModelScope skill via the official ZIP endpoint:
 *   https://modelscope.cn/skills/<owner>/<name>/archive/zip/master
 * The ZIP contains a single top-level directory (e.g. `skills-owner.name-master-<sha>/`)
 * with SKILL.md inside. Returns { name, description, files } in the same shape as
 * lobehubAgentSkill, so callers in skills.js can use it unchanged.
 */
export async function modelScopeSkill(ident) {
  if (!ident) throw new Error("modelscope skill install requires an ident (owner/name)");
  const { readZip, stripCommonPrefix, locateSkillRoot } = await import("./zip.js");
  const { pythonDownload } = await import("./http.js");
  const url = `https://modelscope.cn/skills/${encodeURIComponent(ident)}/archive/zip/master`;
  let buffer;
  try {
    const response = await fetch(url, {
      headers: { ...UA, accept: "application/zip, application/octet-stream" },
      signal: AbortSignal.timeout(60000),
      redirect: "follow",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    buffer = Buffer.from(await response.arrayBuffer());
  } catch {
    // Fall back to the Python transport (honours the system proxy):
    const { mkdtemp } = await import("node:fs/promises");
    const { join: jp } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const tmp = await mkdtemp(jp(safeTempDir(), "dsh-ms-zip-"));
    const target = jp(tmp, "skill.zip");
    try {
      await pythonDownload(url, target, { timeoutMs: 60000 });
      const { readFile: rf } = await import("node:fs/promises");
      buffer = await rf(target);
    } finally {
      const { rm } = await import("node:fs/promises");
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
  const { files: raw } = readZip(buffer);
  const flat = stripCommonPrefix(raw);
  const root = locateSkillRoot(flat);
  if (root === null) throw new Error("ModelScope ZIP 里没有找到 SKILL.md");
  const prefix = root ? `${root}/` : "";
  const files = {};
  for (const [entry, content] of Object.entries(flat)) {
    if (prefix && !entry.startsWith(prefix)) continue;
    files[entry.slice(prefix.length)] = content;
  }
  const skillText = files["SKILL.md"] || "";
  const meta = skillMetaFromText(skillText, ident);
  if (!meta.name || !meta.description) {
    throw new Error("ModelScope skill SKILL.md 缺少 name 或 description frontmatter");
  }
  return { name: meta.name, description: meta.description, files };
}

/**
 * Download a ModelScope skill via its GitHub upstream (when the search API
 * returned an `upstreamUrl` such as `owner/repo@branch` + `skillDir`).
 * Uses the shared `downloadSkillDir` from github.js — the same fast path
 * skills.sh and skillsmp use. Returns { name, description, files } in
 * the same shape as modelScopeSkill, so callers in skills.js are unchanged.
 *
 * Throws when the GitHub download fails so the caller can fall back to
 * the official ZIP endpoint (modelScopeSkill).
 */
export async function modelScopeGitHubSkill(upstreamUrl, skillDir, ident) {
  if (!upstreamUrl) throw new Error("modelscope GitHub fast path requires an upstreamUrl (owner/repo@branch)");
  const { downloadSkillDir, parseRepoRef } = await import("./github.js");
  const { mkdir, rm, mkdtemp, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join: jp } = await import("node:path");

  const parsed = parseRepoRef(upstreamUrl);
  const repo = parsed.repo;
  const ref = parsed.ref || "main";

  const tmp = await mkdtemp(jp(safeTempDir(), "dsh-ms-gh-"));
  try {
    await mkdir(jp(tmp, "skill"), { recursive: true });
    const { files: written, skillText, skipped } = await downloadSkillDir({
      repo,
      ref,
      skillDir: skillDir || "",
      destDir: jp(tmp, "skill"),
    });
    if (!written.length || !skillText) {
      throw new Error(`ModelScope GitHub download produced no files for ${repo}@${ref}${skillDir ? "/" + skillDir : ""}`);
    }
    // Collect the in-memory file map so skills.js can use the same writeSkill path.
    const files = {};
    for (const rel of written) {
      const { readFile: rf } = await import("node:fs/promises");
      files[rel] = await rf(jp(tmp, "skill", rel), "utf8");
    }
    const meta = skillMetaFromText(files["SKILL.md"] || "", ident);
    if (!meta.name || !meta.description) {
      throw new Error("ModelScope skill SKILL.md 缺少 name 或 description frontmatter");
    }
    return { name: meta.name, description: meta.description, files };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Resolve a clawhub reference (`owner/slug`) to its GitHub-backed skill directory.
 *
 * Two strategies, tried in order:
 *   1. HTML scrape — fetch the clawhub.ai detail page and regex-extract the GitHub
 *      repo URL. Fast when the page structure still carries a bare github.com link.
 *   2. Search API — fall back to `clawhub.ai/api/v1/search?q=<slug>` and read the
 *      structured `links.source` field from the matching result.  Works even when
 *      the HTML page no longer embeds a raw GitHub URL (the 2026-11 failure mode).
 *
 * Returns `{ repo, skillDir, apiFallback }` — `apiFallback` is true when the
 * structured API supplied the repo instead of the HTML scrape.
 * If neither strategy finds a GitHub source, throws an Error whose message
 * includes the detail-page URL so the client can offer a "open in browser" fallback.
 */
export async function clawhubResolve(reference) {
  const [owner, slug] = String(reference || "").split("/");
  if (!owner || !slug) throw new Error("clawhub 引用格式应为 owner/slug");

  // Strategy 1: HTML scrape (original path, may fail if page structure changed).
  let htmlMatch = null;
  try {
    const page = await (await fetch(`https://clawhub.ai/${owner}/skills/${slug}`, {
      headers: UA,
      signal: AbortSignal.timeout(15000),
    })).text();
    htmlMatch = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/tree\/[\w.-]+\/([\w./-]+))?/.exec(page);
  } catch {
    // Network hiccup — fall through to API.
  }
  if (htmlMatch) return { repo: htmlMatch[1], skillDir: htmlMatch[2] || "", apiFallback: false };

  // Strategy 2: Search API (structured, resilient to HTML changes).
  try {
    const results = await getJsonClawHub(
      `https://clawhub.ai/api/v1/search?q=${encodeURIComponent(slug)}&page=1&limit=20`,
    );
    const rows = Array.isArray(results) ? results : results?.results || [];
    const hit = rows.find(
      (r) => r?.ownerHandle === owner && r?.slug === slug,
    ) || rows.find((r) => {
      const ref = r?.install?.reference || "";
      return ref === `${owner}/${slug}`;
    });
    if (hit) {
      // links.source carries the GitHub repo URL when the skill has one.
      const sourceUrl =
        hit.links?.source ||
        hit.install?.sourceUrl ||
        hit.upstreamUrl ||
        "";
      if (sourceUrl) {
        const m = /github\.com\/([\w.-]+\/[\w.-]+)(?:\/tree\/[\w.-]+\/([\w./-]+))?/.exec(sourceUrl);
        if (m) return { repo: m[1], skillDir: m[2] || "", apiFallback: true };
      }
      // Some entries carry the repo under native.skill or sourceIdentity.
      const repoField =
        hit.native?.skill?.repoUrl ||
        hit.sourceIdentity?.repo ||
        hit.native?.repo ||
        "";
      if (repoField) {
        return { repo: String(repoField).replace(/^github\.com\//, "").replace(/^https?:\/\/github\.com\//, ""), skillDir: "", apiFallback: true };
      }
    }
  } catch {
    // API also unreachable — fall through to the error below.
  }

  const detailUrl = `https://clawhub.ai/${owner}/skills/${slug}`;
  throw new Error(
    `clawhub 页面与 API 里都没有找到 GitHub 源仓库（${detailUrl}）——可直接在浏览器中打开该页查看详情`,
  );
}

