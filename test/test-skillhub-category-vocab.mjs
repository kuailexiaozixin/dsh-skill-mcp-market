#!/usr/bin/env node
// test-skillhub-category-vocab.mjs — skillhub 分类词表通道（0.5.204）。
//
// 正身（sk82/sk83/sk84 真上游取证，2026-11-30）：skillhub 是八个源里唯一「能力表声明
// supportsCategory:true、上游有权威分类端点、面板却没接」的源。
//   sk82-D：GET https://api.skillhub.cn/api/v1/categories → 200 / 顶层 {count,items}（**没有 code 字段**）
//           / count=13。而 skillhub.js 里那条被删掉的 categories() 打的是 /api/skills/categories（实测 405）。
//   sk83-V1：item 键集只有一种 active|key|level|name|nameEn|sortOrder|version；active 全 true、level 全 L1；
//           **带条数的字段一个都没有**（每类真实条数只能从 search 端点单独取）。
//   sk83-V2：?level=2 回同一份 13 条（无子类）；/categories/<key>、/tags、/categories/tree 全 405。
//   sk84：12 页腿（default/installs/updated_at × page 1/4/9）采样 row.category 值域 = 12 个 distinct，
//         **全部落在词表 13 键之内**（词表外的值=[]，缺 category 的行=0）；keyword=pdf 态同样 7 个值全在表内。
//         词表里唯一没在采样页出现的键是 pay-skill —— 它恰恰是真实存在且最大的一类（sk83-V3 search total=29,296），
//         正是「派生 chip 看不见、用户永远点不到」的那个入口。
// 所以这条通路的价值不是「换个数据源」，而是把一个真实存在、上游自己列在权威清单里的分类补进面板。
//
// 判据纪律（同族五套的既有教训）：
//   - 真跑：真 import 生产模块 + 注入假 getJson，零网络；面板侧真跑 client.js 的合并岛。
//   - 跨模块契约必须端到端跑一次（0.5.204 最可能出的错是 source 前缀与 client.js ORIGIN 表不一致
//     ——那会让 chip 整排静默消失，而两套单测各自都绿）。
//   - 热路径键名必须有判据吃它（trusttools V5 教训）：装配对象里的 skillhub 键要真断言。
//   - 上游词表没有条数 ⇒ totalAll 记 0，chip 不显数字。编一个数就是假陈述。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeTempDir } from '../src/home.js';
import { countHits } from './anchor-lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(here, '..', f), 'utf8');
const readLf = (f) => read(f).replace(/\r\n/g, String.fromCharCode(10));
const NL = String.fromCharCode(10);

let passed = 0;
let failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail !== undefined ? '  ' + String(detail).slice(0, 300) : '')); }
};

// 缺导出时桩住而不是具名 import：链接期崩掉的红拿不到逐条判据原文，那种红是无效红。
const shMod = await import('../src/skillhub.js');
const srcMod = await import('../src/sources.js');
const MISSING = [];
const noExport = (name) => { if (!MISSING.includes(name)) MISSING.push(name); return null; };
const parseSkillhubCategories = typeof shMod.parseSkillhubCategories === 'function'
  ? shMod.parseSkillhubCategories : (p) => noExport('parseSkillhubCategories');
const skillhubCategoryVocabulary = typeof shMod.skillhubCategoryVocabulary === 'function'
  ? shMod.skillhubCategoryVocabulary : async (a) => noExport('skillhubCategoryVocabulary');
const readSkillhubCategoryVocabulary = typeof shMod.readSkillhubCategoryVocabulary === 'function'
  ? shMod.readSkillhubCategoryVocabulary : async (a) => noExport('readSkillhubCategoryVocabulary');

const makeCacheOf = srcMod.makeCache;
// 每腿独立缓存目录：makeCache(safeTempDir()) 的多实例共享同一磁盘目录、跨实例可读（0.5.203 实测）。
const freshCache = () => makeCacheOf(path.join(safeTempDir(), 'dsh-shv-' + process.pid + '-' + Math.random().toString(36).slice(2)));

