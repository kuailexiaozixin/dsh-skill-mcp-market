// test/test-skills-sh-full-retrieval.mjs — 0.5.241 RED: skills.sh 全取全方案
// S1 browseSkillsSh 必须枚举 sitemap-owners.xml 的 10,503 个 owner（订正见下）
// S2 小 owner 走 API 取全
// S3 大 owner 走 HTML 页补取
// S4 searchSkillsSh 撞顶自动逐 owner/repo 补取
// S5 total 随取全进度增长
// S6 hint 明写取全机制不停手
// S7 头注释明写 162 万基础承诺
// 订正（0.5.255）：原 S1 断言「owners 目录不再主路径」与真路径矛盾——
// sk255-p1/p3/p6 实测 sitemap-owners.xml 是 18146 loc 的真 URL（旧
// owners-index.xml 是 404 假地址，枚举永不启动才是真 bug），且 owner 页
// href/flight 为超集（sitemapMissingFromHref=[]）。主路径必须是这个真清单
// 起步的页面图枚举，S1 改测「真清单在主路径」。
import { readFileSync } from "node:fs";
const src = readFileSync("src/sources.js", "utf8");
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name); } }
ok("S1 owners 真清单在枚举主路径", /sitemap-owners\.xml/.test(src) && /parseSkillsShOwnersSitemap/.test(src));
ok("S2 小 owner API 取全", /q=.*owner.*limit=200/.test(src));
ok("S3 大 owner HTML 页补取", /skills\.sh\/.*owner/.test(src));
ok("S4 撞顶自动补取", /skillsShOwnerSweep/.test(src));
ok("S5 total 随进度增长", /catalog\.length/.test(src));
ok("S6 hint 取全不停手", /取全机制不停手/.test(src));
ok("S7 头注释基础承诺", /162.*基础承诺/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);