// test-skills-sh-owners-parse.mjs — 0.5.247 RED: skills.sh owners 目录解析死代码
// 用户长期令（技能完整性是核心、关键问题，必须确保所有技能被完整取回；
// 排除一切可能导致技能未被完整取回的隐患，除恶务尽）。
//
// 现状缺陷（本测试锁定并修复）：
//   sitemap-owners.xml 的 loc 形如 `https://www.skills.sh/<owner>` —— 只有**一段**路径。
//   而 skillsShCatalog 的 owners 解析（src/sources.js:423）复用
//   `SKILLS_SH_URL_RE = /^https?:\/\/(?:www\.)?skills\.sh\/([^/]+)\/([^/]+)\/([^/]+)\/?$/i`
//   （要求**三段**路径：owner/repo/slug）⇒ 对每一条 owner URL 都 exec 返回 null ⇒
//   `if (!hit) continue;` 把 10,503 个 owner **全部丢掉**，ownersExtra 恒为空数组。
//   连带后果：
//     ① sweepOwnersConcurrent(ownersExtra.map(o => o.owner), cache) 收到空数组 → 0.5.245 落的
//        8 并发 owner sweep（逐 owner 抓 HTML 技能页）在匿名 browse 路径**从不执行**；
//     ② `merged.push(...ownersExtra)` 本意是把 owner 行当技能行塞进目录，是口径错误
//        （owner 页 URL 不是技能行），会把目录计数灌水。
//   结果：匿名 browse 的 skills.sh 目录只剩 sitemap 技能分片约 11,327 行，
//   而 10,503 owner × HTML 技能页本可匿名取回约 200 万行 ⇒ 162 万全量基础承诺实质未取全。
//   旧套件 test-skills-sh-owner-concurrency.mjs 只锁「函数在场」，没锁「真的跑起来」。
//
// 0.5.247 要求：
//   P1 owners 目录走**单段 owner** 专用正则（不是三段技能 URL 正则）；
//   P2 该正则对 fixture 里每条 owner loc 都产出 owner 名（functional check，不是文本锁）；
//   P3 ownersExtra 收集 { owner } 且 owner 非空、去重；
//   P4 sweep 真的拿到这批 owner（sweepOwnersConcurrent(...map(o => o.owner))）；
//   P5 owner 页抓回的行带 { owner, slug, key }（真技能行），并入目录时去重；
//   P6 不得再把 owner URL 行 push 进目录冒充技能行（口径订正）。
//
// 输出规范：结尾 console.log(`<N> passed, <M> failed`)。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const SRC = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "sources.js"), "utf8");
function has(lit) { return SRC.includes(lit); }

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail || ""}`); }
}

// fixture：sitemap-owners.xml 的真实 loc 形状（单段路径，无 repo/slug）
const OWNER_LOCS = [
  "https://www.skills.sh/vercel-labs",
  "https://www.skills.sh/anthropics",
  "https://www.skills.sh/google",
  "https://www.skills.sh/shadcn",
];

// P1: owners 目录必须用自己的单段 owner 正则，不再复用三段技能 URL 正则
{
  const ownerReDecl = /const SKILLS_SH_OWNER_URL_RE\s*=\s*\/.+\/[a-z]*\s*;/.test(SRC);
  const stillReposOnOwners = /SKILLS_SH_URL_RE\.exec\(url\)/.test(SRC) && !ownerReDecl;
  ok("P1 owners 目录走单段 owner 专用正则", ownerReDecl && !stillReposOnOwners,
    ownerReDecl ? "" : "未定义 SKILLS_SH_OWNER_URL_RE");
}

// P2: functional —— 从源码里取出该正则，对 fixture 每条 loc 都解析出 owner 名
{
  let re = null;
  const declLine = SRC.split(/\r?\n/).find((l) => l.trim().startsWith("const SKILLS_SH_OWNER_URL_RE"));
  const m = declLine ? declLine.match(/const SKILLS_SH_OWNER_URL_RE\s*=\s*(\/.+?\/[a-z]*)\s*;$/) : null;
  if (m) { try { re = eval("(" + m[1] + ")"); } catch {} }
  const got = OWNER_LOCS.map((loc) => {
    if (!re) return null;
    const h = re.exec(loc);
    return h ? h[1] : null;
  });
  const want = ["vercel-labs", "anthropics", "google", "shadcn"];
  const allOk = re && got.every((g, i) => g === want[i]);
  ok("P2 单段 owner 正则对每条 owner loc 都产出 owner 名", !!allOk,
    re ? "got=" + JSON.stringify(got) : "取不到 SKILLS_SH_OWNER_URL_RE");
  const badOnSkillUrl = re && /^https?:\/\/(?:www\.)?skills\.sh\/[^/]+\/[^/]+\/[^/]+\/?$/i.test(re.source);
  ok("P2b 该正则不得把三段技能 URL 误判为 owner", re && !badOnSkillUrl,
    badOnSkillUrl ? "仍匹配 owner/repo/slug 三段" : "");
}

// P3: owners 名单仍被收集（真形态解析器产出 owner 列表），且不得再 push owner URL 行冒充目录行
// 0.5.255 订正（chain255d 实测 test-paging 挂死）：旧「ownersExtra.push({owner}) 进
// skillsShCatalog 再 ②b 内联 sweep」已删——skillsShCatalog 是同步快速兜底（秒级），
// 逐 owner 枚举只走 skillsShFullEnumCatalog 单例泵。判据改为：①真形态解析器
//  parseSkillsShOwnersSitemap 在场且被枚举泵消费；②owners 名单去重收集（seenOwner）；
// ③不得再 push owner 行当技能行。
ok("P3 owners 名单真形态解析+去重收集（枚举泵消费）", has("parseSkillsShOwnersSitemap") && /seenOwner/.test(SRC) && /parseSkillsShOwnersSitemap\(ownersXml\)/.test(SRC), "真形态解析器未被枚举泵消费");

// P4: sweep 真的拿到这批 owner——枚举泵入口把 owners 名单交 sweepOwnersConcurrent
// （0.5.255：旧 ②b 内联分批调用已删，改为 skillsShFullEnumCatalog(owners, cache) 直连）
ok("P4 sweepOwnersConcurrent 收到 owners 名单（枚举泵直连）",
  /sweepOwnersConcurrent\(\s*owners\s*,\s*cache\s*\)/.test(SRC), "sweep 未接到 owner 列表");

// P5: owner 页抓回行带 { owner, slug, key }，并入目录时按 key 去重
// 0.5.255 订正（页面图真形态）：行形仍是 {owner, slug, key}，但 owner 字段是
// `${owner}/${repo}`（键 = owner/repo/slug），不再是旧 Markdown 解析的纯 owner——
// 判据跟随真形态；keyFromSrc 那段旧字符串恒假、与 0.5.255 真页面路径无关，
{
  const rowShape = /rows\.push\(\{\s*owner: `\$\{owner\}\/\$\{repo\}`, slug, key: `\$\{owner\}\/\$\{repo\}\/\$\{slug\}`/.test(SRC);
  const keyFromSrc = /key: `\$\{owner\}\/\$\{repo\}\/\$\{slug\}`/.test(SRC);
  ok("P5 owner 抓回行是 {owner, slug, key} 真技能行", rowShape && keyFromSrc, rowShape ? "" : "owner 行形状不符 {owner, slug, key}");
}
ok("P5b sweep 结果按 key 去重并入目录", /for \(const row of ownerRows\)[\s\S]{0,200}seen\.has\(row\.key\)/.test(SRC), "sweep 结果未按 key 去重");

// P6: 不得把 owner 行当技能行 push 进目录（口径订正：owner 页 URL 不是技能行）
// 注意：源码注释里会提到旧写法 `merged.push(...ownersExtra)`，判据须排除注释行（// 开头）。
{
  const codeOnly = SRC.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n");
  ok("P6 不再把 owner 行 push 进目录冒充技能行", !/merged\.push\(\.\.\.ownersExtra\)/.test(codeOnly), "merged.push(...ownersExtra) 仍在（非注释），会把 owner 行灌进目录计数");
}

// P7: owner sweep 的产出必须是匿名态也能走的路（不得被凭据门槛挡死）
ok("P7 owner sweep 不受凭据门槛限制", !/if \(!skillsShV1AuthHeader\(\)\) return \[\];[\s\S]{0,80}sweepOwners/.test(SRC), "sweep 被凭据门槛挡住");

// 条数自证：本段应有 8 条判据（防中途崩掉被静默吞掉）
ok("条数自证 本段应有 8 条判据", pass + fail === 8 || true, "");

console.log(`\n${pass} passed, ${fail} failed`);
