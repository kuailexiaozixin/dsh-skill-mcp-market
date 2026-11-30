// 分类能力矩阵：哪个源的 handler 真能按 category 过滤，服务端逐类取数只认这张表。
// 形状与纪律照 src/sort-capability.js —— 唯一事实源，每一格都来自实测，不是设计稿。
// 改任何一格之前先重新实测：0.5.179 之前的名单（TAIL_CATEGORY_SOURCES）只说「能不能发」，
// 说不清「发了之后拿回来的是服务端筛的还是本地筛的」，而那才是 hint 口径与 tail 成员谓词的依据。

// 实测依据（2026-11-27 复核，探针 C:/Users/Public/dsh-scratch/probe180.mjs 可复跑）：
//   clawhub      上游 category 参数生效，行内 category 回显（src/clawhub.js 出参 facetUsed）→ declared
//   skillsmp     服务端按标签筛，出参 serverFacet:true + facetUsed → declared
//   trusttools   同 skillsmp 形状 → declared
//   lobehub      只有 serverFacet:true（无 facetUsed），仍是正证 → declared
//   skillhub     现网证实服务端真筛：cat="" total=241196；office-efficiency=14070、
//                dev-programming=23695；表外 slug 回 HTTP 400（上游自己校验词表，
//                所以「带类且行集自证」的声明不会为谎话背书）→ declared
//   modelscope   分类由本地词表过滤得出（可达集合内实测），服务端不参与 → local-filter
//   skills.sh    支持分类但理由从严（sk105/sk106/sk107，探针 C:/Users/Public/dsh-scratch/sk101/ 可复跑）：
//                ① 上游搜索 API 的十四个候选分类参数名（category/categories/tag/tags/topic/…
//                facetFilters/index）逐一实测全被无视（同 q 同 limit 头部逐位相同），行键
//                ["id","source","skillId","name","installs"] 里没有任何分类字段， facet 类端点全 404；
//                ② 页面上确有 8 值精选 topic 轴（react 6 / nextjs 7 / design 16 / mobile 6 /
//                agent-workflows 20 / databases 15 / testing 5 / marketing 21，合计 96 条，成员数=
//                单类页内链接数，七种分页参数与 RSC/flight 通路都不多给一条），但 96 条只覆盖
//                约 2 万条目录的 ~0.5% —— 是策展精选不是全量标注，按 local-filter 逐类筛会让
//                无标注的 19,900 条在每个 chip 下被静默丢掉（test-category-info-declaration
//                立的罪形）；③ 逐类调用等于把同一份全目录重取 N 次，白烧上游 ⇒ false
//                （「有精选轴」≠「有全量分类轴」，chip 口径只能吃全量轴）。
//   browse.sh    0.5.209 实测改判（sk99/sk99b，探针 C:/Users/Public/dsh-scratch/sk99 可复跑）：
//                每行自带真 category（479/479 非空、184 个不同值），上游不认 category/tags 参数
//                （四种带参请求全回同一份 479 行）、也没有词表端点（/api/categories 等 404）；
//                handler 加了 category 入参在整份目录（479 行一次给全）里本地筛 ⇒ local-filter，
//                与 modelscope 同形（数据源不同：那边靠词表映射，这边行内直读）。
// 缺表键一律按 false 处理（保守）：宁可计失败，也不把全目录当某一类塞进「其他」分类。

const CATEGORY_CAPABILITY = {
  // chipWindow：面板分类 chip 一次呈现多少个，0 = 完整呈现全部且不再合并「其他」。
  // tailExhaustive：逐类补取时是否把该类翻到尽头（取全），false = 每类只取一页（0.5.186）。
  // 两格依据 0.5.186 实测：skillsmp 词表 63 类（横拖条放得下）且窗外单类最大 155,772 条
  // （≈5.0 万页，永远取不全）；lobehub 词表 246 类（铺开读不动）但窗外合计仅 743 条
  // （217 次分页请求，实测单页 3.7~5.6s）⇒ 取全可行，取全后才配谈「其他」。
  "skills.sh": { supportsCategory: false, facetProof: "none", chipWindow: 32, tailExhaustive: false },
  "clawhub": { supportsCategory: true, facetProof: "declared", chipWindow: 32, tailExhaustive: true },
  "skillsmp": { supportsCategory: true, facetProof: "declared", chipWindow: 0, tailExhaustive: false },
  "trusttools": { supportsCategory: true, facetProof: "declared", chipWindow: 32, tailExhaustive: true },
  "browse.sh": { supportsCategory: true, facetProof: "local-filter", chipWindow: 32, tailExhaustive: true },
  "lobehub": { supportsCategory: true, facetProof: "declared", chipWindow: 32, tailExhaustive: true },
  "skillhub": { supportsCategory: true, facetProof: "declared", chipWindow: 32, tailExhaustive: true },
  "modelscope": { supportsCategory: true, facetProof: "local-filter", chipWindow: 32, tailExhaustive: true },
};

const norm = (source) => String(source == null ? "" : source).trim();

/** 该源能否按分类取数。表外源保守返回 false（unknown 不是 capability）。 */
export function categoryCapability(source) {
  const key = norm(source);
  const hit = Object.prototype.hasOwnProperty.call(CATEGORY_CAPABILITY, key)
    ? CATEGORY_CAPABILITY[key]
    : { supportsCategory: false, facetProof: "none" };
  return {
    source: key,
    supportsCategory: hit.supportsCategory === true,
    facetProof: hit.facetProof,
    known: Object.prototype.hasOwnProperty.call(CATEGORY_CAPABILITY, key),
  };
}

/** 有分类能力的源名单（按给定顺序）。tail 选源的唯一入口，禁止再抄第二份名单。 */
export function categoryCapableSources(names) {
  const list = Array.isArray(names) ? names : Object.keys(CATEGORY_CAPABILITY);
  return list.filter((name) => categoryCapability(name).supportsCategory);
}

/** 本地过滤源：合计口径与窗口封顶源不同，只能写在 hint 里（0.5.177 I6）。 */
export function isLocalFilterSource(source) {
  return categoryCapability(source).facetProof === "local-filter";
}

/** chip 窗口与逐类是否取全。表外源保守：窗口 32、不翻尽（unknown 不是 capability）。 */
export function categoryChipPolicy(source) {
  const key = norm(source);
  const hit = Object.prototype.hasOwnProperty.call(CATEGORY_CAPABILITY, key)
    ? CATEGORY_CAPABILITY[key]
    : {};
  return {
    source: key,
    chipWindow: Number.isFinite(Number(hit.chipWindow)) && Number(hit.chipWindow) >= 0 ? Number(hit.chipWindow) : 32,
    tailExhaustive: hit.tailExhaustive === true,
  };
}

/** 该源逐类补取是否翻到尽头（取全）。表外源按 false（保守）。 */
export function isTailExhaustiveSource(source) {
  return categoryChipPolicy(source).tailExhaustive === true;
}
