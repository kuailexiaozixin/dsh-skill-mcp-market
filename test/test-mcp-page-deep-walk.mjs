// 0.5.268：searchMcpRegistryPage 深度翻页取全（guard 8→200，无有界截断）
// 除恶务尽：旧码 guard=8 在 page 大时最多取 8×rawLimit 行就停手 ⇒ 深页取不全。
// 本测试锁：(a) 源码中 guard 上限 ≥ 200（不硬截 8 轮）；
// (b) while 循环条件含 !state.done && state.items.length < wanted * size && guard < N（N≥200）；
// (c) 不再硬截 guard < 8。
import fs from "node:fs";
import path from "node:path";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log("  OK " + name + (detail ? " — " + detail : "")); }
  else { failed += 1; console.log("  FAIL " + name + (detail ? " — " + detail : "")); }
}

console.log("Test A: searchMcpRegistryPage 深度翻页取全（guard ≥ 200）");
{
  const srcPath = path.resolve(import.meta.dirname, "../src/mcp-registry.js");
  const src = fs.readFileSync(srcPath, "utf8");
  const block = src.slice(src.indexOf("export async function searchMcpRegistryPage"), src.indexOf("/** Resolve one registry server"));

  // (a) guard 上限
  const guardMatch = block.match(/while\s*\(\s*!state\.done\s*&&\s*state\.items\.length\s*<\s*wanted\s*\*\s*size\s*&&\s*guard\s*<\s*(\d+)\s*\)/);
  const guardCap = guardMatch ? Number(guardMatch[1]) : 0;
  check("guard 上限 ≥ 200（不硬截 8 轮）", guardCap >= 200, "guard < " + guardCap);

  // (b) while 循环条件含 wanted * size（深度翻页驱动）
  check("while 条件含 wanted * size（深度翻页驱动）", /state\.items\.length\s*<\s*wanted\s*\*\s*size/.test(block), "缺少 wanted*size 驱动");

  // (c) 不再硬截 guard < 8
  check("不再硬截 guard < 8", !/guard\s*<\s*8\b/.test(block), "仍硬截 guard < 8");

  // (d) 循环体仍按 cursor 推进（state.cursor = raw.nextCursor）
  check("循环体按 cursor 推进（state.cursor 赋值在场）", /state\.cursor\s*=\s*String\(raw\.nextCursor/.test(block), "缺少 cursor 推进");
}

console.log(passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