// 真上游响应快照（sk83 落盘，非手写：test/fixtures/skillhub-categories.json）
const FIX = path.join(here, 'fixtures', 'skillhub-categories.json');
const fixture = existsSync(FIX) ? JSON.parse(readFileSync(FIX, 'utf8')) : null;
check('夹具在位且是真上游响应（顶层 {count,items}、无 code 字段）',
  !!fixture && fixture.code === undefined && Number(fixture.count) === 13 && Array.isArray(fixture.items) && fixture.items.length === 13,
  fixture ? 'keys=' + Object.keys(fixture).join(',') + ' count=' + fixture.count : '(缺失)');
if (!fixture) {
  console.log('');
  console.log('0 passed, ' + failed + ' failed（夹具缺失，后续判据无从执行）');
  process.exit(1);
}
const TABLE_KEYS = fixture.items.map((r) => r.key);
// sk84 逐字：12 页 + keyword 腿实测到的 row.category 值域（全部落在词表内）
const SEEN_IN_ROWS = ['ai-agent', 'business-ops', 'office-efficiency', 'content-creation', 'professional',
  'design-media', 'data-analysis', 'dev-programming', 'knowledge-management', 'education', 'life-service', 'it-ops-security'];
const NAMED_LABELS = { 'office-efficiency': '办公效率', 'dev-programming': '开发编程', 'it-ops-security': 'IT 运维与安全' };

console.log('');
console.log('Test 1: 词表解析——上游权威 13 类，条数缺失不得编造');
{
  const rows = parseSkillhubCategories(fixture);
  check('解析出 13 条（上游 count 与 items 长度一致）', Array.isArray(rows) && rows.length === 13,
    Array.isArray(rows) ? 'rows=' + rows.length : typeof rows);
  check('slug 取上游 key、label 取中文 name（两种拼法都给出）',
    Array.isArray(rows) && rows.every((r, i) => r.slug === TABLE_KEYS[i] && r.label === fixture.items[i].name),
    Array.isArray(rows) ? rows.slice(0, 3).map((r) => r.slug + '=' + r.label).join(',') : '-');
  const slugs = (rows || []).map((r) => r.slug);
  check('无重复 slug', new Set(slugs).size === slugs.length, 'dupes=' + slugs.filter((s, i) => slugs.indexOf(s) !== i).join(','));
  check('点名分类的中文标签逐字对上游', Object.keys(NAMED_LABELS).every((k) => {
    const hit = (rows || []).find((r) => r.slug === k);
    return !!hit && hit.label === NAMED_LABELS[k];
  }), (rows || []).map((r) => r.slug + ':' + r.label).join(' | '));
  const orders = fixture.items.map((r) => r.sortOrder);
  const ordered = (rows || []).map((r) => r.slug);
  check('保持上游 sortOrder 顺序（词表无条数，禁止按 count 排成乱序）',
    JSON.stringify(ordered) === JSON.stringify(TABLE_KEYS) && orders.every((v, i) => i === 0 || v >= orders[i - 1]),
    'got=' + ordered.join(','));
  check('上游没给条数 ⇒ totalAll/count 记 0（chip 不显数字，编数就是假陈述）',
    (rows || []).every((r) => Number(r.totalAll) === 0), (rows || []).map((r) => r.totalAll).join(','));
  const inactive = parseSkillhubCategories({ count: 2, items: [{ key: 'live-one', name: '在架', active: true, sortOrder: 0 },
    { key: 'dead-one', name: '已停用', active: false, sortOrder: 10 }] });
  check('active:false 的类不入表（点上去必然空或 400）', Array.isArray(inactive) && inactive.length === 1 && inactive[0].slug === 'live-one',
    JSON.stringify(inactive));
  const junky = parseSkillhubCategories({ count: 1, items: [{ key: 'Bad Key', name: 'x', active: true, sortOrder: 0 }] });
  check('非规范形态的 key 不入表（上游 slug 只认这套字符集）', Array.isArray(junky) && junky.length === 0, JSON.stringify(junky));
  check('形态不符一律回空数组，不抛（快照失败交给上层走派生）',
    JSON.stringify(parseSkillhubCategories(null)) === '[]' && JSON.stringify(parseSkillhubCategories({ data: {} })) === '[]' &&
    JSON.stringify(parseSkillhubCategories({ items: 'nope' })) === '[]', '');
}

