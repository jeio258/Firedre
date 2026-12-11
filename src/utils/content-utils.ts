import { getCategoryUrl } from "@shared/utils/url-utils";
import { dedupByKey, fetchWithDedup } from "./fetch-dedup";
import {
	type ApiPostDetail,
	type ApiPostListItem,
	apiPostToPostForList,
	type PostForList,
} from "./post-types";

export type { ApiPostDetail, ApiPostListItem, PostForList };

const API_BASE = "/api";

export function apiUrl(path: string) {
	const normalized = path.startsWith("/") ? path : `/${path}`;
	return `${API_BASE}${normalized}`;
}

interface PostsListResponse {
	posts: ApiPostListItem[];
	total: number;
	page: number;
	pageSize: number;
}

async function fetchPostsList(
	params: Record<string, string | number> = {},
): Promise<ApiPostListItem[]> {
	if (import.meta.env.SSR) {
		// SSR 直调 server 层：自请求会重入 middleware 并放大 D1 查询
		return dedupByKey(`ssr:posts:${JSON.stringify(params)}`, async () => {
			const [{ cfEnv }, { listPosts }, { redactPostSecrets }] =
				await Promise.all([
					import("../lib/api"),
					import("@server/posts/service"),
					import("@server/posts/sanitize"),
				]);
			const result = await listPosts(cfEnv, {
				page: Number(params.page || 1),
				pageSize: Number(params.pageSize || 100),
				category: params.category ? String(params.category) : undefined,
				tag: params.tag ? String(params.tag) : undefined,
				month: params.month ? String(params.month) : undefined,
				includeUnpublished: false,
			});
			// 与 /api/posts/ 的非管理员响应一致：脱敏后再交给列表映射
			return result.posts.map(redactPostSecrets) as ApiPostListItem[];
		});
	}

	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value !== "") search.set(key, String(value));
	}
	const query = search.toString();
	const url = apiUrl(`/posts/${query ? `?${query}` : ""}`);
	const data = await fetchWithDedup<PostsListResponse>(url);
	return data.posts || [];
}

function sortPosts(posts: ApiPostListItem[]): ApiPostListItem[] {
	return [...posts].sort((a, b) => {
		const pinA = a.pinned || (a.pin_order ?? 0) > 0 ? 1 : 0;
		const pinB = b.pinned || (b.pin_order ?? 0) > 0 ? 1 : 0;
		if (pinA !== pinB) return pinB - pinA;
		return Date.parse(b.date || "") - Date.parse(a.date || "");
	});
}

function setPrevNext(posts: PostForList[]): PostForList[] {
	for (let i = 1; i < posts.length; i++) {
		posts[i].data.prevSlug = posts[i - 1].id;
		posts[i].data.prevTitle = posts[i - 1].data.title;
	}
	for (let i = 0; i < posts.length - 1; i++) {
		posts[i].data.nextSlug = posts[i + 1].id;
		posts[i].data.nextTitle = posts[i + 1].data.title;
	}
	return posts;
}

export async function getSortedPosts(): Promise<PostForList[]> {
	const items = sortPosts(await fetchPostsList({ pageSize: 200 }));
	return setPrevNext(items.map(apiPostToPostForList));
}

export async function getSortedPostsList(): Promise<PostForList[]> {
	const items = sortPosts(await fetchPostsList({ pageSize: 200 }));
	return items.map(apiPostToPostForList);
}

export type Tag = {
	name: string;
	count: number;
};

export async function getTagList(): Promise<Tag[]> {
	if (import.meta.env.SSR) {
		return dedupByKey("ssr:taxonomy:tags", async () => {
			const [{ cfEnv }, { getTaxonomyTags }] = await Promise.all([
				import("../lib/api"),
				import("@server/posts/service"),
			]);
			return (await getTaxonomyTags(cfEnv)) as Tag[];
		});
	}

	const data = await fetchWithDedup<{ tags: Tag[] }>(
		apiUrl("/posts/taxonomy/tags/"),
	);
	return data.tags || [];
}

