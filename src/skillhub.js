// SkillHub community source adapter (public, unauthenticated JSON API).
import crypto from "node:crypto";

const BASE = "https://api.skillhub.cn/api/skills";
const UA = { "User-Agent": "dsh-skill-mcp-market/0.1 (+skill market)", accept: "application/json" };

async function getJson(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers: UA, signal: controller.signal });
    if (!response.ok) throw new Error(`SkillHub HTTP ${response.status}`);
    const payload = await response.json();
    if (payload?.code !== 0) throw new Error(`SkillHub error code ${payload?.code}`);
    return payload.data ?? {};
  } finally {
    clearTimeout(timer);
  }
}


// v1 端点的响应是裸对象（实测顶层键 createdAt,dimensions,skillId,summary,updatedAt,
// userSummary,versionId），没有列表接口那层 code/message/data 封装。因此必须另走一条
// 不校验 code 的取数路径 —— 套用上面的 getJson 会把 200 的成功响应判成错误（当年
// categories 就是撞在这个差异上，端点还写错了，详见下方注释）。
async function getJsonV1(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers: UA, signal: controller.signal });
    if (!response.ok) throw new Error('SkillHub v1 HTTP ' + response.status);
    // v1 端点族里混着会回 200 + SPA HTML 的形态（实测 www 域与缺 /api 前缀的路径都
    // 这样）。旧写法在 response.json() 里炸成 Unexpected token <，面板只能显示一句
    // 笼统的失败，用户分不清「端点错了」还是「上游挂了」。这里先验形态：
    // 200 + 非 JSON 必须显式报「响应形态不符」。
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('SkillHub v1 响应形态不符（非 JSON，疑似落在 SPA 页面上）: ' + text.slice(0, 60));
    }
  } finally {
    clearTimeout(timer);
  }
}

const DIMENSION_LABELS = {
  trust: '可信度',
  reliability: '可靠性',
  adaptability: '适配性',
  convention: '规范性',
  effectiveness: '有效性',
};

/**
 * 读取某个 Skill 的官方质量评测（SkillHub Open API 的 evaluation 端点）。
 * 只做上游字段的如实摊平：每个维度给出维度级说明与该维度子项分数。
 * 绝不合成一个上游没有给的总分，也不用 downloads/stars 之类字段凑数；
 * 上游不可达时直接抛错，由面板显式降级告知（返回空对象会被当成「有数据」）。
 */
export async function evaluation(slug) {
  const raw = String(slug || '').trim();
  if (!raw) throw new Error('缺少 skill 标识');
  // 评测归属（本轮实测钉死）：上游只认「路径=纯 slug」，作者必须靠 ?namespace= 区分。
  // 250 条样本里 6 个 slug 被多作者共用（global-biblio-base 同属 @user_814dbe54 与
  // @user_164f4c1f）：不带作者的纯 slug 请求上游解析到的是其中一位（实测 skillId=70996
  // 属 @user_164f4c1f），于是把别人的评测挂在这张卡上 —— 比取数失败更糟。拆不出作者
  // 就显式拒绝，绝不退化成用纯 slug 赌归属。
  const slash = raw.lastIndexOf('/');
  if (slash <= 0) throw new Error('评测需要作者归属（namespace 形态 author/slug），否则同一 slug 的多作者评测无法区分');
  const owner = raw.slice(0, slash);
  const id = raw.slice(slash + 1);
  const data = await getJsonV1('https://api.skillhub.cn/api/v1/skills/' + encodeURIComponent(id) + '/evaluation?namespace=' + encodeURIComponent(owner));
  const dims = data && data.dimensions && typeof data.dimensions === 'object' ? data.dimensions : {};
  const rows = [];
  for (const key of Object.keys(dims)) {
    const dim = dims[key] || {};
    const items = dim.items && typeof dim.items === 'object' ? dim.items : {};
    const scores = Object.keys(items)
      .map((k) => Number(items[k] && items[k].score))
      .filter((n) => Number.isFinite(n));
    rows.push({
      key,
      label: DIMENSION_LABELS[key] || key,
      reason: String(dim.userReason || dim.reason || ''),
      // 维度分取该维度子项的均值，并在文案里说明它是子项均值而非上游给的维度分；
      // 子项全缺时保持 null（不显示），不猜。
      score: scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null,
      scored: scores.length,
    });
  }
  return {
    slug: id,
    summary: String((data && (data.userSummary || data.summary)) || ''),
    dimensions: rows,
    updatedAt: Number(data && data.updatedAt) || 0,
  };
}
// 0.5.218 SkillHub 自己的文件端点就是完整取回通路（sk136/sk137 真上游实测钉死）：
//   GET /api/v1/skills/<slug>/files?namespace=<@handle> → {count,files:[{path,sha256,size}]}
//   GET /api/v1/skills/<slug>/file?namespace=<@handle>&path=<p>[&version=] → 原文件字节
// 实测三类 source（community 60 / enterprise 25 / clawhub 35 行）逐文件 sha256 全对、
// 长度全等 declared；嵌套路径存在（references/…、examples/中文目录/…）；清单外路径与
// ../ 一律 404；缺 path 参数 400。而 skillhub CLI 的 install 只吃 GitHub 仓库形
// owner/repo[/skill-name]，上游三类条目的 githubRepo 字段**全为 null** ⇒ 它对任何
// SkillHub 条目都必然失败（用户三次实测 m54326/m55125/m55393 同一句
// "Failed to connect to GitHub"）。所以安装走这里，不走 CLI。
// 口径：清单驱动、逐件核验；任何一件取不到 / 校验不符 / 路径越界都整单抛错——
// 绝不拿部分文件或坏字节冒充「已取全」。
const V1_BASE = "https://api.skillhub.cn";

