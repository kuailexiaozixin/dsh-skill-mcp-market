#!/usr/bin/env node
// 0.5.274 测试：skills.sh 全量实测收口——sitemap 只是子集，枚举口径才是全量
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function src(file) {
  return fs.readFileSync(path.join(REPO, file), 'utf8');
}

test('test-skills-sh-enum-verified', async (t) => {
  const sources = src('src/sources.js');

  await t.test('S1: sitemap 分片清单不是全量，不得作为全量口径', async () => {
    // sitemap-skills 分片只登记 ~2 万条（0.5.274 实测 1903 skill urls / 分片，两分片合计 ~2 万），
    // 而生产枚举（owner→repo→三段链接）实测 24.9 万条；sitemap 是子集不是全集。
    assert.match(sources, /sitemap.*子集|子集.*sitemap|远非.*全量|不是.*全集|不作为全量口径/);
  });

  await t.test('S2: 全量口径 = owner→repo→三段链接 生产枚举', async () => {
    assert.match(sources, /owner.*repo|parseSkillsShOwnerRepos|parseSkillsShRepoSkills/);
  });

  await t.test('S3: 0.5.274 实测证据锚定（248801 行、8034 owner、13084 完成）', async () => {
    assert.match(sources, /248801|24\.9\s*万|8034|13084/);
  });

  await t.test('S4: 低资源约束保持（枚举落盘、查询 pageSlice）', async () => {
    assert.match(sources, /SKILLS_SH_ENUM_FLUSH_ROWS|pageSlice/);
  });

  await t.test('S5: 不得存在把 sitemap 直接等同全量的裸断言', async () => {
    // 允许「全量…（sitemap 只是/仅作/不是…）」这类自我限定句式；裸等式（sitemap=全量
    // 或 全量走 sitemap 且无限定词）禁止。
    assert.doesNotMatch(sources, /sitemap[^\n。]{0,14}=\s*全量|全量\s*=\s*sitemap|全量目录走\s*sitemap(?![^\n。]*（)/i);
  });
});
