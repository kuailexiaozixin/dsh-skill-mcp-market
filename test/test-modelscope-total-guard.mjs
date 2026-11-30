#!/usr/bin/env node
// test/test-modelscope-total-guard.mjs — 0.5.213 ModelScope 计数不可信守卫（m43649 / 调度令第 4 条实质合规）
//
// 用户令逐字（m50903 第 4 条）：「技能的完整性是核心、关键问题，必须确保所有技能被完整取回……
// 除恶务尽！绝对不能存在提示『未取全』后就暂停继续取全的情形！」
// 本件锁的是它的**镜像缺陷**：不提示「未取全」却**谎称已取全**——同样是不完整取回，且更隐蔽。
// 取证（本机真站 + 装机 0.5.212 生产码，留档 C:\Users\Public\dsh-scratch\sk101）：
//   sk108 ⇒ `mai` 词上游 PageSize=1 普查回 TotalCount=0，同姿势 PageSize=1000 却真回 1,195 行
//           ⇒ 上游 TotalCount 与真实行数会不一致（不是偶发超时，是计数本身不可信）。
//   sk110 ⇒ 当前真表 136 词里 7 个 total=0 的槽复测全是真·空结果 ⇒ 现状没有已在漏行（守卫是防复发）。
//   sk112 ⇒ 生产码三形实测（夹具走 options.words 正形）：
//           L1 谎报 0（上游 3,000 行）⇒ 只取 1,000 行就 done=true、pendingWords=0、coverageNote=''（缺 2,000）
//           L2 谎报 1,200（上游 3,000 行）⇒ 只取 2,000 行就 done=true（缺 1,000）
//           L3 谎报 0（上游真只有 900 行）⇒ 900 行取尽、零漏行（这一形是正常收口，守卫不许误伤）
// 因：`src/extra-sources.js:2254` needed = max(1,min(30,ceil(max(1,total)/1000))) 把**上游声明**
//     当成了页数上界；`:2258/:2280` 又据 `page > needed` 写 done ⇒ total 谎报即「一页就宣称取尽」。
// 修法（本套件的 GREEN 靶）：total 只作**至少取几页**的下界，不作上界；取尽的唯一凭据换成
//     短页（list < 1,000）／空页／撞 30 页硬窗（触顶记 slot.hitWindow，**绝不写 done**，交
//     overWindow 分裂或 capped 退避，下一轮照取——与 P2b/capped 的「触顶不算取尽」同一口径）。
import fs from 'node:fs';
import path from 'node:path';
import { makeCache } from '../src/sources.js';
import { safeTempDir } from '../src/home.js';

let passed = 0; let failed = 0;
const check = (n, cond, d) => { if (cond) { passed += 1; console.log('  OK ' + n); } else { failed += 1; console.log('  FAIL ' + n + (d === undefined ? '' : ' [' + String(d).slice(0, 220) + ']')); } };
const mod = await import('../src/extra-sources.js');
const soft = (name) => async (...a) => {
  const f = mod[name];
  if (typeof f !== 'function') return { err: name + ' 未实现' };
  try { return await f(...a); } catch (e) { return { err: String((e && e.message) || e) }; }
};
const W = path.resolve(import.meta.dirname, '..');
const mkCache = (n) => makeCache(fs.mkdtempSync(path.join(safeTempDir(), 'dsh-mstotal-' + n + '-')));
const WINDOW = 30000;
const PAGE = 1000;

const mkRow = (p, n, l1, downloads) => ({ Path: p, Name: n, DisplayName: n, Description: 'd-' + n, SourceURL: '', DownloadCount: downloads || 0, SourceStar: 0, GmtCreate: '2026-01-01', GmtModify: '2026-01-02', Tags: [], L1: { ChineseName: l1 } });

// 假上游：每个词声明 TotalCount=claim（可谎报），真实行数=real。
// PageSize=1 的普查只回 claim（＝上游计数那张嘴），PageSize=1000 的正文页回真行。
// 复刻硬窗：PageNumber*PageSize > 30000 ⇒ HTTP 500（与真上游同形）。
function makeLyingTransport(spec) {
  const log = { calls: [] };
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    const q = String(body.Query || '');
    log.calls.push({ q, pg: body.PageNumber, size: body.PageSize });
    if (body.PageNumber * body.PageSize > WINDOW) throw new Error('ModelScope HTTP 500');
    const s = spec[q];
    if (!s) return { ok: true, status: 200, json: async () => ({ Data: { SkillList: [], TotalCount: 0 } }) };
    if (body.PageSize === 1) return { ok: true, status: 200, json: async () => ({ Data: { SkillList: [{ Path: 'p', Name: 'q' }], TotalCount: s.claim } }) };
    const start = (body.PageNumber - 1) * body.PageSize;
    const rows = [];
    for (let i = start; i < Math.min(start + body.PageSize, s.real); i += 1) rows.push(mkRow('lie-' + q + '-' + Math.floor(i / 1000), 'r' + i, '语音', i));
    return { ok: true, status: 200, json: async () => ({ Data: { SkillList: rows, TotalCount: s.claim } }) };
  };
  transport.log = log;
  return transport;
}
const pageCalls = (tr, q) => tr.log.calls.filter((c) => c.size === PAGE && c.q === q).map((c) => c.pg);

