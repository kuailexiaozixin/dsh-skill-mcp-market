// browse.sh 原生文件通路（0.5.222）。
//
// 为什么不走 browse CLI：sk158–sk160 实测钉死 `browse skills add` 的 USAGE 只有
// [SKILL] 一个参数、零 flag（--agent/--global/-g/--yes/--dir 全部 status=2
// "Nonexistent flag"），而非交互 stdin 下它下载成功却报
// [SKILLS_PROMPT_REQUIRES_TTY] "Nothing was installed." 并以非零码退出；落点
// ~/.config/browserbase/skills/<domain>/<task> 又不在我们扫的 agentDirs 里。
// 三件事叠起来 = 每一条 browse.sh 安装必败，而报错还把真因洗成空串
// （"browse CLI failed: 。"）。调度令第 4 条点名禁止的就是这种「以提示语
// 代替取全方案」：让用户先 npm i -g browse 不是解决方案。
//
// 上游实测（sk161–sk165）：
//   GET https://browse.sh/api/skills/<slug>        → 详情（含 sourceUrl/skillMdUrl）
//   GET https://browse.sh/api/skills/<slug>/files  → {skillId, files:[{path,url,size,etag}]}
//   每个 file.url 是 blob 直链：467/479 行有清单、34 行多件（playwright.ts /
//   stagehand.ts / output_schema.ts / …）、字节数全等 size、
//   etag 归一（剥 W/ 与首尾引号）后 === md5(bytes)。
//   12 个 browserbase.com/* 行无清单（404 是 28KB HTML 软页，判定必须看
//   content-type），但详情的 sourceUrl 指向真 GitHub 仓库文件。
// 口径与 skillhub 一致：清单驱动、逐件核验、任一件取不到/校验不过/路径越界
// 都整单抛错——绝不拿部分文件或坏字节冒充「已取全」。

import { createHash } from "node:crypto";

const BROWSE_BASE = "https://browse.sh";
const UA = { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36" };

// 传输层容错（同 0.5.221 的口径：一次抖动不该报废整单）。
const BROWSE_ATTEMPTS = 4;
const BROWSE_BACKOFF_MS = 250;
const BROWSE_CONCURRENCY = 4;

/** 归一 etag：弱校验前缀与首尾引号都不算内容差异（sk165：etagEqMd5 全 false 的真因）。 */
export function normalizeEtag(raw) {
  return String(raw || "")
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"|"$/g, "")
    .toLowerCase();
}

function md5hex(buf) {
  return createHash("md5").update(buf).digest("hex");
}

/**
 * slug 是 `<domain>/<task>` 两段形，browse.sh 的路由**要求斜杠原样存在**：
 * 真机 sk169 逐形实测——原样斜杠与「逐段编码后拼回斜杠」都 200 回清单，
 * 而整串 encodeURIComponent（斜杠变 %2F）对清单端点回 404 + JSON `{error}`、
 * 对详情端点回 404 + 28KB HTML 软页。0.5.222 初版正是用了整串编码，于是每一条
 * browse.sh 安装都被读成「上游没有给出任何可取回的文件」——真缺陷，非上游问题。
 * 逐段编码既保住斜杠，又不会让任务名里的特殊字符逃过转义。
 */
function encodeSlug(slug) {
  return String(slug)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/**
 * 传输层容错取回：连接抛错或非 2xx 都重打，退避翻倍；用尽后把末次错因如实带出。
 * DEFINITIVE_STATUS 例外：404/405/410 是上游对「这个条目没有清单」的**确定性答复**，
 * 重打四次既白烧上游、又把结论误报成「取回失败」（真机 sk162：12 个 browserbase.com/*
 * 行就是 404 + "Skill <slug> was not found."）。这类状态直接交回调用方按语义分流。
 */
const DEFINITIVE_STATUS = new Set([404, 405, 410]);

async function fetchWithRetry(url, timeoutMs, fetchImpl, label) {
  let lastError = "";
  for (let attempt = 1; attempt <= BROWSE_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok || DEFINITIVE_STATUS.has(Number(response.status))) return { response, attempt };
      lastError = "HTTP " + response.status;
    } catch (e) {
      lastError = String((e && e.message) || e);
    }
    if (attempt < BROWSE_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, BROWSE_BACKOFF_MS * 2 ** (attempt - 1)));
    }
  }
  throw new Error(label + "（" + lastError + "，已重试 " + BROWSE_ATTEMPTS + " 次）");
}

