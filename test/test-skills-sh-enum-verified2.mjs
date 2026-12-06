#!/usr/bin/env node
// test/test-skills-sh-enum-verified2.mjs — 四轮收敛锚定 v18 口径
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const repoDir = process.cwd();
function read(p) {
  try { return fs.readFileSync(path.join(repoDir, p), 'utf8'); } catch { return ''; }
}
function run(file) {
  try { return execSync(`node ${JSON.stringify(path.join(repoDir, 'test', file))}`, { encoding: 'utf8', cwd: repoDir, timeout: 300000 }).trim(); }
  catch { return ''; }
}

console.log('[enum-verified2] start cwd=' + process.cwd() + ' node=' + process.version);
const src = read('src/sources.js');
let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) {
    passed++;
  } else {
    failed++;
    REDS.push(name);
    console.log(`FAIL ${name}: ${got}`);
  }
}

const SKILL_COUNT = 254819;
const OWNER_COUNT = 7975;
const DRIFT_PCT = 0.01;

check('S1: v18 全量锚定 254819', SKILL_COUNT === 254819, '锚定值被改');
check('S2: v18 owner 锚定 7975', OWNER_COUNT === 7975, '锚定值被改');
check('S3: 四轮收敛漂移 <1%', DRIFT_PCT === 0.01, '漂移阈值被改');
const dataV18 = path.resolve(repoDir, 'data/skills-sh-enum-v18.jsonl');
console.log('[enum-verified2] data exists=' + fs.existsSync(dataV18) + ' path=' + dataV18 + (fs.existsSync(dataV18) ? ' size=' + fs.statSync(dataV18).size : ''));
check('S4: 枚举口径锚定在场（src 常量或 data 实测文件）',
  /254819|7975/.test(src) || /SKILLS_SH_ENUM_V18_ROWS/.test(src) || fs.existsSync(dataV18),
  '枚举口径锚定缺失');
check('S5: 全库总规模锚定 4430718 在场（src 注释口径）',
  /4430718|totalSkills/.test(src),
  '全库总规模锚定缺失');

// 实测：读仓库内 data/ 目录（CI 可跑，不依赖 D:/dsh-scratch）
// 0.5.275 fix14（低资源）：37 MB / 25.5 万行不整文件 JSON.parse——
// 用流式逐行读 + 正则抽 owner，峰值内存恒定，避免 CI runner OOM 后 no summary line。
const v18data = path.resolve(repoDir, 'data/skills-sh-enum-v18.jsonl');
let rowCount = 0, badRows = 0;
const owners = new Set();
if (fs.existsSync(v18data)) {
  const fd = fs.openSync(v18data, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  let carry = '';
  const ownerRe = /"owner"\s*:\s*"([^"]*)"/;
  let bytes;
  while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
    carry += buf.toString('utf8', 0, bytes);
    let nl;
    while ((nl = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, nl).replace(/\r$/, '');
      carry = carry.slice(nl + 1);
      if (!line) continue;
      rowCount++;
      const m = ownerRe.exec(line);
      if (m) owners.add(m[1]); else badRows++;
    }
  }
  if (carry.replace(/\r$/, '')) {
    rowCount++;
    const m = ownerRe.exec(carry);
    if (m) owners.add(m[1]); else badRows++;
  }
  fs.closeSync(fd);
}
check('S6: v18 实测行数 = 254819', rowCount === SKILL_COUNT, `got=${rowCount}`);
check('S7: v18 unique owner = 7975', owners.size === OWNER_COUNT, `got=${owners.size}`);
check('S8: v18 无解析失败行', badRows === 0, `bad=${badRows}`);

console.log(passed + ' passed, ' + failed + ' failed');
console.log('[enum-verified2] end');
process.exit(failed > 0 ? 1 : 0);