// ── G1 谎报 0（上游真有 3,000 行）⇒ 必须取满 3,000，不许一页就宣称取尽 ──
{
  console.log('\n── G1 TotalCount 谎报 0 ⇒ 取尽真行数 ──');
  const cache = mkCache('g1');
  const spec = { xx: { real: 3000, claim: 0 } };
  await soft('warmModelScopePartition')(cache, { transport: makeLyingTransport(spec), words: ['xx'] });
  const t0 = await soft('modelScopePartitionTable')(cache);
  check('G1 夹具自证：普查把谎报的 total=0 写进了槽', t0 && t0.xx && Number(t0.xx.total) === 0 && t0.xx.censused === true, JSON.stringify(t0 && t0.xx));
  const pump = soft('pumpModelScopeCatalog');
  let st = await soft('modelScopeCatalogStats')(cache);
  let guard = 0;
  while (!st.done && guard < 12) { await pump(cache, { transport: makeLyingTransport(spec), pagesPerWord: 6 }); st = await soft('modelScopeCatalogStats')(cache); guard += 1; }
  check('G1 谎报 total 不许漏行：3,000 行真取回（旧码停在 1,000）', Number(st.rows) === 3000, JSON.stringify(st) + ' guard=' + guard);
  check('G1 取尽后 done=true 且零 pending（此时才算真取尽）', st.done === true && Number(st.pendingWords) === 0, JSON.stringify(st));
  const note = await soft('modelScopeCoverageNote')(cache, st);
  check('G1 真取尽后 coverageNote 静默', String(note) === '', JSON.stringify(note));
}

// ── G2 少报（声明 1,200 / 真 3,000）⇒ 同样取满 ─────────────────────────
{
  console.log('\n── G2 TotalCount 少报 ⇒ 取尽真行数 ──');
  const cache = mkCache('g2');
  const spec = { yy: { real: 3000, claim: 1200 } };
  await soft('warmModelScopePartition')(cache, { transport: makeLyingTransport(spec), words: ['yy'] });
  const pump = soft('pumpModelScopeCatalog');
  let st = await soft('modelScopeCatalogStats')(cache);
  let guard = 0;
  while (!st.done && guard < 12) { await pump(cache, { transport: makeLyingTransport(spec), pagesPerWord: 6 }); st = await soft('modelScopeCatalogStats')(cache); guard += 1; }
  check('G2 少报不许截断：3,000 行真取回（旧码停在 2,000）', Number(st.rows) === 3000, JSON.stringify(st) + ' guard=' + guard);
  check('G2 少报取尽后零 pending', st.done === true && Number(st.pendingWords) === 0, JSON.stringify(st));
}

// ── G3 谎报 0 但上游真只有 900 行 ⇒ 短页即取尽，守卫不许多打 ──────────
{
  console.log('\n── G3 短页收口（防过度修正）──');
  const cache = mkCache('g3');
  const spec = { zz: { real: 900, claim: 0 } };
  const tr = makeLyingTransport(spec);
  await soft('warmModelScopePartition')(cache, { transport: makeLyingTransport(spec), words: ['zz'] });
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: tr, pagesPerWord: 6 });
  const st = await soft('modelScopeCatalogStats')(cache);
  check('G3 谎报但真只有 900 行 ⇒ 900 行取尽', Number(st.rows) === 900 && st.done === true, JSON.stringify(st) + ' r=' + JSON.stringify(r));
  check('G3 短页即收，不多打第 2 页（第 1 页 900<1000 就是取尽凭据）', pageCalls(tr, 'zz').join(',') === '1', pageCalls(tr, 'zz').join(','));
  check('G3 单轮 pages 记账只算真打出去的正文页', Number(r.pages) === 1, JSON.stringify(r));
}

