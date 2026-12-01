#!/usr/bin/env node
// test-ux-honesty.mjs — TDD: 四个本轮实测取证的既有缺陷（不新增功能）。
//
// 取证（实测，非推断）：
//  ① MCP 缓存命中不恢复 hasMore：技能侧有 setSkillsHasMore(Boolean(cached.hasMore))
//     且缓存对象写了 hasMore；MCP 侧两处都没有 → 切源再切回时「下一页」按钮停在
//     上一个源的 hasMore 值上（cursor 型注册表没有总页数，hasMore 是唯一信号）。
//  ② 卡片数字未统一 Number 化：installs 直接 item.installs.toLocaleString()，同排其余
//     三处都包了 Number()。上游若回字符串数字，String 没有 toLocaleString → 整卡抛错。
//  ③ 跳页拒绝是静默的：pageJumpTarget 对越界/非法/同页一律返回 0，界面清空输入框、
//     页面不动、零反馈 → 用户无法区分「被拒绝」与「已经跳了」（9736 页量级必踩）。
//  ④ 同一条件的在途请求不去重：连按两次回车各打一次上游（等待翻倍、结果同形）。
import fs from 'node:fs';
import path from 'node:path';
import { countHits, blockEnd } from './anchor-lib.mjs';

const W = path.resolve(import.meta.dirname, '..');
const NL = String.fromCharCode(10);
const client = fs.readFileSync(path.join(W, 'client.js'), 'utf8').replace(/\r\n/g, NL);
const CL = client.split(NL);
let passed = 0, failed = 0;
const check = (n, c, d) => { if (c) { passed++; console.log('  OK ' + n); } else { failed++; console.log('  FAIL ' + n + (d ? '  ' + String(d).slice(0, 140) : '')); } };
function grabFn(name) {
  const start = CL.findIndex((l) => l.trimStart().startsWith('const ' + name + ' ='));
  if (start < 0) return null;
  const line = CL[start].trimEnd();
  if (!/[({]$/.test(line)) return line;
  return CL.slice(start, blockEnd(client, start, name) + 1).join(NL);
}

console.log('');
console.log('Test 1: MCP 缓存必须携带并恢复 hasMore');
{
  const wr = CL.find((l) => l.indexOf('resultCacheRef.current[cacheKey] = { items: rows, categories:') >= 0);
  check('找到 MCP 缓存写入行', wr !== undefined);
  check('MCP 缓存写入包含 hasMore 字段', wr !== undefined && wr.indexOf('hasMore:') >= 0, wr ? wr.trim().slice(0, 130) : '');
  check('MCP 缓存命中恢复 hasMore', countHits(client, 'setMcpHasMore(Boolean(cached.hasMore))') >= 1);
  check('技能侧原有恢复仍在（不许改坏一侧）', countHits(client, 'setSkillsHasMore(Boolean(cached.hasMore))') >= 1);
}

console.log('');
console.log('Test 2: 卡片数字一律 Number 化后才 toLocaleString');
{
  const bare = ['installs', 'downloads', 'stars'].filter((k) => client.indexOf('item.' + k + '.toLocaleString()') >= 0);
  check('不存在裸 item.<数字>.toLocaleString()', bare.length === 0, bare.join(', '));
  check('安装数与下载数仍在渲染', client.indexOf('次安装') >= 0 && client.indexOf('次下载') >= 0);
}

console.log('');
console.log('Test 3: pageJumpOutcome 给出拒绝原因（真值表实跑）');
{
  const s = grabFn('pageJumpOutcome');
  check('pageJumpOutcome 已定义', s !== null, 'client.js 里找不到');
  if (s) {
    const f = new Function(s + NL + '; return pageJumpOutcome;')();
    check('合法跨页 → 给页码无拒绝', JSON.stringify(f('9', 1, 9736, false)) === JSON.stringify({ page: 9, reason: '' }), JSON.stringify(f('9', 1, 9736, false)));
    check('越界（已知总页数）→ outOfRange', f('99999', 1, 9736, false).reason === 'outOfRange');
    check('非数字 → invalid', f('abc', 1, 9736, false).reason === 'invalid');
    check('小于 1 → invalid', f('0', 1, 9736, false).reason === 'invalid');
    check('等于当前页 → samePage 且不发请求', f('3', 3, 9736, false).reason === 'samePage' && f('3', 3, 9736, false).page === 0);
    check('空输入 → 静默返回', f('', 3, 9736, false).page === 0 && f('', 3, 9736, false).reason === '');
    check('未知总页数时不设上界（cursor 型源）', f('5000', 1, 0, true).page === 5000);
    const t = grabFn('pageJumpTarget');
    check('pageJumpTarget 由 outcome 派生（不再各写各的 clamp）', t !== null && t.indexOf('pageJumpOutcome(') >= 0);
  }
}

console.log('');
console.log('Test 4: 跳页拒绝必须可见（回车与失焦共用一个入口）');
{
  const ap = countHits(client, 'applyJump(setJumpState)');
  check('回车与失焦都走 applyJump（不是各写各的）', ap === 2, ap);
  check('拒绝三类都有可见文案', client.indexOf('请输入有效页码') >= 0 && client.indexOf('超出范围：共 ') >= 0 && client.indexOf('已在第 ') >= 0);
  check('提示节点确实渲染', countHits(client, 'jumpNotice ? h(') >= 1);
  check('判定在 pager 里只出现一次', countHits(client, 'pageJumpOutcome(jumpState') === 1);
}

console.log('');
console.log('Test 5: 同条件在途请求去重（真值表 + 双侧接线）');
{
  const s = grabFn('shouldSkipInflight');
  check('shouldSkipInflight 已定义', s !== null, 'client.js 里找不到');
  if (s) {
    const f = new Function(s + NL + '; return shouldSkipInflight;')();
    const inflight = new Set(['sk|a|q|c|1|24|s']);
    check('同 key 在途 → 跳过', f(inflight, 'sk|a|q|c|1|24|s') === true);
    check('不同 key → 放行', f(inflight, 'sk|a|q|c|2|24|s') === false);
    check('空 key（append 请求）永不跳过', f(inflight, '') === false);
    check('入参不是 Set 时不误跳过', f(null, 'x') === false);
  }
  check('技能侧接入在途判定', countHits(client, 'shouldSkipInflight(inflightRef.current, cacheKey)') >= 1);
  check('MCP 侧同样接入（不是只修一侧）', countHits(client, 'shouldSkipInflight(mcpInflightRef.current, cacheKey)') >= 1);
  check('两侧都在 finally 清理在途集合（不泄漏）', countHits(client, 'inflightRef.current.delete(cacheKey)') >= 1 && countHits(client, 'mcpInflightRef.current.delete(cacheKey)') >= 1);
}

console.log('');

console.log('');
console.log('Test 6: 详情按钮对所有源一律可点（禁止按源置灰/隐藏）');
{
  // 回归（用户实测 m54599/m54611/m54626/m54658 + 截图 m54671）：八个技能市场的
  // 卡片上「详情」按钮全都没反应。根因是 0.5.141 引入的 embedBlockedFor —— 它假定
  // 宿主内置浏览器「以框架方式」承载页面，于是把 clawhub / skills.sh / skillsmp /
  // skillhub / modelscope 五个源的入口置灰、MCP 卡直接不渲染按钮。
  //
  // 这个前提在 Desktop 宿主上不成立：宿主自带说明（resources/app.asar 内逐字）
  //   “Web uses an iframe with application-managed history; Desktop uses Electron
  //    <webview> with native navigation history and retained pages.”
  // Desktop 走 <webview> / WebContentsView 独立 WebContents 导航，页面级
  // CSP `frame-ancestors` 与 X-Frame-Options 都管不到它（用户截图 m54671 里
  // 内置浏览器 tab 正常渲染 baidu.com，并把地址栏、前进后退、刷新都给了）。
  // 所以置灰不是「上游拦」，而是我们自己造的回归：按钮写着「详情」却点不动。
  //
  // 判据：不再按源置灰，任何有 URL 的条目都必须能点进内置浏览器。
  check('不再存在按源置灰的名单函数', grabFn('embedBlockedFor') === null,
    'embedBlockedFor 仍在 client.js 里');
  check('技能卡详情按钮只按 URL 可打开性禁用',
    countHits(client, 'disabled: !detailUrlFor(item),') >= 1);
  check('技能卡按钮不再出现置灰名单判定',
    countHits(client, 'embedBlockedFor(item)') === 0);
  check('MCP 卡详情按钮不再因源被隐藏',
    countHits(client, "detailUrlFor(item) && !embedBlockedFor(item) ? h(") === 0);
  check('MCP 卡详情按钮按 URL 存在与否渲染', countHits(client, 'detailUrlFor(item) ? h(') >= 1);
  check('按钮 title 恢复承诺「在内置浏览器中查看」',
    countHits(client, "title: detailUrlFor(item) ? '在 DSH 内置浏览器中查看详情'") >= 1);
  check('不再出现「该站点拒绝被内嵌」的放弃式说明',
    countHits(client, '该站点拒绝被内嵌') === 0);

  // 二阶缺陷（同一轮实测 sk137/sk139）：按钮能点了，URL 却指向站点根或仓库根，
  // 用户看到的仍是「详情不对」。modelscope 的 ident 支必须排在 homepage 之前，
  // skillsmp 的精确 homepage（…/tree/main/.agents/skills/<name>）必须优先于仓库根。
  const du = grabFn('detailUrlFor') || '';
  const body = du.replace(/\r\n/g, NL);
  check('modelscope ident 支排在 homepage 兜底之前',
    body.indexOf("source === 'modelscope'") >= 0
    && body.indexOf("source === 'modelscope'") < body.indexOf('if (homepage) return homepage;'),
    body.slice(0, 80));
  check('modelscope 给出逐技能地址而非站点根',
    /modelscope\.cn\/skills\/\$\{ident\}/.test(body));
  check('skillsmp 优先精确 homepage（不是仓库根）',
    body.indexOf("source === 'skillsmp'") >= 0
    && (() => {
      const at = body.indexOf("source === 'skillsmp'");
      const seg = body.slice(at, at + 500);
      return seg.indexOf('if (homepage) return homepage;') >= 0
        && seg.indexOf('if (homepage) return homepage;') < seg.indexOf('upstream.split');
    })(),
    'skillsmp 段未先给 homepage');
  // 开不出内置 tab 时不得静默：按用户指定（左侧菜单入口无侧栏概念）跳转详情页。
  const od = grabFn('openDetail') || '';
  check('内置 tab 开不出时有明确去向（不再只留一句不可用）',
    /window !== 'undefined'/.test(od.replace(/\r\n/g, NL)) && /w\.open\(url/.test(od.replace(/\r\n/g, NL)),
    od.slice(0, 60));
}

console.log('');

console.log('');
console.log('Test 7: 「无本插件报错」按【触发方】判定（口径进仓库，不进说明文字）');
{
  // 教训（本轮 live 实测）：点 clawhub「详情」稳定产生 console 错误
  // 「Framing 'https://clawhub.ai/' violates frame-ancestors 'none'」，文本里不含插件文件名。
  // 若按「报错文本里有没有我们的文件名」判定，这类问题会永远落在判据缝隙里。
  // 口径落在 test/live-audit.mjs（纯函数、可证伪），scratch 里的 live 脚本 import 同一个
  // 模块 —— 两处各写一套判据正是假绿来源。
  let mod = null, err = '';
  try { mod = await import('./live-audit.mjs'); } catch (e) { err = String(e && e.message || e); }
  const classify = mod && mod.classify;
  check('test/live-audit.mjs 导出 classify', typeof classify === 'function', err.slice(0, 90));
  if (typeof classify === 'function') {
    const FRAME = { level: 'error', text: "Framing 'https://clawhub.ai/' violates the following Content Security Policy directive: frame-ancestors 'none'. The request has been blocked." };
    check('同一错误非插件触发 → HOST-UNTRIGGERED（豁免但列出）', classify(FRAME) === 'HOST-UNTRIGGERED');
    check('文本命中插件面（client.js）→ PLUGIN', classify({ level: 'error', text: 'TypeError at client.js:1' }) === 'PLUGIN');
    check('RPC op 名也属插件面', classify({ level: 'error', text: 'unknown operation "skills.search"' }) === 'PLUGIN');
    check('点击插件按钮后的报错 → TRIGGERED（计入待处理）', classify(Object.assign({}, FRAME, { phase: 'after:click:详情:clawhub' })) === 'TRIGGERED');
    check('非 error 级不参与判定', classify({ level: 'warn', text: 'client.js slow' }) === null);
    const a = mod.audit([Object.assign({}, FRAME, { phase: 'after:click:详情:clawhub' })]);
    check('audit 把 TRIGGERED 计入 bad', a.bad.length === 1 && a.bad[0].kind === 'TRIGGERED');
    const b = mod.audit([{ level: 'error', text: '[deepseek-account] x' }]);
    check('audit 不因纯基线报错判红', b.bad.length === 0 && b.baseline === 1);
    // 反向破坏（在套件内自证）：若把触发方归因写死成 HOST，本轮教训必须被抓住
    const weakened = (e) => (classify(e) === 'PLUGIN' ? 'PLUGIN' : 'HOST-UNTRIGGERED');
    // 去重与首次出现归因（本轮实测教训：只看「点击后出现过」会把宿主 GUI 自己
    // 每几秒就在刷的 /api/changes.summary → 404 也算成我们触发）。断言一律用
    // 真实观测文本（phase-entries.json 逐字），玩具字符串测不到 URL 剥离那一步。
    const sig = mod.signature;
    const REAL = {
      changes: 'GET /api/changes.summary?sessionId=session-d47527ee-ad19-4d95-8f12-6907415073bc&seq=39001 → 404',
      wsAgent: "WebSocket connection to 'ws://127.0.0.1:56217/sidebar/ws/agent-opens?sessionId=session-d47527ee-ad19-4d95-8f12-6907415073bc' failed: Page entered Back-Forward Cache.",
      wsMux: "WebSocket connection to 'ws://127.0.0.1:56217/api/remote.mux' failed: Page entered Back-Forward Cache.",
      csp: "Framing 'https://clawhub.ai/' violates the following Content Security Policy directive: \"frame-ancestors 'none'\". The request has been blocked.",
    };
    check('同一接口不同 seq 归并为一个签名（实测 changes.summary 轮询）',
      sig(REAL.changes) === sig(REAL.changes.replace('seq=39001', 'seq=41002')),
      sig(REAL.changes) + ' vs ' + sig(REAL.changes.replace('seq=39001', 'seq=41002')));
    check('不同 WebSocket 端点不合并（保守归并）', sig(REAL.wsAgent) !== sig(REAL.wsMux));
    const dup = mod.audit([
      { level: 'error', text: REAL.changes, phase: 'before:load' },
      { level: 'error', text: REAL.changes.replace('seq=39001', 'seq=41002'), phase: 'after:click:详情:clawhub' },
    ]);
    check('点击前就在刷的签名不算本侧触发', dup.bad.length === 0, JSON.stringify(dup.bad.map((x) => x.kind)));
    check('重复条目计入 repeats 而非 distinct', dup.repeats === 1 && dup.distinct === 1, dup.repeats + '/' + dup.distinct);
    const fresh = mod.audit([{ level: 'error', text: REAL.csp, phase: 'after:click:详情:clawhub' }]);
    check('首次就出现在点击后的仍算触发', fresh.bad.length === 1 && fresh.bad[0].kind === 'TRIGGERED');
  }
}

console.log('');

console.log('');
console.log('Test 8: 判别点执行前必须确认探针落在目标面板控件上（未测成不等于行为未变）');
{
  // 本轮真实教训：第一次跑「SkillHub 搜 pdf 的 total」时，我把文本打进主页面搜索框
  // （面板根本没打开），摘要自然没变 —— 差点写成「keyword 未进 live」。识别为「未测成」
  // 才对。这类误判会把正向结论（pdf total 5,623、installs 86,140 与 downloads 1,741,337
  // 分离、翻页总数不随页码变化）反过来污染掉，所以做成硬前置。
  let mod = null, err = '';
  try { mod = await import('./live-audit.mjs'); } catch (e) { err = String(e && e.message || e); }
  const land = mod && mod.assertProbeLanded;
  check('live-audit 导出 assertProbeLanded', typeof land === 'function', err.slice(0, 80));
  if (typeof land === 'function') {
    const GOOD = {
      panelOpen: true,
      control: { ref: 142, owner: 'panel', width: 916 },
      expectedButtons: { '详情': 24 },
      buttons: { '详情': 24 },
    };
    check('落点正确 → landed', land(GOOD).landed === true, JSON.stringify(land(GOOD)));
    const noPanel = land({ ...GOOD, panelOpen: false });
    check('面板没打开 → 未测成（禁止下结论）', noPanel.landed === false && /面板/.test(noPanel.reason), JSON.stringify(noPanel));
    const wrongBox = land({ ...GOOD, control: { ref: 106, owner: 'session-search', width: 200 } });
    check('输入框不属该面板 → 未测成（本轮真实失误形态）', wrongBox.landed === false && /归属/.test(wrongBox.reason), JSON.stringify(wrongBox));
    const missing = land({ ...GOOD, buttons: { '详情': 0 } });
    check('目标按钮数为 0 → 未测成（不是「行为未变」）', missing.landed === false && /按钮/.test(missing.reason), JSON.stringify(missing));
    const mismatch = land({ ...GOOD, buttons: { '详情': 12 } });
    check('按钮数与预期不符 → 未测成', mismatch.landed === false && /按钮/.test(mismatch.reason), JSON.stringify(mismatch));
    check('缺 control 字段 → 未测成而不是抛错', land({ panelOpen: true, expectedButtons: {}, buttons: {} }).landed === false);
    check('verdictOf：未测成不得写成 PASS/FAIL', mod.verdictOf({ landed: false, reason: '面板未打开' }) === 'NOT-TESTED' && mod.verdictOf({ landed: true }) === 'OK');
  }
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
