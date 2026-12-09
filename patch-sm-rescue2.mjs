import fs from 'node:fs';
const f = 'src/extra-sources.js';
let s = fs.readFileSync(f, 'utf8');
// Remove the rescue block that's after the try (3113-3132) — it's unreachable when extend throws
const oldBlock = `    // 0.5.308：纯浏览/纯分类且上游 403 时，先读本地目录（sitemap + 前缀累积的真实取回量）
    // 切片服务——目录够（>100 条）就不必走 403 收尾；不够才回落既有关门人话。
    if (!sort && cache) {
      const dirRows = await skillsMpCatalogRows(cache).catch(() => []);
      if (Array.isArray(dirRows) && dirRows.length > 100) {
        const start = (p - 1) * size;
        return {
          source: "skillsmp",
          items: dirRows.slice(start, start + size).map((raw) => skillsMpItemOf(raw, "")),
          total: dirRows.length,
          totalPages: Math.max(1, Math.ceil(dirRows.length / size)),
          hasMore: start + size < dirRows.length,
          serverFacet: false,
          facetUsed: "",
          windowed: true,
          catalogProgressive: true,
          hint: "skillsmp 本地目录共 " + dirRows.length.toLocaleString() + " 条（站点索引 + 前缀枚举累积中，翻页会继续往后取）",
        };
      }
    }
    // 0.5.273：旧浏览端点对匿名浏览已关闭`;
const newBlock = `    // 0.5.273：旧浏览端点对匿名浏览已关闭`;
if (s.includes(oldBlock)) {
  s = s.replace(oldBlock, newBlock);
  console.log('removed unreachable rescue block');
}
// Insert rescue inside the catch, after the HTML browse rescue
const anchor = `      if (!sort && (typeof fetchHtml === "function" || fetchJson === getJsonEscalating)) {
        const rescued = await searchSkillsMpHtmlBrowse({ page: p, pageSize: size, category: facet, cache, fetchHtml: fetchHtml || null, sort }).catch(() => null);
        if (rescued && rescued.items && rescued.items.length > 0) return rescued;
      }
      throw extendErr;`;
const insert = `      if (!sort && (typeof fetchHtml === "function" || fetchJson === getJsonEscalating)) {
        const rescued = await searchSkillsMpHtmlBrowse({ page: p, pageSize: size, category: facet, cache, fetchHtml: fetchHtml || null, sort }).catch(() => null);
        if (rescued && rescued.items && rescued.items.length > 0) return rescued;
      }
      // 0.5.308：纯浏览/纯分类且 extend 抛 403 时，读本地目录（sitemap + 前缀累积的真实取回量）
      // 切片服务——目录够（>100 条）就不必走 403 收尾；不够才回落既有关门人话。
      if (!sort) {
        const dirRows = await skillsMpCatalogRows(cache).catch(() => []);
        if (Array.isArray(dirRows) && dirRows.length > 100) {
          const start = (p - 1) * size;
          return {
            source: "skillsmp",
            items: dirRows.slice(start, start + size).map((raw) => skillsMpItemOf(raw, "")),
            total: dirRows.length,
            totalPages: Math.max(1, Math.ceil(dirRows.length / size)),
            hasMore: start + size < dirRows.length,
            serverFacet: false,
            facetUsed: "",
            windowed: true,
            catalogProgressive: true,
            hint: "skillsmp 本地目录共 " + dirRows.length.toLocaleString() + " 条（站点索引 + 前缀枚举累积中，翻页会继续往后取）",
          };
        }
      }
      throw extendErr;`;
if (s.includes(anchor)) {
  s = s.replace(anchor, insert);
  console.log('rescue inserted in catch block');
}
fs.writeFileSync(f, s);
console.log('patched');