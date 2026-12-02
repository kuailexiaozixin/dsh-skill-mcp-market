// 0.5.230 目录分块索引（RED 先行）。立项凭据（两条真机实测，逐字）：
//   sk199（--expose-gc 逐调用测堆）：CATALOG_BYTES=131572132、
//     `search 监控 size24 before=6MB peak=1164MB retained=6MB delta=1158MB`、
//     `modelScopeCatalogStats delta=360MB`、`msLoadCatalog(监控) delta=349MB`、
//     `search 监控 第二次 delta=0MB`（命中 5 分钟结果缓存）⇒ 不是泄漏，是每次请求整表物化。
//   sk200（字节去向）：Organization 40,872,713B=35.2%（全仓库零消费）、DescriptionEn
//     16,388,738B=14.1%、ROW_BYTES_TOTAL=116,222,333、ROWS=89199、CAT_COUNT=24、
//     最大类 开发工具 38,777,649B ⇒ 只砍字段仍留 59MB，一次峰值 ~580MB 依旧致命。
//   宿主今日 4 份 crash log 全是 `JavaScript heap out of memory`，GC 后 live 堆
//     3342.8MB / 2498.1MB / 2822.7MB（上限 ~3.4GB）⇒ 插件跑在宿主进程内，
//     连点几个分类 chip 就能压死宿主；宿主一崩，取全永远交付不了（m43649 第 4 令）。
// 设计（把「谁在占内存」与「最终取到」分开，与 0.5.226 同族思路）：
//   泵在已经持有整份数组的写盘点顺手产出**分类分块索引**：索引件（小、常驻）记
//   每类的行数与分块边界，行数据按**每块不超过 CACHE_RETAIN_ENTRY_BYTES**切块存进同一
//   份缓存 ⇒ 每块天然可驻留；一次分类请求只读覆盖该页的块，绝不整表物化。
//   索引缺失或版本不符 ⇒ 原样回退今天的整表路（行为一字不变，绝不 0 行、绝不谎报）。
// 夹具纪律（教训 45/50）：判据**绝不靠「抛错没冒出来」**——msLoadCatalog 自己 try/catch
//   吞异常，抛错形 guard 会让「不整表读」恒绿＝假绿。guard 只**记账**，判据锁读过的键。
import fs from "node:fs";
import path from "node:path";
import { safeTempDir } from "../src/home.js";
import * as ES from "../src/extra-sources.js";
import { makeCache } from "../src/sources.js";

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log("OK " + name); }
  else { failed += 1; console.log("FAIL " + name + (detail ? " [" + String(detail).slice(0, 320) + "]" : "")); }
}
const has = (...names) => names.every((n) => typeof ES[n] === "function");
const CAT_KEY = "modelscope:catalog:v1";

const mkCache = (tag) => makeCache(fs.mkdtempSync(path.join(safeTempDir(), "dsh-mschunk-" + tag + "-")));
const mkRow = (i, cat) => ({
  Path: "@o" + (i % 97),
  Name: "row-" + String(i).padStart(5, "0"),
  DisplayName: "Row " + i,
  Description: "desc " + i,
  SourceURL: "https://example.test/o" + (i % 97) + "/row-" + i,
  Owner: "o" + (i % 97),
  Organization: { Name: "org" + (i % 97) },
  DownloadCount: 1000 + i,
  GmtCreate: "2026-01-01T00:00:00Z",
  Tags: ["t" + (i % 7)],
  L1: { ChineseName: cat, Name: cat, ID: cat.charCodeAt(0) },
  L2: null,
});

// 三类各若干行：大类 1200 行（必然跨块）、中类 300 行、小类 5 行。
const CORPUS = [
  ...Array.from({ length: 1200 }, (_, i) => mkRow(i, "开发工具")),
  ...Array.from({ length: 300 }, (_, i) => mkRow(2000 + i, "市场推广")),
  ...Array.from({ length: 5 }, (_, i) => mkRow(5000 + i, "监控")),
];
const countOf = (cat) => CORPUS.filter((r) => r.L1.ChineseName === cat).length;
const UNIQUE = new Set(CORPUS.map((r) => r.Path + "|" + r.Name)).size;