/** 拆 @handle/slug（canonicalName）。拆不出作者就拒绝：同名 slug 属于多人。 */
function splitCanonical(reference) {
  const raw = String(reference || "").trim().replace(/^skillhub:/i, "");
  const slash = raw.lastIndexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error("SkillHub 安装需要 @handle/slug 形标识，收到 " + JSON.stringify(raw));
  }
  return { owner: raw.slice(0, slash), slug: raw.slice(slash + 1) };
}

// 取回通路的容错口径（sk157 实测：用户点的 @clawhub_pskoett/self-improving-agent
// 17 件 62,737 B，单件 851–3,266ms、串行合计 26.7s；README.md 连打 5 次 797–4,128ms，
// 首件吃冷连接罚时）。单件 30s 上限本身够用，真正致命的是**一次抖动就整单报废**：
// 旧写法每件只发一次请求、抛错即止，README.md 作为清单第一件抖一次用户就装不上，
// 而串行遍历又把墙钟推到接近上限。所以这里带重试 + 件级限流并发；内容校验
// （sha256/长度）绝不重试——坏字节重打多少次还是坏的，必须直接拒装。
const SKILLHUB_ATTEMPTS = 4;
const SKILLHUB_BACKOFF_MS = 250;
const SKILLHUB_CONCURRENCY = 4;

/** 传输层容错取回：连接抛错或非 2xx 都重打，退避翻倍；用尽后把末次错因如实带出。 */
async function fetchWithRetry(url, timeoutMs, fetchImpl, label) {
  let lastError = "";
  for (let attempt = 1; attempt <= SKILLHUB_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return { response, attempt };
      lastError = "HTTP " + response.status;
    } catch (e) {
      lastError = String((e && e.message) || e);
    }
    if (attempt < SKILLHUB_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, SKILLHUB_BACKOFF_MS * 2 ** (attempt - 1)));
    }
  }
  throw new Error(label + "（" + lastError + "，已重试 " + SKILLHUB_ATTEMPTS + " 次）");
}

