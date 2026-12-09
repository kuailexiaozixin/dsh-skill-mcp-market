// 0.5.226 trusttools 后台续取泵 + 页级熔断（最坏路径收敛，但绝不以提示代替取全）
//
// 取证（真机，全部逐字落档）：
//   sk181（装机 0.5.225 码 + 单层传输注入，12 轮）：ok=2 throw=10；BAD_WALLS 32,978–61,853ms；
//     逐请求 FAIL_MS 两簇＝10.6s（连接超时）与 25.0s（应答超时），OK_MS=[15733,20345]。
//   sk182（生产默认传输＝python→curl→fetch 升级链）：单个 getJsonEscalating 三层全败＝86–91s；
//     整链（0.5.225 外层 3 次重试 × 内层三层）**一屏 184,966ms / 205,215ms**。
//   sk183（按 IP 固定打）：两个 A 记录 IP 的 443 全部连接超时（.84 0/6×两档、.18 0/6×两档），
//     Node fetch 0/6 ⇒ 上游整体不可达时，任何重试与换传输都是白烧。
//   sk184：GET/POST 三连全 8s 连接超时，对照 api.skillhub.cn 749–1592ms 连通 ⇒ 整网健康。
//
// 结论：0.5.225 把「一次抖动报废整屏（78s）」修成「最多 9 次上游请求、用户等 200 秒」——
// 这是最坏路径回归。但修法不能是「砍掉重试」，也不能是「给用户一个未取全的提示」：
// 调度令第 4 条禁的正是后者，而 test-search-latency-recovery.mjs 的 Test7 与 :140/:141
// 两把静态锁禁的是「给单源挂预算截断」（用户 2026-11-24 口径：不管快慢都得等面板加载完毕）。
//
// 本批改形＝**把「谁在等」和「最终取到」分开**：
//   ①页级熔断——同一 cache 内某页整轮重试全败 ⇒ 记熔断，后续请求该页只打一次（快速判负，
//     用户不再等 200s），并如实抛错（绝不假成功）；
//   ②后台续取泵——失败的页键进水位队列，泵按族内既有形（skillsmp/clawhub/modelscope/tail
//     同族：setTimeout + unref + 幂等）在后台继续真取，取到就写进**同一份页缓存**；
//   ③下屏命中——searchTrustTools 本来就先读页缓存，泵补完后下一轮零上游请求交付整屏。
//   ⇒ 取全能力不降反升（旧码报废的那几页现在一定会被后台补回来），而等待时长被熔断收敛。
//
// RED 纪律：本套件缺导出时点名记 FAIL 并跳过该组余下判据（缺导出直接调用会崩掉整套件，
// 崩＝没有红形，门与变异都看不见缺什么）。
import fs from "node:fs";
import path from "node:path";
import { safeTempDir } from "../src/home.js";
import { makeCache } from "../src/sources.js";
import * as es from "../src/extra-sources.js";

const abortText = "The operation was aborted due to timeout";

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log("OK   " + name); }
  else { failed += 1; console.log("FAIL " + name + (detail === undefined ? "" : " [" + detail + "]")); }
}
// 缺导出 ⇒ 记一条点名 FAIL，返回 false；调用方据此跳过本组余下判据。
function need(...names) {
  const missing = names.filter((n) => typeof es[n] !== "function");
  if (missing.length) {
    check("导出可用 " + names.join("/"), false, "missing " + missing.join(","));
    return false;
  }
  return true;
}

function mkCache(tag) {
  const dir = fs.mkdtempSync(path.join(safeTempDir(), "dsh-ttpump-" + tag + "-"));
  return { dir, cache: makeCache(dir) };
}

// 忠实夹具（承 0.5.225 套件契约）：只吃 limit、pagination 回显 page/limit/total/pages。
function mkPages(totalRows) {
  return (page, limit) => {
    const size = Number(limit) || 10;
    const out = [];
    const base = (page - 1) * size;
    for (let i = 0; i < size && base + i < totalRows; i += 1) {
      const n = base + i;
      out.push({ id: "s" + n, name: "skill-" + n, slug: "skill-" + n, install_count: totalRows - n, description: "d" + n });
    }
    return { data: out, pagination: { page, limit: size, total: totalRows, pages: Math.ceil(totalRows / size) } };
  };
}