// 只记账的 guard：记录每个被读过的键，值原样透传（绝不吞、绝不抛）。
function spyCache(cache, reads) {
  return {
    async get(key, ttl) { reads.push(key); return cache.get(key, ttl); },
    async put(key, value) { return cache.put(key, value); },
  };
}
const wholeReads = (reads) => reads.filter((k) => k === CAT_KEY).length;

// ---------- G1 索引构建入口与形状 ----------
if (!has("buildModelScopeCatalogIndex")) {
  check("G1 索引构建入口已实现", false, "buildModelScopeCatalogIndex 未实现");
  check("G1 索引返回总行数", false, "同上");
  check("G1 索引记每类行数", false, "同上");
  check("G1 索引带构建时刻（可判新旧）", false, "同上");
  check("G1 重复构建幂等", false, "同上");
} else {
  const cache = mkCache("g1");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  const idx = await ES.buildModelScopeCatalogIndex(cache);
  check("G1 索引返回总行数", Number(idx && idx.rows) === CORPUS.length, JSON.stringify(idx && { rows: idx.rows }));
  check("G1 索引记每类行数", Number(idx && idx.perCat && idx.perCat["开发工具"] && idx.perCat["开发工具"].count) === countOf("开发工具"), JSON.stringify(idx && idx.perCat && idx.perCat["开发工具"]));
  check("G1 小类也记进行数", Number(idx && idx.perCat && idx.perCat["监控"] && idx.perCat["监控"].count) === countOf("监控"), JSON.stringify(idx && idx.perCat && idx.perCat["监控"]));
  check("G1 索引带构建时刻（可判新旧）", Boolean(idx && idx.builtAt), JSON.stringify(idx && Object.keys(idx)));
  const again = await ES.buildModelScopeCatalogIndex(cache);
  check("G1 重复构建幂等", Number(again && again.rows) === CORPUS.length, JSON.stringify(again && { rows: again.rows }));
  // 分块必须真的发生：大类 1200 行 / 512 ⇒ 至少跨 3 块。块数 == 类数 说明「每类一块」
  // ＝整份分类又被塞进单个缓存件（超过 makeCache 的 2MB 驻留上限，等于没分块）。
  check("G1 大类确实跨多块（分块上限生效）", Number(idx && idx.chunks) > Object.keys((idx && idx.perCat) || {}).length, JSON.stringify(idx && { chunks: idx.chunks, cats: Object.keys(idx.perCat).length }));
}

// ---------- G2 分类取回走分块，绝不整表 ----------
{
  const cache = mkCache("g2");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  if (has("buildModelScopeCatalogIndex")) await ES.buildModelScopeCatalogIndex(cache);
  const reads = [];
  const spy = spyCache(cache, reads);
  const small = await ES.modelScopeCatalogCategoryRows(spy, "监控");
  check("G2 小类取回不整表读盘", wholeReads(reads) === 0, "whole=" + wholeReads(reads) + " reads=" + reads.join(","));
  check("G2 小类口径与整表逐行一致", Array.isArray(small) && small.length === countOf("监控") && small.every((r) => r.L1.ChineseName === "监控"), JSON.stringify({ n: small && small.length }));
  const reads2 = [];
  const big = await ES.modelScopeCatalogCategoryRows(spyCache(cache, reads2), "开发工具");
  check("G2 最大类取回不整表读盘", wholeReads(reads2) === 0, "whole=" + wholeReads(reads2));
  check("G2 最大类行数与整表一致", Array.isArray(big) && big.length === countOf("开发工具"), JSON.stringify({ n: big && big.length }));
}

