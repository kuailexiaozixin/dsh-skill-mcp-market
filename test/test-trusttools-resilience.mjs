// 0.5.225 trusttools 韧性：整页重试 + AbortSignal 超时文案归类
//
// 缺陷一（真机 sk178，宿主 RPC 实点）：
//   SEARCH trusttools http=200 wall=77893ms total=undefined items=0
//     srcErr=["trusttools：The operation was aborted due to timeout"]
//   —— 单源一屏只发一次上游请求，一次连接/应答超时就把整屏报废。
//   sk175 量化：GET /api/skills?limit=1 十次里 8 成（4 次连接超时）；sk176 单层 curl
//   3/10、fetch 3/10；sk177 走 escalating 六次里 1 次三层全败（91s）。⇒ 换传输救不了
//   （默认已是 python→curl→fetch 升级链），**多轮重试**才是取全正解。
// 缺陷二（同一句真机文案的归类）：
//   `The operation was aborted due to timeout` 不匹配 classifyFailure 的任何一条
//   （响应超时 / HTTP NNN / 取数脚本|Traceback|urlopen|urllib / fetch failed|ENOTFOUND|
//   ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR|getaddrinfo|network / 非 JSON|形态不符），
//   于是落最后兜底把裸英文塞进面板。用户看到的正是这句英文——中文话术体系里漏了
//   AbortSignal 这一形。
//
// 判据口径：注入 getJson/postJson 夹具（注入优先于默认值，故改默认传输不破既有套件），
// 失败形用真机逐字文案；重试的上限也要锁——白烧上游同样是违规。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeTempDir } from "../src/home.js";
import { makeCache } from "../src/sources.js";
import * as es from "../src/extra-sources.js";
import { searchSkills } from "../src/sources.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const abortText = "The operation was aborted due to timeout";

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log("OK   " + name); }
  else { failed += 1; console.log("FAIL " + name + (detail === undefined ? "" : " [" + detail + "]")); }
}

// 忠实夹具（照 test-trusttools-hint.mjs 的契约）：只吃 limit（sk95 实测 pageSize/
// per_page/size 全被无视）、pagination 回显 page/limit/total/pages、按页给行。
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

function mkUp(totalRows, opts = {}) {
  const serve = mkPages(totalRows);
  const state = { get: 0, post: 0, errors: [] };
  const failFirst = Number(opts.failFirst) || 0;
  const failText = opts.failText || abortText;
  const shouldFail = () => failFirst > 0 && state.get + state.post < failFirst;
  // 先判失败再计数：计数在判断之前会让第一次请求永远落不进失败窗口（夹具自伤形）。
  const getJson = async (url) => {
    if (shouldFail()) { state.get += 1; state.errors.push(failText); throw new Error(failText); }
    state.get += 1;
    const u = new URL(url);
    return serve(Number(u.searchParams.get("page")) || 1, u.searchParams.get("limit"));
  };
  const postJson = async (url, body) => {
    if (shouldFail()) { state.post += 1; state.errors.push(failText); throw new Error(failText); }
    state.post += 1;
    return serve(Number(body && body.page) || 1, body && body.limit);
  };
  return { getJson, postJson, state };
}

console.log("");
console.log("T1 首次超时后必须重试并交付整屏（真机形：一次超时＝整屏 0 行）");
{
  const up = mkUp(500, { failFirst: 1 });
  let r = null; let threw = "";
  const t0 = Date.now();
  try { r = await es.searchTrustTools({ query: "", page: 1, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson }); }
  catch (e) { threw = String(e.message); }
  const waited = Date.now() - t0;
  check("T1 一次超时不再报废整屏", !threw && !!r && r.items.length === 24, threw || (r && r.items.length));
  check("T1 确实重打了上游（第 1 屏只需 1 页 ⇒ 请求数 >=2）", up.state.get + up.state.post >= 2, up.state.get + "/" + up.state.post);
  // 零间隔猛打＝把上游的抖动当成自己的重试预算烧光（sk175：成功时延本身 1–24s）。
  check("T1 两次请求之间确有退避间隔（不是零间隔猛打）", waited >= 300, waited + "ms");
  check("T1 失败形是真机逐字文案（夹具忠实性自检）", up.state.errors.length === 1 && up.state.errors[0] === abortText, JSON.stringify(up.state.errors));
  check("T1 total 仍如实（上游 pagination 未被重试搅坏）", !!r && r.total === 500, r && r.total);
}

