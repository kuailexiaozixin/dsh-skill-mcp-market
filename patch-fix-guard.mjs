import fs from 'node:fs';
const f = 'src/extra-sources.js';
const L = fs.readFileSync(f, 'utf8').split('\n');
// find the misplaced guard block start and end
const start = L.findIndex((l) => l.includes('// 0.5.315：进度只准前进'));
const letI = L.findIndex((l, idx) => idx > start && l.includes('let i = Math.max(0, Number(progress.next)'));
if (start < 0) { console.log('guard not found'); process.exit(1); }
// block runs from start to the line '    };' that closes saveSkillsMpProgress
let end = -1;
for (let k = start; k < L.length; k += 1) {
  if (L[k].trim() === '};') { end = k; break; }
}
const guard = L.slice(start, end + 1).join('\n');
// remove it
L.splice(start, end - start + 1);
// find let i index in the NEW array
const newLetI = L.findIndex((l, idx) => idx >= start && l.includes('let i = Math.max(0, Number(progress.next)'));
// insert after let i line
L.splice(newLetI + 1, 0, ...guard.split('\n'));
fs.writeFileSync(f, L.join('\n'));
console.log('guard moved after let i at line', newLetI + 1);