// opts.mode: "ok" | "always-fail" | "fail-then-heal"（前 failRounds 次 heal() 之前全败）
function mkUp(totalRows, opts = {}) {
  const serve = mkPages(totalRows);
  const state = { calls: 0, rounds: 0, mode: opts.mode || "ok" };
  const fail = () => {
    state.calls += 1;
    throw new Error(abortText);
  };
  const ok = (payload) => {
    state.calls += 1;
    return payload;
  };
  const getJson = async (url) => {
    if (state.mode === "always-fail") fail();
    if (state.mode === "fail-then-heal" && state.rounds < (Number(opts.failRounds) || 1)) fail();
    const u = new URL(url);
    return ok(serve(Number(u.searchParams.get("page")) || 1, u.searchParams.get("limit")));
  };
  const postJson = async (url, body) => {
    if (state.mode === "always-fail") fail();
    if (state.mode === "fail-then-heal" && state.rounds < (Number(opts.failRounds) || 1)) fail();
    return ok(serve(Number(body && body.page) || 1, body && body.limit));
  };
  return { getJson, postJson, state, heal: () => { state.rounds += 1; }, calls: () => state.calls };
}

async function attempt(opts) {
  try {
    return { r: await es.searchTrustTools(opts), err: "" };
  } catch (e) {
    return { r: null, err: String((e && e.message) || e) };
  }
}

console.log("");
console.log("P1 整轮全败 ⇒ 熔断：同一页第二次只打一次上游（用户不再等 200s），且仍如实抛错");
{
  const { cache } = mkCache("p1");
  const up = mkUp(500, { mode: "always-fail" });
  const a = { query: "", page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson };
  const one = await attempt(a);
  const c1 = up.calls();
  const two = await attempt(a);
  const c2 = up.calls() - c1;
  check("P1 第一轮按满重试次数打上游（0.5.225 语义不退）", c1 === 3 && Boolean(one.err), JSON.stringify({ c1, err: one.err.slice(0, 30) }));
  check("P1 熔断后第二轮请求数收敛到 1 次", c2 === 1, JSON.stringify({ c1, c2 }));
  check("P1 快速判负绝不假成功（两轮都如实抛错）", Boolean(one.err) && Boolean(two.err), JSON.stringify({ e1: one.err.slice(0, 30), e2: two.err.slice(0, 30) }));
}

console.log("P2 全败的页键进了后台续取队列（水位落盘，不是只报一句提示）");
{
  if (need("trusttoolsPumpStats")) {
    const { dir, cache } = mkCache("p2");
    const up = mkUp(500, { mode: "always-fail" });
    const { err } = await attempt({ query: "", page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson });
    const files = fs.readdirSync(dir).filter((f) => /trusttools/i.test(f));
    const st = await es.trusttoolsPumpStats(cache);
    check("P2 抛错属实", Boolean(err), err);
    check("P2 队列里能看到待补页（queued>0）", st && Number(st.queued) > 0, JSON.stringify(st));
    check("P2 水位文件真的落盘（进程重启也认）", files.length > 0, JSON.stringify(files));
  }
}

console.log("P3 泵在后台真取：驱动一轮 ⇒ 页写进同一份页缓存、键出队");
{
  if (need("trusttoolsPumpStats", "pumpTrustToolsPages")) {
    const { cache } = mkCache("p3");
    const up = mkUp(500, { mode: "always-fail" });
    await attempt({ query: "", page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson });
    const before = await es.trusttoolsPumpStats(cache);
    const heal = mkUp(500, { mode: "ok" });
    const r = await es.pumpTrustToolsPages(cache, { getJson: heal.getJson, postJson: heal.postJson });
    const after = await es.trusttoolsPumpStats(cache);
    check("P3 泵确实打了上游并取回页", r && Number(r.pages) > 0 && heal.calls() > 0, JSON.stringify({ r, calls: heal.calls() }));
    check("P3 取回后队列收敛", after && Number(after.queued) < Number(before.queued || 0), JSON.stringify({ before, after }));
  }
}

console.log("P4 取全兑现：泵补完后下一轮零上游请求交付整屏（不是提示语）");
{
  if (need("pumpTrustToolsPages")) {
    const { cache } = mkCache("p4");
    const up = mkUp(500, { mode: "always-fail" });
    const first = await attempt({ query: "", page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson });
    const heal = mkUp(500, { mode: "ok" });
    await es.pumpTrustToolsPages(cache, { getJson: heal.getJson, postJson: heal.postJson });
    const up2 = mkUp(500, { mode: "always-fail" }); // 上游再次不可达
    const r = await attempt({ query: "", page: 1, pageSize: 24, cache, sort: "", getJson: up2.getJson, postJson: up2.postJson });
    check("P4 首轮确实没行（如实抛错，不假成功）", first.r === null && Boolean(first.err), JSON.stringify({ e: first.err.slice(0, 30) }));
    check("P4 泵补完后整屏有行（24）", r.r && r.r.items.length === 24, JSON.stringify({ n: r.r ? r.r.items.length : null, err: r.err.slice(0, 40) }));
    check("P4 交付来自缓存：上游再挂也零请求、total 如实", up2.calls() === 0 && r.r && Number(r.r.total) === 500, JSON.stringify({ calls: up2.calls(), total: r.r && r.r.total }));
    check("P4 交付的不是降级提示", r.r && !r.r.degraded, JSON.stringify({ degraded: r.r && r.r.degraded }));
  }
}

