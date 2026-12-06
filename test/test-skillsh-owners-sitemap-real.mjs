#!/usr/bin/env node
// 0.5.270 RED: SKILLS_SH_OWNERS_SITEMAP must be the REAL endpoint sitemap-owners.xml.
// 实测（2026-12-06）：sitemap-owners.xml = 200，18147 owner；owners-index.xml = 404。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(REPO, 'src', 'sources.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, why = '') {
  if (cond) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (why ? ' ' + why : '')); }
}

console.log('Test 1: owners sitemap 常量指向真实端点');
ok('SKILLS_SH_OWNERS_SITEMAP = sitemap-owners.xml',
  /SKILLS_SH_OWNERS_SITEMAP\s*=\s*"https:\/\/www\.skills\.sh\/sitemap-owners\.xml"/.test(SRC),
  '当前指向 owners-index.xml（404）等假端点');
ok('源码无 owners-index.xml 字面量',
  !/owners-index\.xml/.test(SRC),
  'owners-index.xml 字面量仍在源码里（注释误导亦算）');
ok('owner 名单口径在注释中成立（真 URL + 名单来源）',
  /真 URL 是 sitemap-owners\.xml/.test(SRC) && /sitemap-owners 名单/.test(SRC),
  '注释未声明 sitemap-owners.xml 为 owner 名单真实来源');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
