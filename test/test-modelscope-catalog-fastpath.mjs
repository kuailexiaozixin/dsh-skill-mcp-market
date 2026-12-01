// 0.5.216 目录快路（RED 先行）：整份目录已取尽后，**分类态**查询不许再把「可预取的差额」
// 推迟到请求里现场重打 30 页。sk126 真机实测（C:/Users/Public/dsh-scratch/sk101/sk126.out）：
//   空词默认序整窗 30 页 = 30,000 行，相对已取回目录 89,059 行 **净新增只有 67 行**（0.22%），
//   却要烧完 45s 预算再播「取数中断…下次从第 N 页接着取」——措辞诚实，但取法正是 m43649
//   禁的「把能取的推到提示后面」。live-verify 判据② 实测「市场推广」wall=49805ms 同源。
// sk127 另证：上游空词默认序**不是**下载量倒序（ASC_VIOLATIONS≈50%）⇒ 快路只改「取法」，
//   绝不声称复现上游浏览序，排序语义不动（sortMode 路本批不碰，留作后续单独取证）。
// 行集单一口径：快路时**目录就是行集**（分类态取该类、不再叠窗口），少的只是这一轮追尾，
//   泵跑完必须立刻跟上——这才能证明「少给」不是「未定义的以后」。
// 夹具教训（37）：各段行必须占**互不重叠**的连续区段，计数一律由构造时记账现算，
//   绝不在判据里硬写数字（前两版都因取位交叠把判据算错，红形是夹具错不是代码错）。
import fs from "node:fs";
import path from "node:path";
import { safeTempDir } from "../src/home.js";
import * as ES from "../src/extra-sources.js";
import { makeCache } from "../src/sources.js";

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log("OK " + name);
  } else {
    failed += 1;
    console.log("FAIL " + name + (detail ? " [" + String(detail).slice(0, 300) + "]" : ""));
  }
}
const soft = (name) => {
  const f = ES[name];
  return async (...a) => {
    if (typeof f !== "function") return { err: name + " 未实现" };
    try {
      return await f(...a);
    } catch (e) {
      return { err: String((e && e.message) || e), stack: String((e && e.stack) || "").split("\n").slice(0, 4).join(" | ") };
    }
  };
};

const PAGE = 1000;
const TOTAL = 3900; // 上游全集 = 分区表两片叶子声明数之和
const WINDOW = 3000; // 上游空词默认序窗口 = 前 3,000 行（MS_PAGE * MS_MAX_PAGES）
const mkRow = (i, cat) => ({
  Path: "@o" + (i % 97),
  Name: "row-" + String(i).padStart(5, "0"),
  DisplayName: "",
  Description: "row " + i,
  SourceURL: "",
  Owner: "@o" + (i % 97),
  DownloadCount: 5000 - (i % 5000),
  GmtCreate: 1700000000 + i * 60,
  L1: { ChineseName: cat },
  L2: null,
});

// 连续区段，互不重叠；每段记账自己的类与是否进目录
const SEGMENTS = [
  { start: 0, len: 49, cat: "Skills管理", inCatalog: false }, // 窗口内、目录外（模拟 sk126 净新增）
  { start: 49, len: 1, cat: "监控", inCatalog: false }, // 监控类里那条「只在窗口」的行
  { start: 50, len: 950, cat: "开发工具", inCatalog: true }, // 窗内 + 目录
  { start: 1000, len: 1000, cat: "其他", inCatalog: true }, // 窗内 + 目录
  { start: 2000, len: 1000, cat: "开发工具", inCatalog: true }, // 窗内 + 目录
  { start: 3000, len: 300, cat: "监控", inCatalog: true }, // 窗口外、目录里必有（快路才看得见的 300）
  { start: 3300, len: 300, cat: "媒体处理", inCatalog: true }, // 窗口外、目录里必有
  { start: 3600, len: 300, cat: "Skills管理", inCatalog: true }, // 窗口外、目录里必有
];
const catCount = (cat, where) =>
  SEGMENTS.filter((s) => s.cat === cat && (where === "catalog" ? s.inCatalog : s.start < WINDOW)).reduce((n, s) => n + s.len, 0);
const MON_CATALOG = catCount("监控", "catalog"); // 300
const MON_WINDOW_ONLY = catCount("监控", "window"); // 1
const DEV_CATALOG = catCount("开发工具", "catalog"); // 2000（全在窗内）
const SK_CATALOG = catCount("Skills管理", "catalog"); // 300
const SK_WINDOW_ONLY = catCount("Skills管理", "window"); // 49
const MEDIA_CATALOG = catCount("媒体处理", "catalog"); // 300
const CAT_ROWS = TOTAL - SEGMENTS.filter((s) => !s.inCatalog).reduce((n, s) => n + s.len, 0); // 3850

