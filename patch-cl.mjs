import fs from 'node:fs';
const lines = [
  '## 0.5.317 — 泵进度读改直读盘（修跨进程进度倒退：9,070→4,130 重烧配额）（2026-12-10）',
  '',
  '**根因**：`makeCache` 的 memory Map 让长命进程读到自身缓存的旧进度（磁盘已被别的进程更新），',
  '单调 guard 拿旧值与本轮比较，误判「前进」把旧进度写回盘 ⇒ 磁盘倒退、已处理前缀重复处理，白烧上游配额。',
  '',
  '**修复**：新增 `readCacheEntryDisk(cache, key, ttl)`（`join`/`existsSync`/`readFile` 直读，TTL 仍管）；',
  'skillsmp / lobehub 技能 / lobehub MCP 三处前缀泵的进度读取全部改为直读盘，写点仍走单调 guard。',
  '',
  '**测试**：skillsmp-pump 48/0、html-browse 32/0、lobehub-total-cap 37/0、fanout-latency 211/0、dead-exports 69/0。',
  '',
];
const f = 'CHANGELOG.md';
const body = fs.readFileSync(f, 'utf8');
if (body.includes('0.5.317')) { console.log('already present'); } else {
  const L = body.split('\n');
  L.splice(1, 0, ...lines);
  fs.writeFileSync(f, L.join('\n'));
  console.log('changelog added');
}