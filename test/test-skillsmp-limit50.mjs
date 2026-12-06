#!/usr/bin/env node
// test-skillsmp-limit50.mjs — 0.5.272：skillsmp limit 上限按端点分治，不许再共用一个值。
//
// 历史背景（2026-12-06 复核坐实）：旧端点 /api/skills 的 limit 上限 48 有交错重放 4 轮取证
// （48→200 n=48，49/50→400「Invalid limit; expected one integer between 1 and 48」）。
// 但 0.5.232 起关键词态整条迁到 v1（/api/v1/skills/search），而 v1 自己的上限是 50：
// 本机直连实测 limit=50→200 回满 50 行、limit=51→400 INVALID_LIMIT「integer between 1 and 50」。
// 旧端点整族现已 403（limit=48/50 同形回挑战页），v1 是关键词搜索唯一可用通路。
//
// 真实缺陷（本测锁死）：searchSkillsMp 入口先用单一上限把 size 钳住、再把钳后值传给 v1，
// 于是 v1 路径每页被白白缩 2 行（pageSize=50 时合法 50 被压成 48）。分治后：
//   · SKILLSMP_LEGACY_MAX_LIMIT = 48（旧端点链，历史取证只对它成立，注释必须按端点写）
//   · SKILLSMP_V1_MAX_LIMIT = 50（v1，上游 INVALID_LIMIT 原文自报）
// 且 searchSkillsMpV1 内部钳制必须取自 V1 常量，不许再出现裸 Math.min(50)。
// 变更面只在钳制取值：请求参数形、两条通路的路由与端点字面量一律不动。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchSkillsMp, searchSkillsMpV1 } from '../src/extra-sources.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(REPO, 'src', 'extra-sources.js'), 'utf8');

let passed = 0, failed = 0;
function check(name, cond, actual) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (actual === undefined ? '' : '  (actual: ' + actual + ')')); }
}

const v1Body = src.slice(src.indexOf('export async function searchSkillsMpV1'), src.indexOf('export async function searchSkillsMp('));
const legacyUses = src.match(/SKILLSMP_MAX_LIMIT/g) || [];

console.log('');
console.log('Test 1: limit 上限按端点分治（旧端点 48 / v1 50），不再有无端点归属的单一上限');
// 静态形态锁在 src 的实际字面：注释允许含旧常量名作历史叙述，所以只在「赋值/引用」位判。
check('旧端点上限常量 = 48', /const SKILLSMP_LEGACY_MAX_LIMIT\s*=\s*48;/.test(src), '');
check('v1 上限常量 = 50', /const SKILLSMP_V1_MAX_LIMIT\s*=\s*50;/.test(src), '');
check('旧端点链取数引用 LEGACY 常量（String(SKILLSMP_LEGACY_MAX_LIMIT）', /String\(SKILLSMP_LEGACY_MAX_LIMIT\)/.test(src), '');
check('入口钳制按端点选上限（q ? V1 : LEGACY 三元）', /q \? SKILLSMP_V1_MAX_LIMIT : SKILLSMP_LEGACY_MAX_LIMIT/.test(src), '');
check('v1 内部钳制引用 V1 常量（Math.min(SKILLSMP_V1_MAX_LIMIT）', /Math\.min\(SKILLSMP_V1_MAX_LIMIT/.test(v1Body), '');
check('v1 内部不再有裸 Math.min(50…）', !/Math\.min\(50/.test(v1Body), '');

console.log('');
console.log('Test 2: 旧端点历史取证只绑旧常量（v1 的 50 必须有自己的上游证据）');
check('旧端点注释保留历史原文「between 1 and 48」+「交错重放 4 轮」', /Invalid limit; expected one integer between 1 and 48/.test(src) && /交错重放 4 轮/.test(src), '');
check('v1 注释写明自己的上游证据（INVALID_LIMIT / between 1 and 50）', /INVALID_LIMIT/.test(src) && /between 1 and 50/.test(src), '');

console.log('');
console.log('Test 3: 行为——v1 路径不再被旧端点上限缩页（pageSize=60 时 v1 只收到 limit=50）');
{
  const urls = [];
  const fetchJson = async (u) => {
    urls.push(u);
    return { success: true, data: { skills: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1, hasNext: false, totalIsExact: true } } };
  };
  await searchSkillsMpV1({ query: 'pdf', page: 1, pageSize: 60, cache: null, fetchJson });
  const lim = Number(new URL(urls[0]).searchParams.get('limit'));
  check('v1 请求 limit 钳到 50（不是旧端点的 48）', lim === 50, String(lim));
  check('v1 端点字面量不变（/api/v1/skills/search）', urls[0].includes('/api/v1/skills/search'), String(urls[0]));
}
{
  // 经由 searchSkillsMp 路由：关键词态整条进 v1，入口的旧端点钳制不得把合法 50 缩成 48。
  const urls = [];
  const fetchJson = async (u) => {
    urls.push(u);
    return { success: true, data: { skills: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1, hasNext: false, totalIsExact: true } } };
  };
  await searchSkillsMp({ query: 'pdf', page: 1, pageSize: 50, cache: null, fetchJson });
  const lim = Number(new URL(urls[0]).searchParams.get('limit'));
  check('路由后 v1 请求 limit=50（pageSize=50 不缩页）', lim === 50, String(lim));
}

console.log('');
console.log('Test 4: 全文件无残留的无归属单一上限引用（旧名只许出现在历史注释里）');
// 赋值位：旧名不许再被赋值（分治后它不存在）；引用位 Math.min(旧名) 不许再出现。
check('无旧名赋值（const SKILLSMP_MAX_LIMIT =）', !/const SKILLSMP_MAX_LIMIT\s*=/ .test(src) && !/const SKILLSMP_MAX_LIMIT\s*=/.test(src), '');
check('无旧名钳制引用（Math.min(SKILLSMP_MAX_LIMIT）', !/Math\.min\(SKILLSMP_MAX_LIMIT/.test(src), '');

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
