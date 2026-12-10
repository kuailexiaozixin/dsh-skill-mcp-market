// 第三方安全审计分（0.5.323）。
// 线索来自 HarnessKit：其市场卡片在安装前展示第三方审计评分。端点实测（2026-12-10 真机）：
//   GET https://add-skill.vercel.sh/audit?source=<owner/repo>&skills=<a,b,c>
//   → { "<skill>": { ath:{risk,analyzedAt}, socket:{risk,alerts,score,analyzedAt}, snyk:{risk,analyzedAt} } }
//   · skills 支持逗号批量（pdf,docx 一次回两条）⇒ 一个仓库一行请求，一屏 24 条通常只打 1–3 次
//   · 未收录的技能回空对象；上游 5xx/超时一律静默降级（审计分是加分项，绝不能拖住列表）
// 风险口径：取三家最坏值（high > medium > low > safe），缺项按 unknown；
// 绝不把「没查到」说成「安全」。
import { getJson } from "./http.js";

const AUDIT_API = "https://add-skill.vercel.sh";
const AUDIT_TTL = 24 * 3600 * 1000;
const AUDIT_BUDGET_MS = 3000;
const RISK_RANK = { high: 3, medium: 2, low: 1, safe: 0 };

function worstRisk(entry) {
  if (!entry || typeof entry !== "object") return "unknown";
  let worst = -1;
  let seen = false;
  for (const k of ["ath", "socket", "snyk"]) {
    const r = entry[k] && String(entry[k].risk || "").toLowerCase();
    if (r && r in RISK_RANK) { seen = true; if (RISK_RANK[r] > worst) worst = RISK_RANK[r]; }
  }
  return seen ? Object.keys(RISK_RANK).find((key) => RISK_RANK[key] === worst) : "unknown";
}

function auditSourceOf(item) {
  const up = String((item && (item.upstreamUrl || item.repo || item.source)) || "");
  const m = /github\.com\/([^/]+\/[^/#?]+)/.exec(up);
  const base = m ? m[1] : up;
  const parts = String(base).split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "";
}

function skillIdOf(item) {
  return String((item && (item.skillId || item.slug || item.name)) || "").trim();
}

/** 给一页卡片补审计分；总预算 AUDIT_BUDGET_MS，超时就把已拿到的贴上去。 */
export async function enrichAuditScores(items, cache, budgetMs = AUDIT_BUDGET_MS) {
  if (!Array.isArray(items) || !items.length) return items;
  const bySource = new Map();
  for (const it of items) {
    const src = auditSourceOf(it);
    const id = skillIdOf(it);
    if (!src || !id) continue;
    if (!bySource.has(src)) bySource.set(src, []);
    bySource.get(src).push({ it, id });
  }
  if (!bySource.size) return items;
  const deadline = Date.now() + Math.max(200, Number(budgetMs) || AUDIT_BUDGET_MS);
  await Promise.all([...bySource.entries()].map(async ([src, list]) => {
    const names = [...new Set(list.map((x) => x.id))];
    const key = `audit:${src}:${names.slice().sort().join(",")}`;
    let data = null;
    if (cache) {
      const hit = await cache.get(key, AUDIT_TTL).catch(() => undefined);
      if (hit && typeof hit === "object") data = hit;
    }
    if (!data) {
      if (Date.now() > deadline) return;
      const url = `${AUDIT_API}/audit?source=${encodeURIComponent(src)}&skills=${encodeURIComponent(names.join(","))}`;
      data = await getJson(url, { timeoutMs: 2500 }).catch(() => null);
      if (data && typeof data === "object" && cache) await cache.put(key, data, AUDIT_TTL).catch(() => {});
    }
    if (!data || typeof data !== "object") return;
    for (const { it, id } of list) {
      const entry = data[id];
      if (!entry) continue;
      it.auditRisk = worstRisk(entry);
      it.auditScore = Number(entry.socket && entry.socket.score) || null;
      it.auditAlerts = Number(entry.socket && entry.socket.alerts) || 0;
      it.auditBy = ["ath", "socket", "snyk"].filter((k) => entry[k]);
      it.auditAt = String((entry.socket && entry.socket.analyzedAt) || (entry.ath && entry.ath.analyzedAt) || (entry.snyk && entry.snyk.analyzedAt) || "");
    }
  }));
  return items;
}

