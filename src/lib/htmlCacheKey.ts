// HTML 边缘缓存键（middleware 使用）。
// 现有 HTML 页均按 path 渲染（查询串只被 API 端点消费，客户端筛选在浏览器侧进行），
// 故键不含 search —— 避免 ?utm_* / fbclid 等跟踪参数导致缓存恒 miss、直落全量 SSR。
// 若将来新增"按 query 渲染"的页，必须把该 query 纳入键（或改用白名单）。

/** 内容域：每域一个独立版本号，写某一域只换依赖该域的页面键。 */
export const CACHE_DOMAINS = [
	"post",
	"gallery",
	"dynamic",
	"notice",
	"settings",
] as const;
export type CacheDomain = (typeof CACHE_DOMAINS)[number];
export type CacheVersions = Record<CacheDomain, string>;

// 布局/导航/页脚/侧栏公告出现在所有页面 → 这两域参与每个页面的键
const LAYOUT_DOMAINS: readonly CacheDomain[] = ["settings", "notice"];

// 页面 → 依赖域：按路由前缀集中声明。新增内容页必须在此登记，
// 未登记的页面只随布局域失效（会被更粗的失效覆盖，但不会被漏失效）。
const CONTENT_DOMAIN_RULES: readonly {
	prefix: string;
	domains: readonly CacheDomain[];
}[] = [
	{ prefix: "/posts/", domains: ["post"] },
	{ prefix: "/page/", domains: ["post"] },
	{ prefix: "/archive/", domains: ["post"] },
	{ prefix: "/categories/", domains: ["post"] },
	{ prefix: "/tags/", domains: ["post"] },
	{ prefix: "/series/", domains: ["post"] },
	{ prefix: "/search/", domains: ["post"] },
	{ prefix: "/gallery/", domains: ["gallery"] },
	{ prefix: "/dynamic/", domains: ["dynamic"] },
];

// 首页 = catch-all 的第 1 页，渲染文章列表
const HOME_DOMAINS: readonly CacheDomain[] = ["post"];

/** 页面依赖的域（顺序固定为 CACHE_DOMAINS，保证同输入同键）。 */
export function pageCacheDomains(pathname: string): readonly CacheDomain[] {
	const normalized = pathname.endsWith("/") ? pathname : `${pathname}/`;
	const own =
		normalized === "/"
			? HOME_DOMAINS
			: (CONTENT_DOMAIN_RULES.find((rule) => normalized.startsWith(rule.prefix))
					?.domains ?? []);
	const picked = new Set<CacheDomain>([...LAYOUT_DOMAINS, ...own]);
	return CACHE_DOMAINS.filter((domain) => picked.has(domain));
}

/** 版本段：`post:3,gallery:0` —— 域与版本成对出现，任一域变更即整段变化。 */
export function formatCacheVersion(
	domains: readonly CacheDomain[],
	versions: CacheVersions,
): string {
	return domains.map((domain) => `${domain}:${versions[domain]}`).join(",");
}

/** 整站版本（任一域变更即变）：供「有变化就失效」的整站级缓存使用。 */
export function allDomainsCacheVersion(versions: CacheVersions): string {
	return formatCacheVersion(CACHE_DOMAINS, versions);
}

export function buildHtmlCacheKey(url: URL, version: string): string {
	return `${url.origin}/__html_cache__/${url.pathname}?v=${version}`;
}
