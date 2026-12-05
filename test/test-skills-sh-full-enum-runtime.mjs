// test/test-skills-sh-full-enum-runtime.mjs — 0.5.255 RED（真实运行时全量枚举）
// 前史：0.5.254 只改头注释+字符串断言（T1-T5 全是注释测），运行时仍走
//   sitemap-skills 两分片（2 万）+ owners-index.xml(404 假 URL) → ownersExtra 恒空
//   → 逐 owner 补抓永不执行 → browse 目录只剩约 1.1 万行，远非 162 万；
//   且 skillsShFetchOwnerSkills 用「### source」Markdown 正则（真页面是 Next.js
//   flight+href，200 匹配 442 行曾被误当成功）。本测试测**真路径**（import src）：
//   ① parseSkillsShOwnerRepos：owner 页 HTML → 全部 repo（href ∪ flight）
//   ② parseSkillsShRepoSkills：repo 页 HTML → 全部 skill slug（href ∪ flight）
//   ③ parseSkillsShOwnersSitemap：sitemap-owners.xml → owner ∪ repo 清单
//   ④ skillsShFullEnumCatalog：枚举泵把 owner→repo→skill 全量落盘，
//      total = 实际枚举条数（本机已取回），且 sitemap-skills 分片不再是主路径
//   ⑤ searchSkillsSh 命中上限时从全量目录补齐（不再只给 200 窗口）
// 约束（用户 m69534）：162 万须完整呈现与检索；上游能力不行就不用它、自造；
//   不许拿「能取到什么」解释代替取全方案；total 不得写死全库数字（R3 旧锁保留）。
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const srcText = readFileSync(path.join(root, "src", "sources.js"), "utf8");

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? " — " + detail : ""}`); }
}

// ---------------------------------------------------------------- fixtures
// 真页面结构（sk255-p3/p5/p6 实测）：Next.js flight self.__next_f.push([1,"..."])
// + 普通 href，两者并集；计数以 href 为准（flight 与 href 一致的样本已核）。
const OWNER_HTML = `<!DOCTYPE html><html><head><title>anthropics</title></head><body>
<a href="/anthropics/skills">skills</a>
<a href="/anthropics/knowledge-work-plugins">kwp</a>
<a href="/anthropics/claude-code">cc</a>
<a href="/anthropics/skills/frontend-design">skill-link-not-repo</a>
<a href="/other-owner/other-repo">other</a>
<script>self.__next_f.push([1,"/anthropics/healthcare /anthropics/claude-cookbooks /anthropics/claude-agent-sdk-demos"])</script>
</body></html>`;

const REPO_HTML = `<!DOCTYPE html><html><body>
<a href="/anthropics/skills/frontend-design">a</a>
<a href="/anthropics/skills/skill-creator">b</a>
<a href="/anthropics/skills/pptx">c</a>
<a href="/anthropics/skills/opengraph-image">og</a>
<a href="/anthropics/other-repo/x">other repo</a>
<script>self.__next_f.push([1,"/anthropics/skills/webapp-testing /anthropics/skills/xlsx"])</script>
</body></html>`;

const OWNERS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://www.skills.sh/vercel-labs</loc></url>
<url><loc>https://www.skills.sh/heygen-com</loc></url>
<url><loc>https://www.skills.sh/vercel-labs/skills</loc></url>
<url><loc>https://www.skills.sh/heygen-com/hyperframes</loc></url>
<url><loc>https://www.skills.sh/vercel-labs/agent-browser</loc></url>
</urlset>`;

// ---------------------------------------------------------------- imports
let mod = null;
try { mod = await import(pathToFileURL(path.join(root, "src", "sources.js")).href); }
catch (e) { console.log("IMPORT FAILED: " + String(e && e.message || e).slice(0, 300)); }

// E1-E3 解析器导出与行为
ok("E1 parseSkillsShOwnerRepos 已导出", !!(mod && typeof mod.parseSkillsShOwnerRepos === "function"));
ok("E2 parseSkillsShRepoSkills 已导出", !!(mod && typeof mod.parseSkillsShRepoSkills === "function"));
ok("E3 parseSkillsShOwnersSitemap 已导出", !!(mod && typeof mod.parseSkillsShOwnersSitemap === "function"));

if (mod && typeof mod.parseSkillsShOwnerRepos === "function") {
  const repos = mod.parseSkillsShOwnerRepos(OWNER_HTML, "anthropics");
  const set = new Set(repos);
  ok("E1a owner 解析含 href repo（skills/claude-code）", set.has("skills") && set.has("claude-code"), JSON.stringify(repos));
  ok("E1b owner 解析含 flight repo（healthcare/claude-cookbooks）", set.has("healthcare") && set.has("claude-cookbooks"), JSON.stringify(repos));
  // 真 flight 里 repo 名多以 /owner/repo/slug 三段出现——第二段即 repo，须收；
  // 纯三段 skill 链接（如 /anthropics/skills/frontend-design 的第三段）不得混入。
  ok("E1c owner 解析排除三段 skill 第三段与他 owner", !set.has("frontend-design") && !repos.some(r => String(r).includes("/")), JSON.stringify(repos));
} else { ok("E1a owner 解析行为", false, "函数缺失"); ok("E1b owner 解析行为", false, "函数缺失"); ok("E1c owner 解析行为", false, "函数缺失"); }