/** 取回一个 SkillHub 条目的全部文件（含嵌套路径），逐件按清单 sha256/size 自证。 */
export async function skillhubBundleFetch({ reference, version = "", fetchImpl = fetch } = {}) {
  const { owner, slug } = splitCanonical(reference);
  const ns = encodeURIComponent(owner);
  const tail = version ? "&version=" + encodeURIComponent(version) : "";
  const listUrl = V1_BASE + "/api/v1/skills/" + encodeURIComponent(slug) + "/files?namespace=" + ns;
  let payload;
  try {
    const listed = await fetchWithRetry(listUrl, 25000, fetchImpl, "SkillHub files 清单端点取回失败");
    payload = await listed.response.json();
  } catch (e) {
    throw new Error(String((e && e.message) || e));
  }
  const list = payload && Array.isArray(payload.files) ? payload.files : [];
  if (!list.length) throw new Error("SkillHub files 清单为空：该条目上游没有给出任何可取回的文件");
  // 路径自净必须在发请求之前：越界条目一件都不该被取。
  for (const row of list) {
    const p = String((row && row.path) || "").trim();
    if (!p) throw new Error("SkillHub 清单出现空路径条目，整单拒收");
    if (p.includes("..") || p.startsWith("/") || p.includes("\\") || /^[A-Za-z]:/.test(p)) {
      throw new Error("SkillHub 清单路径越界，整单拒收：" + p);
    }
  }
  const files = {};
  let totalBytes = 0;
  let firstError = null;
  let cursor = 0;
  const grab = async () => {
    while (cursor < list.length) {
      const row = list[cursor++];
      const p = String((row && row.path) || "").trim();
      const fileUrl = V1_BASE + "/api/v1/skills/" + encodeURIComponent(slug) + "/file?namespace=" + ns + "&path=" + encodeURIComponent(p) + tail;
      let fetched;
      try {
        fetched = await fetchWithRetry(fileUrl, 30000, fetchImpl, "SkillHub 文件取回失败 " + p);
      } catch (e) {
        if (!firstError) firstError = e;
        continue;
      }
      const buf = Buffer.from(await fetched.response.arrayBuffer());
      const want = String((row && row.sha256) || "").toLowerCase();
      const got = crypto.createHash("sha256").update(buf).digest("hex");
      if (want && want !== got) {
        if (!firstError) {
          firstError = new Error("SkillHub 内容 sha256 与清单不符，拒绝落盘：" + p + "（实取 " + got.slice(0, 12) + "… ≠ 清单 " + want.slice(0, 12) + "…）");
        }
        continue;
      }
      const declared = Number(row && row.size);
      if (Number.isFinite(declared) && declared >= 0 && buf.length !== declared) {
        if (!firstError) {
          firstError = new Error("SkillHub 文件长度与清单不符，拒绝落盘：" + p + "（" + buf.length + " ≠ " + declared + "）");
        }
        continue;
      }
      files[p] = buf.toString("utf8");
      totalBytes += buf.length;
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(SKILLHUB_CONCURRENCY, list.length); i += 1) workers.push(grab());
  await Promise.all(workers);
  // 任何一件最终取不到/校验不过都整单抛错：绝不拿部分文件或坏字节冒充「已取全」。
  if (firstError) throw firstError;
  if (typeof files["SKILL.md"] !== "string") {
    throw new Error("SkillHub 清单里没有 SKILL.md，无法作为技能安装（清单 " + list.length + " 件）");
  }
  return { files, skillText: files["SKILL.md"], count: list.length, totalBytes, owner, slug };
}

function toItem(raw) {
  const namespace = raw.namespace || {};
  const canonical = namespace.canonicalName || raw.slug || "";
  const downloads = Number(raw.downloads ?? 0) || 0;
  // installs 与 downloads 是两个不同的上游字段，各取各的。实测 self-improving-agent
  // installs=86140 / downloads=1736606 —— 旧代码写 installs = downloads，于是卡片上的
  // 「· N 次安装」显示的是下载数（差 20 倍），「按安装数」也在按下载数排。
  // 上游 installs 缺失或为 0 时保持 0：面板 item.installs ? … : null 会不显示这一项，
  // 宁可不显示也不显示错数（60 条样本里仅 18 条有真实 installs，回落会造成大面积错值）。
  const installs = Number(raw.installs ?? 0) || 0;
  const stars = Number(raw.stars ?? 0) || 0;
  return {
    id: `skillhub:${canonical || raw.slug}`,
    slug: raw.slug || namespace.publicSlug || canonical,
    name: raw.name || namespace.publicSlug || raw.slug,
    description: raw.description_zh || raw.description || "",
    category: raw.category || "",
    source: "skillhub",
    sourceLabel: "SkillHub（社区）",
    owner: raw.ownerName || namespace.displayName || "",
    iconUrl: raw.iconUrl || "",
    homepage: raw.homepage || "",
    upstreamUrl: raw.upstream_url || "",
    downloads,
    stars,
    installs,
    verified: Boolean(raw.verified),
    version: raw.version || "",
    installable: Boolean(canonical || raw.slug),
    namespace: canonical,
    reference: canonical || raw.slug || "",
  };
}

export async function searchSkills({ query = "", page = 1, pageSize = 20, category = "", cache, sort = "" } = {}) {
  const p = Math.max(1, page);
  const size = Math.min(50, Math.max(1, pageSize));
  const serverSort = sort === "installCount" ? "installs" : sort === "downloadCount" ? "downloads" : sort === "stars" ? "stars" : sort === "updated" ? "updated_at" : "";
  // 0.5.367：空查询 + 无分类 + 无排序 → 首屏走官方 trending 端点
  // （GET /api/v1/showcase/trending，实测 200 / 100 行 / total=100，免鉴权、裸 JSON 无 code 封装）。
  // 无关键词的「浏览」给市场首屏「热门技能」官方序，而不是上游默认序；page 在 100 行内本地切片。
  // 取数失败回落旧端点（宁可默认序也不空屏）。
  let trendingData = null;
  if (!query && !category && !serverSort) {
    const trendKey = "skillhub:trending:v1";
    try {
      trendingData = await (cache ? cache.get(trendKey, 5 * 60 * 1000).catch(() => undefined) : undefined);
      if (!trendingData) {
        trendingData = await getJsonV1("https://api.skillhub.cn/api/v1/showcase/trending?limit=100");
        if (cache && Array.isArray(trendingData && trendingData.skills)) await cache.put(trendKey, trendingData).catch(() => {});
      }
    } catch { trendingData = null; }
    if (trendingData && Array.isArray(trendingData.skills) && trendingData.skills.length) {
      const start = (p - 1) * size;
      const items = trendingData.skills.slice(start, start + size).map(toItem);
      return {
        source: "skillhub",
        items,
        total: Number(trendingData.total) > 0 ? Number(trendingData.total) : undefined,
        page: p,
        pageSize: size,
        hasMore: start + size < trendingData.skills.length,
        facetUsed: "",
        serverFacet: "",
      };
    }
  }
  // 排序一律交给服务端全盘排（实测 sortBy=installs 跨页单调：30 条 86140…8444）。
  // 三个曾经写错的键：
  //   installCount → installs（旧代码映射到 downloads，于是「按安装数」拿到的是下载榜：
  //     实测两榜首条不同，installs→self-improving-agent、downloads→dev-god）；
  //   updated → updated_at（文档字段名带 _at；sortBy=updated 会被上游当成未知名）；
  //   name → 上游实测返回 code:400 空列表，只能本地排（不发 sortBy=name）。
  // downloadCount 是独立键（用户 2026-11-21 拍板）：installs 覆盖率仅 18/60，
  // 只给「按安装数」时多数卡片没有依据可核验，而 sortBy=downloads 实测同样服务端
  // 全盘单调（榜首 dev-god），两榜首条不同 → 两个键都给、各排各的字段。
  const params = new URLSearchParams();
  // 关键词参数名必须是 keyword：实测 q=pdf 返回 total=233498（≈全量 233,498，等于没搜），
  // keyword=pdf 返回 5614。旧代码传 q，所以 SkillHub 的搜索一直无效，只因仍返回条目而看着像成功。
  if (query) params.set("keyword", query);
  const catSent = category; // 这次真的发给上游的分类（行集自证的对照基准）
  if (category) params.set("category", category);
  params.set("page", String(p));
  params.set("pageSize", String(size));
  if (serverSort) {
    params.set("sortBy", serverSort);
    params.set("order", "desc"); // 上游默认虽为 desc，显式写出以免依赖默认值
  }
  // 同一查询 5 分钟内复用，避免重复打上游。
  const searchKey = `skillhub:search:${query.toLowerCase()}:${category}:${p}:${size}:${sort || ""}`;
  let data = cache ? await cache.get(searchKey, 5 * 60 * 1000) : undefined;
  if (!data) {
    data = await getJson(`${BASE}?${params.toString()}`);
    if (cache && (Array.isArray(data.skills) || Array.isArray(data.items))) await cache.put(searchKey, data);
  }
  const rows = Array.isArray(data.skills) ? data.skills : Array.isArray(data.items) ? data.items : [];
  // 仅 name 本地排（上游 sortBy=name 返回空）；installCount/stars/updated 由服务端全盘排序
  if (sort === "name") {
    rows.sort((a, b) => String(a.name || a.slug || "").localeCompare(String(b.name || b.slug || "")));
  }
  const pageRows = rows;
  const items = pageRows.map(toItem);
  // 0.5.180 源侧自描述：带分类时，只有取回的行集自己全等于该分类才算正证（facetUsed），
  // 并据此声明 serverFacet。上游对表外 slug 直接回 400（getJson 抛错），所以这条声明
  // 不会为谎话背书；混进别类时闭嘴（空串）—— tail 判定按 unproven 拒收，不洗行集。
  const facetUsed = catSent && rows.length && rows.every((r) => String(r.category || "") === catSent) ? catSent : "";
  return {
    source: "skillhub",
    items,
    // 0.5.144（D4）：上游没报总数时不给数字（与 clawhub / skills.sh / lobehub 同规）。
    total: Number.isFinite(Number(data.total)) && Number(data.total) > 0 ? Number(data.total) : items.length ? undefined : 0,
    page: Number(data.page ?? page) || page,
    pageSize: size,
    // 0.5.144（D4）：请求页宽钳到 50，判据却拿未钳制的入参比 —— pageSize=60 时上游回 60 行也谎称最后一页。
    hasMore: items.length >= size,
    // 0.5.180：facet 声明位（tail 只认正证，见 src/sources.js 的 fetchTailCategory）
    facetUsed,
    serverFacet: facetUsed !== "",
  };
}
// 0.5.204 起接进面板的上游权威分类词表（下面三件）。它走的是**另一条端点族**：
// /api/v1/categories 的响应是 {count,items}、没有 code 字段，所以必须用 getJsonV1，
// 不能套 getJson（它要求 code===0，会把 200 的成功响应判成错误——当年删掉的 categories()
// 除了端点写错成 /api/skills/categories（实测 405）之外，也撞在这条差异上）。
// 取证凭据（真上游，2026-11-30）：词表 13 类且不带条数字段；行集 category 的实测值域
// 全部落在这 13 个键之内（12 页采样 + keyword 腿，零越界、零缺字段）。
const SKILLHUB_CATEGORIES_URL = "https://api.skillhub.cn/api/v1/categories";
const SKILLHUB_VOCAB_KEY = "skillhub:vocab:v1";
const SKILLHUB_VOCAB_TTL = 7 * 24 * 60 * 60 * 1000;
const SKILLHUB_SLUG_RE = /^[a-z][a-z0-9-]*$/;

/** 上游 {count,items} → 词表行。条数上游不给，一律记 0（面板因此不拼数字）。 */
export function parseSkillhubCategories(payload) {
  const items = payload && Array.isArray(payload.items) ? payload.items : [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    // active:false 的类点上去必然空或 400，不配当一个入口。
    if (raw.active === false) continue;
    const slug = String(raw.key || "").trim();
    if (!slug || !SKILLHUB_SLUG_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    const label = String(raw.name || raw.nameEn || slug).trim() || slug;
    out.push({
      slug,
      label,
      name: label,
      nameEn: String(raw.nameEn || "").trim() || undefined,
      count: 0,
      totalAll: 0,
    });
  }
  // 上游自己排过序（sortOrder 0/10/20…）：词表没有条数，就没有比作者意图更可信的顺序，
  // 按 count 排会把全 0 的表打乱成不稳定序。
  return out;
}

/** 抓上游分类词表并落缓存；任何异常/空表都回 null，绝不写空快照（那会关掉面板分类入口）。 */
export async function skillhubCategoryVocabulary({ cache, getJson = getJsonV1, now = Date.now } = {}) {
  if (!cache) return null;
  const at = Number(now());
  try {
    const hit = await cache.get(SKILLHUB_VOCAB_KEY, SKILLHUB_VOCAB_TTL);
    if (hit && Array.isArray(hit.categories) && hit.categories.length &&
      at - Number(hit.capturedAt) < SKILLHUB_VOCAB_TTL) return hit;
  } catch { /* 缓存不可用就重新抓 */ }
  let payload;
  try {
    payload = await getJson(SKILLHUB_CATEGORIES_URL);
  } catch { return null; }
  const categories = parseSkillhubCategories(payload);
  if (!categories.length) return null;
  const value = { capturedAt: at, source: SKILLHUB_CATEGORIES_URL, categories };
  try { await cache.put(SKILLHUB_VOCAB_KEY, value); } catch { /* 落盘失败不影响本次返回 */ }
  return value;
}

/** 只读缓存（面板首屏不等外网）：没有或过期一律 null，由调用方后台补取。 */
export async function readSkillhubCategoryVocabulary({ cache, now = Date.now } = {}) {
  if (!cache) return null;
  try {
    const hit = await cache.get(SKILLHUB_VOCAB_KEY, SKILLHUB_VOCAB_TTL);
    if (!hit || !Array.isArray(hit.categories) || !hit.categories.length) return null;
    if (Number(now()) - Number(hit.capturedAt) >= SKILLHUB_VOCAB_TTL) return null;
    return hit;
  } catch { return null; }
}

// 曾有的 categories() 已删除：它请求 /api/skills/categories（实测 405 Method Not Allowed），
// 且全仓无任何调用方。真正的端点是 /api/v1/categories（13 个一级分类），响应 {count,items}
// 没有 code 字段 —— 上面那三件就是按这个约束走的独立取数路径（0.5.204）。