console.log('');
console.log('Test 2: 词表抓取——只读缓存优先、失败与空表一律 null、绝不落空快照');
{
  const cache = freshCache();
  let calls = 0;
  const getJsonOk = async () => { calls++; return fixture; };
  const v1 = await skillhubCategoryVocabulary({ cache, getJson: getJsonOk });
  check('抓到词表且带 source 与 capturedAt', !!v1 && Array.isArray(v1.categories) && v1.categories.length === 13 &&
    typeof v1.source === 'string' && Number.isFinite(v1.capturedAt),
    v1 ? 'keys=' + Object.keys(v1).join(',') + ' source=' + v1.source : String(v1));
  const v2 = await skillhubCategoryVocabulary({ cache, getJson: getJsonOk });
  check('热缓存命中回同一结果，不再打网络', calls === 1 && JSON.stringify(v2) === JSON.stringify(v1), 'calls=' + calls);
  const boom = freshCache();
  let boomCalls = 0;
  const bad = await skillhubCategoryVocabulary({ cache: boom, getJson: async () => { boomCalls++; throw new Error('SkillHub v1 HTTP 500'); } });
  check('上游失败返回 null（不抛给面板）', bad === null, JSON.stringify(bad));
  const again = await skillhubCategoryVocabulary({ cache: boom, getJson: async () => { boomCalls++; throw new Error('SkillHub v1 HTTP 500'); } });
  check('失败不落空快照：下一次仍重新尝试', again === null && boomCalls === 2, 'again=' + JSON.stringify(again) + ' calls=' + boomCalls);
  const empty = await skillhubCategoryVocabulary({ cache: freshCache(), getJson: async () => ({ count: 0, items: [] }) });
  check('解析出 0 条同样返回 null（空表宁可用派生）', empty === null, JSON.stringify(empty));
  const junk = await skillhubCategoryVocabulary({ cache: freshCache(), getJson: async () => ({ code: 400, message: '参数错误' }) });
  check('形态不符返回 null，不写坏快照', junk === null, JSON.stringify(junk));
  const noCache = await skillhubCategoryVocabulary({ cache: null, getJson: async () => { throw new Error('不该打网络'); } });
  check('没带缓存直接返回 null（不新建全局缓存）', noCache === null, JSON.stringify(noCache));
  const ro = freshCache();
  let readCalls = 0;
  const coldRead = await readSkillhubCategoryVocabulary({ cache: ro });
  check('冷缓存下只读不打网络（面板打开不等外网）', coldRead === null, JSON.stringify(coldRead));
  await skillhubCategoryVocabulary({ cache: ro, getJson: async () => fixture });
  const hot = await readSkillhubCategoryVocabulary({ cache: ro, getJson: async () => { readCalls++; return fixture; } });
  check('热缓存下只读取得回 13 条且零网络', !!hot && hot.categories.length === 13 && readCalls === 0,
    hot ? 'n=' + hot.categories.length : String(hot));
  const stale = freshCache();
  await skillhubCategoryVocabulary({ cache: stale, getJson: async () => fixture, now: () => 1000 });
  const expired = await readSkillhubCategoryVocabulary({ cache: stale, now: () => 1000 + 8 * 24 * 3600 * 1000 });
  check('过 TTL（7 天）的快照按未取到处理', expired === null, JSON.stringify(expired));
}

