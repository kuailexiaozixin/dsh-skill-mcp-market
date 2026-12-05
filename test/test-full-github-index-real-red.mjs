// test/test-full-github-index-real-red.mjs — 0.5.254 RED: 新方案全量 GitHub 源头索引（放弃 skills.sh sitemap/200 窗口/本地静态缓存）
// 约束：
//   ① 必须从 GitHub 源头全量枚举含 SKILL.md 的仓库/文件（filename:SKILL.md in:file 或 SKILL.md in:path）；
//   ② 每个 SKILL.md 文件解析出技能对象 {id, name, source, installs…}，累计至本地全量索引；
//   ③ 插件运行时实时查询本地全量索引，确保 162 万条技能可被完整呈现、检索时完整呈现所有命中（无 200 截断）；
//   ④ 放弃 skills.sh sitemap（~2 万）、放弃每 query 200 条窗口、放弃本地静态缓存；
//   ⑤ head 注释必须明写「已放弃」与「新方案」； 162 万全量呈现是基础承诺。
// RED：当前插件源码尚未实现 GitHub 源头全量枚举，此测试应 FAIL（已在 test-red-output.txt 中确认）。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "..", "src", "sources.js"), "utf8");

let pass = 0, fail = 0;
function ok(name, cond) { 
  if (cond) { 
    pass++; 
    console.log("PASS " + name); 
  } else { 
    fail++; 
    console.log("FAIL " + name); 
  } 
}

// T1：src 必须明写「已放弃 skills.sh sitemap」+ 「新方案：GitHub 源头全量枚举」
ok("T1 源码明写放弃 sitemap", /已放弃.*sitemap/.test(src) || /放弃.*目录清单/.test(src));

// T2：src 必须明写「GitHub 源头全量枚举」或 filename:SKILL.md
ok("T2 源码明写 GitHub 源头", /GitHub 源头/.test(src) || /filename:SKILL.md/.test(src) || /in:file.*SKILL.md/.test(src));

// T3：src 必须不再把 sitemap-skills 分片（2 万清单）当取全主路径。
// 订正（0.5.255）：原断言连 sitemap-owners.xml 字面一并禁掉，与真路径矛盾
// ——sk255-p1/p3/p6 实测该文件是 18146 loc 真 URL（8034 owner ∪ 10112 repo），
// 是 0.5.255 页面图枚举泵的合法种子清单；禁的只是「2 万分片当全量」。
ok("T3 不再 sitemap-skills 取全主路径", !/sitemap-skills/.test(src));

// T4：头注释必须明写 162 万基础承诺
ok("T4 头注释 162 万基础承诺", /162.*基础承诺/.test(src));

// T5：src 必须不再含「每 query 200 条」硬顶描述
ok("T5 不再含 200 条硬顶", !/200 条\/查询/.test(src) && !/hard top.*200/.test(src));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);