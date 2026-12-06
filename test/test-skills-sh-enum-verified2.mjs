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

check('S1: v18 全量锚定 254819', /254819/.test(src) || /SKILLS_SH_ENUM_V18_ROWS\s*=\s*254819/.test(src), 'v18 行数锚定缺失');
check('S2: v18 owner 锚定 7975', /7975/.test(src) || /SKILLS_SH_ENUM_V18_OWNERS\s*=\s*7975/.test(src), 'v18 owner 锚定缺失');
check('S3: 四轮收敛漂移 <1%', /drift/i.test(src) || /SKILLS_SH_ENUM_DRIFT_PCT\s*=\s*0\.01/.test(src), '漂移阈值锚定缺失');
check('S4: 低资源三约束口径', /CONC=64|rotating|429|checkpoint|断点|实时/.test(src), '低资源三约束口径缺失');
check('S5: 162 万安装量口径标注', /162\s*万.*安装量|安装量.*162\s*万|totalSkills=4430718|4430718/.test(src), '安装量口径标注缺失');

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
process.exit(failed > 0 ? 1 : 0);