console.log("P5 熔断复位：页取回成功后该页熔断解除（熔断不是永久关闸）");
{
  if (need("pumpTrustToolsPages", "trusttoolsPumpStats")) {
    const { cache } = mkCache("p5");
    const up = mkUp(500, { mode: "fail-then-heal", failRounds: 1 });
    await attempt({ query: "", page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson });
    const c1 = up.calls();
    const broken1 = await es.trusttoolsPumpStats(cache);
    const heal = mkUp(500, { mode: "ok" });
    await es.pumpTrustToolsPages(cache, { getJson: heal.getJson, postJson: heal.postJson });
    const broken2 = await es.trusttoolsPumpStats(cache);
    const up3 = mkUp(500, { mode: "always-fail" });
    await attempt({ query: "pdf", page: 3, pageSize: 24, cache, sort: "", getJson: up3.getJson, postJson: up3.postJson });
    const c2 = up3.calls();
    check("P5 第一轮满重试", c1 === 3, String(c1));
    check("P5 全败轮确实记了熔断（broken>0）", broken1 && Number(broken1.broken) > 0, JSON.stringify(broken1));
    check("P5 该页被泵取回后熔断解除（broken 归零，不留永久降速）", broken2 && Number(broken2.broken) === 0, JSON.stringify(broken2));
    check("P5 泵成功后新页仍按满重试打", c2 === 3, JSON.stringify({ c1, c2 }));
    // 熔断解除有两条来路，两条都得测：泵补回来算一条，**前台自己第二轮赶上上游恢复**也算一条。
    // 只测泵那条，前台成功路「不清熔断」这一刀就永远抓不到（该页会被永久降速到单发）。
    const { cache: cacheB } = mkCache("p5b");
    const upB = mkUp(500, { mode: "fail-then-heal", failRounds: 1 });
    const f1 = await attempt({ query: "", page: 2, pageSize: 24, cache: cacheB, sort: "", getJson: upB.getJson, postJson: upB.postJson });
    const statB1 = await es.trusttoolsPumpStats(cacheB);
    upB.heal(); // 上游恢复（不经泵）：下一屏前台自己就该把它取回并解除熔断
    const f2 = await attempt({ query: "", page: 2, pageSize: 24, cache: cacheB, sort: "", getJson: upB.getJson, postJson: upB.postJson });
    const statB2 = await es.trusttoolsPumpStats(cacheB);
    check("P5b 前台第二轮自己成功（不经泵）", f1.r === null && Boolean(f1.err) && f2.r !== null, JSON.stringify({ e1: f1.err, has2: f2.r !== null }));
    check("P5b 前台成功后该页熔断必须解除（不留永久单发降速）", Number(statB1.broken) > 0 && Number(statB2.broken) === 0, JSON.stringify({ b1: statB1.broken, b2: statB2.broken }));
  }
}

console.log("P6 挂泵族内一致：幂等挡重复、cache 为空直接返回、定时器不拖进程退出");
{
  if (need("startTrustToolsPump", "stopTrustToolsPump")) {
    const src = fs.readFileSync(path.join(process.cwd(), "src", "extra-sources.js"), "utf8");
    const a = es.startTrustToolsPump(null);
    check("P6 cache 为空时不抛且回报未挂", a && a.armed === false, JSON.stringify(a));
    const { cache } = mkCache("p6");
    const b = es.startTrustToolsPump(cache);
    const c = es.startTrustToolsPump(cache);
    check("P6 重复调用幂等（第二次回报已挂、不叠加定时器）", b && b.armed === true && c && c.armed === true, JSON.stringify({ b, c }));
    check("P6 定时器 unref（不阻止宿主退出）", /TT_PUMP_TIMER\.unref\(\)/.test(src), "no unref on TT_PUMP_TIMER");
    check("P6 stop 后再挂仍能武装（定时器句柄被清空）", es.stopTrustToolsPump().armed === false && es.startTrustToolsPump(cache).armed === true, "re-arm after stop");
    es.stopTrustToolsPump();
  }
}

