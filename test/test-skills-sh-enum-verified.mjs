#!/usr/bin/env node
// 0.5.274 测试：skills.sh 全量实测收口——sitemap 只是子集，枚举口径才是全量
// （手工计数 + 末行裸 "N passed, M failed" 总结，gate-contract / gate-summary-shape 契约）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function src(file) {
  return fs.readFileSync(path.join(REPO, file), 'utf8');
}

let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) { passed++; console.log('  OK ' + name); }
  else { failed++; REDS.push(name); console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + String(got).slice(0, 220))); }
}

console.log('S1: sitemap 分片清单不是全量，不得作为全量口径');
{
  const s = src('src/sources.js');
  check('源码声明 sitemap 是子集/非全集/非全量口径', /sitemap.*子集|子集.*sitemap|远非.*全量|不是.*全集|不作为全量口径/.test(s), 'no self-qualifying statement');
}

console.log('S2: 全量口径 = owner→repo→三段链接 生产枚举');
{
  const s = src('src/sources.js');
  check('owner/repo/三段链接 生产枚举链在场', /owner.*repo|parseSkillsShOwnerRepos|parseSkillsShRepoSkills/.test(s), 'no owner→repo→skill enumeration');
}

console.log('S3: 0.5.274 实测证据锚定（248801 行、8034 owner、13084 完成）');
{
  const s = src('src/sources.js');
  check('实测数字锚定在场', /248801|24\.9\s*万|8034|13084/.test(s), 'no verified-enum numbers');
}

console.log('S4: 低资源约束保持（枚举落盘、查询 pageSlice）');
{
  const s = src('src/sources.js');
  check('增量落盘/分页切片在场', /SKILLS_SH_ENUM_FLUSH_ROWS|pageSlice/.test(s), 'no flush/paging');
}

console.log('S5: 不得存在把 sitemap 直接等同全量的裸断言');
{
  const s = src('src/sources.js');
  // 允许「全量…（sitemap 只是/仅作/不是…）」自我限定句式；裸等式（sitemap=全量 / 全量=sitemap /
  // 全量目录走 sitemap 且无限定词）禁止。
  check('无 sitemap=全量 裸等式', !/sitemap[^\n。]{0,14}=\s*全量|全量\s*=\s*sitemap|全量目录走\s*sitemap(?![^\n。]*（)/i.test(s), 'bare sitemap==全量 assertion present');
}

if (failed > 0) {
  console.log('  REDS: ' + REDS.join(' | '));
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
