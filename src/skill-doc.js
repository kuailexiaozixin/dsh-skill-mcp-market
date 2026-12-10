// 0.5.324：技能文档预览（未安装也能看）。
// 线索来自 HarnessKit：其市场卡片可「preview the documentation」再决定是否安装。
// 本插件的 skills.detail 此前只读已安装技能（readSkillBody(settings.skillDirs, slug)），
// 未安装条目一律「未找到技能」⇒ 用户只能盲装。
//
// 通路（照 HarnessKit 的两段式，但复用我们已有的 GitHub 取文件能力）：
//   ① 条目带 gitUrl（Smithery 目录每条都有完整 tree URL）⇒ 解析 repo/branch/subdir 直取
//   ② 否则按 skillDir/slug 探常见布局，main→master 两轮
// 缓存 1h；取不到如实抛错，由面板降级显示，绝不返回空串冒充「文档为空」。
import { readRepoFile } from "./github.js";

const DOC_TTL = 60 * 60 * 1000;
const DOC_MAX_BYTES = 200000;

function parseTreeUrl(url) {
  const m = /github\.com\/([^/]+\/[^/]+)\/(?:tree|blob)\/([^/]+)\/(.+?)(?:\/(?:SKILL|skill)\.md)?$/u.exec(String(url || ""));
  if (!m) return null;
  return { repo: m[1], ref: m[2], subdir: m[3].replace(/\/+$/u, "") };
}

function repoOf(item) {
  const up = String((item && (item.upstreamUrl || item.repo)) || "").trim();
  const m = /github\.com\/([^/]+\/[^/#?]+)/u.exec(up);
  const base = m ? m[1] : up;
  const parts = base.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "";
}

function candidatePaths(item) {
  const slug = String((item && (item.skillId || item.slug || item.name)) || "").trim();
  const dir = String((item && item.skillDir) || "").replace(/^\/+|\/+$/g, "");
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  if (dir) { push(`${dir}/SKILL.md`); push(`${dir}/skill.md`); }
  if (slug) {
    push(`${slug}/SKILL.md`);
    push(`skills/${slug}/SKILL.md`);
    push(`.claude/skills/${slug}/SKILL.md`);
    push(`.agents/skills/${slug}/SKILL.md`);
    push(`plugins/${slug}/SKILL.md`);
  }
  push("SKILL.md");
  return out;
}

/**
 * 取市场条目的 SKILL.md 正文。
 * @returns {Promise<{content:string, path:string, repo:string, ref:string, docSource:"upstream"}>}
 */
export async function fetchSkillDoc(item, cache) {
  if (!item || typeof item !== "object") throw new Error("缺少技能条目");
  const key = `skillDoc:${repoOf(item)}|${(item.gitUrl || '')}|${(item.skillDir || '')}|${(item.slug || item.name || '')}`;
  if (cache) {
    const hit = await cache.get(key, DOC_TTL).catch(() => undefined);
    if (hit && typeof hit.content === "string" && hit.content) return { ...hit, docSource: "upstream" };
  }
  const tree = parseTreeUrl(item.gitUrl);
  const tries = [];
  if (tree) {
    for (const fn of ["SKILL.md", "skill.md"]) tries.push({ repo: tree.repo, ref: tree.ref, path: `${tree.subdir}/${fn}` });
    // gitUrl 的 subdir 有时就是技能目录本身，也可能少一层：再按候选路径在同一 ref 下兜一遍
    for (const p of candidatePaths(item)) tries.push({ repo: tree.repo, ref: tree.ref, path: p });
  }
  const repo = repoOf(item);
  if (repo) {
    for (const ref of ["main", "master"]) {
      for (const p of candidatePaths(item)) tries.push({ repo, ref, path: p });
    }
  }
  if (!tries.length) throw new Error(`无法定位 ${repoOf(item) || item.slug || ""} 的仓库路径`);
  let lastErr = null;
  for (const t of tries) {
    try {
      const text = await readRepoFile(t.repo, t.ref, t.path);
      if (typeof text === "string" && text.trim()) {
        const value = {
          content: text.slice(0, DOC_MAX_BYTES),
          truncated: text.length > DOC_MAX_BYTES,
          path: t.path,
          repo: t.repo,
          ref: t.ref,
          size: text.length,
        };
        if (cache) await cache.put(key, value, DOC_TTL).catch(() => {});
        return { ...value, docSource: "upstream" };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`上游没找到 SKILL.md${lastErr ? `（${String(lastErr.message || lastErr).slice(0, 80)}）` : ""}`);
}