export type Category = {
	name: string;
	count: number;
	url: string;
};

export async function getCategoryList(): Promise<Category[]> {
	if (import.meta.env.SSR) {
		const categories = await dedupByKey("ssr:taxonomy:categories", async () => {
			const [{ cfEnv }, { getTaxonomyCategories }] = await Promise.all([
				import("../lib/api"),
				import("@server/posts/service"),
			]);
			return await getTaxonomyCategories(cfEnv);
		});
		return categories.map((cat) => ({
			name: cat.name,
			count: cat.total,
			url: getCategoryUrl(cat.name),
		}));
	}

	const data = await fetchWithDedup<{
		categories: Array<{ name: string; total: number }>;
	}>(apiUrl("/posts/taxonomy/categories/"));
	return (data.categories || []).map((cat) => ({
		name: cat.name,
		count: cat.total,
		url: getCategoryUrl(cat.name),
	}));
}

export type Series = { name: string; count: number; posts: PostForList[] };

function sortBySeriesOrder(a: PostForList, b: PostForList): number {
	const ao = a.data.seriesOrder;
	const bo = b.data.seriesOrder;
	if (ao !== undefined && bo !== undefined) {
		if (ao !== bo) return ao - bo;
	} else if (ao === undefined && bo !== undefined) {
		return 1;
	} else if (ao !== undefined && bo === undefined) {
		return -1;
	}
	return (
		b.data.published.getTime() - a.data.published.getTime() ||
		a.data.title.localeCompare(b.data.title)
	);
}

export async function getSeriesList(): Promise<Series[]> {
	const allPosts = await getSortedPostsList();
	const groupMap = new Map<string, PostForList[]>();
	for (const post of allPosts) {
		const name = post.data.series.trim();
		if (!name) continue;
		if (!groupMap.has(name)) groupMap.set(name, []);
		groupMap.get(name)?.push(post);
	}
	const seriesList: Series[] = [];
	for (const [name, posts] of groupMap) {
		posts.sort(sortBySeriesOrder);
		seriesList.push({ name, count: posts.length, posts });
	}
	seriesList.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
	return seriesList;
}

export async function getSeriesPosts(
	currentPost: PostForList,
	allPosts?: PostForList[],
): Promise<{
	seriesName: string;
	posts: PostForList[];
	currentIndex: number;
} | null> {
	const seriesName = currentPost.data.series.trim();
	if (!seriesName) return null;
	const posts = (allPosts ?? (await getSortedPostsList())).filter(
		(p) => p.data.series.trim() === seriesName,
	);
	posts.sort(sortBySeriesOrder);
	const currentIndex = posts.findIndex((p) => p.id === currentPost.id);
	return { seriesName, posts, currentIndex };
}

// Intl.Segmenter 构造较重（微基准 ~7.9µs/次），而 getRelatedPosts 每文章页会对至多 200 篇
// 标题各分词一次 → 单例化构造器 + 按标题缓存分词结果（纯函数、输出等价）：
// 同一标题跨页只分词一次，把 O(页数 × 篇数) 的分词降为 O(篇数)。惰性创建，避免模块加载期开销。
let zhWordSegmenter: Intl.Segmenter | undefined;
const TITLE_TOKEN_CACHE_MAX = 500;
const titleTokenCache = new Map<string, Set<string>>();