const ALL = [];
for (const seg of SEGMENTS) {
  for (let k = 0; k < seg.len; k++) {
    const i = seg.start + k;
    const row = mkRow(i, seg.cat);
    // 窗口专属行给最新时间戳：追尾腿（GmtCreate 倒序）先命中它们
    if (!seg.inCatalog) row.GmtCreate = 1999000000 + i;
    ALL.push(row);
  }
}
if (ALL.length !== TOTAL) console.log("FIXTURE LENGTH MISMATCH " + ALL.length);

function makeWindowTransport(all, windowPages = 3) {
  const log = { calls: [] };
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    const pg = Number(body.PageNumber) || 1;
    const size = Number(body.PageSize) || 1000;
    const q = body.Query || "";
    log.calls.push({ q, pg, size, sort: body.Sort || "" });
    if (body.Sort === "GmtCreate") {
      const desc = all.slice().sort((a, b) => (Number(b.GmtCreate) || 0) - (Number(a.GmtCreate) || 0));
      return { ok: true, status: 200, json: async () => ({ Data: { SkillList: desc.slice((pg - 1) * size, pg * size), TotalCount: all.length } }) };
    }
    if (q) return { ok: true, status: 200, json: async () => ({ Data: { SkillList: [], TotalCount: 0 } }) };
    const list = pg <= windowPages ? all.slice((pg - 1) * size, pg * size) : [];
    return { ok: true, status: 200, json: async () => ({ Data: { SkillList: list, TotalCount: all.length } }) };
  };
  transport.log = log;
  return transport;
}

