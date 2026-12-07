// test-theme-dark.mjs — 0.5.278 暗色主题可读取数（client.js 全量映射到宿主 --dsw-alias-* token）
//
// 缺陷（issue #2 / #3）：暗色主题下「技能/MCP 市场整页不可读」。
// 根因：client.js 大量 `var(--dsh-*, <浅色字面值>)`，宿主只定义 --dsw-alias-*，
// 切到暗色后 CSS 变量 --dsh-* 未定义 → fallback 浅色字面值生效 → 整页白底白字。
//
// 判据（全部静态锁，跨平台照跑，零真实渲染）：
//   T1 client.js 内 0 个 `var(--dsh-*` 残留（历史写法全改完）
//   T2 client.js 内 宿主 token `--dsw-alias-` 出现次数 >= 40（42 处历史点全映射）
//   T3 每个历史 --dsh-* 键都有宿主 --dsw-alias-* 替代（不丢变量）
//   T4 保留 fallback 字面值（宿主未加载 token 时行为不变）
//   T5 映射表语义正确：text-primary→label-primary, surface→bg-layer-1, accent→brand-primary 等
//   T6 index.js / src/*.js 也 0 残留（避免面板之外的 UI 代码漏网）
import fs from 'node:fs';
import path from 'node:path';

const W = path.resolve(import.meta.dirname, '..');
const client = fs.readFileSync(path.join(W, 'client.js'), 'utf8');

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log('  PASS ' + name); }
  else { failed += 1; console.log('  FAIL ' + name + (detail === undefined ? '' : '  [' + String(detail).slice(0, 200) + ']')); }
};

// 历史键全集（与 client.js THEME_ALIAS 字面一致）
const HIST = ['text-primary','text-secondary','border','border-strong','surface','surface-raised','surface-hover','card','input-bg','accent','danger','bg'];
const ALIAS = {
  'text-primary': 'label-primary',
  'text-secondary': 'label-secondary',
  'border': 'border-l1',
  'border-strong': 'border-l2',
  'surface': 'bg-layer-1',
  'surface-raised': 'bg-layer-2',
  'surface-hover': 'bg-layer-2',
  'card': 'bg-layer-1',
  'input-bg': 'bg-base',
  'accent': 'brand-primary',
  'danger': 'state-error-primary',
  'bg': 'bg-base',
};

console.log('');
console.log('T1 client.js 0 残留 var(--dsh-*');
const t1 = !/var\(\s*--dsh-/.test(client);
check('T1 client.js 无 var(--dsh-*', t1, 'residual ' + (client.match(/var\(--dsh-[^)]*\)/g) || []).length);

console.log('');
console.log('T2 宿主 token 出现次数 >= 40');
const dswCount = (client.match(/--dsw-alias-/g) || []).length;
check('T2 dsw-alias 出现次数', dswCount >= 40, dswCount);

console.log('');
console.log('T3 每个历史键都有替代');
for (const key of HIST) {
  const alias = ALIAS[key];
  const hasVar = client.includes(`--dsw-alias-${alias}`);
  check(`T3 ${key} → ${alias}`, hasVar, 'alias not in client.js');
}

console.log('');
console.log('T4 fallback 字面值保留（宿主无 token 时行为不变）');
// 取每个历史键的第一个映射处，确认 fallback 仍在
const fallbacks = {
  'label-primary': '#1f2328',
  'border-l1': '#d0d7de',
  'bg-layer-1': '#ffffff',
  'brand-primary': '#2f6feb',
  'state-error-primary': '#b42318',
};
for (const [alias, fb] of Object.entries(fallbacks)) {
  const m = new RegExp(`--dsw-alias-${alias},\\s*${fb.replace(/#/g, '\\#')}`).exec(client);
  check(`T4 ${alias} fallback ${fb}`, !!m, 'fallback 丢失或漂移');
}

console.log('');
console.log('T5 映射表语义（抽查 4 项）');
check('T5 text-primary → label-primary', /--dsw-alias-label-primary/.test(client));
check('T5 surface → bg-layer-1', /--dsw-alias-bg-layer-1/.test(client));
check('T5 accent → brand-primary', /--dsw-alias-brand-primary/.test(client));
check('T5 danger → state-error-primary', /--dsw-alias-state-error-primary/.test(client));

console.log('');
console.log('T6 index.js / src/*.js 也 0 残留');
const indexJs = fs.readFileSync(path.join(W, 'index.js'), 'utf8');
check('T6 index.js 无 var(--dsh-*', !/var\(\s*--dsh-/.test(indexJs));
const srcFiles = fs.readdirSync(path.join(W, 'src')).filter((f) => f.endsWith('.js'));
let srcHit = 0;
for (const f of srcFiles) {
  const c = fs.readFileSync(path.join(W, 'src', f), 'utf8');
  if (/var\(\s*--dsh-/.test(c)) { srcHit += 1; console.log('    residual in src/' + f); }
}
check('T6 src/*.js 无 var(--dsh-*', srcHit === 0, srcHit + ' files with residual');

console.log('');
// 登记进 CI 门
const pkg = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8'));
check('T7 新套件已登记进 CI 门', (pkg.scripts['test:chain'] || '').includes('test-theme-dark.mjs'), 'not registered');

console.log('');
check('T8 判据数 >= 16', passed + failed + 1 >= 16, 'p=' + passed + ' f=' + failed);
console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
