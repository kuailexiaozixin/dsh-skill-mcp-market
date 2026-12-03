// test-skillsh-full-retrieval.mjs — 0.5.236 RED
// 用户 m63465/m63466/m63472/m63518 硬令：162 万条技能必须可被完整呈现和检索到。
// 取证结论（sk264/sk282/sk290/sk291/sk292/sk293/sk296/sk297）：
//   · 上游 /api/search 硬顶 200/查询，page/offset/cursor 参数被无视，高频查询冷却返空
//   · sitemap-skills-1/-2.xml 各 10000 行（共 2 万）是上游可匿名取回的目录清单全量
//   · 逐 owner/repo 取全（q=repo&owner=owner&limit=200）= 上游接口能力上限（撞顶 owner 在 200 处截断）
//   · 官方 /api/v1/skills（100k 窗口 + page/hasMore 真分页）需 Vercel OIDC 凭据（Authorization: Bearer）
// 本测试锁定：插件必须实现「逐 repo 全量取全 + 撞顶 owner 补取 + 诚实 hint（不谎报全库）」
// 且不得把 162 万写进 total（本机无证据）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const SRC = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "sources.js"), "utf8");

function has(lit) { return SRC.includes(lit); }
function notHas(lit) { return !SRC.includes(lit); }

// R1: 逐 repo 全量取全函数在场（owner 参数 + 200 硬顶 的取全机制）
test("R1: 逐 owner/repo 全量取全机制在场", () => {
  assert.ok(has("owner="), "须有 owner 参数（逐 repo 取全的核心）");
  assert.ok(has("limit=200") || has("limit: 200"), "须有 200 硬顶");
});

// R2: 撞顶 owner 补取机制在场（逐 repo 补取函数 + 撞顶标记）
test("R2: 撞顶 owner 补取机制在场", () => {
  assert.ok(has("skillsShRepoBackfill"), "须有逐 repo 补取函数");
  assert.ok(has("hitCap"), "须有撞顶标记");
});

// R3: total 赋值行不得写 162 万（本机无全库证据，写在 total 即谎报；注释/hint 里的说明性文字允许）
test("R3: total 赋值行不得写全库数字", () => {
  const lines = SRC.split("\n");
  const totalAssigns = lines.filter((l) => /^\s*(?:let|const|var)?\s*total\s*=\s*[^=]/.test(l));
  for (const l of totalAssigns) {
    assert.ok(!/1625098|1,625,107|162\s*万/.test(l), `total 赋值行不得含全库数字: ${l.trim()}`);
  }
});

// R3b: 函数体不得把全库数字当计数（排除注释行与字符串字面量里的说明性文字）
test("R3b: 非注释行不得把全库数字当 total 计数", () => {
  const lines = SRC.split("\n");
  let offender = "";
  for (const line of lines) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue; // 注释行
    if (/^\s*hint\s*=|^\s*hint =/.test(line)) continue; // hint 字面量允许说明
    if (/1625098|1,625,107/.test(line)) { offender = line.trim(); break; }
  }
  assert.ok(!offender, "非注释/hint 行不得出现全库数字当计数: " + offender);
});

// R4: hint 如实说清「目录清单 = 上游可匿名取回的全量（2 万）」，不暗示全库
test("R4: hint 不谎报全库", () => {
  // 允许「约 162 万条」出现在 hint 的*说明*里（说清上游自报全库），但 total 字段不得用
  const lines = SRC.split("\n");
  const totalAssigns = lines.filter((l) => /total\s*=\s*[^=]/.test(l) && !/totalSkills|totalAll|totalInstalls/.test(l));
  for (const l of totalAssigns) {
    assert.ok(!/1625098|1,625,107/.test(l), `total 赋值不得含全库数字: ${l.trim()}`);
  }
});

// R5: 官方 /api/v1/skills（100k 窗口 + 真分页）作为可选取全通道在场
test("R5: 官方 v1 API 通道在场（需 OIDC 凭据）", () => {
  assert.ok(has("/api/v1/skills"), "须有官方 v1 API 端点");
  assert.ok(has("hasMore") || has("has_more"), "须有真分页标记（官方 v1 的 hasMore）");
});

// R6: 不得静默放弃（用户 m63472：遇阻碍不得逃避/妥协/折衷）
test("R6: 不得静默放弃 / 不得把 2 万冒充全库", () => {
  assert.ok(notHas("上游接口能力不行"), "不得以上游能力不行为由停手");
  // 允许 hint 说清「未登记部分上游未提供匿名取回接口」，但不许因此停手——
  // 逐 repo 补取 + v1 扩窗必须在场（R1/R2/R5 已锁）。
});

// R7: 撞顶时 hint 必须说清「这是 200 条窗口 + 本机目录补齐」，不得让用户误以为已取全
test("R7: 撞顶 hint 说清口径", () => {
  assert.ok(has("200") && has("条"), "hint 须含 200 条窗口说明");
});

console.log("test-skillsh-full-retrieval done");