const seed = (dir, key, value) => fs.writeFileSync(path.join(dir, key + ".json"), JSON.stringify({ at: Date.now(), value }));
const mkHome = (name) => {
  // safeTempDir()（src/home.js）而非 os.tmpdir()：temp-hygiene Test2 锁「所有 mkdtempSync
  // 必须以 safeTempDir() 为父目录」，裸 tmpdir() 在 agent 进程里可能返回含 'undefined' 的相对串。
  const dir = path.join(fs.mkdtempSync(path.join(safeTempDir(), "dsh-msfast-")), name || "cache");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
// 两片 done 叶子词，声明数之和 = 上游全集；母词 split 不重复计
const doneTable = () => ({
  aa: { total: 2000, page: 31, done: true, censused: true, pagesDone: true, depth: 0, lastAt: Date.now() },
  bb: { total: 1900, page: 30, done: true, censused: true, pagesDone: true, depth: 0, lastAt: Date.now() },
});
// 每个场景一个全新缓存根：fullKey（6h）与结果键（5min）会互相污染，共用必测出假绿（教训 38）。
const CATALOG_ROWS = ALL.filter((r, i) => SEGMENTS.find((s) => i >= s.start && i < s.start + s.len).inCatalog);
const fresh = async (name, rows, table) => {
  const dir = mkHome(name);
  seed(dir, "modelscope_partition_v1", table || doneTable());
  seed(dir, "modelscope_catalog_v1", { rows: rows || CATALOG_ROWS, savedAt: Date.now() });
  const c = makeCache(dir);
  c.dir = dir;
  return c;
};
// 泵写盘后要把「泵后的目录」搬到新根再查：同根复用会读到 5 分钟结果键的旧值。
// 克隆时必须剔掉结果级缓存（search/full），否则旧结果跟着目录一起被搬过来＝同一污染换了个根。
const clone = (name, fromCache) => {
  const dir = mkHome(name);
  for (const f of fs.readdirSync(fromCache.dir)) {
    if (/^modelscope_(search|full)/.test(f)) continue;
    fs.copyFileSync(path.join(fromCache.dir, f), path.join(dir, f));
  }
  const c = makeCache(dir);
  c.dir = dir;
  return c;
};

// ── 夹具自检（先证夹具，再证代码）──
check("夹具：目录行数 = 全集减窗口专属 50 行", CATALOG_ROWS.length === CAT_ROWS, "got=" + CATALOG_ROWS.length + " want=" + CAT_ROWS);
check("夹具：监控类 目录 300 行、窗口专属 1 行", MON_CATALOG === 300 && MON_WINDOW_ONLY === 1, MON_CATALOG + "/" + MON_WINDOW_ONLY);
check("夹具：媒体处理类全部在窗口外（旧码必给 0 条）", catCount("媒体处理", "window") === 0 && MEDIA_CATALOG === 300, "wrong-shape");

// ── 场景 A：目录已取尽 ⇒ 分类态走快路 ──
const cacheA = await fresh("cacheA");
const trA = makeWindowTransport(ALL);
const statsA = await soft("modelScopeCatalogStats")(cacheA);
check("夹具：A 态目录 done=true 且零 pending", statsA && statsA.done === true && Number(statsA.pendingWords) === 0, JSON.stringify(statsA));

const pageCalls = (tr) => tr.log.calls.filter((c) => c.size === PAGE && !c.sort).length;
const r1 = await soft("searchModelScope")({ query: "", category: "监控", page: 1, pageSize: 24, cache: cacheA, transport: trA });
check("F1 done 目录的分类查询不再重打上游窗口页（0 次 PageSize=1000）", !r1.err && pageCalls(trA) === 0, "err=" + r1.err + " pageCalls=" + pageCalls(trA));
const mon1 = Number(r1 && r1.total) || 0;
check("F2 监控 total = 目录内该类计数（窗口外 300 行一条不许少）", mon1 === MON_CATALOG, "total=" + mon1 + " want=" + MON_CATALOG);
const hint1 = String((r1 && r1.hint) || "");
check("F3 done 目录话术无「取数中断/取数失败/接着取」（不把浪费包装成中断）", hint1.length > 0 && !/取数中断|取数失败|接着取/.test(hint1), hint1);
check("F4 done 目录话术走既有诚实支（已取尽/已到齐 + 共 3,900 条 + 本类实测 " + MON_CATALOG + "）", /已取尽|已到齐/.test(hint1) && /3,900/.test(hint1) && new RegExp("本类实测\\s*" + MON_CATALOG).test(hint1), hint1);
check("F5 快路不伪造取数失败记账（无 msFetchFailures 键）", r1.msFetchFailures === undefined && r1.msFetchFailedPages === undefined, JSON.stringify({ f: r1.msFetchFailures, p: r1.msFetchFailedPages }));

// 旧码缺陷硬形：窗口外 300 行的类，走窗口路径必 0 条 ⇒ 快路必须给全（这是本批的核心兑现）
const cacheA2 = await fresh("cacheA2");
const trA2 = makeWindowTransport(ALL);
const rMedia = await soft("searchModelScope")({ query: "", category: "媒体处理", page: 1, pageSize: 24, cache: cacheA2, transport: trA2 });
check("F5b 窗口外那类必须给全（媒体处理 300 条，旧码此处给 0）", !rMedia.err && Number(rMedia.total) === MEDIA_CATALOG, "total=" + rMedia.total + " want=" + MEDIA_CATALOG + " err=" + rMedia.err);

// 场景 B/C：浏览态与排序态不得被快路劫持（本批范围只有分类态）
const cacheB = await fresh("cacheB");
const trB = makeWindowTransport(ALL);
const rBrowse = await soft("searchModelScope")({ query: "", page: 1, pageSize: 24, cache: cacheB, transport: trB });
check("F6 空词浏览态仍是上游单页路（1 次 PageSize=24，不被改成整表/窗口）", trB.log.calls.length === 1 && trB.log.calls[0].size === 24 && (rBrowse.items || []).length > 0, JSON.stringify(trB.log.calls));
const cacheC = await fresh("cacheC");
const trC = makeWindowTransport(ALL);
const rSort = await soft("searchModelScope")({ query: "", category: "监控", sort: "newest", page: 1, pageSize: 24, cache: cacheC, transport: trC });
check("F7 排序态本批不进快路（仍打窗口页取行集，排序语义另批取证）", pageCalls(trC) >= 1, "pageCalls=" + pageCalls(trC) + " err=" + rSort.err);

// 泵（追尾腿）把新品并进目录后，快路必须立刻跟上——证明「少给」只是这一轮
const trPump = makeWindowTransport(ALL);
const pr = await soft("pumpModelScopeCatalog")(cacheA, { transport: trPump, pagesPerWord: 1, maxPagesPerRound: 2, roundBudgetMs: 8000 });
check("夹具：泵本轮走追尾腿并真补进行（tailPages>=1 且 rows>=1）", pr && Number(pr.tailPages) >= 1 && Number(pr.rows) >= 1, JSON.stringify(pr));
const statsA2 = await soft("modelScopeCatalogStats")(cacheA);
check("F8 追尾后目录到 3,900 行（窗口那 50 行已并进目录）", Number(statsA2.rows) === TOTAL, JSON.stringify(statsA2));
// 泵后的目录必须换根再查（cacheA 已被首查写过 5 分钟结果键）
const cacheA3 = clone("cacheA3", cacheA);
const trA3 = makeWindowTransport(ALL);
const r2 = await soft("searchModelScope")({ query: "", category: "监控", page: 1, pageSize: 24, cache: cacheA3, transport: trA3 });
check("F9 泵补后分类结果随即给出该新品（监控 " + MON_CATALOG + "→" + (MON_CATALOG + MON_WINDOW_ONLY) + "）", Number(r2.total) === MON_CATALOG + MON_WINDOW_ONLY, "before=" + mon1 + " after=" + r2.total + " err=" + r2.err);
check("F10 追尾后窗口调用仍为 0（快路不因目录增长回退重打）", pageCalls(trA3) === 0, "pageCalls=" + pageCalls(trA3));
const rDev = await soft("searchModelScope")({ query: "", category: "开发工具", page: 1, pageSize: 24, cache: cacheA3, transport: trA3 });
check("F11 行集单一口径：开发工具 total = 目录该类计数（不叠窗口、不双份）", Number(rDev.total) === DEV_CATALOG, "total=" + rDev.total + " want=" + DEV_CATALOG + " err=" + rDev.err + " keys=" + Object.keys(rDev).join(","));
const rSk = await soft("searchModelScope")({ query: "", category: "Skills管理", page: 1, pageSize: 24, cache: cacheA3, transport: trA3 });
check("F11b Skills管理含窗口专属那批（泵后 " + SK_CATALOG + "→" + (SK_CATALOG + SK_WINDOW_ONLY) + "）", Number(rSk.total) === SK_CATALOG + SK_WINDOW_ONLY, "total=" + rSk.total + " want=" + (SK_CATALOG + SK_WINDOW_ONLY));

// ── 场景 D：目录未取尽 ⇒ 保持既有窗口路径（不矫枉过正）──
const tblD = doneTable();
tblD.bb.done = false;
tblD.bb.pagesDone = false;
tblD.bb.page = 2;
const cacheD = await fresh("cacheD", CATALOG_ROWS.slice(0, 2000), tblD);
const trD = makeWindowTransport(ALL, 2);
const r4 = await soft("searchModelScope")({ query: "", category: "监控", page: 1, pageSize: 24, cache: cacheD, transport: trD });
check("F12 目录未取尽仍走窗口路径（上游页调用>=1，快路不许抢跑）", !r4.err && pageCalls(trD) >= 1, "err=" + r4.err + " pageCalls=" + pageCalls(trD));
const hint4 = String((r4 && r4.hint) || "");
check("F13 未取尽不许下终点断语（无「已取尽/已到齐/暂时取不到」，须给继续取口径）", /还在后台|继续取/.test(hint4) && !/已取尽|已到齐|暂时取不到/.test(hint4), hint4);

// ── 场景 E：harvest 旁路不被快路劫持（渐进推送依赖逐页循环）──
const cacheE = await fresh("cacheE");
const trE = makeWindowTransport(ALL);
let pushed = 0;
const r5 = await soft("searchModelScope")({ query: "", category: "监控", page: 1, pageSize: 24, cache: cacheE, transport: trE, harvestBypass: true, msOnPartial: (chunk) => { pushed += chunk.length; } });
check("F14 harvest 旁路仍走窗口逐页并推增量（不被快路抢走）", !r5.err && pageCalls(trE) >= 1 && pushed > 0, "err=" + r5.err + " calls=" + pageCalls(trE) + " pushed=" + pushed);

// ── 源码形状锁 ──
const SRC = fs.readFileSync(new URL("../src/extra-sources.js", import.meta.url), "utf8");
check("F15 快路总数只认上游声明（一次 PageSize=1 轻探测），绝不拿词表求和虚报", /const probe = await fetchOne\(1, 1, MS_CENSUS_PROBE_TIMEOUT_MS\);/.test(SRC) && /if \(Number\(probe\.total\) > 0\) total = Number\(probe\.total\);/.test(SRC) && !/function msDeclaredTotal/.test(SRC), "missing");
check("F16 快路门＝分类态 + 非排序 + 空词 + 非 harvest + 目录 done", /catActive && !sortMode/.test(SRC) && /msCoverEarly\.done === true/.test(SRC), "missing");
check("F17 快路时 P7 目录并入不再重复做（并入门带 !catalogFast）", /q === "" && !catalogFast/.test(SRC), "missing");
check("F18 快路行集只有一条路径（目录即行集，不与窗口拼接）", /catalogFast[\s\S]{0,600}?rows = await msLoadCatalog\(cache\);/.test(SRC), "missing");
const PKG = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
check("F19 新套件已登记进 CI 门", String(PKG.scripts && PKG.scripts["test:chain"]).includes("test-modelscope-catalog-fastpath.mjs"), "not registered");

console.log(passed + " passed, " + failed + " failed");
process.exitCode = failed === 0 ? 0 : 1;
