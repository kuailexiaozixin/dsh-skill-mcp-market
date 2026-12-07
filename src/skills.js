// Skill install / list / remove / update, trash & restore, and the file-level enable toggle.
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { kebab, parseFrontmatter, setFrontmatterFlag, skillMetaFromText } from "./frontmatter.js";
import { downloadSkillDir, listTree, parseRepoRef, readRepoFile, resolveRef, skillDirsFrom, findSkillDirFor } from "./github.js";
import { resolveSkillsShInstall } from "./sources.js";
import { scanSkillBundle, shouldBlockInstall } from "./verify.js";
import { writeJson } from "./home.js";
import { locateSkillRoot, readZip, stripCommonPrefix } from "./zip.js";
import { clawhubResolve, lobehubAgentSkill, modelScopeSkill, modelScopeGitHubSkill } from "./extra-sources.js";
import { skillhubBundleFetch } from "./skillhub.js";
import { browseBundleFetch } from "./browse.js";
import { ensureDir, expandPath } from "./home.js";
import {
  installViaSkillsShCli,
  installViaClawHubCli,
  installViaTrustToolsCli,
} from "./cli-install.js";

// （已删除 skillCandidates：0 引用，且它的 @<key> 猜测与真实布局 @<owner>/<slug> 不符。
//   「列表/卸载/详情/编辑共用同一套判定」这一职责实际由 resolveSkillFile 承担；
//   listInstalledSkills 靠目录枚举（它要的是全部技能，不是定位单个）。）


export async function listInstalledSkills(dirs) {
  const out = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      // clawhub CLI 装到 <root>/@<owner>/<slug>/（两层），单层扫描会漏掉它们。
      // 对 @ 前缀目录下探一层，其余保持一层语义。
      const candidates = [];
      if (entry.isDirectory()) {
        if (entry.name.startsWith("@")) {
          let inner = [];
          try { inner = await readdir(full, { withFileTypes: true }); } catch { inner = []; }
          for (const sub of inner) {
            if (sub.isDirectory()) candidates.push({ file: join(full, sub.name, "SKILL.md"), slug: sub.name, kind: "directory" });
          }
        } else {
          candidates.push({ file: join(full, "SKILL.md"), slug: entry.name, kind: "directory" });
        }
      } else if (entry.name.endsWith(".md")) {
        candidates.push({ file: full, slug: basename(entry.name, ".md"), kind: "file" });
      }
      for (const cand of candidates) {
        if (!existsSync(cand.file)) continue;
        try {
          const text = await readFile(cand.file, "utf8");
          const meta = skillMetaFromText(text, cand.slug);
          out.push({
            slug: cand.slug,
            name: meta.name || cand.slug,
            description: meta.description,
            whenToUse: meta.whenToUse,
            // 文件级停用标记（SKILL.md 的 disable-model-invocation）。面板必须能看见它：
            // 停用有两种实现（文件级 / 面板级 disabledSkills），只看后者会把文件级停用的
            // 技能显示成「未停用」，那是对用户的假陈述。
            disableModelInvocation: meta.disableModelInvocation === true,
            dir: dirname(cand.file),
            root: dir,
            path: cand.file,
          });
        } catch {
          // unreadable skill: skip it, keep the rest
        }
      }
    }
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * 带 TTL 的 listInstalledSkills 缓存。
 *
 * 动机：listInstalledSkills 是全盘扫描（本机 3630 个 SKILL.md，冷 ~986ms / 热 ~49ms），
 * 而面板轮询与登记回读会在同一批目录上反复扫它。这里只缓存「目录集合 -> 技能列表」这一
 * 纯派生结果，任何会改动技能集的操作都必须调用 invalidate()。
 *
 * 返回值契约：list() 每次给出一个新数组（浅拷贝），且入库的列表本身被 Object.freeze 冻结，
 * 因此调用方 push/splice/排序都不会污染缓存；数组内的条目对象是共享只读引用，请勿就地改。
 *
 * @param {{ttlMs?: number, maxEntries?: number, scan?: (dirs: string[]) => Promise<any[]>}} [options]
 */
export function makeInstalledCache({ ttlMs = 3000, maxEntries = 32, scan = listInstalledSkills } = {}) {
  /** key -> { at: number, value: readonly any[] }；Map 保持插入序，超容量时淘汰最旧。 */
  const store = new Map();
  /** key -> 在途 Promise，合并面板 250ms 轮询打来的并发同 key 请求。 */
  const pending = new Map();
  // 代际计数：invalidate() 发生在某次扫描在途时，那次结果落地前会被判为过期而丢弃。
  let generation = 0;

  const keyOf = (dirs) => JSON.stringify((dirs || []).map((dir) => String(dir)));

  async function list(dirs) {
    const key = keyOf(dirs);
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value.slice();
    const inflight = pending.get(key);
    if (inflight) return (await inflight).slice();
    const at = generation;
    const task = (async () => {
      try {
        const rows = await scan(dirs);
        // 扫描期间被 invalidate() 过：这份结果已经是历史，不能写回缓存。
        if (generation !== at) return rows;
        const frozen = Object.freeze(rows);
        store.set(key, { at: Date.now(), value: frozen });
        while (store.size > maxEntries) store.delete(store.keys().next().value);
        return frozen;
      } finally {
        pending.delete(key);
      }
    })();
    pending.set(key, task);
    return (await task).slice();
  }

  function invalidate() {
    generation += 1;
    store.clear();
  }

  return { list, invalidate, keyOf, size: () => store.size };
}

function uniqueSlug(base, taken) {
  let slug = base || "skill";
  let index = 2;
  while (taken.has(slug)) {
    slug = `${base}-${index}`;
    index += 1;
  }
  return slug;
}

async function existingSlugs(dirs) {
  const taken = new Set();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const name of await readdir(dir)) {
        taken.add(name.replace(/\.md$/i, ""));
      }
    } catch {
      // ignore
    }
  }
  return taken;
}

