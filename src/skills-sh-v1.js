// skills.sh 官方 API v1 取全通道（0.5.236）：
//   GET https://skills.sh/api/v1/skills?view=all-time&page=0&per_page=500&source=owner/repo
//   需 Vercel OIDC 凭据（Authorization: Bearer <JWT>）；未认证一律 401。
//   100,000-row 服务窗口 + pagination.hasMore 真分页。
// 凭据来源：环境变量 SKILLS_SH_OIDC_TOKEN（或 SKILLS_SH_AUTH_HEADER 原样 "Bearer <JWT>"）。

const V1_BASE = "https://skills.sh/api/v1/skills";

/**
 * 读取 OIDC 凭据。返回 Authorization header 字符串，或 null（未配置）。
 * 优先 SKILLS_SH_AUTH_HEADER（原样），否则 SKILLS_SH_OIDC_TOKEN（拼 Bearer）。
 */
export function skillsShV1AuthHeader() {
  const raw = process.env.SKILLS_SH_AUTH_HEADER || "";
  if (raw.trim()) return raw.trim();
  const tok = process.env.SKILLS_SH_OIDC_TOKEN || "";
  if (tok.trim()) return `Bearer ${tok.trim()}`;
  return null;
}

/**
 * 取官方 v1 排行榜的一页（500 行/页）。
 * @returns {{rows: Array, hasMore: boolean, totalSkills: number|null}|null}
 *   未认证/失败返 null（不抛），调用方退回匿名通道。
 */
export async function fetchV1LeaderboardPage({ page = 0, perPage = 500, view = "all-time", source } = {}) {
  const auth = skillsShV1AuthHeader();
  if (!auth) return null;
  const sp = new URLSearchParams();
  sp.set("view", view);
  sp.set("page", String(page));
  sp.set("per_page", String(Math.max(1, Math.min(500, Number(perPage) || 500))));
  if (source) sp.set("source", source);
  try {
    const raw = await fetch(`${V1_BASE}?${sp.toString()}`, {
      headers: {
        authorization: auth,
        accept: "application/json",
        "user-agent": "dsh-market/0.5.236",
      },
      signal: AbortSignal.timeout(60000),
    });
    if (raw.status === 401) return null; // 凭据失效 → 退回匿名
    if (!raw.ok) return null;
    const j = await raw.json();
    const rows = Array.isArray(j.skills) ? j.skills : Array.isArray(j.items) ? j.items : [];
    const hasMore = !!(j.pagination && j.pagination.hasMore);
    const totalSkills = j.totalSkills ?? j.pagination?.total ?? null;
    return { rows, hasMore, totalSkills };
  } catch {
    return null;
  }
}

/**
 * 全量拉取官方 v1 排行榜（逐页翻完 10 万窗口）。
 * @returns {Array|null} 全部行；未认证/中途失败返 null。
 */
export async function fetchV1All() {
  const out = [];
  for (let page = 0; page < 40; page++) { // 40 × 500 = 20000 行上限保护
    const r = await fetchV1LeaderboardPage({ page, perPage: 500 });
    if (!r || !r.rows.length) break;
    out.push(...r.rows);
    if (!r.hasMore) break;
    await new Promise((res) => setTimeout(res, 300)); // 限流 600/min，300ms 间隔足够
  }
  return out.length ? out : null;
}