// ---------- G3 统计面走索引，不再整表 ----------
{
  const cache = mkCache("g3");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  if (has("buildModelScopeCatalogIndex")) await ES.buildModelScopeCatalogIndex(cache);
  const reads = [];
  const st = await ES.modelScopeCatalogStats(spyCache(cache, reads));
  check("G3 统计不整表读盘", wholeReads(reads) === 0, "whole=" + wholeReads(reads) + " reads=" + reads.join(","));
  check("G3 rows 计数与整表一致", Number(st && st.rows) === CORPUS.length, JSON.stringify(st && { rows: st.rows, unique: st.unique }));
  check("G3 unique 计数与整表一致", Number(st && st.unique) === UNIQUE, JSON.stringify(st && { unique: st.unique }));
}

// ---------- G4 一次分类浏览的读盘量（真机路径收益判据） ----------
{
  const cache = mkCache("g4");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  if (has("buildModelScopeCatalogIndex")) await ES.buildModelScopeCatalogIndex(cache);
  const reads = [];
  const noUp = async () => { throw new Error("NO_UPSTREAM"); };
  const r = await ES.searchModelScope({ query: "", category: "监控", page: 1, pageSize: 24, cache: spyCache(cache, reads), transport: noUp });
  check("G4 分类浏览不整表读盘", wholeReads(reads) === 0, "whole=" + wholeReads(reads) + " reads=" + reads.join(","));
  check("G4 分类浏览仍交付该类全部行", Number(r && r.total) === countOf("监控"), JSON.stringify(r && { total: r.total, items: r.items && r.items.length }));
}

// ---------- G5 索引缺失 ⇒ 回退整表路（行为一字不变） ----------
{
  const cache = mkCache("g5");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  const noUp = async () => { throw new Error("NO_UPSTREAM"); };
  const rows = await ES.modelScopeCatalogCategoryRows(cache, "市场推广");
  check("G5 无索引时分类取回照旧出全部行", rows.length === countOf("市场推广"), JSON.stringify({ n: rows.length }));
  const st = await ES.modelScopeCatalogStats(cache);
  check("G5 无索引时统计照旧出总行数", Number(st.rows) === CORPUS.length, JSON.stringify(st));
  const r = await ES.searchModelScope({ query: "", category: "监控", page: 1, pageSize: 24, cache, transport: noUp });
  check("G5 无索引时浏览仍交付（绝不 0 行）", Number(r && r.total) === countOf("监控"), JSON.stringify(r && { total: r.total }));
}

// ---------- G6 目录更新后索引必须跟上（不许用旧索引谎报行数） ----------
{
  const cache = mkCache("g6");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  if (has("buildModelScopeCatalogIndex")) await ES.buildModelScopeCatalogIndex(cache);
  const grown = CORPUS.concat([mkRow(9000, "监控"), mkRow(9001, "监控")]);
  await cache.put(CAT_KEY, { rows: grown, savedAt: 456 });
  if (has("buildModelScopeCatalogIndex")) await ES.buildModelScopeCatalogIndex(cache);
  const reads = [];
  const rows = await ES.modelScopeCatalogCategoryRows(spyCache(cache, reads), "监控");
  check("G6 目录新增后分类行数跟上", rows.length === countOf("监控") + 2, JSON.stringify({ n: rows.length, whole: wholeReads(reads) }));
  check("G6 目录新增后仍不整表读盘", wholeReads(reads) === 0, "whole=" + wholeReads(reads));
}

