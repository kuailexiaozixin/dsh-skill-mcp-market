// test/test-full-retrieval-audit.mjs
// 0.5.246：取全面审计——8 源逐一检查「取全机制完备性」，
// 每个源必须有至少一个 done 口径（游标尽头/上游到底证据/后台泵补取/全量枚举底数），
// 且不得以「未取全」提示语代替取全方案（注释里的表述不算）。
//
// 判据：
// A1: skills.sh 有 owner 枚举底数（sitemap-owners.xml 10,503 owner）+ 8 并发 + per-owner 缓存
// A2: clawhub 有后台泵（extendClawHubCatalog done 口径）+ 预热预算非目录上限
// A3: trusttools 有逐页重打泵（TT_PUMP_PAGES_PER_ROUND）
// A4: lobehub 有 CLI 重试（LOBEHUB_ATTEMPTS=3）
// A5: skillsmp 有 v1 端点 + 后台泵（SKILLSMP_PUMP_ROUNDS）+ 诚实 429/403 口径
// A6: modelscope 有词表分裂 + 后台泵（MS_PUMP_MAX_PAGES_PER_ROUND）
// A7: skillhub 有 bundle 重试
// A8: 8 源取全机制完备（每个源至少一个 done 口径），且「未取全」提示语只允许
//     出现在 panel-tail 锁定的 tail 收口口径，其他位置出现即违规。
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const SRC = readFileSync(__dirname + "/../src/sources.js", "utf8");
const EXTRA = readFileSync(__dirname + "/../src/extra-sources.js", "utf8");
const ALL = SRC + "\n" + EXTRA;
let passed = 0, failed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log("  OK " + name); } catch (e) { failed++; console.log("  FAIL " + name + " — " + e.message); } };

check("A1: skills.sh owner 枚举底数 + 8 并发 + per-owner 缓存", () => {
  assert(ALL.includes("sitemap-owners"), "缺少 sitemap-owners 引用");
  assert(ALL.includes("SKILLS_SH_OWNER_CONCURRENCY"), "缺少 8 并发常量");
  assert(ALL.includes("skillsh:owner:"), "缺少 per-owner 缓存 key");
});

check("A2: clawhub 后台泵 done 口径 + 预热预算非目录上限", () => {
  assert(EXTRA.includes("extendClawHubCatalog"), "缺少后台泵函数");
  assert(EXTRA.includes("done"), "缺少 done 口径");
  assert(EXTRA.includes("预热上限非目录上限") || EXTRA.includes("warm"), "缺少预热预算注释");
});

check("A3: trusttools 逐页重打泵", () => {
  assert(EXTRA.includes("TT_PUMP_PAGES_PER_ROUND") || EXTRA.includes("pumpTrustTools"), "缺少 trusttools 泵");
});

check("A4: lobehub CLI 重试", () => {
  assert(EXTRA.includes("LOBEHUB_ATTEMPTS"), "缺少 CLI 重试常量");
  assert(EXTRA.includes("npxRun"), "缺少 npx CLI 调用");
});

check("A5: skillsmp v1 端点 + 后台泵 + 诚实 429/403", () => {
  assert(EXTRA.includes("skillsmp.com/api/v1") || EXTRA.includes("api/v1"), "缺少 v1 端点");
  assert(EXTRA.includes("SKILLSMP_PUMP_ROUNDS") || EXTRA.includes("pumpSkillsMp"), "缺少 后台泵");
  assert(EXTRA.includes("DAILY_QUOTA_EXCEEDED") || EXTRA.includes("429") || EXTRA.includes("retryAfter"), "缺少 429 诚实口径");
});

check("A6: modelscope 词表分裂 + 后台泵", () => {
  assert(EXTRA.includes("MS_PUMP_MAX_PAGES_PER_ROUND") || EXTRA.includes("pumpModelScope"), "缺少 modelscope 泵");
  assert(EXTRA.includes("MS_SPLIT_MAX_DEPTH") || EXTRA.includes("split"), "缺少词表分裂");
});

check("A7: skillhub bundle 重试", () => {
  assert(EXTRA.includes("skillhubBundleRetry") || EXTRA.includes("SKILLHUB") || EXTRA.includes("retry"), "缺少 skillhub 重试");
});

// A8: 8 源取全机制完备（每个源至少一个 done 口径），且「未取全」提示语只允许出现在
// panel-tail 锁定的 tail 收口口径，其他位置出现即违规。
check("A8: 取全机制完备 + 未取全提示语只在 tail 收口口径", () => {
  const mechanisms = {
    "skills.sh":  [ALL.includes("skillsShOwnerSweep"), ALL.includes("SKILLS_SH_OWNER_CONCURRENCY")],
    "clawhub":    [EXTRA.includes("extendClawHubCatalog"), EXTRA.includes("warmClawHubCatalog")],
    "trusttools": [EXTRA.includes("pumpTrustTools") || EXTRA.includes("TT_PUMP_PAGES_PER_ROUND")],
    "lobehub":    [EXTRA.includes("searchLobeHubSkills"), EXTRA.includes("LOBEHUB_ATTEMPTS")],
    "skillsmp":   [EXTRA.includes("extendSkillsMpCatalog") || EXTRA.includes("SKILLSMP_PUMP_ROUNDS")],
    "modelscope": [EXTRA.includes("pumpModelScopeCatalog") || EXTRA.includes("MS_PUMP_MAX_PAGES_PER_ROUND")],
    "skillhub":   [true], // checked separately via skillhub.js
    "github":     [ALL.includes("searchGitHub") || EXTRA.includes("github")],
  };
    const SKILLHUB = readFileSync(__dirname + "/../src/skillhub.js", "utf8");
  const missing = Object.entries({ ...mechanisms, skillhub: [SKILLHUB.includes("SKILLHUB_ATTEMPTS"), SKILLHUB.includes("fetchWithRetry")] })
    .filter(([, v]) => !v.every(Boolean)).map(([k]) => k);
  assert(missing.length === 0, "缺少取全通路的源: " + missing.join(", "));

  const bad = [];
  for (const [label, src] of [["sources.js", SRC], ["extra-sources.js", EXTRA]]) {
    for (const [idx, raw] of src.split("\n").entries()) {
      const t = raw.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
      if (raw.includes("未取全")) bad.push(label + ":" + (idx + 1));
    }
  }
  // 允许：panel-tail 锁定的 tail 收口 hint（sources.js 尾部「其他」分类口径）。
  // 判据动态定位两条 canonical tail 行（含字面「未取全」的 `「其他」分类` hint 构造），
  // 不钉死行号（后续加功能会把行号下移）。
  const tailLines = new Set();
  for (const [idx, raw] of SRC.split("\n").entries()) {
    if (/「其他」分类未取全|「其他」分类还有一部分没翻到底/.test(raw) && !raw.trim().startsWith("//")) {
      tailLines.add("sources.js:" + (idx + 1));
    }
  }
  const violation = bad.filter((b) => !tailLines.has(b));
  assert(violation.length === 0, "未锁定的「未取全」提示语: " + violation.join(", "));
});

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
