#!/usr/bin/env node
// 0.5.257 取全底线锁（除恶务尽，m43649 实质合规令）：
// 技能必须完整取回，任何源不得以「窗口/200 条/无 nextCursor」为由静默截断搜索命中或停手。
// 本套件断言：①每个源在「搜索命中撞窗口」时必须接后台/目录补取路径（hint 明说补取进行中或已完成）；
// ②任何源不得把「未取全」当终点（hint 不得以「未取全/没有更多/到头了」作断言式收口而停手）。
// 口径与 client.js 的 tailNote 互斥契约同源（不重复渲染「未取全」字样）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const W = "D:\\DeepSeek Harness WorkSpace\\dsh-market";
const read = (f) => fs.readFileSync(path.resolve(W, f), "utf8");
const ES = read("src/extra-sources.js");
const IX = read("src/sources.js");

// 判据 1：clawhub 搜索撞顶必须接目录补取（catExtra/catWaiting/目录后台累积三态之一），不得只报 100 窗口就停手。
test("clawhub 搜索撞顶接目录补取", () => {
  const block = ES.slice(ES.indexOf("export async function searchClawHub"), ES.indexOf("export async function searchTrustTools"));
  const hits = block.match(/catExtra|catWaiting|noteClawHubDemand|后台累积|目录补取/g);
  assert.ok(hits && hits.length >= 2, "clawhub 搜索撞顶未接目录补取路径（只报 100 窗口停手）：命中 " + (hits ? hits.length : 0));
});

// 判据 2：skills.sh 搜索撞顶接 owner-sweep/目录枚举（0.5.239 落码），不得只接 200 窗口就停手。
test("skills.sh 搜索撞顶接 owner-sweep", () => {
  const block = IX.slice(IX.indexOf("async function searchSkillsSh"), IX.indexOf("async function searchBrowseSh"));
  const hits = block.match(/ownerSweep|swept|skillsShOwnerSweep|目录枚举|取全/g);
  assert.ok(hits && hits.length >= 1, "skills.sh 搜索撞顶未接 owner-sweep/目录枚举补取");
});

// 判据 3：skillsmp 浏览态走游标取全链（extendSkillsMpCatalog），keyword 态走 v1，不得停在页码 480 窗口。
test("skillsmp 走游标/v1 取全链", () => {
  assert.ok(ES.includes("extendSkillsMpCatalog"), "缺 skillsmp 游标取全链函数");
  assert.ok(ES.includes("searchSkillsMpV1"), "缺 skillsmp v1 关键词取全链");
});

// 判据 4：lobehub 用官方 CLI 取 total/totalPages（不拿本页条数冒充总数）。
test("lobehub total 来自上游 totalCount/totalPages", () => {
  const block = ES.slice(ES.indexOf("export async function searchLobeHubSkills"), ES.indexOf("export function installLobeHubSkill"));
  assert.ok(block.includes("parsed.totalCount") && block.includes("parsed.totalPages"), "lobehub 未用上游 totalCount/totalPages");
});

// 判据 5：modelscope 排序/分类态走全量分支（PageSize 20000 拉全 88,993），不得只取 500 窗口本地排。
test("modelscope 排序/分类走全量分支", () => {
  // 0.5.230 起 modelscope 排序/分类态走全量分支：useFull + MS_PAGE=1000 × MS_MAX_PAGES=30 页累积到 30,000 行窗口
  // （不是单页 PageSize=20000；30,000 行窗口被分类词表判据与 30 页护栏共同钉死，改任一条都缩可达集合）。
  // MS_PAGE=1000 定义在 searchModelScope 的 useFull 分支内（src/extra-sources.js:3140），
  // 取「MS_PAGE」定义点前后 400 字验证多页累积护栏，不依赖函数体边界。
  const msAt = ES.indexOf("const MS_PAGE = 1000");
  assert.ok(msAt > 0, "modelscope 未钉死 MS_PAGE=1000（多页累积取全）");
  const msBlock = ES.slice(msAt, msAt + 600);
  assert.ok(msBlock.includes("useFull") || ES.slice(ES.indexOf("const useFull"), msAt).includes("useFull"), "modelscope 缺 useFull 全量分支开关");
  assert.ok(/MS_MAX_PAGES/.test(ES), "modelscope 缺 MS_MAX_PAGES 分页护栏");
});

// 判据 6：trusttools 按行偏移定位上游页（屏间无缝），不得用「取整段去重」导致跨屏重/漏。
test("trusttools 按行偏移定位上游页", () => {
  const block = ES.slice(ES.indexOf("export async function searchTrustTools"), ES.indexOf("export async function searchLobeHubSkills"));
  assert.ok(block.includes("loRow") && block.includes("hiRow"), "trusttools 未按行偏移切屏（跨屏重/漏）");
});

// 判据 7：所有源不得把「未取全」作断言式终点收口（client.js tailNote 互斥契约：提示语不得以「未取全」开头当断语）。
test("无源把「未取全」当终点断语", () => {
  // 合法：hint 明说「后台还在补取/目录还在累积」的进行态；非法：「未取全」作断语 + 停手（无后台承诺）。
  const bad = [];
  for (const m of ES.matchAll(/hint\s*[=:]?\s*[\"']([^\"']未取全[^\"']*)[\"']/g)) {
    if (m[1].includes("未取全") && !/后台|补取|累积|还会/.test(m[1])) bad.push(m[1].slice(0, 40));
  }
  assert.ok(bad.length === 0, "存在把「未取全」当终点断语的 hint（应改成进行态补取承诺）：" + bad.join(" | "));
});
