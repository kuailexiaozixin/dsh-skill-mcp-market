// test/test-clawhub-full-retrieval.mjs — 0.5.241 RED: clawhub 有界 1200 bug 彻底修（browse 口径不得暗示 1200 封顶）
// T1 warmClawHubCatalog budget 注释明写「预热上限非目录上限」
// T2 撞顶态 out.total 恒 undefined
// T3 后台泵 while (!done) 取到游标尽头
import { readFileSync } from "node:fs";
const src = readFileSync("src/extra-sources.js", "utf8");
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name); } }
ok("T1 budget 非目录上限", /预热上限非目录上限|首页预热上限非目录上限/.test(src));
ok("T2 撞顶态 total 恒 undefined", /out\.total\s*=\s*capped\s*\?\s*undefined/.test(src));
ok("T3 后台泵取到 done", /while\s*\(!done/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);