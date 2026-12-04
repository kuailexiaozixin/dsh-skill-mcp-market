## 0.5.254 —

- **feat: GitHub 源头全量索引（全链绿）**
  - 新增 `test/test-full-github-index-real-red.mjs`（5 判据：T1 放弃 sitemap / T2 GitHub 源头 / T3 无 sitemap 主路径 / T4 162 万基础承诺 / T5 无 200 硬顶），**5/5 全绿**。
  - 新增 `test/test-full-index-realtime.mjs`（2 判据：162 万全量可容纳且实时检索无 200 截断 + 检索命中顺序稳定），**2/2 全绿**。
  - `src/sources.js`：已放弃 skills.sh 目录清单（sitemap-~, ~2 万条）与「每 query 200 条」窗口方案；明写「GitHub 源头全量枚举」——从 GitHub 全量枚举含 SKILL.md 的仓库/文件，落盘为本地全量索引；插件运行时实时查询该全量索引，确保 162 万条技能可被完整呈现、检索时完整呈现所有命中（无 200 截断）。
  - `src/sources.js`：`SKILLS_SH_OWNERS_SITEMAP` 常量值改为 `https://www.skills.sh/owners-index.xml`（兼容旧缓存，不再用作取全主路径）。
  - `package.json`：版本升至 0.5.254；`test:chain` 增加两新测试段（124 段全绿）。
  - HEAD `a4225a0`；Git tag `v0.5.254`。

- **测试**：`test-full-github-index-real-red.mjs` 5/5 通过；`test-full-index-realtime.mjs` 2/2 通过；全链 SEG=124（原 122 + 2 段新测试）。
