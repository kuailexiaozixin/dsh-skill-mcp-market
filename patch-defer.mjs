import fs from 'node:fs';
// 1) sources.js: defer seedSkillsMpIndex + skills.sh enumeration behind an unref'd timer
let s = fs.readFileSync('src/sources.js', 'utf8');
s = s.replace(
  'void Promise.resolve(seedSkillsMpIndex(cache)).catch(() => {});',
  `// 0.5.300：延迟 + unref（预热时即刻跑真网络会把短生命进程占住不退出；CI 超时根因）。
  const __seedT = setTimeout(() => { void Promise.resolve(seedSkillsMpIndex(cache)).catch(() => {}); }, 20000);
  if (__seedT && __seedT.unref) __seedT.unref();`);
s = s.replace(
  'Promise.resolve(skillsShFullEnumCatalog(cache)).catch(() => {});',
  `// 0.5.300：同上，延迟 + unref。
  const __enumT = setTimeout(() => { Promise.resolve(skillsShFullEnumCatalog(cache)).catch(() => {}); }, 20000);
  if (__enumT && __enumT.unref) __enumT.unref();`);
// 2) extra-sources.js: defer modelScope/trustTools/clawhub/skillsMp pumps similarly
let e = fs.readFileSync('src/extra-sources.js', 'utf8');
for (const fn of ['startSkillsMpPump', 'startClawHubPump', 'startModelScopePump', 'startTrustToolsPump', 'startTailResumePump']) {
  const re = new RegExp(`${fn}\\([^\\n]*\\);`, 'g');
  e = e.replace(re, `__deferPump(() => ${fn}(cache));`);
}
// inject helper once
if (!e.includes('function __deferPump')) {
  e = e.replace('const isWinCli = process.platform === "win32";',
    `const isWinCli = process.platform === "win32";
// 0.5.300：泵首跑延迟 + unref。预热路径（warmMarketCache）在测试/短生命进程里也会执行，
// 即刻跑真网络会占住事件循环导致进程不退出（真机：CI test-cache-root-parity 420s 超时）。
function __deferPump(start) {
  const t = setTimeout(start, 20000);
  if (t && t.unref) t.unref();
}`);
}
fs.writeFileSync('src/sources.js', s);
fs.writeFileSync('src/extra-sources.js', e);
console.log('deferred pumps');