function tokenizeTitle(title: string): Set<string> {
	const cached = titleTokenCache.get(title);
	if (cached) return cached;

	zhWordSegmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
	const tokens = new Set<string>();
	for (const { segment, isWordLike } of zhWordSegmenter.segment(title)) {
		if (!isWordLike) continue;
		tokens.add(segment.toLowerCase());
	}

	// 有界缓存：超出上限整体清空（标题总数有限，正常不会触发）
	if (titleTokenCache.size >= TITLE_TOKEN_CACHE_MAX) titleTokenCache.clear();
	titleTokenCache.set(title, tokens);
	return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 && b.size === 0) return 0;
	let intersection = 0;
	for (const item of a) {
		if (b.has(item)) intersection++;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

export async function getRelatedPosts(
	currentPost: PostForList,
	maxCount = 5,
): Promise<PostForList[]> {
	const allPosts = (await getSortedPostsList()).filter(
		(p) => p.id !== currentPost.id && !p.data.password,
	);

	const currentTags = new Set(currentPost.data.tags || []);
	const currentTokens = tokenizeTitle(currentPost.data.title);
	const currentCategory = currentPost.data.category || "";
	const now = Date.now();

	const scored = allPosts.map((post) => {
		const postTags = new Set(post.data.tags || []);
		const tagMatchScore = jaccardSimilarity(currentTags, postTags) * 100;
		const postTokens = tokenizeTitle(post.data.title);
		const titleSimilarityScore =
			jaccardSimilarity(currentTokens, postTokens) * 100;
		const daysSincePublished =
			(now - post.data.published.getTime()) / (1000 * 60 * 60 * 24);
		const timeFreshnessScore =
			30 * Math.exp((-Math.LN2 * daysSincePublished) / 180);
		const postCategory = post.data.category || "";
		const categoryBonus =
			currentCategory && postCategory && currentCategory === postCategory
				? 10
				: 0;
		return {
			post,
			totalScore:
				tagMatchScore +
				titleSimilarityScore +
				timeFreshnessScore +
				categoryBonus,
			tagMatchScore,
			timeFreshnessScore,
			categoryBonus,
		};
	});

	scored.sort((a, b) => b.totalScore - a.totalScore);
	const withTagMatch = scored.filter((s) => s.tagMatchScore > 0);
	const withoutTagMatch = scored.filter((s) => s.tagMatchScore === 0);

	const result: PostForList[] = [];
	for (const s of withTagMatch) {
		if (result.length >= maxCount) break;
		result.push(s.post);
	}
	if (result.length < maxCount) {
		withoutTagMatch.sort(
			(a, b) =>
				b.timeFreshnessScore +
				b.categoryBonus -
				(a.timeFreshnessScore + a.categoryBonus),
		);
		for (const s of withoutTagMatch) {
			if (result.length >= maxCount) break;
			result.push(s.post);
		}
	}
	return result;
}

type PostStatsEntry = {
	id: string;
	data: { published: Date; updated?: Date; description?: string; words?: number };
};

function toPostStats(items: ApiPostListItem[]): PostStatsEntry[] {
	return items.map((p) => ({
		id: p.slug,
		data: {
			published: new Date(p.date || 0),
			updated: p.updated ? new Date(p.updated) : undefined,
			description: p.description ?? p.excerpt ?? "",
			words: p.words ?? 0,
		},
	}));
}

export async function fetchPostTotals(): Promise<{
	count: number;
	words: number;
	lastActivity: string | null;
}> {
	const [{ cfEnv }, { getPublishedPostTotals }] = await Promise.all([
		import("../lib/api"),
		import("@server/posts/service"),
	]);
	return getPublishedPostTotals(cfEnv);
}

export async function fetchPostsForStats(): Promise<PostStatsEntry[]> {
	// SSR：isolate 版本缓存（内容/配置变更即失效，TTL 兜底）——SiteStats 每页都取全量，
	// 缓存后避免每次渲染都打一次 D1；客户端路径走 HTTP 端点的既有缓存，不在此缓存
	if (import.meta.env.SSR) {
		const [
			{ cfEnv },
			{ getSettingsVersionCached },
			{ readIsolateCache, writeIsolateCache },
		] = await Promise.all([
			import("../lib/api"),
			import("@server/settings/service"),
			import("@server/utils/isolateCache"),
		]);
		const version = await getSettingsVersionCached(cfEnv).catch(() => "");
		const cached = readIsolateCache<PostStatsEntry[]>(
			"content.postsForStats",
			version,
		);
		if (cached !== undefined) return cached;
		const value = toPostStats(await fetchPostsList({ pageSize: 200 }));
		writeIsolateCache("content.postsForStats", version, value);
		return value;
	}
	return toPostStats(await fetchPostsList({ pageSize: 200 }));
}
