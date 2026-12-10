// 0.5.323：第三方安全审计分（安装前评估）契约锁。
// 端点实测（2026-12-10 真机）：GET add-skill.vercel.sh/audit?source=owner/repo&skills=a,b
//   → { "<skill>": { ath:{risk,analyzedAt}, socket:{risk,alerts,score,analyzedAt}, snyk:{risk,analyzedAt} } }
//   · skills 逗号批量生效（pdf,docx 一次回两条）
import fs from 'node:fs';
import path from 'node:path';

const W = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass += 1; console.log('  OK ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  [' + extra + ']' : '')); }
};

const aSrc = fs.readFileSync(path.join(W, 'src', 'audit.js'), 'utf8');
const sSrc = fs.readFileSync(path.join(W, 'src', 'sources.js'), 'utf8');

console.log('A1 端点与批量');
{
  check('A1a 端点是 add-skill.vercel.sh/audit', aSrc.includes('https://add-skill.vercel.sh') && /\/audit\?source=/.test(aSrc), '');
  check('A1b skills 走逗号批量（一屏一仓库一行请求）', /skills=\$\{encodeURIComponent\(names\.join\(","\)\}\}/.test(aSrc) || /names\.join\(","\)/.test(aSrc), '');
  check('A1c 按 source 分组再请求', /const bySource = new Map\(\)/.test(aSrc) && /bySource\.set\(src, \[\]\)/.test(aSrc), '');
  check('A1d source 从 github url 归一到 owner/repo',
    aSrc.includes('github') && aSrc.includes('[^/#?]+') && aSrc.includes('parts.length >= 2')
      && aSrc.includes('split("/")'), '');
}

console.log('A2 风险口径（不许把没查到说成安全）');
{
  check('A2a 取三家最坏值', /RISK_RANK = \{ high: 3, medium: 2, low: 1, safe: 0 \}/.test(aSrc) && /if \(RISK_RANK\[r\] > worst\)/.test(aSrc), '');
  check('A2b 三家全无 ⇒ unknown（不是 safe）', /return seen \? .* : "unknown"/.test(aSrc), '');
  check('A2c 未收录技能不贴假分（entry 缺就跳过）', /const entry = data\[id\];\s*\n\s*if \(!entry\) continue;/.test(aSrc), '');
  check('A2d socket 分数与告警数单独带出', /auditScore = Number\(entry\.socket && entry\.socket\.score\)/.test(aSrc) && /auditAlerts = Number\(entry\.socket && entry\.socket\.alerts\)/.test(aSrc), '');
  check('A2e 覆盖到哪家审计方要如实列出', /it\.auditBy = \["ath", "socket", "snyk"\]\.filter/.test(aSrc), '');
}

console.log('A3 不许拖住列表');
{
  check('A3a 有总预算（默认 3s）', /AUDIT_BUDGET_MS = 3000/.test(aSrc) && /Date\.now\(\) > deadline\) return;/.test(aSrc), '');
  check('A3b 单请求超时 2.5s 且失败静默', /timeoutMs: 2500/.test(aSrc) && /\.catch\(\(\) => null\)/.test(aSrc), '');
  check('A3c 24h 缓存（同页重复问不重打上游）', /AUDIT_TTL = 24 \* 3600 \* 1000/.test(aSrc) && /cache\.get\(key, AUDIT_TTL\)/.test(aSrc), '');
  check('A3d 挂进 searchSkills 出屏前且 try/catch 静默',
    /await enrichAuditScores\(folded\.items, cache\)/.test(sSrc)
      && /import \{ enrichAuditScores \} from "\.\/audit\.js"/.test(sSrc), '');
}

console.log('A4 反证（红线抹掉后，A2/A3 的判据必须不再成立）');
{
  const invariants = {
    'A4a 把没查到说成 safe ⇒ 最坏值口径必须失效': [
      'return seen ? Object.keys(RISK_RANK).find((key) => RISK_RANK[key] === worst) : "unknown"',
      'return "safe"',
      (m) => /: "unknown"/.test(m),
    ],
    'A4b 预算放大到 10 分钟 ⇒ 3s 预算锁必须失效': [
      'AUDIT_BUDGET_MS = 3000',
      'AUDIT_BUDGET_MS = 10 * 60 * 1000',
      (m) => /AUDIT_BUDGET_MS = 3000/.test(m),
    ],
    'A4c 未收录却贴安全标 ⇒ 跳过口径必须失效': [
      'if (!entry) continue;',
      'if (!entry) { it.auditRisk = "safe"; continue; }',
      (m) => !/it\.auditRisk = "safe"/.test(m),
    ],
  };
  for (const [label, [needle, to, holds]] of Object.entries(invariants)) {
    if (!aSrc.includes(needle)) { check(label + '（原样在场）', false, 'anchor missing'); continue; }
    const mutated = aSrc.replace(needle, to);
    // 原文件必须满足不变量，抹掉后必须不满足——两头都验，防「判据本来就恒假」
    check(label, holds(aSrc) === true && holds(mutated) === false,
      `原=${holds(aSrc)} 抹后=${holds(mutated)}`);
  }
}

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
