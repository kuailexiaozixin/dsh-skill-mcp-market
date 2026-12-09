import fs from 'node:fs';
const f = 'src/extra-sources.js';
let s = fs.readFileSync(f, 'utf8');
const anchor = '    // 0.5.273：旧浏览端点对匿名浏览已关闭（extend 腿回 blocked）——出屏本地已取到的行，';
if (s.includes(anchor)) {
  s = s.replace(anchor, `    // 0.5.308：纯浏览/纯分类且上游 403 时，先读本地目录（sitemap + 前缀累积的真实取回量）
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
    // 0.5.273：旧浏览端点对匿名浏览已关闭（extend 腿回 blocked）——出屏本地已取到的行，`);
  fs.writeFileSync(f, s);
  console.log('rescue branch inserted before blocked');
} else {
  console.log('anchor missing');
}