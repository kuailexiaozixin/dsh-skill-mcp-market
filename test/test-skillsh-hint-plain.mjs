// test-skillsh-hint-plain.mjs — 0.5.236 版：锚随 hint 通俗化 + 取全机制更新
// 判据：
//  T0  缓存键常量非空
//  H1/H1b  冷缓存 hint（browseSkillsSh 无 catalog 支）
//  H2/H2b  热缓存 hint（browseSkillsSh catalog>1000 支，0.5.236 动态计数版）
//  H3/H3b  搜索撞顶 hint（searchSkillsSh hitCap，0.5.236 逐 repo 补取版）
//  H4      全 src 代码行（排除注释）0 黑话 0 假承诺
import { readFileSync } from "node:fs";

let pass = 0;
const fail = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log("PASS " + name); }
  else { fail.push(name + " :: " + (detail || "")); console.log("FAIL " + name + " :: " + (detail || "")); }
}

const SRC = readFileSync(new URL("../src/sources.js", import.meta.url), "utf8");
const CATALOG_KEY = (() => {
  const m = SRC.match(/SKILLS_SH_CATALOG_KEY = "([^"]*)"/);
  return m ? m[1] : null;
})();
check("T0 CATALOG_KEY 非空", CATALOG_KEY && CATALOG_KEY.length > 0, CATALOG_KEY);

function hintAt(anchor, back, ahead) {
  const i = SRC.indexOf(anchor);
  if (i < 0) return "";
  return SRC.slice(Math.max(0, i - back), i + ahead);
}

// ---- H1 冷缓存 hint：锚在「首页精选推荐」----
{
  const seg = hintAt("首页精选推荐", 40, 400);
  const banned = ["索引尚未取全", "正在后台载入", "稍后再点", "翻到更多", "即可翻到更多"];
  check("H1 冷缓存 hint 无假承诺", seg.length > 0 && banned.every((b) => !seg.includes(b)),
    "seg=" + JSON.stringify(seg.slice(0, 300)));
  check("H1b 冷缓存 hint 说清首页推荐 + 2 万 + 载入 + 重新打开",
    /首页/.test(seg) && /2 ?万/.test(seg) && /载入/.test(seg) && /(重新打开|再次打开|再打开)/.test(seg),
    "seg=" + JSON.stringify(seg.slice(0, 300)));
}

// ---- H2 热缓存 hint：锚在「当前列表包含本机已取回」（0.5.236 动态计数）----
{
  const seg = hintAt("当前列表包含本机已取回", 40, 480);
  const banned = ["sitemap 索引子集", "Algolia", "窗口顶", "接本地目录补齐", "可检索窗口", "索引尚未取全", "无法在列表页中查看"];
  check("H2 热缓存 hint 无黑话", seg.length > 0 && banned.every((b) => !seg.includes(b)),
    "seg=" + JSON.stringify(seg.slice(0, 300)));
  check("H2b 热缓存 hint 说清口径（动态计数 / 最多 200 / 逐仓库补取 / OIDC 扩窗）",
    /toLocaleString/.test(seg) && /200 ?条/.test(seg) && /逐仓库/.test(seg) && /(OIDC|官方 API 凭据)/.test(seg),
    "seg=" + JSON.stringify(seg.slice(0, 400)));
}

// ---- H3 搜索撞顶 hint：锚在「本次搜索，上游返回了前」（0.5.236 补取版）----
{
  const seg = hintAt("本次搜索，上游返回了前", 0, 560);
  const banned = ["索引尚未取全", "同样的词能多翻出一些", "能多翻出", "多翻出", "正在后台载入", "上游不会报告"];
  check("H3 搜索撞顶 hint 无假承诺", seg.length > 0 && banned.every((b) => !seg.includes(b)),
    "seg=" + JSON.stringify(seg.slice(0, 300)));
  check("H3b 该支 hint 说清 200 条窗口 + 本机目录补取",
    /200/.test(seg) && /(目录|补取|补充)/.test(seg),
    "seg=" + JSON.stringify(seg.slice(0, 400)));
}

// ---- H4 源码锁（代码行，排除注释）----
{
  const code = SRC.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  const banned = ["索引尚未取全", "Algolia", "窗口顶", "接本地目录补齐", "翻到窗口顶", "可检索窗口", "无法在列表页中查看", "上游接口能力不行"];
  const hits = banned.filter((b) => code.includes(b));
  check("H4 源码 0 黑话 0 假承诺（排除注释）", hits.length === 0, "残留=" + JSON.stringify(hits));
}

console.log(`\nH: ${pass} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
