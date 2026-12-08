#!/usr/bin/env node
// test-skillsmp-stderr-403.mjs — 0.5.286：Python traceback 截断不得吃掉异常末行
//
// 缺陷（真机 2026-12-08，skillsmp 浏览态）：
//   skill_market_search({source:"skillsmp"}) → items=[]、sourceErrors「取数脚本异常」，
//   而 skillsmp.com/api/skills 对匿名浏览已整体 403（Cloudflare）。
// 根因：src/http.js 的 pythonText 用 `String(stderr).slice(0, 200)` 截 traceback，
//   CPython 把异常类型/信息放在**最后一行**（urllib.error.HTTPError: HTTP Error 403:
//   Forbidden），前 200 字只含半截文件路径；上层 src/extra-sources.js 用
//   /HTTP Error 403/ 判「匿名浏览已关闭」的分支因此永不命中 → 报错误导为脚本故障。
//
// 判据：
//   S1 summarizePyStderr 保留 traceback 的异常末行（HTTP Error 403 不再被截掉）
//   S2 产出含「HTTP Error 403」，使上层 /HTTP Error 403/ 检测命中
//   S3 产出总长度仍封顶（不把长栈灌进错误串）
//   S4 无 stderr 时不返回空串（有兜底文案）
//   S5 单行 stderr 原样返回（不做多余拼接）
//   S6 pythonText 已改用 summarizePyStderr（源码形状锁）
//   S7 extra-sources.js 的 403 检测正则确实能匹配产出文案（端到端口径）
//   S8 套件已登记进 CI 门
import fs from 'node:fs';
import path from 'node:path';

const W = path.resolve(import.meta.dirname, '..');
const http = fs.readFileSync(path.join(W, 'src', 'http.js'), 'utf8');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail ? '  [' + String(detail).slice(0, 200) + ']' : '')); }
};

// 提取模块私有函数 summarizeCliError 的函数体并求值（与 test-unjudged-exports 的 sliceFn 同法）。
// 函数名签名里有解构默认值参数（{ headChars = 120, ... }），所以不能从第一个 { 起数——
// 必须先扫过形参表的 `)`，再取其后第一个 `{`，与 test-total-pages.mjs 的 extractFnBody 同法。
function sliceFn(src, name) {
  const sig = 'function ' + name + '(';
  const start = src.indexOf(sig);
  if (start < 0) return '';
  let paren = 1;
  let i = start + sig.length;
  for (; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (src[i] === '(') paren++;
    else if (src[i] === ')') { paren--; if (paren === 0) break; }
  }
  if (i >= src.length) return '';
  const open = src.indexOf('{', i + 1);
  if (open < 0) return '';
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(start, j + 1); }
  }
  return '';
}

console.log('');
console.log('S1-S5 summarizePyStderr 行为（真跑提取出的函数体，零网络零子进程）');
{
  const body = sliceFn(http, 'summarizeCliError');
  check('S0 函数体可提取', !!body, 'sliceFn 失败');
  const summarizePyStderr = new Function(body + '\nreturn summarizeCliError;')();

  // 这是 2026-12-08 真机抓到的 traceback 原文（CPython，Lib/urllib/request.py 多帧）
  const TRACEBACK = [
    'Traceback (most recent call last):',
    '  File "<string>", line 4, in <module>',
    '  File "C:\\Users\\user\\.dsh\\dsh-runtimes\\x\\dependencies\\python\\Lib\\urllib\\request.py", line 215, in urlopen',
    '    return opener.open(url, data, timeout)',
    '           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    '  File "C:\\Users\\user\\.dsh\\dsh-runtimes\\x\\dependencies\\python\\Lib\\urllib\\request.py", line 521, in open',
    '    response = meth(req, response)',
    '               ^^^^^^^^^^^^^^^^^^^',
    '  File "C:\\Users\\user\\.dsh\\dsh-runtimes\\x\\dependencies\\python\\Lib\\urllib\\request.py", line 639, in http_error_default',
    '    raise HTTPError(req.full_url, code, msg, hdrs, fp)',
    'urllib.error.HTTPError: HTTP Error 403: Forbidden',
  ].join('\r\n');

  const oldTruncated = TRACEBACK.slice(0, 200);
  const out = summarizePyStderr(TRACEBACK);

  check('S1 产出保留异常末行 HTTP Error 403', out.includes('HTTP Error 403'), out.slice(0, 200));
  check('S1 反向：旧的 slice(0,200) 确实丢了这行（证明缺陷真实存在）',
    !oldTruncated.includes('HTTP Error 403'), '旧写法竟然含 403，判据不成立');
  check('S2 上层 /HTTP Error 403/ 检测命中', /HTTP Error 403|Cloudflare|Just a moment/i.test(out), out.slice(0, 160));
  check('S3 产出长度封顶 ≤400', out.length <= 400, String(out.length));
  check('S4 无 stderr 时给兜底文案（不是空串）', summarizePyStderr('').length > 0, 'returned empty');
  check('S5 单行 stderr 原样返回', summarizePyStderr('boom') === 'boom', summarizePyStderr('boom'));
}

