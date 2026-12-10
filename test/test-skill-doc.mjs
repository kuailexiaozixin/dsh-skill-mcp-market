// 0.5.324：技能文档预览（未安装也能看）契约锁。
// 线索来自 HarnessKit 的「preview the documentation before installing」。
// 实测（2026-12-10 真机）：
//   · anthropics/skills 的 skills/pdf/SKILL.md：raw 与 jsDelivr 均 200 ⇒ 三种入参形状都能取到
//   · anthropics/claude-code 的 plugins/frontend-design/skills/frontend-design/SKILL.md：
//     raw 与 jsDelivr 均 404 ⇒ 必须如实报错，绝不返回空串冒充「文档为空」
import fs from 'node:fs';
import path from 'node:path';

const W = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass += 1; console.log('  OK ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  [' + extra + ']' : '')); }
};

const dSrc = fs.readFileSync(path.join(W, 'src', 'skill-doc.js'), 'utf8');
const iSrc = fs.readFileSync(path.join(W, 'index.js'), 'utf8');

console.log('D1 通路形状');
{
  check('D1a 复用既有 GitHub 取文件能力（不另开传输）', /import \{ readRepoFile \} from "\.\/github\.js"/.test(dSrc), '');
  check('D1b gitUrl 直指优先（Smithery 每条都有 tree URL）', /parseTreeUrl\(item\.gitUrl\)/.test(dSrc), '');
  check('D1c tree/blob 两种 URL 都认', /\/(?:tree\|blob)\//.test(dSrc) || /(?:tree|blob)/.test(dSrc), '');
  check('D1d URL 末尾自带 SKILL.md 时不重复拼', /(?:\/SKILL\|skill\)\.md)\?\$/.test(dSrc) || dSrc.includes('(?:SKILL|skill)') || dSrc.includes('/(?:SKILL|skill)\\.md)?$'), '');
  check('D1e 无 gitUrl 时探常见布局（skills/ .claude/ .agents/ plugins/）',
    dSrc.includes('skills/${slug}/SKILL.md') && dSrc.includes('.claude/skills/${slug}/SKILL.md')
      && dSrc.includes('.agents/skills/${slug}/SKILL.md') && dSrc.includes('plugins/${slug}/SKILL.md'), '');
  check('D1f main→master 两轮兜底', /for \(const ref of \["main", "master"]\)/.test(dSrc), '');
  check('D1g owner/repo 归一（不吃整条 homepage）', /github\\.com\\/u.test(dSrc) && dSrc.includes('parts.length >= 2'), '');
}

console.log('D2 不许说谎');
{
  check('D2a 取不到如实抛错（不返回空串冒充文档为空）', /throw new Error\(`上游没找到 SKILL\.md/.test(dSrc) && !/return \{ content: ""/.test(dSrc), '');
  check('D2b 空正文不算命中（trim 判）', /typeof text === "string" && text\.trim\(\)/.test(dSrc), '');
  check('D2c 超大文件截断并如实标 truncated', /DOC_MAX_BYTES = 200000/.test(dSrc) && /truncated: text\.length > DOC_MAX_BYTES/.test(dSrc), '');
  check('D2d 标明来源 docSource=upstream（与已安装区分）', /docSource: "upstream"/.test(dSrc), '');
  check('D2e 1h 缓存（同一技能反复预览不重打上游）', /DOC_TTL = 60 \* 60 \* 1000/.test(dSrc) && /cache\.get\(key, DOC_TTL\)/.test(dSrc), '');
}

console.log('D3 面板可达（不新增 UI 也能用）');
{
  check('D3a skills.detail 已装优先、未装回落上游',
    /if \(!detail\) \{[\s\S]{0,1600}fetchSkillDoc\(body\.item, marketCache\)/.test(iSrc), '');
  check('D3b 也接受裸仓库字段（repo/gitUrl/skillDir）', /fetchSkillDoc\(\{\s*\n\s*upstreamUrl: body\.repo,/.test(iSrc), '');
  check('D3c 两者都没有时报错说明原因（不静默）',
    /本地未安装，且没给上游仓库信息/.test(iSrc), '');
  check('D3d 已导入 fetchSkillDoc', /import \{ fetchSkillDoc \} from "\.\/src\/skill-doc\.js"/.test(iSrc), '');
}

console.log('D4 反证');
{
  const probes = [
    ['if (typeof text === "string" && text.trim()) {', 'if (typeof text === "string") {', (m) => /&& text\.trim\(\)/.test(m), 'D4a 空串当命中 ⇒ trim 锁必须失效'],
    ['throw new Error(`上游没找到 SKILL.md', 'return { content: "", path: "", repo: "", ref: ""', (m) => m.includes('throw new Error(`上游没找到 SKILL.md'), 'D4b 取不到改回空串 ⇒ 抛错锁必须失效'],
    ['DOC_TTL = 60 * 60 * 1000', 'DOC_TTL = 0', (m) => /DOC_TTL = 60 \* 60 \* 1000/.test(m), 'D4c 缓存被关 ⇒ TTL 锁必须失效'],
  ];
  for (const [needle, to, holds, label] of probes) {
    if (!dSrc.includes(needle)) { check(label + '（原样在场）', false, 'anchor missing'); continue; }
    const mutated = dSrc.replace(needle, to);
    check(label, holds(dSrc) === true && holds(mutated) === false, `原=${holds(dSrc)} 抹后=${holds(mutated)}`);
  }
}

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
