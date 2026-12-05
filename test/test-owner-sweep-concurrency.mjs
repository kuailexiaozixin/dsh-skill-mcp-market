// 0.5.248 RED：owner sweep 限流 + 进度节流
// 判据：
//   O1 sources.js 含 SKILLS_SH_MAX_CONCURRENT_SWEEPS（= 50，每批 50 owner 走一轮 8 并发池）
//   O2 worker 函数内 localCount 计数 + 每 250 owner 才 put 一次增量进度（localCount % 250 === 0）
//   O3 ②b 调用处 ownerRows 由分批 sweepOwnersConcurrent 收集（for 循环 + batchRows.push）
//   O4 sweepOwnersConcurrent 仍保留 CONCURRENCY=8 worker 池（SKILLS_SH_OWNER_CONCURRENCY）
//   O5 fetchOwnerSkillsConcurrent 的 per-owner cache key（skillsh:owner:<owner>）不变
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(HERE, "..", "src", "sources.js"), "utf8").replace(/\r\n/g, "\n");
let passed = 0, failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log("OK   " + name); }
  else { failed += 1; console.log("FAIL " + name + (detail ? " [" + String(detail).slice(0, 200) + "]" : "")); }
}

// O1：SKILLS_SH_MAX_CONCURRENT_SWEEPS 常量在场
check("O1 SKILLS_SH_MAX_CONCURRENT_SWEEPS 常量在场（= 50）", /const SKILLS_SH_MAX_CONCURRENT_SWEEPS\s*=\s*50/.test(src), src.match(/SKILLS_SH_MAX_CONCURRENT_SWEEPS/g)?.length + " refs");

// O2：worker 内 localCount 计数 + 每 250 owner 才 put 增量进度
check("O2 worker 内 localCount % 250 === 0 节流进度 put", /localCount % 250 === 0/.test(src), "");
check("O2b worker 声明 let localCount = 0", /let localCount = 0/.test(src), "");

// O3：枚举泵调用处 ownerRows 由 sweepOwnersConcurrent 收集（skillsShFullEnumCatalog 直连）
// 0.5.255 订正（chain255d 实测 test-paging 挂死）：旧「②b 内联分批调用」已删——
// skillsShCatalog 是同步快速兜底，逐 owner 枚举只走 skillsShFullEnumCatalog 单例泵；
// 判据改为泵入口直连 sweep（owners 名单一次交池）+ 分批常量作为批边界上限保留。
// O3：枚举泵调用处 ownerRows 由 sweepOwnersConcurrent 收集（直连）
check("O3 ownerRows 由枚举泵直连 sweep 收集", /const ownerRows = await sweepOwnersConcurrent\(owners, cache\)/.test(src), "");
check("O3b 分批常量 SKILLS_SH_MAX_CONCURRENT_SWEEPS=50 仍作批边界上限在场", /SKILLS_SH_MAX_CONCURRENT_SWEEPS/.test(src), "");

// O4：worker 池仍 CONCURRENCY=8
check("O4 worker 池 CONCURRENCY=8（SKILLS_SH_OWNER_CONCURRENCY）保留", /SKILLS_SH_OWNER_CONCURRENCY/.test(src) && /Array\.from\(\{ length: Math\.min\(SKILLS_SH_OWNER_CONCURRENCY/.test(src), "");

// O5：per-owner cache key 不变
check("O5 fetchOwnerSkillsConcurrent per-owner cache key（skillsh:owner:<owner>）不变", /skillsh:owner:/.test(src), "");

console.log("");
console.log(passed + " passed, " + failed + " failed");
process.exitCode = failed ? 1 : 0;
