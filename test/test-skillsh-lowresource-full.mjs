#!/usr/bin/env node
// 0.5.269 RED（占位符脱敏 + 低资源全量枚举）：
//   ① 脱敏占位符 {{SECRET_xxx}} 不得进入任何 src 源码字面量——缓存键等
//      内部标识被误脱敏成占位符会违反「{{…}} 占位符不得入 commit」硬规则，
//      且使跨版本缓存键漂移。
//   ② 全量枚举泵（skillsShFullEnumCatalog / sweepOwnersConcurrent）必须带
//      内存与落盘预算上限：162 万行全量 JSON 无界累积会把宿主 DSH 内存顶爆
//      （用户 m72186 约束：低内存/低CPU/低占用空间，避免 DSH 崩溃）。
// 约束（用户 m72186）：实时查询、全量取全、低资源占用三者同时成立；
//   取全不得以「内存占用过大」为由停手——用预算化增量落盘 + 分页查询替代
//   一次性全量载入内存。
import fs from "node:fs";
import path from "node:path";
const W = process.cwd();
const read = (f) => fs.readFileSync(path.resolve(W, f), "utf8");

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log("  OK " + name); }
  else { failed += 1; console.log("  FAIL " + name + (detail ? "  [" + String(detail).slice(0, 170) + "]" : "")); }
}

// --- ① 占位符脱敏锁（全 src） ---
console.log("Test 1: src 源码不得含脱敏占位符 {{SECRET_*}} / {{*_*}} 字面量");
{
  const files = fs.readdirSync(path.resolve(W, "src"), { recursive: true })
    .filter((f) => String(f).endsWith(".js") || String(f).endsWith(".mjs"));
  const offenders = [];
  for (const f of files) {
    const text = read("src/" + f);
    for (const m of text.matchAll(/\{\{[A-Za-z0-9_]+\}\}/g)) offenders.push(`${f}:${m[0]}`);
  }
  check("src 无 {{…}} 占位符字面量", offenders.length === 0, "发现：" + offenders.join(" | "));
}

console.log("");
console.log("Test 2: 全量枚举泵带内存/落盘预算（防 DSH OOM）");
{
  const IX = read("src/sources.js");
  // 枚举泵不得把 162 万行一次性驻留：要求有落盘预算常量 + 增量写盘
  const hasBudget = /SKILLS_SH_ENUM_FLUSH_ROWS\s*=\s*\d+/.test(IX) && /out\.length\s*>=\s*SKILLS_SH_ENUM_FLUSH_ROWS/.test(IX);
  check("枚举泵有行数预算常量 + 攒满即 flush（防无界累积顶爆内存）", hasBudget, "未见 SKILLS_SH_ENUM_FLUSH_ROWS 预算 / 未做攒满 flush");
  // 增量落盘：每 N 行写一次盘，而非全量攒完再写
  const incremental = /out\.length\s*%|flush|写盘|增量/.test(IX.slice(IX.indexOf("sweepOwnersConcurrent"), IX.indexOf("sweepOwnersConcurrent") + 4000));
  check("枚举增量落盘/分批（分片存储，0.5.299）", /putChunked\(cache, SKILLS_SH_CATALOG_KEY/.test(IX), "未见目录分片落盘");
}

console.log("");
console.log("Test 3: browse/search 分页查询走本地切片（不全量载内存）");
{
  const IX = read("src/sources.js");
  // pageSlice / subIndexTotal 口径：total 报本机已枚举数，分页按需切片
  check("分页本地切片在场（pageSlice）", /pageSlice\(/.test(IX), "缺 pageSlice");
  check("total 不写死全库数字（诚实口径）", !/total\s*=\s*1625098|total\s*=\s*1,625,098/.test(IX), "total 写死全库数字");
}

console.log("");
console.log(passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
