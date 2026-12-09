import fs from 'node:fs';
const f = 'src/sources.js';
const lines = fs.readFileSync(f, 'utf8').split('\n');
const kill = [
  'startClawHubPump(cache);',
  'startTailResumePump(cache);',
  'startModelScopePump(cache);',
  'startTrustToolsPump(cache);',
  'const __enumT = setTimeout(() => { Promise.resolve(skillsShFullEnumCatalog(cache)).catch(() => {}); }, 20000);',
  'if (__enumT && __enumT.unref) __enumT.unref();',
];
const out = lines.filter((l) => !kill.some((k) => l.trim() === k));
fs.writeFileSync(f, out.join('\n'));
console.log('kept', lines.length - out.length, 'lines removed');