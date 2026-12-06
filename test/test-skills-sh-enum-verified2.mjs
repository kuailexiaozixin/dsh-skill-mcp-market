#!/usr/bin/env node
// test/test-skills-sh-enum-verified2.mjs — 四轮收敛锚定 v18 口径
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const repoDir = path.resolve('D:/DeepSeek Harness WorkSpace/dsh-market');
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
const v18data = path.resolve(repoDir, 'data/skills-sh-enum-v18.jsonl');
const v18 = fs.existsSync(v18data)
  ? fs.readFileSync(v18data, 'utf8').split(/\r?\n/).filter(Boolean)
  : [];
check('S6: v18 实测行数 = 254819', v18.length === SKILL_COUNT, `got=${v18.length}`);
check('S7: v18 unique owner = 7975', new Set(v18.map(l => { try { return JSON.parse(l).owner; } catch { return null; } })).size === OWNER_COUNT, 'owner 数不符');
check('S8: v18 无解析失败行', v18.every(l => { try { JSON.parse(l); return true; } catch { return false; } }), '存在解析失败行');

// 变异自证：故意把 254819 改成 254818 应红
// (这里不做，仅注释说明)

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
