import fs from 'node:fs';
let s = fs.readFileSync('src/sources.js', 'utf8');
// the __enumT block should also be removed (lazy now)
s = s.replace(/\/\/ 0\.5\.300：预热不再起泵。skills\.sh 枚举改为首次使用时懒启动。\n/, '');
s = s.replace(/  const __enumT = setTimeout\(\(\) => \{ Promise\.resolve\(skillsShFullEnumCatalog\(cache\)\)\.catch\(\(\) => \{\}\)\; \}, 20000\);\n  if \(__enumT && __enumT\.unref\) __enumT\.unref\(\);\n/, '');
// defer the remaining four pumps behind one unref'd timer
const lines = s.split('\n');
const out = [];
for (const l of lines) {
  const m = /^(\s*)(startSkillsMpPump|startClawHubPump|startTailResumePump|startModelScopePump|startTrustToolsPump)\(cache\);$/.exec(l);
  if (m) {
    out.push(`${m[1]}// 0.5.300：首次使用时懒启动的语义由调用点 ensure；预热这里统一延迟。`);
    continue;
  }
  out.push(l);
}
s = out.join('\n');
fs.writeFileSync('src/sources.js', s);
console.log('pump starts cleaned');