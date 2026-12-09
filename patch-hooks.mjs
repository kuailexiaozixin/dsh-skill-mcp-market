import fs from 'node:fs';
// Lazy-start hooks: kick the heavy pumps on first real use (background, unref'd timer),
// so warm/preview paths never keep a short-lived process alive.
const es = 'src/extra-sources.js';
let e = fs.readFileSync(es, 'utf8');
if (!e.includes('__ensureLobehubPumpsLazy')) {
  e = e.replace('function __deferPump(start) {',
`let __lobehubPumpsLazyStarted = false;
function __ensureLobehubPumpsLazy(cache) {
  if (!cache || __lobehubPumpsLazyStarted) return;
  __lobehubPumpsLazyStarted = true;
  __deferPump(() => {
    void pumpLobehubSkillsCatalog(cache).catch(() => {});
    void pumpLobehubSkillPrefixes(cache).catch(() => {});
  });
}
let __skillsMpSeedLazyStarted = false;
function __ensureSkillsMpSeedLazy(cache) {
  if (!cache || __skillsMpSeedLazyStarted) return;
  __skillsMpSeedLazyStarted = true;
  __deferPump(() => { void Promise.resolve(seedSkillsMpIndex(cache)).catch(() => {}); });
}
function __deferPump(start) {`);
  e = e.replace('export async function searchLobeHubSkills({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "" }) {',
    'export async function searchLobeHubSkills({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "" }) {\n  __ensureLobehubPumpsLazy(cache);');
  e = e.replace('export async function searchSkillsMp({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "", fetchJson = getJsonEscalating, fetchHtml = null }) {',
    'export async function searchSkillsMp({ query = "", page = 1, pageSize = 24, cache, sort = "", category = "", fetchJson = getJsonEscalating, fetchHtml = null }) {\n  __ensureSkillsMpSeedLazy(cache);');
}
fs.writeFileSync(es, e);

const lh = 'src/lobehub-market.js';
let l = fs.readFileSync(lh, 'utf8');
if (!l.includes('__ensureMcpPumpLazy')) {
  l = l.replace('export async function searchLobeHubMarket({ query = "", pageSize = 24, category = "", sort = "", page = 1, cache, run = runCli } = {}) {',
`let __mcpPumpLazyStarted = false;
function __ensureMcpPumpLazy(cache, run) {
  if (!cache || __mcpPumpLazyStarted) return;
  __mcpPumpLazyStarted = true;
  const t = setTimeout(() => { void pumpLobehubMcpCatalog(cache, run).catch(() => {}); }, 20000);
  if (t && t.unref) t.unref();
}
export async function searchLobeHubMarket({ query = "", pageSize = 24, category = "", sort = "", page = 1, cache, run = runCli } = {}) {
  __ensureMcpPumpLazy(cache, run);`);
}
fs.writeFileSync(lh, l);
console.log('lazy hooks added');