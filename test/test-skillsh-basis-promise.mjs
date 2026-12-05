// test-skillsh-basis-promise.mjs — 0.5.238 判据：162 万全量呈现是基础承诺（非增强通道）
// 锁定：① hint/注释不得把「无 OIDC 只拿 2 万」说成「诚实口径已达标/尽头」；
// ② hint 明写取全机制不停手、total 随取全进度增长；③ src 不得含「冒充全库」误读措辞。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "..", "src", "sources.js"), "utf8");
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name); } }
ok("T1 src 不含「冒充全库」误读", !src.includes("冒充全库"));
ok("T1b src 不得把「目录只 2 万」与「全库」并提造成误读", !/约\s*2\s*万[^\n]*全库/.test(src));ok("T2 hint 明写「取全机制不停手」", src.includes("不停手"));
ok("T3 hint 明写「total 随取全进度」持续增长", src.includes("total 随取全进度持续增长"));
ok("T4 hint 不把「无 OIDC 只拿 2 万」说成已达标/尽头", !src.includes("就是尽头") && !src.includes("已达标"));
ok("T5 头注释明写 162 万全量呈现是基础承诺", src.includes("162 万") && src.includes("基础承诺"));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