// ---------- G8 泵跑完 ⇒ 读侧真走索引（目录快路，非 P7 并入路）----------
// G4 只种了目录件、没种分区表 ⇒ modelScopeCatalogStats.done 为假 ⇒ catalogFast 不成立，
// 它测的是 P7 并入。真机形状是「泵把词取尽 ⇒ 快路生效」，那才是宿主每次点 chip 走的路。
// 本组用假上游跑完整泵，再断言快路零整表读 + 话术口径仍报目录规模（教训：判据必须覆盖
// 生产真走的那条分支，否则变异刀砍在没被执行的路径上＝假绿）。
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), "dsh-mschunk-g8-"));
  const cache = makeCache(dir);
  const ROWS8 = [
    ...Array.from({ length: 25 }, (_, i) => mkRow(i, "开发工具")),
    ...Array.from({ length: 5 }, (_, i) => mkRow(700 + i, "监控")),
  ];
  // probeZero：PageSize=1 一律回 TotalCount 0 ⇒ 上游声明取不到，话术的「目录共 N 条」
  // 只能来自扫描规模（M7 若把 total 退成本类行数，这里立刻可见）。
  const tr = async (url, init) => {
    const body = JSON.parse(init.body);
    const all = String(body.Query || "") === "ab" ? ROWS8 : [];
    if (body.PageSize === 1) {
      return { ok: true, status: 200, json: async () => ({ Data: { SkillList: all.slice(0, 1), TotalCount: 0 } }) };
    }
    const start = (body.PageNumber - 1) * body.PageSize;
    return { ok: true, status: 200, json: async () => ({ Data: { SkillList: all.slice(start, start + body.PageSize), TotalCount: all.length } }) };
  };
  await ES.warmModelScopePartition(cache, { transport: tr, words: ["ab"] });
  let st = await ES.modelScopeCatalogStats(cache);
  let guard = 0;
  while (!st.done && guard < 8) { await ES.pumpModelScopeCatalog(cache, { transport: tr, pagesPerWord: 40 }); st = await ES.modelScopeCatalogStats(cache); guard += 1; }
  check("G8 泵跑完目录确已取尽", st.done === true && Number(st.rows) === ROWS8.length, JSON.stringify(st));
  const reads8 = [];
  const st2 = await ES.modelScopeCatalogStats(spyCache(cache, reads8));
  check("G8 泵写盘点确实建了索引（统计零整表读）", wholeReads(reads8) === 0 && Number(st2.rows) === ROWS8.length, "whole=" + wholeReads(reads8) + " reads=" + reads8.join(","));
  const reads9 = [];
  const r = await ES.searchModelScope({ query: "", category: "监控", page: 1, pageSize: 24, cache: spyCache(cache, reads9), transport: tr });
  const hint = String((r && r.hints && r.hints.modelscope) || r && r.hint || "");
  check("G8 目录快路零整表读盘", wholeReads(reads9) === 0, "whole=" + wholeReads(reads9) + " reads=" + reads9.join(","));
  check("G8 快路仍交付该类全部行", Number(r && r.total) >= 5 && (r.items || []).length === 5, JSON.stringify(r && { total: r.total, items: (r.items || []).length }));
  // 口径判据：rows 已被缩成本类 5 行，话术里的「已取回的 N 行」与「目录共 M 条」必须仍是
  // 目录规模 25+5=30，绝不退成本类命中数（M6/M7 的落点）。
  check("G8 话术规模报目录不报本类行数", /已取回的 30 行/.test(hint) && /本类实测 5 条/.test(hint), hint.slice(0, 200));
  check("G8 total 是目录规模（分类态交付口径见 hint）", /该源目录共 30 条/.test(hint) && Number(r && r.total) === 5, JSON.stringify({ total: r && r.total, hint: hint.slice(0, 120) }));
  // 口径反向判据（sk202 真机抓到的回归）：扫描规模 == 目录总数 ⇒ 差额为零，必须播
  // 「目录已到齐」。旧形拿 rows.length（此时是本类 5 行）判全量，永远判不到，于是零差额
  // 也播「差额是上游之后新上架的部分」——反向谎报（m43649：拒绝谎报只是形式合规）。
  check("G8 零差额播「目录已到齐」，绝不播新品差额", /目录已到齐/.test(hint) && !/新上架|暂时取不到/.test(hint), hint.slice(0, 220));
}

