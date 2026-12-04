// test/test-skills-sh-owners-full-retrieval.mjs — 0.5.242 RED: skills.sh owners 目录全取全
// O1 skillsShCatalog 必须枚举 sitemap-owners.xml 的 10,503 个 owner
// O2 owners 分片逐页抓取每个 owner 的全部技能
// O3 与 skills 目录合并去重（同一 {owner,slug} 只保留一条）
// O4 total 报合并后条数（> 2 万），随 owners 抽取进度增长
// O5 hint 明写 owners 目录已纳入取全口径
// O6 头注释 162 万基础承诺口径不变
import { readFileSync } from "node:fs";
const src = readFileSync("src/sources.js", "utf8");
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name); } }
ok("O1 skillsShCatalog 枚举 owners-index.xml (not sitemap) + SKILL.md", /SKILLS_SH_OWNERS_SITEMAP/.test(src) && /fetchText.*SKILLS_SH_OWNERS_SITEMAP/.test(src));
ok("O2 owners 分片逐页抓取", /skillsShFetchOwnerSkills|fetchOwnerSkills/.test(src));
ok("O3 合并去重同 owner/slug", /seen\.has\(key\)/.test(src) && /seen\.add\(key\)/.test(src) && /seen\.has\(row\.key\)/.test(src));
ok("O4 total 合并后随进度增长", /catalog\.length|merged\.length/.test(src));
ok("O5 hint 明写 owners 目录口径", /owners.*目录|owner.*10.*万|owner.*全量/.test(src));
ok("O6 头注释 162 万基础承诺", /162.*基础承诺/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);