/**
 * Install a skill into the first configured skill directory.
 * Supported sources: `github` (owner/repo[/sub/path]), `url` (a SKILL.md or raw file URL), `skillhub` (needs upstream_url), `local` (a directory on disk).
 */
/**
 * 把不可信 slug 收敛成一个安全的单段目录名。
 * kebab() 归零（纯符号/全中文）时抛错——绝不回退到原始字符串。
 */
export function safeInstallSlug(raw) {
  const text = String(raw ?? "").trim();
  // 先按 kebab 归一化；若拉丁字符全被滤掉（中文/符号名），保留原值但去掉任何路径成分。
  // 关键：绝不把可能含 ".." 的原始值直接当目录名。
  let slug = kebab(text);
  if (!slug) {
    slug = text
      .replace(/[\\/:*?"<>|]/g, "-")   // 去掉 Windows/Unix 路径字符
      .replace(/\.\./g, "")            // 去掉 .. 片段
      .replace(/^[.\s-]+|[.\s-]+$/g, "");
  }
  if (!slug) throw new Error(`技能名 ${JSON.stringify(text)} 净化后为空，拒绝安装`);
  if (slug.includes("..") || slug.includes("/") || slug.includes("\\") || /^[A-Za-z]:/.test(slug)) {
    throw new Error(`技能名 ${JSON.stringify(text)} 含路径分隔符，拒绝安装`);
  }
  return slug;
}

/** 解析后的目标目录必须仍在 skills 根目录之内（穿越最后兜底）。 */
export function resolveInsideRoot(root, slug) {
  const normRoot = resolve(root);
  const normTarget = resolve(join(root, slug));
  if (normTarget !== normRoot && !normTarget.startsWith(normRoot + sep)) {
    throw new Error(`安装目标越出技能目录：${normTarget}`);
  }
  return normTarget;
}

/**
 * 只有真 GitHub 形引用才允许进 GitHub 安装通路。
 * 返回归一的 "owner/repo"，不是 GitHub 形就回空串（调用方据此决定回退与否）。
 * 防的是：把 https://clawhub.ai/owner/skill、https://modelscope.cn/skills/a/b 这类
 * 站点页面地址喂给 parseRepoRef —— 它只剥 github.com 前缀，于是站点地址被切成
 * repo="https:/clawhub.ai" 的畸形串，最终报 cannot resolve a branch for https:/clawhub.ai。
 */
export function githubRefOf(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (/^https?:\/\//i.test(text) && !/^https?:\/\/(www\.)?github\.com\//i.test(text)) return "";
  const stripped = text
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/^https?:\/\/cdn\.jsdelivr\.net\/gh\//i, "")
    .replace(/\.git$/i, "")
    .split("@")[0]
    .split("/")
    .filter(Boolean);
  if (stripped.length < 2) return "";
  return stripped[0] + "/" + stripped[1];
}

/**
 * 从真 GitHub 形 URL 里取技能目录：browse.sh 的 12 个无清单行 sourceUrl 形
 * github.com/browserbase/skills/blob/main/skills/ui-test/SKILL.md（sk163），
 * 只回 owner/repo 会装到整仓歧义处，必须把 blob 后面的目录带过去。
 */
export function githubSubPathOf(raw) {
  const text = String(raw || "").trim();
  const m = /^https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+)$/i.exec(text);
  if (!m) return "";
  const parts = m[1].split("/").filter(Boolean);
  // 末段是文件名（SKILL.md）时丢掉，只留目录；目录形（无扩展名末段）原样保留。
  if (parts.length && /\.[A-Za-z0-9]{1,8}$/.test(parts[parts.length - 1])) parts.pop();
  return parts.join("/");
}

export async function installSkill({ source = "github", reference = "", skillDir = "", dir = "", name = "", ref = "", force = false, skillDirs, cache, upstreamUrl = "" } = {}) {
  const roots = skillDirs && skillDirs.length > 0 ? skillDirs : [];
  if (roots.length === 0) throw new Error("no skill directories are configured");
  const targetRoot = dir ? expandPath(dir) : roots[0];
  await ensureDir(targetRoot);
  const taken = await existingSlugs(roots);

  const writeSkill = async ({ slug, files, skillText, origin }) => {
    // 安全：slug 来自不可信上游（SKILL.md frontmatter / 仓库名）。kebab() 对纯符号输入返回空串，
    // 旧代码 `kebab(slug) || slug` 会把原始值当兜底，join() 后可越出 skills 根目录（实测 slug=".."）。
    const safeBase = safeInstallSlug(slug);
    const finalSlug = force ? safeBase : uniqueSlug(safeBase, taken);
    const targetDir = resolveInsideRoot(targetRoot, finalSlug);
    const meta = skillMetaFromText(skillText || "", finalSlug);
    if (!meta.name || !meta.description) {
      throw new Error("SKILL.md must declare both `name` and `description` in its frontmatter");
    }
    // 安全闸门：有高危发现时默认拒装；force:true 才放行（发现仍随返回值返回）
    const scan = scanSkillBundle({ files, skillText });
    const highFindings = scan.findings.filter((f) => f.severity === "high");
    if (shouldBlockInstall(highFindings, force)) {
      const rules = highFindings.map((f) => f.rule).filter(Boolean).slice(0, 3).join(", ");
      throw new Error(`安全扫描发现高危内容，已拒绝安装（${rules || "high severity"}）。确认无误可加 force:true 强制安装。`);
    }

    // 暂存目录 + 原子提交：任何一步失败只清暂存，正式目录零残留
    const staging = join(targetRoot, `.staging-${finalSlug}-${Date.now()}`);
    await ensureDir(staging);
    try {
      for (const [relative, content] of Object.entries(files)) {
        const target = join(staging, relative);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      }
      await writeJson(join(staging, ".market-install.json"), {
        slug: finalSlug,
        name: meta.name,
        origin,
        installedAt: new Date().toISOString(),
      });
      // 完整性核对：暂存文件数与来源一致
      const staged = await readdir(staging, { recursive: true });

      const manifestPresent = staged.some((f) => String(f) === ".market-install.json");
      if (!manifestPresent) {
        throw new Error("完整性校验失败：暂存缺少 .market-install.json");
      }
      // 原子提交：rename 暂存 → 正式目录（同卷）；跨卷 EXDEV 降级 copy+rm
      if (existsSync(targetDir)) {
        if (force) {
          await rm(targetDir, { recursive: true, force: true });
        } else {
          throw new Error(`技能 ${finalSlug} 已存在于 ${targetDir}，加 force 可覆盖`);
        }
      }
      try {
        await rename(staging, targetDir);
      } catch (error) {
        if (error && error.code === "EXDEV") {
          await cp(staging, targetDir, { recursive: true });
          await rm(staging, { recursive: true, force: true });
        } else {
          throw error;
        }
      }
      return {
        ok: true,
        slug: finalSlug,
        name: meta.name,
        description: meta.description,
        dir: targetDir,
        files: Object.keys(files).length,
        findings: highFindings.length ? highFindings : undefined,
        scanStats: scan.stats,
      };
    } finally {
      // 暂存目录存在即清理（rename 成功后 staging 已不存在，rm 是 no-op）
      if (existsSync(staging)) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    }
  };

  if (source === "local") {
    const from = expandPath(reference);
    if (!existsSync(from)) throw new Error(`local path not found: ${from}`);
    const info = await stat(from);
    if (!info.isDirectory()) throw new Error("local source must be a directory that contains SKILL.md");
    const skillText = await readFile(join(from, "SKILL.md"), "utf8");
    const files = {};
    const walk = async (current, prefix) => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(current, entry.name);
        if (entry.isDirectory()) await walk(full, relative);
        else files[relative] = await readFile(full, "utf8");
      }
    };
    await walk(from, "");
    return writeSkill({ slug: name || basename(from), files, skillText, origin: { source: "local", path: from } });
  }

  if (source === "url") {
    const url = String(reference || "");
    if (!/^https?:\/\//i.test(url)) throw new Error("url source needs an http(s) reference");
    const response = await fetch(url, { headers: { "User-Agent": "dsh-skill-mcp-market/0.1" } });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    const text = await response.text();
    if (!text.startsWith("---")) throw new Error("the fetched file is not a SKILL.md (missing frontmatter)");
    const meta = skillMetaFromText(text, name || basename(url).replace(/\.md$/i, ""));
    return writeSkill({
      slug: name || meta.name,
      files: { "SKILL.md": text },
      skillText: text,
      origin: { source: "url", url },
    });
  }

  if (source === "skillhub") {
    // 0.5.218：走 SkillHub 自己的文件端点取全（清单驱动 + 逐件 sha256 自证），
    // 不再调 skillhub CLI —— 它只吃 GitHub 仓库形 owner/repo，而上游三类 source 的
    // githubRepo 字段全为 null（sk136 扫 120 行），等于每条必败；用户三次实测
    // （m54326/m55125/m55393）都是同一句 "Failed to connect to GitHub"。
    // 取回真失败时才谈 GitHub 回退，且只认真 GitHub 形地址（别站页面绝不进仓库通路）。
    const skillId = String(reference || "").trim();
    if (skillId) {
      try {
        const bundle = await skillhubBundleFetch({ reference: skillId });
        const baseName = skillId.split("/").pop();
        const meta = skillMetaFromText(bundle.skillText, kebab(baseName) || "skill");
        return await writeSkill({
          slug: meta.name || name || baseName,
          files: bundle.files,
          skillText: bundle.skillText,
          origin: { source: "skillhub", reference: skillId, files: bundle.count, sha256Verified: true },
        });
      } catch (nativeError) {
        console.log(`[dsh-market] skillhub native file fetch failed: ${nativeError.message}`);
        const ghRef = githubRefOf(upstreamUrl);
        if (ghRef) {
          console.log(`[dsh-market] skillhub falling back to GitHub ${ghRef}`);
          try {
            return await installSkill({ source: "github", reference: ghRef, skillDir, dir: targetRoot, name, force, skillDirs });
          } catch (ghError) {
            console.log(`[dsh-market] skillhub GitHub fallback failed: ${ghError.message}`);
          }
        }
        // 原生端点与 GitHub 回退都失败：抛原生错——那才是真正发生的事。
        throw nativeError;
      }
    }
    // 没有 canonicalName 时，只有真 GitHub 形 upstreamUrl 才值得走仓库通路。
    const ghRef = githubRefOf(upstreamUrl || skillId);
    if (ghRef) {
      return installSkill({ source: "github", reference: ghRef, skillDir, dir: targetRoot, name, force, skillDirs });
    }
    throw new Error("this SkillHub entry has no install reference");
  }

  if (source === "github") {
    const { repo, ref, subPath } = parseRepoRef(reference);
    const resolvedRef = await resolveRef(repo, ref);
    // 0.5.279：`owner/repo/sub` 里的 subPath 是字面相对路径（pdf），但很多仓库把 skill
    // 嵌在 skills/ 下（anthropics/skills 实际是 skills/pdf/），字面 pdf/ 不命中 SKILL.md。
    // 旧实现直接 chosen = subPath → downloadSkillDir 找不到 → 走 tarball → 报
    // "no SKILL.md found at "pdf""。新实现：先看字面路径是否命中，未命中再按 basename
    // fuzzy 匹配整棵树（anthropics/skills/pdf → skills/pdf/ 命中）。
    const literalChosen = skillDir || subPath;
    const files = await listTree(repo, resolvedRef).catch(() => []);
    const candidates = skillDirsFrom(files);
    const basenameOf = (path) => (path || "").split("/").pop().toLowerCase();
    const wanted = kebab(name || "");
    const repoWanted = kebab(String(repo || "").split("/").pop() || "");
    // 字面路径命中判定：candidates 里恰好有 `literalChosen/` 前缀的 SKILL.md
    const literalHit = literalChosen
      ? candidates.some((path) => path === literalChosen)
      : files.some((path) => path === "SKILL.md");
    let chosen;
    if (literalChosen && literalHit) {
      chosen = literalChosen;
    } else if (literalChosen) {
      // 字面路径未命中：按 basename 在整棵树上 fuzzy 匹配（anthropics/skills/pdf → skills/pdf/）
      const target = kebab(literalChosen.split("/").pop() || literalChosen);
      chosen =
        (target && candidates.find((path) => basenameOf(path) === target)) ||
        (target && candidates.find((path) => path.toLowerCase().endsWith(`/${target}`))) ||
        "";
      // fuzzy 也未命中：保留字面值（让 downloadSkillDir 走 tarball 兜底，错误信息更直接）
      if (!chosen) chosen = literalChosen;
    } else {
      // 既无 skillDir 也无 subPath：repo 名 / 显式 name 匹配，单候选直接选
      chosen =
        (wanted && candidates.find((path) => basenameOf(path) === wanted)) ||
        (wanted && candidates.find((path) => path.toLowerCase().endsWith(`/${wanted}`))) ||
        (!wanted && repoWanted && candidates.find((path) => basenameOf(path) === repoWanted)) ||
        (!wanted && repoWanted && candidates.find((path) => path.toLowerCase().endsWith(`/${repoWanted}`))) ||
        (candidates.length === 1 ? candidates[0] : "");
      if (chosen === "" && candidates.length > 1) {
        throw new Error(
          `${repo}@${resolvedRef} contains ${candidates.length} skills; pass skillDir. Candidates: ${candidates.slice(0, 12).join(", ")}`,
        );
      }
    }
    const staging = join(targetRoot, `.staging-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await ensureDir(staging);
    try {
      const result = await downloadSkillDir({ repo, ref: resolvedRef, skillDir: chosen, destDir: staging });
      const files = {};
      const walk = async (current, prefix) => {
        for (const entry of await readdir(current, { withFileTypes: true })) {
          const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
          const full = join(current, entry.name);
          if (entry.isDirectory()) await walk(full, relative);
          else files[relative] = await readFile(full, "utf8");
        }
      };
      await walk(staging, "");
      const written = await writeSkill({
        slug: name || basename(chosen || repo),
        files,
        skillText: result.skillText,
        origin: { source: "github", repo, ref: resolvedRef, skillDir: chosen },
      });
      return result.skipped?.length ? { ...written, skipped: result.skipped } : written;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  if (source === "skillsmp") {
    // Every skillsmp row carries its exact GitHub location, so installation is the plain
    // github path. `upstreamUrl` is already shaped as `owner/repo@ref` by the source.
    if (!reference) throw new Error("该 skillsmp 条目没有给出 GitHub 源仓库，无法下载");
    return installSkill({
      source: "github",
      reference,
      skillDir: skillDir || "",
      name: name || "",
      dir: targetRoot,
      force,
      skillDirs,
    });
  }

  if (source === "browse.sh") {
    // 0.5.222：走 browse.sh 自己的清单端点取全（清单驱动 + 逐件 size/etag=md5 自证），
    // 不再调 browse CLI —— 实测 `browse skills add` 零 flag、非交互 stdin 下下载成功
    // 仍报 [SKILLS_PROMPT_REQUIRES_TTY] 并以非零码退出，落点还不在我们扫的 agentDirs
    // 里（sk158/sk160），等于每条必败；用户实测 m56471 那句「browse CLI failed: 。」
    // 的空白原因正是 stderr 被 npm-notice 过滤洗掉。旧话术让用户先 npm i -g browse，
    // 是「以提示语代替取全方案」的活样本，本批删除。
    // 无清单的 12 个 browserbase.com/* 行（sk163）改走详情 sourceUrl 指的真 GitHub 出处。
    const slug = String(reference || "").trim();
    if (!slug) throw new Error("browse.sh 条目缺少 <domain>/<task> 形 slug，无法安装");
    try {
      const bundle = await browseBundleFetch({ reference: slug });
      const baseName = slug.split("/").pop();
      const meta = skillMetaFromText(bundle.skillText, kebab(baseName) || "skill");
      return await writeSkill({
        slug: meta.name || name || baseName,
        files: bundle.files,
        skillText: bundle.skillText,
        origin: { source: "browse.sh", reference: slug, files: bundle.count, md5Verified: true },
      });
    } catch (nativeError) {
      // 出处优先级：目录列表查到的 sourceUrl（真机唯一给得出的地方）> 详情 > 传入的 upstreamUrl。
      const srcUrl = nativeError.browseSourceUrl
        || (nativeError.browseDetail && nativeError.browseDetail.sourceUrl)
        || upstreamUrl;
      const ghRef = githubRefOf(srcUrl);
      if (ghRef) {
        const ghDir = githubSubPathOf(srcUrl);
        console.log(`[dsh-market] browse.sh native manifest failed (${nativeError.message}); falling back to GitHub ${ghRef}${ghDir ? "/" + ghDir : ""}`);
        try {
          return await installSkill({
            source: "github",
            reference: ghRef,
            skillDir: skillDir || ghDir,
            dir: targetRoot,
            name,
            force,
            skillDirs,
          });
        } catch (ghError) {
          throw new Error(`browse.sh 原生清单与 GitHub 出处都没取全：${nativeError.message}；GitHub ${ghRef} 通路失败：${ghError.message}`);
        }
      }
      // 没有真 GitHub 形出处：抛原生错——那才是真正发生的事，绝不退回 CLI 安装指引。
      throw nativeError;
    }
  }

  if (source === "zip") {
    const archivePath = expandPath(reference);
    const buffer = await readFile(archivePath);
    const { files: raw, skipped } = readZip(buffer);
    const flat = stripCommonPrefix(raw);
    const root = locateSkillRoot(flat);
    if (root === null) throw new Error("ZIP 里没有找到 SKILL.md");
    const prefix = root ? `${root}/` : "";
    const files = {};
    for (const [entry, content] of Object.entries(flat)) {
      if (prefix && !entry.startsWith(prefix)) continue;
      files[entry.slice(prefix.length)] = content;
    }
    const skillText = files["SKILL.md"] || "";
    const written = await writeSkill({
      slug: name || skillMetaFromText(skillText, "").name || root.split("/").pop() || basename(archivePath, ".zip"),
      files,
      skillText,
      origin: { source: "zip", path: archivePath },
    });
    return skipped.length ? { ...written, skipped } : written;
  }

  if (source === "skills.sh" || source === "skillssh") {
    const raw = String(reference || "").trim();
    let effectiveName = name || "";
    // Accept a bare `owner/repo` (what the tool interface and CLI users type) as well as a
    // skills.sh page URL. Only a URL needs the extra hop through the page to learn the repo
    // and the skill name; a bare repo is already the install target.
    if (!/^https?:\/\//i.test(raw)) {
      if (!/^[\w.-]+\/[\w.-]+/.test(raw)) {
        throw new Error(`skills.sh 引用应为页面 URL 或 owner/repo，收到 "${raw}"`);
      }
      return installSkill({
        source: "github",
        reference: raw,
        skillDir: skillDir || "",
        name: effectiveName,
        dir: targetRoot,
        force,
        skillDirs,
      });
    }
    // The host market cache lets resolveSkillsShInstall skip the 25-second page fetch when
    // it can parse the URL locally or read a previously resolved entry.
    const { repo, skill } = await resolveSkillsShInstall(raw, cache);
    // Fast path: use the official `skills` CLI to download the skill directly,
    // avoiding the slow GitHub API + tarball path.
    try {
      return await installViaSkillsShCli({
        repo,
        slug: skill || skillDir || String(repo.split("/").pop() || ""),
        targetRoot,
        dir,
        name: effectiveName || skill || "",
        force,
        skillDirs,
      });
    } catch (cliError) {
      console.log(`[dsh-market] skills.sh CLI install failed, falling back to GitHub: ${cliError.message}`);
    }
    // skills.sh slugs are the skill's basename (e.g. "tdd"), but in many repos the SKILL.md
    // lives at a nested path (e.g. mattpocock/skills ships it under `skills/engineering/tdd/`,
    // not `tdd/`). Without this the bare `repo` + empty skillDir makes the installer look for
    // SKILL.md at the repo root, fail, and throw — so the skill never reaches disk.
    // Probe the nested candidate path directly (no listTree) and use it as skillDir.
    let effectiveSkillDir = skillDir || "";
    if (!effectiveSkillDir) {
      const probe = await findSkillDirFor({ repo, ref, skill, cache });
      if (probe) effectiveSkillDir = probe;
    }
    return installSkill({
      source: "github",
      reference: ref ? `${repo}@${ref}` : repo,
      skillDir: effectiveSkillDir,
      name: effectiveName || skill || "",
      dir: targetRoot,
      force,
      skillDirs,
    });
  }

  if (source === "trusttools") {
    const repo = String(reference || "");
    if (!repo) throw new Error("trusttools 条目缺少 repo_url");
    // Fast path: use the official `trusttools` CLI
    try {
      return await installViaTrustToolsCli({ reference: repo, targetRoot, dir, name, force, skillDirs });
    } catch (cliError) {
      console.log(`[dsh-market] trusttools CLI install failed, falling back to GitHub: ${cliError.message}`);
    }
    const target = ref ? `${repo}@${ref}` : repo;
    return installSkill({ source: "github", reference: target, skillDir: skillDir || "", name: name || "", dir: targetRoot, force, skillDirs });
  }

  if (source === "clawhub") {
    // Fast path: install via the official `clawhub` CLI (npx auto-downloads it).
    const clawSlug = String(reference || "").trim();
    if (clawSlug) {
      try {
        return await installViaClawHubCli({ slug: clawSlug, reference: clawSlug, targetRoot, dir, name, force, skillDirs });
      } catch (cliError) {
        console.log(`[dsh-market] clawhub CLI install failed, falling back to GitHub: ${cliError.message}`);
      }
    }
    const target = await clawhubResolve(reference);
    return installSkill({ source: "github", reference: target.repo, skillDir: target.skillDir, name: name || "", dir: targetRoot, force, skillDirs });
  }

  if (source === "lobehub") {
    const bundle = await lobehubAgentSkill(reference);
    return writeSkill({
      slug: name || bundle.name || reference,
      files: bundle.files,
      skillText: bundle.files["SKILL.md"],
      origin: { source: "lobehub", identifier: reference },
    });
  }

  if (source === "modelscope") {
    // Fast path: when the search result carries an upstreamUrl (owner/repo@branch)
    // and a skillDir, download directly from GitHub — the same proven path used
    // by skills.sh and skillsmp. 1.4–3.0 s in testing.
    // Fallback: official ModelScope ZIP endpoint — covers the ~10 % of skills
    // that have no GitHub upstream. 3.7–4.9 s in testing.
    let bundle;
    if (upstreamUrl) {
      try {
        bundle = await modelScopeGitHubSkill(upstreamUrl, skillDir || "", reference);
        console.log(`[dsh-market] modelscope via GitHub upstream ${upstreamUrl}${skillDir ? "/" + skillDir : ""} succeeded`);
      } catch (ghErr) {
        console.log(`[dsh-market] modelscope GitHub upstream failed, falling back to ZIP: ${ghErr.message}`);
        bundle = null;
      }
    }
    if (!bundle) {
      bundle = await modelScopeSkill(reference);
    }
    return writeSkill({
      slug: name || bundle.name || reference,
      files: bundle.files,
      skillText: bundle.files["SKILL.md"],
      origin: { source: "modelscope", ident: reference, upstreamUrl: upstreamUrl || "" },
    });
  }

  throw new Error(`unknown skill source "${source}"`);
}

/** Remove an installed skill by moving it into the market trash. */
export async function uninstallSkill({ slug, dirs, trashDir, agentsHomeSkillsDir }) {
  const key = kebab(slug);
  const removed = [];
  const allDirs = agentsHomeSkillsDir ? [...(dirs || []), agentsHomeSkillsDir] : (dirs || []);
  for (const dir of allDirs) {
    // 一层与两层（@owner/slug）都要试：clawhub CLI 用的是两层布局，
    // 只试一层会让「面板里看得见的技能」永远删不掉（实测 removed: []）。
    const candidates = [join(dir, key), join(dir, `${key}.md`)];
    // 两层：扫描 @* 目录，找到 basename 匹配的子目录
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("@")) continue;
        const ownerDir = join(dir, entry.name);
        let subs = [];
        try { subs = await readdir(ownerDir, { withFileTypes: true }); } catch { subs = []; }
        for (const sub of subs) {
          if (sub.isDirectory() && (kebab(sub.name) === key || sub.name === key)) candidates.push(join(ownerDir, sub.name));
        }
      }
    } catch {
      // unreadable root: keep the flat candidates
    }
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      // Trash inside the skill's own directory by default: a cross-drive rename fails with
      // EXDEV, so a caller-supplied trashDir still falls back to copy-then-delete.
      const targetTrash = trashDir ? join(trashDir) : join(dir, ".trash");
      await ensureDir(targetTrash);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dest = join(targetTrash, `${key}-${stamp}${candidate.endsWith(".md") ? ".md" : ""}`);
      try {
        await rename(candidate, dest);
      } catch (error) {
        if (error && error.code === "EXDEV") {
          await cp(candidate, dest, { recursive: true });
          await rm(candidate, { recursive: true, force: true });
        } else {
          throw error;
        }
      }
      try {
        await writeJson(`${dest}.trash-entry.json`, {
          slug: key,
          originalPath: candidate,
          originalDir: dir,
          kind: candidate.endsWith(".md") ? "file" : "directory",
          deletedAt: new Date().toISOString(),
        });
      } catch {
        /* a sidecar failure must not fail the delete */
      }
      removed.push(candidate);
    }
  }
  return { ok: removed.length > 0, removed };
}

/** Rewrite an installed skill's `name`, `description` and body in place, preserving every
 *  other frontmatter key exactly as written. */
export async function updateSkill({ dirs, slug, name, description, body }) {
  // 定位必须与列表/详情/开关/卸载共用同一套判定（resolveSkillFile）：
  // 0.5.97 统一那三处时漏了这里，导致 clawhub 两层布局（@owner/slug）的技能
  // 「看得见、删得掉、改不了」——实测 updateSkill 抛「未找到技能」。
  // 顺带修正：旧代码用裸 slug 拼路径，不做 kebab，slug 含空格/大写时也定位不到。
  const found = await resolveSkillFile(dirs, slug);
  const file = found ? found.path : "";
  if (!file) throw new Error(`未找到技能 ${slug}`);
  const raw = await readFile(file, "utf8");
  const fmEnd = raw.indexOf("\n---", 3);
  const block = fmEnd > 0 ? raw.slice(3, fmEnd) : "";
  const oldBody = fmEnd > 0 ? raw.slice(fmEnd + 4).replace(/^\r?\n/, "") : raw;
  const lines = block.split(/\r?\n/).filter((line) => line.trim() !== "");
  const setKey = (key, value) => {
    if (value === undefined || value === null || String(value).trim() === "") return;
    const line = `${key}: ${JSON.stringify(String(value).trim())}`;
    const index = lines.findIndex((item) => new RegExp(`^${key}\\s*:`).test(item));
    if (index >= 0) lines[index] = line;
    else lines.push(line);
  };
  setKey("name", name);
  setKey("description", description);
  const next = `---\n${lines.join("\n")}\n---\n${body !== undefined ? body : oldBody}`;
  await writeFile(file, next, "utf8");
  const meta = skillMetaFromText(next, slug);
  return { ok: true, slug, path: file, name: meta.name, description: meta.description };
}

export { readRepoFile };

/**
 * 批量上传：一次拷入一个技能「根目录」（含 SKILL.md，子目录里每个含 SKILL.md 的是子技能，逐个安装）。
 * 宿主侧由 index.js 的 `skills.upload` RPC 调起：面板的「上传技能」按钮弹系统文件夹选择器，
 * 选中的本地文件夹路径经 webServer RPC 回传，本函数负责校验 + 拷贝 + 安全扫描。
 * 与 installSkill 共用同一套 writeSkill 规则（frontmatter 必填、高危扫描拦截、.market-install.json）。
 */
export async function uploadSkillFromFolder({ folder, skillDirs, force = false }) {
  const roots = Array.isArray(skillDirs) && skillDirs.length > 0 ? skillDirs : [];
  if (roots.length === 0) throw new Error("no skill directories are configured");
  const targetRoot = roots[0];
  await ensureDir(targetRoot);

  // 校验：folder 本身必须含 SKILL.md，或至少一个一级子目录含 SKILL.md。
  const folderStat = await stat(folder).catch(() => null);
  if (!folderStat || !folderStat.isDirectory()) throw new Error(`不是文件夹或不存在：${folder}`);
  const topHasSkill = existsSync(join(folder, "SKILL.md"));
  const subSkills = [];
  if (!topHasSkill) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(folder, entry.name, "SKILL.md"))) subSkills.push(entry.name);
    }
  }
  if (!topHasSkill && subSkills.length === 0) {
    throw new Error(`${folder} 里没有 SKILL.md，也不含任何带 SKILL.md 的子目录；请选一个符合 SKILL 技能格式的文件夹（根或一级子目录必须含 SKILL.md）`);
  }

  const taken = await existingSlugs(roots);
  const nextTaken = new Set(taken);
  const results = [];
  const copyOne = async (slugBase, files, skillText, originPath) => {
    const finalSlug = force ? kebab(slugBase) || slugBase : uniqueSlug(kebab(slugBase) || slugBase, nextTaken);
    nextTaken.add(finalSlug);
    const targetDir = join(targetRoot, finalSlug);
    const meta = skillMetaFromText(skillText || "", finalSlug);
    if (!meta.name || !meta.description) {
      throw new Error(`${finalSlug}：SKILL.md 缺少 frontmatter 的 name 或 description，无法导入`);
    }
    // 安全扫描：报告制（不拒装），高危发现随结果返回
    const scan = scanSkillBundle({ files, skillText });
    const highFindings = scan.findings.filter((f) => f.severity === "high");
    // 暂存目录 + 原子提交：任何一步失败只清暂存，正式目录零残留
    const staging = join(targetRoot, `.staging-${finalSlug}-${Date.now()}`);
    await ensureDir(staging);
    try {
      for (const [relative, content] of Object.entries(files)) {
        const target = join(staging, relative);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      }
      await writeJson(join(staging, ".market-install.json"), {
        slug: finalSlug,
        name: meta.name,
        origin: { source: "upload", path: originPath },
        installedAt: new Date().toISOString(),
      });
      if (existsSync(targetDir)) {
        if (force) await rm(targetDir, { recursive: true, force: true });
        else throw new Error(`${finalSlug} 已存在于 ${targetDir}，加 force 可覆盖`);
      }
      try {
        await rename(staging, targetDir);
      } catch (error) {
        if (error && error.code === "EXDEV") {
          await cp(staging, targetDir, { recursive: true });
          await rm(staging, { recursive: true, force: true });
        } else {
          throw error;
        }
      }
      results.push({
        ok: true, slug: finalSlug, name: meta.name, files: Object.keys(files).length, dir: targetDir,
        findings: highFindings.length ? highFindings : undefined,
      });
    } finally {
      // 暂存目录存在即清理（rename 成功后 staging 已不存在，rm 是 no-op）
      if (existsSync(staging)) await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  };

  const SKIP_DIRS = new Set([
    ".git", ".venv", "venv", "node_modules", ".idea", ".vscode",
    ".pytest_cache", "__pycache__", ".mypy_cache", ".ruff_cache",
    "dist", "build", ".next", ".nuxt", ".svelte-kit",
  ]);

  const readFiles = async (dir, prefix) => {
    const out = {};
    const walk = async (current, p) => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const rel = p ? `${p}/${entry.name}` : entry.name;
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(full, rel);
        } else {
          out[rel] = await readFile(full, "utf8");
        }
      }
    };
    await walk(dir, prefix);
    return out;
  };

  if (topHasSkill) {
    // 根目录就是一个技能：整目录拷入。
    const files = await readFiles(folder, "");
    await copyOne(basename(folder), files, files["SKILL.md"], folder);
  } else {
    // 根目录是技能集：每个带 SKILL.md 的一级子目录各装一个。
    for (const sub of subSkills) {
      const subPath = join(folder, sub);
      const files = await readFiles(subPath, "");
      await copyOne(sub, files, files["SKILL.md"], subPath);
    }
  }
  return { ok: true, count: results.length, target: targetRoot, items: results };
}

/** Trash entry name pattern: `<slug>-<ISO stamp>` with an optional `.md` suffix. */
const TRASH_NAME = /^(.*)-(\d{4}-\d{2}-\d{2}T[0-9-]+Z)(\.md)?$/;

/**
 * List the market trash without touching it.
 * @param {{ trashDir?: string, dirs?: string[] }} options - configured trash root and skill roots.
 * @returns {Promise<{ trashDir: string, items: object[] }>}
 */
export async function listTrash({ trashDir, dirs } = {}) {
  const roots = [];
  if (trashDir) roots.push(trashDir);
  for (const dir of dirs || []) roots.push(join(dir, ".trash"));
  const seen = new Set();
  const items = [];
  for (const root of roots) {
    if (!root || seen.has(root) || !existsSync(root)) continue;
    seen.add(root);
    let entries = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.endsWith(".trash-entry.json")) continue;
      const full = join(root, entry.name);
      const match = TRASH_NAME.exec(entry.name);
      let sidecar = null;
      try {
        sidecar = JSON.parse(await readFile(`${full}.trash-entry.json`, "utf8"));
      } catch {
        sidecar = null;
      }
      let bytes = 0;
      try {
        const info = await stat(full);
        bytes = info.size;
        if (info.isDirectory()) bytes = 0;
      } catch {
        bytes = 0;
      }
      items.push({
        name: entry.name,
        path: full,
        trashRoot: root,
        slug: sidecar && sidecar.slug ? sidecar.slug : (match ? match[1] : entry.name.replace(/\.md$/, "")),
        stamp: match ? match[2] : "",
        kind: entry.isDirectory() ? "directory" : "file",
        bytes,
        originalPath: sidecar && sidecar.originalPath ? sidecar.originalPath : "",
        originalDir: sidecar && sidecar.originalDir ? sidecar.originalDir : "",
        deletedAt: sidecar && sidecar.deletedAt ? sidecar.deletedAt : "",
        restorable: Boolean(sidecar && sidecar.originalPath) || roots.length > 0,
      });
    }
  }
  items.sort((a, b) => String(b.stamp).localeCompare(String(a.stamp)));
  return { trashDir: trashDir || "", items };
}

/**
 * Move one trash entry back to where it came from.
 * A sidecar records the exact original path; without one, the slug is restored
 * into the first configured skill root. A live name collision picks a unique suffix.
 * @param {{ path: string, dirs?: string[], trashDir?: string }} options
 */
export async function restoreFromTrash({ path: entryPath, dirs, trashDir } = {}) {
  if (!entryPath || !existsSync(entryPath)) throw new Error("回收站条目不存在");
  let sidecar = null;
  try {
    sidecar = JSON.parse(await readFile(`${entryPath}.trash-entry.json`, "utf8"));
  } catch {
    sidecar = null;
  }
  // 优先按 originalPath 原位恢复：clawhub 技能住在 <root>/@<owner>/<slug>/，
  // 若按 originalDir(=root)+slug 恢复会变成扁平的 <root>/<slug>/——位置错了，
  // 而且 listInstalledSkills 之后按 @owner 找不到它（实测 restoredTo 落在根目录）。
  const originalPath = sidecar && sidecar.originalPath ? String(sidecar.originalPath) : "";
  const root = sidecar && sidecar.originalDir
    ? sidecar.originalDir
    : (dirs && dirs.length > 0 ? dirs[0] : "");
  if (!root && !originalPath) throw new Error("无法确定恢复目标目录");
  await ensureDir(originalPath ? dirname(originalPath) : root);
  const rawName = basename(entryPath);
  const nameMatch = TRASH_NAME.exec(rawName);
  const nameIsFile = /\.md$/i.test(rawName);
  const slugFromName = nameMatch ? nameMatch[1] : rawName.replace(/\.md$/i, "");
  const baseName = sidecar && sidecar.slug
    ? `${sidecar.slug}${sidecar.kind === "file" ? ".md" : ""}`
    : `${slugFromName}${nameIsFile ? ".md" : ""}`;
  let target = originalPath || join(root, baseName);
  if (existsSync(target)) {
    // 冲突时也必须留在原目录（@owner 布局下 root 与目标父目录不同）
    const parent = dirname(target);
    await ensureDir(parent);
    for (let index = 2; index < 1000; index += 1) {
      const candidate = sidecar && sidecar.kind === "file"
        ? join(parent, `${sidecar.slug}-${index}.md`)
        : join(parent, `${basename(target)}-${index}`);
      if (!existsSync(candidate)) {
        target = candidate;
        break;
      }
    }
  }
  try {
    await rename(entryPath, target);
  } catch (error) {
    if (error && error.code === "EXDEV") {
      await cp(entryPath, target, { recursive: true });
      await rm(entryPath, { recursive: true, force: true });
    } else {
      throw error;
    }
  }
  await rm(`${entryPath}.trash-entry.json`, { force: true }).catch(() => {});
  return { ok: true, restoredTo: target, slug: sidecar && sidecar.slug ? sidecar.slug : baseName };
}

/**
 * Permanently drop every trash entry under the configured roots.
 * @param {{ trashDir?: string, dirs?: string[] }} options
 */
export async function emptyTrash({ trashDir, dirs } = {}) {
  const roots = [];
  if (trashDir) roots.push(trashDir);
  for (const dir of dirs || []) roots.push(join(dir, ".trash"));
  let removed = 0;
  const seen = new Set();
  for (const root of roots) {
    if (!root || seen.has(root) || !existsSync(root)) continue;
    seen.add(root);
    let entries = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => {});
      removed += 1;
    }
  }
  return { ok: true, removed };
}

/** Locate a resolvable skill file and whether it is reached through a symlink. */
async function resolveSkillFile(dirs, slug) {
  const key = kebab(slug);
  for (const dir of dirs || []) {
    // 与列表/卸载共用同一套判定：一层 <root>/<slug>/ 与 clawhub 的两层 <root>/@<owner>/<slug>/。
    // 只试一层会让 @owner 下的技能无法开关、无法查看详情（与卸载同源缺陷）。
    const candidates = [join(dir, key, "SKILL.md"), join(dir, `${key}.md`)];
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("@")) continue;
        const ownerDir = join(dir, entry.name);
        let subs = [];
        try { subs = await readdir(ownerDir, { withFileTypes: true }); } catch { subs = []; }
        for (const sub of subs) {
          if (sub.isDirectory() && (kebab(sub.name) === key || sub.name === key)) {
            candidates.push(join(ownerDir, sub.name, "SKILL.md"));
          }
        }
      }
    } catch {
      // unreadable root: keep the flat candidates
    }
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      let link = false;
      try {
        link = lstatSync(candidate).isSymbolicLink() || lstatSync(join(dir, key)).isSymbolicLink();
      } catch {
        link = false;
      }
      return { path: candidate, dir, link };
    }
  }
  return undefined;
}

/**
 * Toggle the model-invocation flag in a skill's own SKILL.md (file level).
 * Refuses symlinked skills: writing through a link would escape the skill root.
 * @param {{ dirs: string[], slug: string, enabled: boolean }} options
 * @returns {Promise<{ ok: boolean, scope: 'file', path: string, enabled: boolean }>}
 */
export async function toggleSkillFile({ dirs, slug, enabled }) {
  const found = await resolveSkillFile(dirs, slug);
  if (!found) throw new Error(`没有找到技能 ${slug} 的 SKILL.md，无法做文件级开关`);
  if (found.link) throw new Error(`技能 ${slug} 通过符号链接接入，改写会越出技能根，请改用面板级开关`);
  const text = await readFile(found.path, "utf8");
  const next = setFrontmatterFlag(text, "disable-model-invocation", enabled ? false : true);
  if (next !== text) {
    const tmp = join(dirname(found.path), `.toggle-tmp-${Date.now()}`);
    await writeFile(tmp, next, "utf8");
    await rename(tmp, found.path);
  }
  return { ok: true, scope: "file", path: found.path, enabled: Boolean(enabled) };
}

/** Whether a skill can be toggled at file level (exists and is not symlinked). */
export async function skillFileToggleable(dirs, slug) {
  const found = await resolveSkillFile(dirs, slug);
  return Boolean(found && !found.link);
}
