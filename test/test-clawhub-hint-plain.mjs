// test-clawhub-hint-plain.mjs — 0.5.237 clawhub 搜索撞顶 hint 措辞通俗化（TDD）
// 判据：① 全 src 不含弱承诺「能多接一些」；② catWaiting 支 hint 不再承诺「一些」而说补取完毕；
// ③ capped 态 total 永不写窗口深度（防谎报）。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "..", "src", "extra-sources.js"), "utf8");
let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}`); }
}
// H1 弱承诺清零
ok("H1 src 无「能多接一些」弱承诺", !src.includes("能多接一些"));
// H2 catWaiting 支措辞（累积完成后…补取完毕）
ok("H2 catWaiting 支说「已从目录中补取完毕」", src.includes("累积完成后同样的词已从目录中补取完毕"));
// H3 capped 态 total 不写窗口深度（out.total = capped ? undefined : merged.length）
ok("H3 capped 态 total 恒 undefined", /out\.total = capped \? undefined : merged\.length/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