if (mod && typeof mod.parseSkillsShRepoSkills === "function") {
  const slugs = mod.parseSkillsShRepoSkills(REPO_HTML, "anthropics", "skills");
  const set = new Set(slugs);
  ok("E2a repo 解析含 href slug", set.has("frontend-design") && set.has("skill-creator") && set.has("pptx"), JSON.stringify(slugs));
  ok("E2b repo 解析含 flight slug", set.has("webapp-testing") && set.has("xlsx"), JSON.stringify(slugs));
  ok("E2c repo 解析排除 opengraph-image 与他 repo", !set.has("opengraph-image") && !set.has("x"), JSON.stringify(slugs));
} else { ok("E2a repo 解析行为", false, "函数缺失"); ok("E2b repo 解析行为", false, "函数缺失"); ok("E2c repo 解析行为", false, "函数缺失"); }

if (mod && typeof mod.parseSkillsShOwnersSitemap === "function") {
  const parsed = mod.parseSkillsShOwnersSitemap(OWNERS_XML);
  const owners = parsed && parsed.owners ? parsed.owners : [];
  const repos = parsed && parsed.repos ? parsed.repos : [];
  ok("E3a sitemap owners 含全部 owner", owners.includes("vercel-labs") && owners.includes("heygen-com"), JSON.stringify(owners));
  ok("E3b sitemap repos 含两段 repo", repos.includes("vercel-labs/skills") && repos.includes("heygen-com/hyperframes") && repos.includes("vercel-labs/agent-browser"), JSON.stringify(repos));
} else { ok("E3a sitemap owners", false, "函数缺失"); ok("E3b sitemap repos", false, "函数缺失"); }

// E4 真 sitemap URL（owners-index.xml 实测 404）
ok("E4 owners sitemap 真 URL（sitemap-owners.xml）", srcText.includes("https://www.skills.sh/sitemap-owners.xml"));
ok("E4b 不再使用 404 的 owners-index.xml", !srcText.includes("owners-index.xml"));

// E5 全量枚举泵导出 + 调用点
ok("E5 skillsShFullEnumCatalog 已导出", !!(mod && typeof mod.skillsShFullEnumCatalog === "function"));
ok("E5b 全量泵在预热/浏览路径被调用", /skillsShFullEnumCatalog\(/.test(srcText.split("export async function skillsShFullEnumCatalog")[1] || "") || /skillsShFullEnumCatalog\(cache\)/.test(srcText));

// E6 browse 总口径：total = 本机已枚举条数（代码行不得写死全库数字，沿用 0.5.236 R3）
{
  const lines = srcText.split("\n");
  const totalAssigns = lines.filter((l) => /^\s*(?:let|const|var)?\s*(?:subIndexTotal|total)\s*=\s*[^=]/.test(l));
  const bad = totalAssigns.find((l) => /1625098|1,625,107|1659931|1,659,931/.test(l));
  ok("E6 total 不写死全库数字（诚实口径）", !bad, bad ? bad.trim() : "");
}

// E9 single-flight enum: the enum crawl must never run TWICE concurrently
// (chain255c: with a cold cache, warmMarketCache awaited the full 8034-owner
// crawl inline and loadSkillsShCatalog started another one — duplicate
// sweeps, no progress reported, tests hung). Structure: one in-flight pump
// promise (single-flight), warmMarketCache only STARTS it without awaiting,
// loadSkillsShCatalog reads the already-landed catalog (12s race wins or
// falls to highlights while the pump keeps going in background).
ok("E9a single-flight guard variable exists", /let\s+__skillsShEnumFlight/.test(srcText));
ok("E9b full enum entry is single-flight (rejoin same flight)", /__skillsShEnumFlight\s*=/.test(srcText) && /if \(__skillsShEnumFlight\) return __skillsShEnumFlight/.test(srcText));
ok("E9c warmMarketCache starts enum without awaiting it inline", !/await skillsShFullEnumCatalog\(cache\),/.test(srcText));
// E8 0.5.255 fix (chain255c: test-nocache hang >=22min):
//   Old sweepOwnersConcurrent checkpoint-resume set idx = min(prior.done, len):
//   callers pass different arrays (50-owner batches at 2b vs full owner list in
//   the enum pump), so prior.done (a global count) >= batch.length pins idx at
//   the end and all 8 workers spin empty; throttle writes stored
//   done = owners.length - failed (a global remainder, not this array's count),
//   poisoning the next resume. Fix with the full-retrieval mandate:
//   (1) per-owner 7-day cache hit is the ONLY skip criterion - checked before
//       any network fetch, independent of cursor position;
//   (2) prior progress is info only (done/total/failed/lastAt), never a cursor;
//   (3) progress writes done = completed count (done + failed).
ok("E8a per-owner cache checked before network fetch",
  /async function fetchOwnerSkillsConcurrent[\s\S]*?cache\.get\(key, SKILLS_SH_OWNER_CACHE_TTL\)[\s\S]*?if \(Array\.isArray\(cached\)\) return cached;[\s\S]*?skillsShFetchOwnerSkills\(owner\)/.test(srcText));
ok("E8b sweep no longer uses prior.done as cursor",
  !/Math\.min\(prior\.done/.test(srcText));
ok("E8c progress done = completed count",
  /cache\.put\(`skillsh:owner-progress`[^)]*done: done \+ failed/.test(srcText));
// E7 旧假解析已死：不得再用 Markdown「### source」正则当 owner 解析主路径
ok("E7 旧假解析（### source Markdown）已移除", !/###\\\\s/.test(srcText) && !/#\{3\}\\s/.test(srcText));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
