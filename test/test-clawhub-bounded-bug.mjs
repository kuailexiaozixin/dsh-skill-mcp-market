// 0.5.240 RED：clawhub 有界 1200 bug 判据
// T1 warmClawHubCatalog 不得把 1200 当目录上限（budget 只限预热，不是交付口径）
// T2 browse 交付的 out.total 不得暗示目录只有 budget（撞顶态 total 恒 undefined）
// T3 后台泵 extendClawHubCatalog 取到 done（游标尽头）才是取全口径
import { readFileSync } from "node:fs";
import path from "node:path";
const src = readFileSync(path.join(process.cwd(), "src", "extra-sources.js"), "utf8");
let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("PASS " + name); }
  else { fail++; console.log("FAIL " + name); }
}
// T1: warmClawHubCatalog 的 budget 注释/口径不得说「目录只有 1200」
ok("T1 warmClawHubCatalog budget 是预热上限非目录上限", !/目录只有\s*1200|最多\s*1200\s*行/.test(src));
// T2: 撞顶态 out.total 恒 undefined（不报窗口深度冒充目录条数）
ok("T2 撞顶态 total 恒 undefined", /out\.total\s*=\s*capped\s*\?\s*undefined/.test(src));
// T3: 后台泵 while (!done) 取到游标尽头
ok("T3 后台泵取到 done", /while\s*\(!done/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