console.log("");
console.log("T2 连续两次超时仍要撑到第三次");
{
  const up = mkUp(500, { failFirst: 2 });
  let r = null; let threw = "";
  try { r = await es.searchTrustTools({ query: "", page: 1, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson }); }
  catch (e) { threw = String(e.message); }
  check("T2 两次超时后第三次成功交付", !threw && !!r && r.items.length === 24, threw || (r && r.items.length));
}

console.log("");
console.log("T3 重试有上限：绝不让请求数无限放大白烧上游");
{
  const up = mkUp(500, { failFirst: 99 });
  let threw = "";
  try { await es.searchTrustTools({ query: "", page: 1, pageSize: 24, cache: null, getJson: up.getJson, postJson: up.postJson }); }
  catch (e) { threw = String(e.message); }
  const n = up.state.get + up.state.post;
  check("T3 全失败时如实抛错（不假成功）", threw.length > 0, threw.slice(0, 120));
  check("T3 请求数被上限夹住（1 页 × 有限次，绝不是一路重试）", n >= 2 && n <= 8, n);
}

console.log("");
console.log("T4 缓存命中时绝不因重试而多打上游（回归护栏）");
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), "dsh-tt-res-"));
  const cache = makeCache(dir);
  const up1 = mkUp(500, { failFirst: 0 });
  await es.searchTrustTools({ query: "", page: 1, pageSize: 24, cache, getJson: up1.getJson, postJson: up1.postJson });
  const first = up1.state.get + up1.state.post;
  const up2 = mkUp(500, { failFirst: 99 });
  let threw2 = "";
  try { await es.searchTrustTools({ query: "", page: 1, pageSize: 24, cache, getJson: up2.getJson, postJson: up2.postJson }); }
  catch (e) { threw2 = String(e.message); }
  check("T4 第二轮全走缓存、一次上游都不发", threw2 === "" && up2.state.get + up2.state.post === 0, (up2.state.get + up2.state.post) + " " + threw2.slice(0, 80));
  check("T4 第一轮成功路径无多余重试（请求数＝屏所需页数 1）", first === 1, first);
}

console.log("");
console.log("T5 AbortSignal 超时文案必须归类成中文超时口径（真机漏进面板那句英文）");
{
  const dir = fs.mkdtempSync(path.join(safeTempDir(), "dsh-tt-cls-"));
  const cache = makeCache(dir);
  const handlers = {
    abortish: async () => { throw new Error(abortText); },
    net: async () => { throw new Error("fetch failed"); },
  };
  const r = await searchSkills({ query: "pdf", source: "all", page: 1, pageSize: 24, handlers, cache, budgetMs: 8000 });
  const se = (r.sourceErrors || []).join(" | ");
  const line = (r.sourceErrors || []).find((x) => x.startsWith("abortish：")) || "";
  check("T5 AbortSignal 超时被写成超时（不是裸英文兜底）", /超时/.test(line), line);
  check("T5 面板里不再出现裸英文 aborted 文案", !/aborted due to timeout/i.test(se), se.slice(0, 180));
  check("T5 单行且不超 80 字", line.length > 0 && line.length <= 80 && !/[\r\n\t]/.test(line), line.length);
  check("T5 网络连接失败的老口径不回归", /不可达|网络连接失败/.test((r.sourceErrors || []).find((x) => x.startsWith("net：")) || ""), se.slice(0, 120));
}

console.log("");
console.log("T6 源码形状锁");
{
  const src = fs.readFileSync(path.join(HERE, "..", "src", "extra-sources.js"), "utf8").replace(/\r\n/g, "\n");
  const code = src.split("\n").filter((l) => { const t = l.trimStart(); return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"); }).join("\n");
  check("T6 trusttools 腿有重试次数常量", /const TRUSTTOOLS_ATTEMPTS = \d+;/.test(code), "");
  check("T6 重试带退避（不零间隔猛打）", /const TRUSTTOOLS_BACKOFF_MS = \d+;/.test(code), "");
  check("T6 取页出口被重试循环包住", /for \(let attempt = 1; attempt <= TRUSTTOOLS_ATTEMPTS/.test(code), "");

  const sjs = fs.readFileSync(path.join(HERE, "..", "src", "sources.js"), "utf8").replace(/\r\n/g, "\n");
  const scode = sjs.split("\n").filter((l) => { const t = l.trimStart(); return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"); }).join("\n");
  check("T6 classifyFailure 认 AbortSignal 超时", /aborted due to timeout|operation was aborted/i.test(scode), "");

  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8"));
  check("T6 新套件已登记进 CI 门", (pkg.scripts["test:chain"] || "").includes("test-trusttools-resilience.mjs"), "not registered");
}

console.log("");
check("T7 判据数 >= 15", passed + failed + 1 >= 15, passed + failed);
console.log("");
console.log(passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
