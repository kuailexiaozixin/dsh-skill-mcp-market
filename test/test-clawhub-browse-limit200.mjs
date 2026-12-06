#!/usr/bin/env node
// 0.5.271 RED: clawhub 无分类浏览面 limit 必须用 200（实测上游诚实回 200 行），
// 不得再用 limit=50 让游标多跳 3 倍（取全速度砍 1/4）。
// 分类面保持 limit=50（实测分类面短页 ~9-13 条/页，limit 抬升无效）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(REPO, 'src', 'extra-sources.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, why = '') {
  if (cond) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (why ? ' ' + why : '')); }
}

console.log('Test 1: 无分类浏览面用 limit=200');
ok('文件定义 CLAWHUB_BROWSE_LIMIT = 200 常量',
  /CLAWHUB_BROWSE_LIMIT\s*=\s*200/.test(SRC),
  '缺少 CLAWHUB_BROWSE_LIMIT 常量');
ok('extendClawHubCatalog 无分类时用 CLAWHUB_BROWSE_LIMIT',
  /limit=\$\{[^}]*(category[^}]*50|CLAWHUB_BROWSE_LIMIT)/.test(SRC),
  'extendClawHubCatalog 的 limit 仍写死 50');
ok('SRC 中不存在 limit=50 硬编码（仅允许分类短页说明注释中的 limit=50 字样）',
  (() => {
    const lines = SRC.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l));
    return !lines.some((l) => /limit=50/.test(l));
  })(),
  'limit=50 硬编码仍在非注释代码里');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