console.log('');
console.log('Test 3: 跨模块契约——真抓的快照喂进面板，13 个 chip 必须真出现');
{
  const cache = freshCache();
  const snap = await skillhubCategoryVocabulary({ cache, getJson: async () => fixture });
  const client = readLf('client.js');
  const SLICE_A = 'function mergeCategoryVocab(derived, vocab) {';
  const SLICE_B = 'function categoryLabelLite(chip) {';
  const island = client.includes(SLICE_A) && client.includes(SLICE_B)
    ? client.slice(client.indexOf(SLICE_A), client.indexOf(SLICE_B)) : '';
  check('client.js 的 chip 合并岛可被真跑（两个唯一函数名夹作用域）',
    countHits(client, SLICE_A) === 1 && countHits(client, SLICE_B) === 1 && island.length > 900, 'island=' + island.length);
  let runChips = null;
  try { runChips = new Function(island + NL + 'return categoryChipsForSource;')(); } catch (e) { console.log('  岛执行失败: ' + e.message); }
  const chips = runChips ? runChips('skillhub', ['ai-agent', 'douyin'], { skillhub: snap }) : [];
  const vals = Array.isArray(chips) ? chips.map((c) => c.value) : [];
  check('skillhub 词表在手 ⇒ 13 类 chip 全出现（含采样页永远见不到的 pay-skill）',
    !!snap && vals.length === 13 && TABLE_KEYS.every((k) => vals.includes(k)), 'chip=' + vals.join(','));
  check('chip 标签用上游中文名，不是裸 slug', !!chips && (chips || []).find((c) => c.value === 'office-efficiency')?.label === '办公效率',
    chips ? JSON.stringify((chips || []).slice(0, 3).map((c) => c.label)) : '-');
  // 成员判定用 indexOf：`!vals.includes('douyin')` 会被 test-anchor-lib 的
  // 「裸子串否定断言」守卫判成文本包含断言（接收者是裸标识符 ⇒ 判为文本），CI 拦下。
  check('词表在手就不再追加派生值（0.5.155 契约：douyin 那类自由标签不许混进来）',
    vals.indexOf('douyin') === -1, 'vals=' + vals.join(','));
  check('chip 条数全为 0 ⇒ 面板不拼数字（上游词表没给条数）',
    !!chips && chips.every((c) => Number(c.totalAll) === 0), chips ? JSON.stringify(chips.map((c) => c.totalAll)) : '-');
  const foreign = runChips ? runChips('clawhub', ['react'], { skillhub: snap }) : [];
  check('别家市场不吃 skillhub 词表（串味就是假分类）',
    Array.isArray(foreign) && foreign.length === 1 && foreign[0].value === 'react', JSON.stringify(foreign));
  const none = runChips ? runChips('skillhub', ['ai-agent', 'office-efficiency'], {}) : [];
  check('没有词表快照时仍退回当页派生（分类入口不许关掉）',
    Array.isArray(none) && none.length === 2 && none.every((c) => c.fixed === false), JSON.stringify(none));
  const ORIGIN_LINE = (client.match(/const ORIGIN = \{[^}]*\};/) || [''])[0];
  check('ORIGIN 归属表已含 skillhub，且前缀与快照 source 逐字一致',
    !!snap && /skillhub:\s*'https:\/\/api\.skillhub\.cn\/'/.test(ORIGIN_LINE) &&
    String(snap.source).indexOf('https://api.skillhub.cn/') === 0,
    ORIGIN_LINE.slice(0, 260) + ' || source=' + (snap ? snap.source : String(snap)));
}