// ---------- G9 块丢失 ⇒ 整表回退，绝不半份交付 ----------
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), "dsh-mschunk-g9-"));
  const cache = makeCache(dir);
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  if (has("buildModelScopeCatalogIndex")) await ES.buildModelScopeCatalogIndex(cache);
  const chunkFiles = fs.readdirSync(dir).filter((f) => /chunk/.test(f));
  check("G9 索引确实落了分块文件", chunkFiles.length > 1, JSON.stringify(chunkFiles.slice(0, 6)));
  for (const f of chunkFiles) fs.rmSync(path.join(dir, f));
  // 必须换一个缓存实例：makeCache 对小件是内存驻留的，删盘不删内存 ⇒ 同实例根本测不到
  // 「块丢了」这一形（教训 45/50：判据要造出真实失效，不能被内存吞掉）。
  const cache2 = makeCache(dir);
  const reads = [];
  const rows = await ES.modelScopeCatalogCategoryRows(spyCache(cache2, reads), "开发工具");
  check("G9 块丢失后仍交付该类全部行（回退整表）", rows.length === countOf("开发工具"), JSON.stringify({ n: rows.length }));
  check("G9 块丢失后确实走整表回退", wholeReads(reads) >= 1, "whole=" + wholeReads(reads) + " reads=" + reads.join(","));
}

// ---------- G10 坏索引（形状不符）⇒ 回退整表，绝不按坏索引交付 ----------
// 索引件可能被半写/被旧版本残留（键名换过代）。读侧的形状校验是唯一防线：坏索引若被
// 当成真值，分类行数会静默少报＝谎报（m43649 第 4 令反面）。
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), "dsh-mschunk-g10-"));
  const cache = makeCache(dir);
  // 先锁读侧形状校验本身（不锁它，刀砍掉校验只会让下面两句崩在 idx.perCat[catName] 上，
  // 崩溃≠点名——教训 27：判据要说出缺的是哪一条）。
  const guard = fs.readFileSync(new URL("../src/extra-sources.js", import.meta.url), "utf8");
  const gi = guard.indexOf("async function msCatalogIndex");
  const gseg = guard.slice(gi, guard.indexOf("async function msCatalogCategoryView"));
  check("G10 索引读校验 perCat 形状", /!idx\.perCat/.test(gseg), JSON.stringify(gseg.slice(0, 200)));
  check("G10 索引读校验 rows 是数", /Number\.isFinite\(Number\(idx\.rows\)\)/.test(gseg), "no finite rows guard");
  await cache.put(CAT_KEY, { rows: CORPUS, savedAt: 123 });
  await cache.put("modelscope:catalog-index:v1", { rows: NaN, perCat: null, builtAt: 1 });
  const rows = await ES.modelScopeCatalogCategoryRows(cache, "市场推广");
  check("G10 形状不符的索引不被采信（分类取回全量）", rows.length === countOf("市场推广"), JSON.stringify({ n: rows.length }));
  const st = await ES.modelScopeCatalogStats(cache);
  check("G10 形状不符的索引不被采信（统计仍出真行数）", Number(st.rows) === CORPUS.length, JSON.stringify({ rows: st.rows }));
}

// ---------- G7 源码与登记锁 ----------
{
  const src = fs.readFileSync(new URL("../src/extra-sources.js", import.meta.url), "utf8");
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  check("G7 分块上限常量在场", /MS_CATALOG_CHUNK_ROWS/.test(src), "no chunk constant");
  check("G7 索引键常量在场", /modelscope:catalog-index:v\d/.test(src), "no index key");
  check("G7 泵写盘点接了索引", /buildModelScopeCatalogIndex\s*\(/.test(src), "not called from pump");
  check("G7 泵写盘点是真 await 目录数组", /await buildModelScopeCatalogIndex\(cache, catalog\)/.test(src), "not awaited with catalog");
  check("G7 新套件已登记进 CI 门", String(pkg.scripts["test:chain"] || "").includes("test-modelscope-catalog-chunks.mjs"), "not registered");
  check("G7 判据数不少于 20", passed + failed >= 20, "checks=" + (passed + failed));
}

console.log(passed + " passed, " + failed + " failed");
process.exitCode = failed ? 1 : 0;