// ── G4 谎报 + 实际超窗（声明 0 / 真 40,000）⇒ 必须靠触顶证据分裂 ─────
{
  console.log('\n── G4 谎报的超窗形 ⇒ 分裂而非静默截断 ──');
  const cache = mkCache('g4');
  const spec = { wa: { real: 40000, claim: 0 } };
  await soft('warmModelScopePartition')(cache, { transport: makeLyingTransport(spec), words: ['wa'] });
  const pump = soft('pumpModelScopeCatalog');
  const r1 = await pump(cache, { transport: makeLyingTransport(spec), pagesPerWord: 40, maxPagesPerRound: 40 });
  const t1 = await soft('modelScopePartitionTable')(cache);
  const slot1 = (t1 || {}).wa || {};
  check('G4 触硬窗不许写 done（旧码停在 1,000 行 done=true）', slot1.done !== true, JSON.stringify(slot1) + ' r=' + JSON.stringify(r1));
  let guard = 0; let tbl = t1;
  while (guard < 8 && !(tbl.wa && tbl.wa.split === true)) { await pump(cache, { transport: makeLyingTransport(spec), pagesPerWord: 40, maxPagesPerRound: 40 }); tbl = await soft('modelScopePartitionTable')(cache); guard += 1; }
  check('G4 触顶证据要触发分裂（子词接着取窗口外的行）', tbl.wa && tbl.wa.split === true && Array.isArray(tbl.wa.children) && tbl.wa.children.length === 36, JSON.stringify(tbl.wa && { split: tbl.wa.split, kids: (tbl.wa.children || []).length }) + ' guard=' + guard);
  const st = await soft('modelScopeCatalogStats')(cache);
  check('G4 窗口内 30,000 行全在手（不是 1,000 行）', Number(st.rows) === 30000, JSON.stringify(st));
}

// ── G5 轮上限触顶仍不许写 done（与 P2b 同口径的回归护栏）─────────────
{
  console.log('\n── G5 触顶/截轮不许谎称取尽 ──');
  const cache = mkCache('g5');
  const spec = { pb: { real: 5000, claim: 0 } };
  const tr = makeLyingTransport(spec);
  await soft('warmModelScopePartition')(cache, { transport: makeLyingTransport(spec), words: ['pb'] });
  const r = await soft('pumpModelScopeCatalog')(cache, { transport: tr, pagesPerWord: 1, maxPagesPerRound: 4 });
  const slot = ((await soft('modelScopePartitionTable')(cache)) || {}).pb || {};
  check('G5 每轮一页时第 1 页满页不许标取尽（旧码 needed=1 ⇒ done）', slot.done !== true && Number(slot.page) >= 2, JSON.stringify(slot) + ' r=' + JSON.stringify(r));
  const st = await soft('modelScopeCatalogStats')(cache);
  check('G5 未完态 pendingWords 计入（话术层据此不谎报）', st.done === false && Number(st.pendingWords) === 1, JSON.stringify(st));
  let guard = 0;
  while (!st.done && guard < 12) { await soft('pumpModelScopeCatalog')(cache, { transport: makeLyingTransport(spec), pagesPerWord: 6 }); const s2 = await soft('modelScopeCatalogStats')(cache); st.done = s2.done; st.rows = s2.rows; guard += 1; }
  check('G5 续轮最终取满 5,000 行（绝不停手）', Number(st.rows) === 5000 && st.done === true, JSON.stringify(st) + ' guard=' + guard);
}

// ── G6 源码形状红线：total 是下界不是上界 ────────────────────────────
{
  console.log('\n── G6 源码锁 ──');
  const src = fs.readFileSync(path.join(W, 'src/extra-sources.js'), 'utf8');
  const seg = (src.split('export async function pumpModelScopeCatalog')[1] || '').split('\nexport ')[0];
  check('G6 泵里有触硬窗的独立记号（hitWindow）', /hitWindow/.test(seg), 'no hitWindow');
  check('G6 overWindow 同时认 total 与触顶证据', /total > MS_PARTITION_PAGE_SIZE \* MS_PARTITION_MAX_PAGES \|\| slot\.hitWindow === true/.test(seg), 'overWindow shape');
  check('G6 触顶分支只给「可再分」的形留活口（最深才按窗口内取尽收口）', /if \(Number\(slot\.page\) > MS_PARTITION_MAX_PAGES\) \{ slot\.hitWindow = true; slot\.pagesDone = true; if \(slot\.split !== true && depth >= MS_SPLIT_MAX_DEPTH\) slot\.done = true; break; \}/.test(seg), 'no top-of-loop window guard');
  // 锁的是「代码里再没有拿 needed 参与控制流」：既无声明、也无任何 > needed 的比较早退。
  // sk65 教训注释里出现「needed 算成 1 页」是历史留档，不该被判红——故不用 seg.includes('needed')。
  check('G6 声明界 needed 已从泵里根除（不再拿上游 total 当页数上界）', !/\bconst\s+needed\b/.test(seg) && !/>\s*needed\b/.test(seg), 'needed still used in control flow');
  check('G6 本套件已登记进 CI 门', fs.readFileSync(path.join(W, 'package.json'), 'utf8').indexOf('test-modelscope-total-guard.mjs') >= 0, 'not registered');
  check('G6 判据数不为零（本文件自身）', (fs.readFileSync(path.join(W, 'test/test-modelscope-total-guard.mjs'), 'utf8').match(/\n  check\(/g) || []).length >= 12, (fs.readFileSync(path.join(W, 'test/test-modelscope-total-guard.mjs'), 'utf8').match(/\n  check\(/g) || []).length);
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
