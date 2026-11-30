// 0.5.210 CI 红灯归因取证（run 46417046900：test-cache-memory-budget.mjs NO-SUMMARY）：
// 门日志只给「no summary line」四字，真因藏在判定正则与 summary 行格式里。这里把整条
// 因果链锁成判据：任何套件末行若不合 gate-verdict 的 summary 形，run-gate 本地必能复现
// NO-SUMMARY；同时锁住 family 约定（summary 前不许有前缀、RED 明细排 summary 之前）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gateVerdict } from './gate-verdict.mjs';

let passed = 0, failed = 0;
const REDS = [];
function check(name, cond, got) {
  if (cond) { passed++; console.log('  OK ' + name); }
  else { failed++; REDS.push(name); console.log('  FAIL ' + name + (got === undefined ? '' : ' :: ' + String(got).slice(0, 220))); }
}

console.log('Test 1: 本套件（run 46417046900 的红灯本体）末行判据');
{
  const SR = fs.readFileSync(path.resolve(import.meta.dirname, 'test-cache-memory-budget.mjs'), 'utf8');
  // 取「最后一条 summary 输出行」——判据自身首错：拿文件最后一个非注释行判，那是
  // process.exit(...)，不是输出语句。summary 行的指纹＝引号包裹的 ' passed, '。
  const lines = SR.split(/\r?\n/);
  let lastSum = '';
  for (const l of lines) if (/' passed, '|" passed, "/.test(l)) lastSum = l.trim();
  check('末条 summary 行是裸形（console.log(passed+…)，无名字前缀）', /^console\.log\(passed \+ ' passed, ' \+ failed/.test(lastSum), lastSum);
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/sources.js'), 'utf8');
  const v = gateVerdict({ code: 0, killed: false, out: 'x\n' + '30 passed, 0 failed', ms: 1, perTimeout: 420000 });
  check('gate-verdict 对裸形判 PASS（复现归因：带前缀形它判 NO-SUMMARY）', v.verdict === 'PASS', JSON.stringify(v));
  const bad = gateVerdict({ code: 0, killed: false, out: 'x\ncache-memory-budget: 30 passed, 0 failed', ms: 1, perTimeout: 420000 });
  check('gate-verdict 对带前缀形判 NO-SUMMARY（红灯归因正身）', bad.verdict === 'NO-SUMMARY', JSON.stringify(bad));
}

console.log('');
console.log('Test 2: test:chain 上每套的 summary 行形状（family 约定锁，防再次踩）');
{
  const W = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8'));
  const listed = [];
  const re = /node (test\/[A-Za-z0-9._-]+\.mjs)/g;
  let m;
  while ((m = re.exec(pkg.scripts['test:chain']))) listed.push(m[1]);
  // 把一行里的字符串字面量（含模板串的静态段）都摘出来——判「前缀」只能看字面量，
  // 不能看整行：合法形有 9 族（裸加数 / '\n' 前导 / 模板串 / skipped 尾巴 /
  // failures.length 作计数），首版判据按「行首必须是 console.log(passed」硬卡，
  // 把 test-total-pages 等 12 家合法形全判红＝判据自身错。
  const literals = (line) => {
    const out = [];
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "'" || ch === '"') {
        let j = i + 1, buf = '';
        while (j < line.length && line[j] !== ch) {
          if (line[j] === '\\') { buf += line[j] + (line[j + 1] || ''); j += 2; continue; }
          buf += line[j]; j += 1;
        }
        out.push(buf); i = j + 1; continue;
      }
      if (ch === '`') {
        let j = i + 1, buf = '';
        while (j < line.length && line[j] !== '`') {
          if (line[j] === '\\') { buf += line[j] + (line[j + 1] || ''); j += 2; continue; }
          if (line[j] === '$' && line[j + 1] === '{') {
            out.push(buf); buf = '';
            let depth = 1; j += 2;
            while (j < line.length && depth > 0) {
              if (line[j] === '{') depth += 1;
              else if (line[j] === '}') depth -= 1;
              j += 1;
            }
            continue;
          }
          buf += line[j]; j += 1;
        }
        out.push(buf); i = j + 1; continue;
      }
      i += 1;
    }
    return out;
  };
  // 空白＝字面量里只有真空白，或换行/制表的转义写法（'\n' 在源码里是反斜杠+n 两字符）。
  const blank = (s) => s.replace(/\\[ntr]/g, '').trim() === '';
  const bad = [];
  for (const rel of listed) {
    const lines = fs.readFileSync(path.join(W, rel), 'utf8').split(/\r?\n/);
    let idx = -1;
    for (let i = 0; i < lines.length; i += 1) if (/passed[, ]/.test(lines[i]) && /console\.log\(/.test(lines[i])) idx = i;
    if (idx < 0) { bad.push(rel + ' :: 找不到 summary 行'); continue; }
    const lits = literals(lines[idx]);
    const pi = lits.findIndex((x) => /passed/.test(x));
    if (pi < 0) bad.push(rel + ' :: summary 行无含 passed 的字面量');
    else {
      for (let k = 0; k < pi; k += 1) if (!blank(lits[k])) bad.push(rel + ' :: passed 之前有非空白前缀 :: ' + JSON.stringify(lits[k]).slice(0, 60));
      if (!/^(?:\\n|\s)passed/.test(lits[pi])) bad.push(rel + ' :: passed 字面量自身带前缀 :: ' + JSON.stringify(lits[pi]).slice(0, 60));
    }
    for (const l of lines.slice(idx + 1)) {
      const t = l.trim();
      if (!t || t.startsWith('//') || t.startsWith('*')) continue;
      if (!t.includes('console.log(')) continue;
      if (/^console\.log\((['"])\1\)/.test(t)) continue; // 空行：\s*$ 容忍
      if (/\bif\s*\(|\bfor\s*\(|REDS|failures\.length/.test(t)) continue; // 红路径条件打印：绿时无输出
      bad.push(rel + ' :: summary 之后有无条件打印 :: ' + t.slice(0, 90));
    }
  }
  check('链上每套 summary 行无套件名前缀且其后无无条件打印', bad.length === 0, bad.join(' | ').slice(0, 500));
  check('链上套件全部有 summary 行（' + listed.length + ' 套）', listed.length >= 88, 'listed=' + listed.length);
}

console.log('');
console.log('Test 3: run-gate 端到端自证（DSH_GATE_ONLY 注入本套件）');
{
  // 递归护栏：本套件自己就是门里的一员，门跑我时不能再往下 spawn。
  const insideGate = process.env.DSH_SUMSHAPE_CHILD === '1';
  const gate = (only) => {
    const env = { ...process.env, DSH_GATE_ONLY: only, DSH_SUMSHAPE_CHILD: '1' };
    try {
      return { out: execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'run-gate.mjs')], { encoding: 'utf8', env }), code: 0 };
    } catch (e) {
      return { out: String(e.stdout || '') + String(e.stderr || ''), code: Number(e.status || 1) };
    }
  };
  if (insideGate) {
    check('子进程（门内）不再 spawn 第二层门', true, 'guarded');
  } else {
    // 自证＝门必须认我这份输出（本套件的 summary 形状）。不依赖别家套件的绿。
    const self = gate('test-gate-summary-shape.mjs');
    check('run-gate 判本套件 PASS', /\[GATE\] test-gate-summary-shape\.mjs\s+PASS/.test(self.out), self.out.split(/\r?\n/).filter((l) => /gate-summary/.test(l)).join(' | ').slice(0, 200));
    check('1/1 green', /1\/1 suites green/.test(self.out), self.out.split(/\r?\n/).slice(-4).join(' | '));

    // 红灯本体（run 46417046900）的因果锁：门必须能解析 test-cache-memory-budget 的
    // summary 行。这里只判「解析出来了（PASS 或 FAIL 带条数）」，不判绿——否则别家套件
    // 的无关红会级联成两条红，把归因搅浑（CI run 46423659669 正是这样多报一条）。
    const other = gate('test-cache-memory-budget.mjs');
    const parsed = /\[GATE\] test-cache-memory-budget\.mjs\s+(?:PASS|FAIL)\s+\d+s\s+\d+ passed, \d+ failed/.test(other.out);
    check('run-gate 能解析红灯套件的 summary（不再 NO-SUMMARY）', parsed && !/NO-SUMMARY/.test(other.out), other.out.split(/\r?\n/).filter((l) => /cache-memory/.test(l)).join(' | ').slice(0, 240));
  }
}

if (REDS.length) console.log('RED| ' + REDS.join(' | '));
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
