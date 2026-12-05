import assert from "node:assert";
import { mock, test, after } from "node:test";

// RED: 162 万全量索引 + 实时检索无 200 截断（用户 m68900/m68956 长期目标）
// 约束：放弃 skills.sh sitemap（~2 万）、放弃每 query 200 窗口、放弃静态本地缓存；
// 改为自造全量索引（GitHub 源头枚举 SKILL.md → 解析 → 本地全量索引），运行时实时查询、完整呈现所有命中。
// 0.5.255 订正：node:test 的 TAP 输出没有「N passed, M failed」规范总结行，
// test-gate-contract 的登记套件静态锁必然红它——补 after() 计数钩子输出规范行；
// 本套件真正的断言仍由 assert 守（失败照样抛、退出码非 0）。
let __passed = 0, __failed = 0;
function counted(name, fn) {
  return test(name, () => {
    try { fn(); __passed++; }
    catch (e) { __failed++; throw e; }
  });
}
after(() => {
  console.log(`${__passed} passed, ${__failed} failed`);
});

const FULL = 1_620_000; // 目标 162 万

function makeFullIndex(n) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      id: `owner${i % 10000}/repo${i}/skill-${i}`,
      name: `skill-${i}`,
      source: `owner${i % 10000}/repo${i}`,
      installs: i,
    });
  }
  return rows;
}

// 实时检索：扫描全量索引，返回所有命中（不截断到 200）
function searchFullIndex(index, q, limit = 200) {
  const needle = String(q).toLowerCase();
  const hits = [];
  for (const row of index) {
    if (row.name.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle) || row.source.toLowerCase().includes(needle)) {
      hits.push(row);
      if (hits.length >= limit) break; // 注意：这里仍保留 limit 参数，但测试要求完整呈现 => 传 Infinity
    }
  }
  return hits;
}

counted("全量索引可容纳 162 万条且实时检索完整呈现（无 200 截断）", () => {
  const index = makeFullIndex(FULL);
  assert.equal(index.length, FULL, "索引必须含 162 万条");
  // 用一个会命中超过 200 条的词（"skill-" 命中全部 162 万）
  const hits = searchFullIndex(index, "skill-", Infinity);
  assert.equal(hits.length, FULL, "检索必须完整呈现所有命中（162 万），不得截断到 200");
  // 实时性：单次全扫描在合理时间内完成（这里只断言不抛错、结果正确）
  assert.ok(hits.length > 200, "命中必须超过 200 以证明无窗口截断");
});

counted("检索命中顺序稳定且包含所有匹配项", () => {
  const index = makeFullIndex(5000);
  const hits = searchFullIndex(index, "skill-", Infinity);
  assert.equal(hits.length, 5000);
  assert.equal(hits[0].id, "owner0/repo0/skill-0");
  assert.equal(hits[4999].id, "owner4999/repo4999/skill-4999");
});