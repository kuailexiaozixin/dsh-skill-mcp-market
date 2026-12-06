#!/usr/bin/env node
// 0.5.257 取全底线锁（除恶务尽，m43649 实质合规令）：
// 技能必须完整取回，任何源不得以「窗口/200 条/无 nextCursor」为由静默截断搜索命中或停手。
// 本套件断言 8 判据：①clawhub 撞顶接目录补取 ②skills.sh 撞顶接 owner-sweep ③skillsmp 游标/v1 取全链
// ④lobehub total 取上游自报 ⑤modelscope 全量分支多页累积 ⑥trusttools 行偏移切屏 ⑦无源把「未取全」当终点断语
// ⑧MCP registry 多词搜索逐词全查（0.5.267，不截前 3 词）。
// gate 契约（test-gate-summary-shape）：末行输出规范 summary，逐条 OK/FAIL 无条件打印。
import fs from "node:fs";
import path from "node:path";
const W = process.cwd();
const read = (f) => fs.readFileSync(path.resolve(W, f), "utf8");
const ES = read("src/extra-sources.js");
const IX = read("src/sources.js");

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  OK ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 170) + ']' : '')); }
}

console.log('Test 1: clawhub 搜索撞顶必须接目录补取（不停手）');
{
  const block = ES.slice(ES.indexOf("export async function searchClawHub"), ES.indexOf("export async function searchTrustTools"));
  const hits = block.match(/catExtra|catWaiting|noteClawHubDemand|后台累积|目录补取/g);
  check('clawhub 搜索撞顶接目录补取路径', hits && hits.length >= 2, '只报 100 窗口停手，命中 ' + (hits ? hits.length : 0));
}

console.log('');
console.log('Test 2: skills.sh 搜索撞顶接 owner-sweep / 目录枚举');
{
  const block = IX.slice(IX.indexOf("async function searchSkillsSh"), IX.indexOf("async function searchBrowseSh"));
  const hits = block.match(/ownerSweep|swept|skillsShOwnerSweep|目录枚举|取全/g);
  check('skills.sh 搜索撞顶接 owner-sweep/目录枚举', hits && hits.length >= 1, '未接全量补取路径');
}

console.log('');
console.log('Test 3: skillsmp 走游标取全链 + v1 关键词取全链');
{
  check('skillsmp 游标取全链函数在场', ES.includes("extendSkillsMpCatalog"), '缺 extendSkillsMpCatalog');
  check('skillsmp v1 关键词取全链在场', ES.includes("searchSkillsMpV1"), '缺 searchSkillsMpV1');
}

console.log('');
console.log('Test 4: lobehub total 取上游自报 totalCount/totalPages');
{
  const block = ES.slice(ES.indexOf("export async function searchLobeHubSkills"), ES.indexOf("export function installLobeHubSkill"));
  check('lobehub total 取上游 totalCount/totalPages', block.includes("parsed.totalCount") && block.includes("parsed.totalPages"), '未用上游自报总数（拿本页条数冒充）');
}

console.log('');
console.log('Test 5: modelscope 排序/分类走全量分支（多页累积到 30,000 行窗口）');
{
  const msAt = ES.indexOf("const MS_PAGE = 1000");
  check('modelscope MS_PAGE=1000 多页累积护栏在场', msAt > 0, '未钉死 MS_PAGE=1000');
  check('modelscope useFull 全量分支开关在场', ES.includes("const useFull"), '缺 useFull');
  check('modelscope MS_MAX_PAGES 分页护栏在场', /MS_MAX_PAGES/.test(ES), '缺 MS_MAX_PAGES');
}

console.log('');
console.log('Test 6: trusttools 按行偏移 loRow/hiRow 定位上游页（跨屏重/漏修）');
{
  const block = ES.slice(ES.indexOf("export async function searchTrustTools"), ES.indexOf("export async function searchLobeHubSkills"));
  check('trusttools 按行偏移切屏', block.includes("loRow") && block.includes("hiRow"), '未按行偏移定位（跨屏重/漏）');
}

console.log('');
console.log('Test 7: 无源把「未取全」当终点断语（须改进行态补取承诺）');
{
  const bad = [];
  for (const m of ES.matchAll(/hint\s*[=:]?\s*["']([^"']未取全[^"']*)["']/g)) {
    if (m[1].includes("未取全") && !/后台|补取|累积|还会/.test(m[1])) bad.push(m[1].slice(0, 40));
  }
  check('无源把「未取全」当终点断语', bad.length === 0, '存在断语式未取全：' + bad.join(' | '));
}

console.log('');
console.log('Test 8: MCP registry 多词搜索逐词全查（不截前 3 词）');
{
  const REG = read("src/mcp-registry.js");
  const block = REG.slice(REG.indexOf("export async function searchMcpRegistry"), REG.indexOf("async function searchRegistryTerm"));
  const trunc = /terms\.slice\(\s*0\s*,\s*3\s*\)/.test(block) || /terms\.slice\(\s*0\s*,/.test(block);
  check('registry 多词搜索不截断词表（terms.slice(0, 3) 已移除）', !trunc, '仍截前 3 词，第 4+ 词永不查');
  check('registry 多词搜索逐词并查（terms.map）', block.includes("terms.map("), '未逐词并查');
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