console.log('');
console.log('Test 4: 服务端接线——settings.get 只读缓存 + 冷缓存后台补取（切片语义锁）');
{
  const idx = readLf('index.js');
  check('index.js 从 src/skillhub.js 导入词表两件（read + 抓取）',
    /readSkillhubCategoryVocabulary/.test(idx) && /skillhubCategoryVocabulary/.test(idx) &&
    /import \{[^}]*skillhubCategoryVocabulary[^}]*\} from "\.\/src\/skillhub\.js"/.test(idx),
    (idx.match(/import[^\n]*skillhub\.js/) || ['(无 import 行)'])[0].slice(0, 200));
  const sliceOf = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b); return i >= 0 && j > i ? s.slice(i, j) : ''; };
  const VOC_HEAD = 'let categoryVocabulary = null;';
  const VOC_TAIL = 'if (categoryVocabulary) categoryVocabulary.trusttools = ttVocab;';
  const vocScope = sliceOf(idx, VOC_HEAD, VOC_TAIL);
  const vocAsm = sliceOf(vocScope, 'categoryVocabulary = {', '};');
  check('词表装配作用域可切片（语义锁前置）',
    countHits(idx, VOC_HEAD) === 1 && countHits(idx, VOC_TAIL) === 1 && vocScope.length > 300 && vocAsm.length > 40,
    'scope=' + vocScope.length + ' asm=' + vocAsm.length);
  const vocKeys = [...vocAsm.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]);
  const shVal = (vocAsm.match(/(?:^|[{,\s])skillhub:\s*([^,}]+)/) || [])[1] || '';
  check('settings.get 按源下发 skillhub 词表（分组里必须有整词 skillhub 键，值来自那次读）',
    vocKeys.includes('skillhub') && /shVocab/.test(shVal), 'keys=' + vocKeys.join(',') + ' value=' + shVal.trim());
  check('装配只读缓存、不等网络（read 进 Promise.all + void 后台补取）',
    /readSkillhubCategoryVocabulary\(\{\s*cache:/.test(idx) && /void skillhubCategoryVocabulary\(/.test(idx), 'read/void 组合缺失');
  check('冷缓存判断与其余五源同形（!shVocab 才补取，不每轮都抓）',
    /if \(!shVocab\)/.test(idx), '');
}

console.log('');
console.log('Test 5: 能力面与真实值域自洽（词表必须是行集 category 的超集）');
{
  const rows = parseSkillhubCategories(fixture);
  const slugs = (rows || []).map((r) => r.slug);
  const outside = SEEN_IN_ROWS.filter((s) => !slugs.includes(s));
  check('sk84 实测的行集 category 值域全部落在词表内（词表在手不关掉任何真入口）',
    outside.length === 0, 'missing=' + outside.join(','));
  check('pay-skill 在词表内（sk84 采样页里一次没出现，却真实有 29,296 条 —— 这就是补进来的入口）',
    slugs.includes('pay-skill'), 'slugs=' + slugs.join(','));
  const cc = await import('../src/category-capability.js');
  const cap = cc.categoryCapability ? cc.categoryCapability('skillhub') : null;
  // tailExhaustive 不在 categoryCapability 的返回里（它在 categoryChipPolicy 那一支）：
  // 判据自己得用对门的函数，否则这条永远红（首跑实测 categoryCapability 只回 source/
  // supportsCategory/facetProof/known 四件）。
  const pol = cc.categoryChipPolicy ? cc.categoryChipPolicy('skillhub') : null;
  check('能力表口径不变（skillhub 仍是 supportsCategory:true / facetProof:declared）',
    !!cap && cap.supportsCategory === true && cap.facetProof === 'declared', JSON.stringify(cap));
  check('逐类补取仍翻到尽头（sk82-B 深页 page=4670 仍回 50 行，无深度上限）',
    !!pol && pol.tailExhaustive === true, JSON.stringify(pol));
  const shSrc = readLf('src/skillhub.js');
  // 语义锁：切出抓取函数自己（含签名）那段，断言它默认走的是不校验 code 的那条路。
  // 早先写成「URL 常量之后 400 字符内出现 getJsonV1」——常量定义在文件末尾、getJsonV1 的
  // 默认值在签名里（排在 URL 之前），那算式永远够不着，是判据自身错。
  const HV_HEAD = 'export async function skillhubCategoryVocabulary(';
  const hvStart = shSrc.indexOf(HV_HEAD);
  const hvBody = hvStart >= 0 ? shSrc.slice(hvStart, shSrc.indexOf(NL + '}', hvStart) + 1) : '';
  check('取数走不校验 code 的那条路（v1 响应没有 code 字段，套 getJson 会把 200 判成错误）',
    countHits(shSrc, HV_HEAD) === 1 && /getJson\s*=\s*getJsonV1/.test(hvBody) &&
    /await getJson\(SKILLHUB_CATEGORIES_URL\)/.test(hvBody) && !/await getJson\(/.test(hvBody.replace(/await getJson\(SKILLHUB_CATEGORIES_URL\)/g, '')) &&
    !/fetch\(/.test(hvBody),
    'body=' + hvBody.length + ' ' + (hvBody.match(/getJson[^;]{0,60}/g) || []).join(' § ').slice(0, 200));
  check('searchSkills 的 facet 口径未被顺手改动（keyword 参数名仍在）',
    /params\.set\("keyword", query\)/.test(shSrc), '');
}

console.log('');
if (MISSING.length) console.log('缺导出: ' + MISSING.join(', '));
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
