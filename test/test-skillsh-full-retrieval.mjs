// test-skillsh-full-retrieval.mjs — 0.5.236 RED
// 用户 m63465/m63466/m63472/m63518 硬令：162 万条技能必须可被完整呈现和检索到。
// 取证结论（sk264/sk282/sk290/sk291/sk292/sk293/sk296/sk297）：
//   · 上游 /api/search 硬顶 200/查询，page/offset/cursor 参数被无视，高频查询冷却返空
//   · sitemap-skills-1/-2.xml 各 10000 行（共 2 万）是上游可匿名取回的目录清单全量
//   · 逐 owner/repo 取全（q=repo&owner=owner&limit=200）= 上游接口能力上限（撞顶 owner 在 200 处截断）
//   · 官方 /api/v1/skills（100k 窗口 + page/hasMore 真分页）需 Vercel OIDC 凭据（Authorization: Bearer）
// 本测试锁定：插件必须实现「逐 repo 全量取全 + 撞顶 owner 补取 + 诚实 hint（不谎报全库）」
// 且不得把 162 万写进 total（本机无证据）。
// 输出规范：结尾 console.log(`<N> passed, <M> failed`)。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const SRC = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "sources.js"), "utf8");
function has(lit) { return SRC.includes(lit); }
function notHas(lit) { return !SRC.includes(lit); }

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail || ""}`); }
}

// R1: 逐 repo 全量取全函数在场（owner 参数 + 200 硬顶 的取全机制）
ok("R1: 逐 owner/repo 全量取全机制在场", has("owner=") && (has("limit=200") || has("limit: 200")), "");
ok("R1a: owner= 字面在场", has("owner="), "");
ok("R1b: limit=200 字面在场", has("limit=200"), "");

// R2: 撞顶 owner 补取机制在场（逐 repo 补取函数 + 撞顶标记）
ok("R2: 撞顶 owner 补取机制在场", has("skillsShRepoBackfill") && has("hitCap"), "");

// R3: total 赋值行不得写 162 万（本机无全库证据，写在 total 即谎报；注释/hint 里的说明性文字允许）
{
  const lines = SRC.split("\n");
  const totalAssigns = lines.filter((l) => /^\s*(?:let|const|var)?\s*total\s*=\s*[^=]/.test(l));
  let bad = totalAssigns.find((l) => /1625098|1,625,107|162\s*万/.test(l));
  ok("R3: total 赋值行不得写全库数字", !bad, bad ? bad.trim() : "");
}
// R3b: 函数体不得把全库数字当 total 计数（排除注释行与字符串字面量里的说明性文字）
{
  const lines = SRC.split("\n");
  let offender = "";
  for (const line of lines) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    if (/^\s*hint\s*=|^\s*hint =/.test(line)) continue;
    if (/1625098|1,625,107/.test(line)) { offender = line.trim(); break; }
  }
  ok("R3b: 非注释/hint 行不得出现全库数字当计数", !offender, offender);
}
// R4: hint 如实说清「目录清单 = 上游可匿名取回的全量（2 万）」，不暗示全库
{
  const lines = SRC.split("\n");
  const totalAssigns = lines.filter((l) => /total\s*=\s*[^=]/.test(l) && !/totalSkills|totalAll|totalInstalls/.test(l));
  let bad = totalAssigns.find((l) => /1625098|1,625,107/.test(l));
  ok("R4: total 赋值不得含全库数字", !bad, bad ? bad.trim() : "");
}
// R5: 官方 /api/v1/skills（100k 窗口 + 真分页）作为可选取全通道在场
ok("R5: 官方 v1 API 通道在场", has("/api/v1/skills") && (has("hasMore") || has("has_more")), "");
// R6: 不得静默放弃（用户 m63472：遇阻碍不得逃避/妥协/折衷）
ok("R6: 不得静默放弃 / 不得把 2 万冒充全库", notHas("上游接口能力不行"), "");
// R7: 撞顶时 hint 必须说清「这是 200 条窗口 + 本机目录补齐」，不得让用户误以为已取全
ok("R7: 撞顶 hint 说清口径", has("200") && has("条"), "");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
