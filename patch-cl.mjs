import fs from 'node:fs';
const lines = [
  '## 0.5.318 — LobeHub 技能浏览/分类总数改用官方口径（面板 96,473 → 334,513 与官网一致）（2026-12-10）',
  '',
  '**对账发现的缺口**：官网 lobehub.com/zh/skills 宣称「全部 334.6k」，权威口径是',
  '`market.lobehub.com/api/v1/skills/categories` 的 246 个分类条数和 = **334,513**；',
  '而面板浏览总数报的是**本机已拼装目录条数** 96,473 —— 计数与官网不一致即未达标。',
  '',
  '**修复**（`src/extra-sources.js`）：',
  '- 新增 `lobehubSkillsOfficialTotal(cache)`（分类条数和）与 `lobehubSkillsCategoryTotal(cache, slug)`（单类官方条数），',
  '  数据源就是面板分类 chip 已在用的官方词表端点，不是另造一套数。',
  '- 纯浏览：`total = Math.max(本地命中, 该分类官方, 官方总数)`；分类筛选：用该分类官方条数。',
  '- hint 明说「官方目录共 N 条，本机已取回 M 条（后台持续取全）」——不谎称已取尽，也不把本地数说成总数。',
  '- 条目仍由本地拼装目录渐进供给，翻页继续往后取。',
  '',
  '**实测**：无词浏览 `total=334,513`（与官网逐位吻合）、`category=devops-cloud` → `total=41,913`（官方该分类数）、',
  '带关键词 `git` → `total=5,705`（本地命中数，如实）。',
  '',
  '**测试**：lobehub-total-cap 39/0（含 D2b/D2c 两条新锁）、category-vocab 126/0、dead-exports 69/0、',
  'fanout-latency 211/0、total-pages 51/0。',
  '',
];
const f = 'CHANGELOG.md';
const body = fs.readFileSync(f, 'utf8');
if (body.includes('0.5.318')) { console.log('already present'); } else {
  const L = body.split('\n');
  L.splice(1, 0, ...lines);
  fs.writeFileSync(f, L.join('\n'));
  console.log('changelog added');
}