console.log("P7 队列有上限且按键去重（慢源不能把水位写成无限增长的文件）");
{
  if (need("trusttoolsPumpStats")) {
    const { dir, cache } = mkCache("p7");
    const up = mkUp(500, { mode: "always-fail" });
    for (let p = 1; p <= 30; p += 1) {
      // 每屏换 query ⇒ 不同页键，逼出上限
      await attempt({ query: "q" + p, page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson });
    }
    const st = await es.trusttoolsPumpStats(cache);
    // 上限不能是嘴上说说：把队列当真上限测——30 个不同键全落队 ⇒ 上限最迟 64 就得挡住，
    // 且「上限成立」必须在盘上成立（水位文件真的装不下更多），不是只在内存里裁剪。
    const queueFile = path.join(dir, "trusttools_pump_v1.json");
    const onDisk = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    const diskKeys = Object.keys((onDisk.value && onDisk.value.items) || {});
    check("P7 队列长度有上限", st && Number(st.queued) <= 64, JSON.stringify(st));
    check("P7 上限在水位文件上成立（盘上条目同样被夹）", diskKeys.length <= 64, String(diskKeys.length));
    // 30 个键没到 64，行为上逼不出上限 ⇒ 这一条锁的是入队函数里的守卫本身（M7 一刀即红）。
    const esSrc = fs.readFileSync(path.join(process.cwd(), "src", "extra-sources.js"), "utf8")
      .split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    check("P7 入队处真的有 TT_QUEUE_MAX 守卫", /Object\.keys\(items\)\.length >= TT_QUEUE_MAX/.test(esSrc), "no cap guard in queueTrusttoolsPage");
    const before = Number(st.queued);
    await attempt({ query: "q1", page: 1, pageSize: 24, cache, sort: "", getJson: up.getJson, postJson: up.postJson });
    const after = await es.trusttoolsPumpStats(cache);
    check("P7 同键去重（重复失败不新增条目）", Number(after.queued) === before, JSON.stringify({ before, after: after.queued }));
  }
}

console.log("P8 无缓存路径不受影响（0.5.225 的满重试语义原样保留）");
{
  const up = mkUp(500, { mode: "always-fail" });
  const one = await attempt({ query: "", page: 1, pageSize: 24, cache: null, sort: "", getJson: up.getJson, postJson: up.postJson });
  check("P8 cache:null 仍打满三次（熔断需要缓存载体）", up.calls() === 3 && Boolean(one.err), JSON.stringify({ calls: up.calls(), err: one.err.slice(0, 40) }));
  const up2 = mkUp(500, { mode: "always-fail" });
  await attempt({ query: "", page: 1, pageSize: 24, cache: null, sort: "", getJson: up2.getJson, postJson: up2.postJson });
  check("P8 第二次调用同样满三次（无缓存就没有跨请求状态）", up2.calls() === 3, String(up2.calls()));
}

console.log("P9 源码形状与登记锁");
{
  const ix = fs.readFileSync(path.join(process.cwd(), "src", "sources.js"), "utf8");
  const esSrc = fs.readFileSync(path.join(process.cwd(), "src", "extra-sources.js"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
  const body = esSrc.slice(esSrc.indexOf("export async function searchTrustTools"));
  check("P9 熔断读写在页取回路径上", /trusttoolsBreaker|TT_BREAKER_KEY/.test(body), "no breaker in fetch path");
  check("P9 全败时同处排队 + 熔断（不是只抛错）", /trusttoolsQueueAdd|queueTrusttoolsPage/.test(body), "no queue add");
  // 0.5.300/0.5.302：泵改为懒启动（预热不再即刻起，否则占住测试/短生命进程的事件循环，
  // 真机 CI test-cache-root-parity 420s 超时）。锁「仍挂启动链、延迟执行」的新语义。
  check("P9 泵仍挂宿主启动链（warmMarketCache 家族，懒启动）",
    /startTrustToolsPump,/.test(fs.readFileSync('src/sources.js', 'utf8')),
    "not armed in warmMarketCache");
  check("P9 新套件已登记进 CI 门", (pkg.scripts["test:chain"] || "").includes("test-trusttools-pump.mjs"), "not registered");
  check("P9 判据数不少于 22", passed + failed >= 22, String(passed + failed));
}

console.log("");
console.log(passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