console.log('');
console.log('S6 pythonText 源码形状锁');
{
  check('S6 pythonText 已改用 summarizeCliError（不再裸 slice(0,200)）',
    /python 取数失败：\$\{summarizeCliError\(stderr \|\| error\.message\)\}/.test(http)
      && !/python 取数失败：\$\{String\(stderr \|\| error\.message\)\.slice\(0, 200\)\}/.test(http),
    '仍在用旧的截断写法');
}

console.log('');
console.log('S7 与 extra-sources.js 的检测口径端到端一致');
{
  const es = fs.readFileSync(path.join(W, 'src', 'extra-sources.js'), 'utf8');
  check('S7 上游检测正则仍在（/HTTP Error 403|Cloudflare|Just a moment/i）',
    /HTTP Error 403\|Cloudflare\|Just a moment/.test(es), '检测正则已被改动');
  check('S7 上游存在「匿名浏览已关闭」收尾分支',
    es.includes('skillsmp-anonymous-browse-closed'), '分支缺失');
}

console.log('');
console.log('S10/S11 端到端（聚合层注入 skillsmp handler 抛真实形状 403，零网络）');
// 403 有两条归因路径，本次修复让两条都收口诚实：
//  ① 内层游标链捕获（extra-sources.js:1948）→ blocked / 匿名浏览关闭文案；
//  ② 若错穿到聚合层 classifyFailure（sources.js:1598 先判 HTTP 状态、1599 才判
//     取数脚本）→ 「上游返回 HTTP 403」。
// 修复前的错误串被截成只剩半截文件路径，两层都不命中 → 一律「取数脚本异常」。
{
  const srcMod = await import('../src/sources.js');
  const realistic403 = 'python 取数失败：Traceback (most recent call last):\r\n  File "<string>", line 4, in <module>\r\n  Fi | urllib.error.HTTPError: HTTP Error 403: Forbidden';
  const r = await srcMod.searchSkills({
    query: '', source: 'skillsmp', page: 1, pageSize: 24, cache: null,
    handlers: { skillsmp: async () => { throw new Error(realistic403); } },
  });
  const text = JSON.stringify(r.sourceErrors || []) + ' ' + JSON.stringify((r.degraded || []).map((d) => (d && d.error) || ''));
  check('S10 sourceErrors/degraded 不是「取数脚本异常」',
    !/取数脚本异常/.test(text), text.slice(0, 200));
  check('S10 归因点出 HTTP 403 或 Cloudflare（对用户诚实）',
    /HTTP 403|Cloudflare|匿名浏览已关闭/.test(text), text.slice(0, 200));
  check('S11 items 仍为空集（没有拿错误冒充数据）', Array.isArray(r.items) && r.items.length === 0, String((r.items || []).length));
}

console.log('');
console.log('S12 http.js 两层截断都已换成 summarizeCliError（防只修一层）');
{
  const rows = http.split('\n');
  const pushes = rows.filter((l) => /errors\.push\(summarizeCliError\(/.test(l));
  const py = rows.filter((l) => /python 取数失败：\$\{summarizeCliError\(/.test(l));
  check('S12a getJsonEscalating 两处 errors.push 都用 summarizeCliError', pushes.length === 2, pushes.length + ' 处');
  check('S12b pythonText 也用 summarizeCliError', py.length === 1, py.length + ' 处');
  check('S12c 全文件不再有裸 slice(0, 120) 的错误串截断', !/String\(\(error && error\.message\) \|\| error\)\.slice\(0, 120\)/.test(http), '仍有裸截断');
}

console.log('');
const pkg = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8'));
check('S13 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-skillsmp-stderr-403.mjs'), 'not registered');
check('S14 判据数 >= 12', passed + failed + 1 >= 12, 'p=' + passed + ' f=' + failed);
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
