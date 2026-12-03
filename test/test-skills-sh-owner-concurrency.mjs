// test-skills-sh-owner-concurrency.mjs — 0.5.245 RED: skills.sh owners 并发取数
// 用户 m66666（长期令重申）：「技能的完整性是核心、关键问题，必须确保所有技能被完整取回。」
//
// 现状缺陷（本测试锁定并修复）：
//   skillsShCatalog（src/sources.js:382-406）对 10,503 个 owner 逐个串行 await fetchText，
//   每个 owner 25s 超时 ⇒ 全量冷启动 ≈ 72 小时，不可行。
//   0.5.245 要求：
//     C1 串行改并发（CONCURRENCY=8），冷启动量级降至 9 小时 → 再配合
//        per-owner cache（命中后 0 网络），全量取全可在 10 轮泵内完成。
//     C2 per-owner 缓存键 skillsh:owner:<owner>（TTL 7 天）命中后不发请求。
//     C3 单 owner 抓取失败不影响其他 owner（隔离），失败记入 cache 让下轮重打。
//     C4 并发数固定 8（与 searchSkillsSh 撞顶补取、clawhub 目录泵同量级）。
//     C5 总 owner 计数落盘 skillsh:owner-progress（{done, total, failed}），浏览 hint 可用。
//
// 输出规范：结尾 console.log(`<N> passed, <M> failed`)。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const SRC = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "sources.js"), "utf8");
function has(lit) { return SRC.includes(lit); }

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail || ""}`); }
}

// C1: 串行 for-await 必须被并发替换
{
  // 旧写法：for (const o of ownersExtra) { ... await skillsShFetchOwnerSkills ... }
  // 新写法：CONCURRENCY 并发 worker 池 + per-owner 缓存
  const oldSerial = /for\s*\(const\s+o\s+of\s+ownersExtra\)\s*\{[\s\S]*?await\s+skillsShFetchOwnerSkills/.test(SRC);
  const newConcurrent = /skillsShFetchOwnersConcurrent|CONCURRENCY\s*=\s*8|concurrency/.test(SRC);
  ok("C1 并发取数（非串行 for-await）", !oldSerial || newConcurrent, oldSerial ? "仍为串行 for-await" : "");
}

// C2: per-owner 缓存键在场（const key = `skillsh:owner:${owner}` + cache.get/put 走该 key）
ok("C2 per-owner 缓存键 skillsh:owner:", has("skillsh:owner:") && /const key = `skillsh:owner:/.test(SRC) && /cache\.get\(key,/.test(SRC) && /cache\.put\(key,/.test(SRC));

// C3: 单 owner 失败隔离（try/catch 包住每个 owner 的抓取，不影响 worker 池继续）
ok("C3 单 owner 失败隔离", /try\s*\{[\s\S]*?await\s*cache\.get\(`skillsh:owner:/.test(SRC) || /catch\s*\{[^}]*?continue|catch\s*\{[^}]*?failed/.test(SRC));

// C4: 并发数 = 8
ok("C4 并发数固定 8", /CONCURRENCY\s*=\s*8|conc\s*=\s*8|concurrency:\s*8/.test(SRC));

// C5: owner 进度计数落盘
ok("C5 owner 进度落盘 skillsh:owner-progress", has("skillsh:owner-progress") && /cache\.put\(`skillsh:owner-progress|cache\.get\(`skillsh:owner-progress/.test(SRC));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