/**
 * browse.sh 的 404 是 28KB HTML 软页（sk161）——状态码不足以判定「端点不存在」。
 * 只有 content-type 是 JSON 才算清单；否则按「该条目没有清单」处理。
 */
async function readJsonList(response, slug) {
  const ct = String((response.headers && response.headers.get && response.headers.get("content-type")) || "");
  if (!/json/i.test(ct)) {
    throw new Error("browse.sh 条目 " + slug + " 没有原生文件清单（清单端点回的是 " + (ct.split(";")[0] || "未知类型") + "）");
  }
  return response.json();
}

/**
 * 无清单行的真 GitHub 出处只能从**目录列表**拿（真机 sk170/sk172）：
 * 详情端点对这些条目回的是 404 + JSON `{"error":"no skill found at <slug>"}`，
 * 而 `/api/skills?q=<task 段>` 回 n=1 且行上带 `sourceUrl`。
 * 注意上游只认 `q`：`?domain=`/`?slug=`/`?skill=` 实测全部被无视（照样回整份
 * 479 行），所以这里必须用 q 收窄、绝不整份重拉。
 */
async function fetchCatalogSourceUrl(slug, fetchImpl = fetch) {
  const task = String(slug).split("/").pop() || String(slug);
  try {
    const r = await fetchImpl(BROWSE_BASE + "/api/skills?q=" + encodeURIComponent(task), {
      headers: UA,
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return "";
    const ct = String((r.headers && r.headers.get && r.headers.get("content-type")) || "");
    if (!/json/i.test(ct)) return "";
    const j = await r.json();
    const rows = (j && (j.skills || j.data && j.data.skills || j.results)) || [];
    if (!Array.isArray(rows)) return "";
    // 精确回到本条 slug（q 是分词匹配，可能带别家）。
    const hit = rows.find((row) => String((row && row.slug) || "") === String(slug));
    return String((hit && hit.sourceUrl) || "");
  } catch {
    return "";
  }
}

/** 读详情端点（对无清单行实测不给 sourceUrl，仍留作通用详情兜底）。取不到就回 null。 */
async function fetchDetail(slug, fetchImpl) {
  try {
    const r = await fetchImpl(BROWSE_BASE + "/api/skills/" + encodeSlug(slug), {
      headers: UA,
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return null;
    const ct = String((r.headers && r.headers.get && r.headers.get("content-type")) || "");
    if (!/json/i.test(ct)) return null;
    const j = await r.json();
    return (j && (j.skill || j.data || j)) || null;
  } catch {
    return null;
  }
}

/**
 * 取回一个 browse.sh 条目的全部文件（含嵌套路径），逐件按清单 size/etag 自证。
 * 返回 { files, skillText, count, totalBytes, slug, detail }；detail 供调用方
 * 在无清单时取 sourceUrl 走 GitHub 通路。
 */
export async function browseBundleFetch({ reference, fetchImpl = fetch } = {}) {
  const slug = String(reference || "").trim().replace(/^browse\.sh:/i, "");
  if (!slug) throw new Error("browse.sh 安装需要 <domain>/<task> 形 slug，收到空值");
  const detail = await fetchDetail(slug, fetchImpl);
  const listUrl = BROWSE_BASE + "/api/skills/" + encodeSlug(slug) + "/files";
  let payload;
  try {
    const listed = await fetchWithRetry(listUrl, 25000, fetchImpl, "browse.sh files 清单端点取回失败");
    payload = await readJsonList(listed.response, slug);
  } catch (e) {
    const err = new Error(String((e && e.message) || e));
    err.browseDetail = detail;
    // 详情拿不到出处（真机：无清单行的详情是 404 {error}），目录列表才是唯一
    // 给 sourceUrl 的地方——这里当场查好挂上，调用方不必再猜端点。
    err.browseSourceUrl = await fetchCatalogSourceUrl(slug, fetchImpl);
    err.browseNoManifest = true;
    throw err;
  }
  const list = payload && Array.isArray(payload.files) ? payload.files : [];
  if (!list.length) {
    const err = new Error("browse.sh 清单为空：条目 " + slug + " 上游没有给出任何可取回的文件");
    err.browseDetail = detail;
    err.browseSourceUrl = await fetchCatalogSourceUrl(slug, fetchImpl);
    err.browseNoManifest = true;
    throw err;
  }
  // 路径自净必须在发请求之前：越界条目一件都不该被取。
  for (const row of list) {
    const p = String((row && row.path) || "").trim();
    if (!p) throw new Error("browse.sh 清单出现空路径条目，整单拒收：" + slug);
    if (p.includes("..") || p.startsWith("/") || p.includes("\\") || /^[A-Za-z]:/.test(p)) {
      throw new Error("browse.sh 清单路径越界，整单拒收：" + p);
    }
    if (!String((row && row.url) || "").trim()) {
      throw new Error("browse.sh 清单条目缺少直链地址，整单拒收：" + p);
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
      const url = String((row && row.url) || "").trim();
      let response;
      try {
        response = (await fetchWithRetry(url, 30000, fetchImpl, "browse.sh 文件取回失败 " + p)).response;
      } catch (e) {
        if (!firstError) firstError = e;
        continue;
      }
      const buf = Buffer.from(await response.arrayBuffer());
      // 确定性状态（404/405/410）会被原样交回：文件直链回这类状态就是「取不到」，
      // 绝不能把错误页字节当技能内容往下走（size/etag 只是第二道闸）。
      if (!response.ok) {
        if (!firstError) {
          firstError = new Error("browse.sh 文件取回失败 " + p + "（HTTP " + response.status + "）");
        }
        continue;
      }
      const declared = Number(row && row.size);
      if (Number.isFinite(declared) && declared >= 0 && buf.length !== declared) {
        if (!firstError) {
          firstError = new Error("browse.sh 文件长度与清单不符，拒绝落盘：" + p + "（" + buf.length + " ≠ " + declared + "）");
        }
        continue;
      }
      // sk165 实测：清单 etag 与 md5(bytes) 内容相同、字符串不等（引号/弱前缀差异）
      // ⇒ 归一后比对成立。校验不符不重试：坏字节重打多少次还是坏的。
      const want = normalizeEtag(row && row.etag);
      if (want) {
        const got = md5hex(buf);
        if (want !== got) {
          if (!firstError) {
            firstError = new Error("browse.sh 内容 md5 与清单 etag 不符，拒绝落盘：" + p + "（实取 " + got.slice(0, 12) + "… ≠ 清单 " + want.slice(0, 12) + "…）");
          }
          continue;
        }
      }
      files[p] = buf.toString("utf8");
      totalBytes += buf.length;
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(BROWSE_CONCURRENCY, list.length); i += 1) workers.push(grab());
  await Promise.all(workers);
  // 任何一件最终取不到/校验不过都整单抛错：绝不拿部分文件或坏字节冒充「已取全」。
  if (firstError) throw firstError;
  if (typeof files["SKILL.md"] !== "string") {
    throw new Error("browse.sh 清单里没有 SKILL.md，无法作为技能安装（清单 " + list.length + " 件）");
  }
  return { files, skillText: files["SKILL.md"], count: list.length, totalBytes, slug, detail };
}
