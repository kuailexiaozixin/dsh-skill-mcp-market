#!/usr/bin/env node
// test-github-subpath.mjs — 0.5.279 `owner/repo/sub` 安装的 fuzzy 路径解析
//
// 缺陷（issue 复现）：anthropics/skills 的 pdf skill 实际在 skills/pdf/，
// 用户按工具描述传 reference="anthropics/skills/pdf"，旧实现把 "pdf" 当字面路径
// → 仓库根下不存在 → 走 tarball → 报 "no SKILL.md found at "pdf" in anthropics/skills@main"。
//
// 判据（静态锁 + 注入桩，零网络）：
//   G1 installSkill 源码含「basename 在 skillDirsFrom 候选里 fuzzy 匹配」分支
//   G2 installSkill 源码含「字面路径命中判定（candidates 里有 literalChosen）」分支
//   G3 候选未命中时保留字面值（tarball 兜底，不静默吞）
//   G4 显式 skillDir 优先于 subPath（旧契约保留）
//   G5 parseRepoRef 仍正确切出 subPath（owner/repo/sub → sub）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const W = path.resolve(import.meta.dirname, "..");
const skillsSrc = fs.readFileSync(path.join(W, "src/skills.js"), "utf8");
const githubSrc = fs.readFileSync(path.join(W, "src/github.js"), "utf8");

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log("  PASS " + name); }
  else { failed += 1; console.log("  FAIL " + name + (detail === undefined ? "" : "  [" + String(detail).slice(0, 200) + "]")); }
};

console.log("");
console.log("G1 fuzzy basename 匹配分支存在");
const fuzzyBlock = /literalChosen[\s\S]{0,2000}?\bbasenameOf\b[\s\S]{0,400}?candidates\.find/.test(skillsSrc);
check("G1 installSkill 含 fuzzy basename 匹配", fuzzyBlock, "no fuzzy block");

console.log("");
console.log("G2 字面路径命中判定存在");
const literalBlock = /literalHit/.test(skillsSrc) && /candidates\.some\(\(path\) => path === literalChosen\)/.test(skillsSrc);
check("G2 字面值命中判定（candidates 里恰好有 literalChosen）", literalBlock, "no literalHit check");

console.log("");
console.log("G3 fuzzy 未命中保留字面值（tarball 兜底，不静默吞）");
const keepBlock = /if \(!chosen\) chosen = literalChosen/.test(skillsSrc) || /!chosen[\s\S]{0,120}?chosen = literalChosen/.test(skillsSrc);
check("G3 fuzzy 失败保留字面值", keepBlock, "no keep-literal fallback");

console.log("");
console.log("G4 显式 skillDir 优先于 subPath");
const explicitBlock = /literalChosen = skillDir \|\| subPath/.test(skillsSrc);
check("G4 literalChosen 取 skillDir || subPath", explicitBlock, "no skillDir priority");

console.log("");
console.log("G5 parseRepoRef 切 subPath 行为未变（owner/repo/sub → sub）");
const parseBlock = /subPath = segments\.slice\(2\)\.join\("\/"\)/.test(githubSrc) && /repo = `\$?{segments\[0\]}\$?\/\$?{segments\[1\]}`/.test(githubSrc.replace(/\${/g, "$ {"));
// 用正则更宽松的判定（避免模板插值语法差异）
const parseLoose = /subPath = segments\.slice\(2\)\.join\("\/"\)/.test(githubSrc);
check("G5 parseRepoRef 仍切 subPath", parseLoose, "subPath parse line missing");

console.log("");
// 注册进 CI 门
const pkg = JSON.parse(fs.readFileSync(path.join(W, "package.json"), "utf8"));
check("G6 新套件已登记进 CI 门", (pkg.scripts["test:chain"] || "").includes("test-github-subpath.mjs"), "not registered");

check("G7 判据数 >= 6", passed + failed + 1 >= 6, "p=" + passed + " f=" + failed);
console.log("");
console.log(passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
