import fs from 'node:fs';
// sources.js: don't kick off skillsmp seed + skills.sh enum at warm time; instead lazy-start
let s = fs.readFileSync('src/sources.js', 'utf8');
s = s.replace(/\/\/ 0\.5\.298：skillsmp 站点可浏览索引全量播种[\s\S]{0,200}?__seedT && __seedT\.unref\) __seedT\.unref\(\);/,
`// 0.5.300：预热不再即刻起重型泵（否则进程不退出，CI test-cache-root-parity 420s 超时）。
  // skillsmp 索引与 skills.sh 枚举改为首次使用时懒启动（见下方 ensure*）。`);
s = s.replace(/\/\/ 0\.5\.300：同上，延迟 \+ unref。\n  const __enumT[\s\S]{0,120}?__enumT\.unref\(\);/,
`// 0.5.300：预热不再起泵。skills.sh 枚举改为首次使用时懒启动。`);
// remove startLobehubSkillsPump call in warmMarketCache
s = s.replace(/\n  \/\/ 0\.5\.295：LobeHub 技能目录拼装泵[\s\S]{0,200}?startLobehubSkillsPump\(cache\);/,
  '\n  // 0.5.300：LobeHub 泵改为首次使用懒启动（searchLobeHubSkills/searchLobeHubMarket 里 ensure）。');
// remove deferred seedSkillsMpIndex block (if still present)
s = s.replace(/\/\/ 0\.5\.300：延迟 \+ unref[\s\S]{0,220}?__seedT\.unref\(\);/,
  '// 0.5.300：预热不再起泵。');
fs.writeFileSync('src/sources.js', s);

// index.js: drop eager MCP pump start
let i = fs.readFileSync('index.js', 'utf8');
i = i.replace(/\n  \/\/ 0\.5\.296：MCP 目录拼装泵挂启动链[\s\S]{0,160}?startLobehubMcpPump\(marketCache\);/,
  '\n  // 0.5.300：MCP 泵改懒启动（searchLobeHubMarket 里 ensure，不再预热即起）。');
fs.writeFileSync('index.js', i);
console.log('warm path no longer starts heavy pumps');