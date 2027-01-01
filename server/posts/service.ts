import type { CloudflareEnv } from "../../types/env";
import type {
	PostDetail,
	PostFrontmatter,
	PostListItem,
	PostRecord,
	PostsListResponse,
} from "../../types/posts";
import {
	bumpContentVersion,
	getSettingsVersionCached,
} from "../settings/service";
import { runDbBatch } from "../utils/dbBatch";
import { edgeCacheGet, edgeCacheSet } from "../utils/edgeCache";
import { sha256Hex } from "../utils/hash";
import { parseStringList } from "../utils/json";
import { createLruTtlCache } from "../utils/lruTtlCache";
import { normalizePinOrder, sortPostsByPinOrder } from "../utils/pinOrder";
import { UserError } from "../utils/userError";
import {
	decodePostSlug,
	encodePostPath,
	isPublished,
	mapFrontmatterToRecord,
	normalizeTags,
	postR2Key,
	resolveCategories,
	splitMarkdown,
} from "./frontmatter";
import { type RenderedMarkdown, renderMarkdown, stripMarkdown } from "./render";

export { resolvePostOwner } from "./ownership";

import {
	buildTaxonomyStatements,
	categoryFilterSql,
	listArchiveMonths,
	listCategoryTree,
	listTagCounts,
	monthFilterSql,
	tagFilterSql,
} from "./taxonomy";
import { buildWikiLinkResolver, clearWikiLinkCache } from "./wikiLink";

function recordToListItem(row: PostRecord): PostListItem {
	const fm = parseFmJson(row.fm_json);
	const categories =
		parseStringList(row.categories) ??
		(fm.category ? [String(fm.category)] : undefined);
	const tags =
		parseStringList(row.tags) ??
		(Array.isArray(fm.tags) ? fm.tags.map(String) : undefined);
	return {
		slug: row.slug,
		title: row.title,
		excerpt: row.excerpt || undefined,
		description: row.description || undefined,
		date: row.date,
		updated: row.updated || undefined,
		categories,
		tags,
		cover: row.cover || undefined,
		path: encodePostPath(row.slug),
		words: row.words ?? 0,
		minutes: row.minutes ?? 0,
		published: row.published ?? 0,
		pin_order: row.pin_order ?? 0,
		pinned: (row.pin_order ?? 0) > 0,
		password: row.password || undefined,
		frontmatter: fm,
	};
}

function parseFmJson(raw: string): PostFrontmatter {
	try {
		return JSON.parse(raw) as PostFrontmatter;
	} catch {
		return {} as PostFrontmatter;
	}
}

function sortPosts(posts: PostListItem[]) {
	return sortPostsByPinOrder(posts);
}

// 列表查询构造：category/tag 走 taxonomy JOIN，month 走 substr(date)。
// 不使用 DISTINCT：taxonomy JOIN 恒为 1:1 —— tag 因主键 (post_slug,type,value) + 固定 value 至多一行；
// category 由 buildTaxonomyStatements 保证每篇恰一行（唯一写入者）。故无需去重，
// 省掉 SQLite 的 `USE TEMP B-TREE FOR DISTINCT`（EXPLAIN QUERY PLAN 实测）。
export function buildListPostsQuery(options: {
	category?: string;
	tag?: string;
	month?: string;
	includeUnpublished?: boolean;
	authorId?: string;
}) {
	const joins: string[] = [];
	const conditions: string[] = [];
	const binds: unknown[] = [];

	if (!options.includeUnpublished) conditions.push("p.published = 1");
	if (options.authorId) {
		conditions.push("p.author_id = ?");
		binds.push(options.authorId);
	}

	if (options.category) {
		const filter = categoryFilterSql(options.category);
		joins.push(filter.join);
		conditions.push(filter.where);
		binds.push(...filter.binds);
	}

	if (options.tag) {
		const filter = tagFilterSql(options.tag);
		joins.push(filter.join);
		conditions.push(filter.where);
		binds.push(...filter.binds);
	}

	if (options.month) {
		const filter = monthFilterSql(options.month);
		if (filter.join) joins.push(filter.join);
		conditions.push(filter.where);
		binds.push(...filter.binds);
	}

	const joinSql = [...new Set(joins)].join("\n");
	const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

	return {
		binds,
		countSql: `
    SELECT COUNT(*) AS total
    FROM posts p
    ${joinSql}
    ${whereSql}
  `,
		listSql: `
    SELECT p.*
    FROM posts p
    ${joinSql}
    ${whereSql}
    ORDER BY p.pin_order DESC, p.date DESC
    LIMIT ? OFFSET ?
  `,
	};
}

export async function listPosts(
	env: CloudflareEnv,
	options: {
		page?: number;
		pageSize?: number;
		category?: string;
		tag?: string;
		month?: string;
		includeUnpublished?: boolean;
		authorId?: string;
	} = {},
): Promise<PostsListResponse> {
	const page = Math.max(1, Math.floor(options.page || 1));
	const pageSize = Math.min(
		200,
		Math.max(1, Math.floor(options.pageSize || 100)),
	);
	const { binds, countSql, listSql } = buildListPostsQuery(options);
	const offset = (page - 1) * pageSize;

	const countStmt = env.DB.prepare(countSql).bind(...binds);
	const listStmt = env.DB.prepare(listSql).bind(...binds, pageSize, offset);

	// COUNT 与 SELECT 合并为单次 D1 往返（batch 同事务内顺序执行，只读无副作用）。
	// dev shim 的 DB 无 batch()，退回逐条 await——结果与语义完全不变，仅多一次往返。
	let countRow: { total: number } | null = null;
	let results: PostRecord[] = [];
	if (typeof (env.DB as { batch?: unknown }).batch === "function") {
		const [countRes, listRes] = await env.DB.batch([countStmt, listStmt]);
		countRow = (countRes?.results?.[0] as { total: number }) ?? null;
		results = (listRes?.results as PostRecord[]) ?? [];
	} else {
		countRow = await countStmt.first<{ total: number }>();
		results = (await listStmt.all<PostRecord>()).results || [];
	}
	const total = countRow?.total || 0;

	return {
		posts: sortPosts((results || []).map(recordToListItem)),
		total,
		page,
		pageSize,
	};
}

/**
 * 全量已发布文章元数据（无分页上限）：RSS、全站字数/篇数等「全量语义」调用方专用。
 * 与 listPosts 共用同一行→列表项映射与排序，仅省去分页 COUNT/LIMIT；
 * 需要分页的调用方仍走 listPosts，不得用本函数模拟分页。
 */
export interface PublishedPostTotals {
	count: number;
	words: number;
	lastActivity: string | null;
}

/**
 * 已发布文章的聚合：篇数、总字数、最后活动时间（单条 SQL，不受列表分页上限影响）。
 * 只依赖 DB：参数为任何带 DB 的环境对象，后台聚合可直接以裸 D1Database 复用同一口径，
 * 全站字数口径只存在于此处的 SUM 查询。
 */
export async function getPublishedPostTotals(
	env: Pick<CloudflareEnv, "DB">,
): Promise<PublishedPostTotals> {
	const row = await env.DB.prepare(
		`SELECT COUNT(*) AS count,
		        COALESCE(SUM(words), 0) AS words,
		        MAX(COALESCE(NULLIF(updated, ''), date)) AS lastActivity
		 FROM posts WHERE published = 1`,
	).first<{ count: number; words: number; lastActivity: string | null }>();
	return {
		count: Number(row?.count ?? 0),
		words: Number(row?.words ?? 0),
		lastActivity: row?.lastActivity ?? null,
	};
}

export async function getTaxonomyCategories(env: CloudflareEnv) {
	return listCategoryTree(env);
}

export async function getTaxonomyTags(env: CloudflareEnv) {
	return listTagCounts(env);
}

export async function getTaxonomyArchives(env: CloudflareEnv) {
	return listArchiveMonths(env);
}

export async function getPostNeighbors(env: CloudflareEnv, slug: string) {
	const decoded = decodePostSlug(slug);
	// 单条查询取回「前后篇整行」：窗口函数定位相邻 slug，再按 slug JOIN 取整行（1 次 D1）。
	const { results } = await env.DB.prepare(`
    WITH ranked AS (
      SELECT slug,
        LAG(slug) OVER w AS prev_slug,
        LEAD(slug) OVER w AS next_slug
      FROM posts WHERE published = 1
      WINDOW w AS (ORDER BY pin_order DESC, date DESC)
    ),
    target AS (SELECT slug, prev_slug, next_slug FROM ranked WHERE slug = ?)
    SELECT p.*, t.prev_slug, t.next_slug
    FROM target t JOIN posts p ON p.slug IN (t.slug, t.prev_slug, t.next_slug)
  `)
		.bind(decoded)
		.all<PostRecord & { prev_slug: string | null; next_slug: string | null }>();

	const rows = results || [];
	const head = rows[0];
	if (!head) return { prev: null, next: null };

	const bySlug = new Map(rows.map((r) => [r.slug, r]));
	const prevRow = head.prev_slug ? bySlug.get(head.prev_slug) : undefined;
	const nextRow = head.next_slug ? bySlug.get(head.next_slug) : undefined;

	return {
		prev: prevRow ? recordToListItem(prevRow) : null,
		next: nextRow ? recordToListItem(nextRow) : null,
	};
}

// L1 isolate 级渲染缓存：免每请求的 Cache API IO。
// 容量 64 条 LRU + TTL 60s（与 L2 的兜底语义一致，防止 isolate 内读到 1 小时旧数据）。
const renderL1 = createLruTtlCache<RenderedMarkdown>(64, 60_000);

// 渲染结果缓存：key = r2_key(内容) + settingsVersion(配置) → 内容或配置变化即失效；
// TTL 60s 兜底直改 D1 场景；无 caches 环境（vitest）直接 miss。
// frontmatter 一并落缓存：命中时可直接组装详情，无需再读 R2
interface CachedRenderPayload {
	html: string;
	headings: PostDetail["headings"];
	words: number;
	minutes: number;
	excerpt?: string;
	frontmatter: PostFrontmatter;
}

async function getRenderCache(
	cacheKey: string,
): Promise<RenderedMarkdown | null> {
	const l1 = renderL1.get(cacheKey);
	if (l1) return l1;
	const data = await edgeCacheGet<CachedRenderPayload>(cacheKey);
	if (!data) return null;
	return {
		html: data.html,
		headings: data.headings,
		words: data.words,
		minutes: data.minutes,
		excerpt: data.excerpt ?? "",
		frontmatter: data.frontmatter,
	};
}

async function setRenderCache(cacheKey: string, data: CachedRenderPayload) {
	renderL1.set(cacheKey, { ...data, excerpt: data.excerpt ?? "" });
	// TTL 60s 兜底直改 D1：Cache API 无 Cache-Control 头不入缓存（恒 miss）
	await edgeCacheSet(cacheKey, data, "public, max-age=0, s-maxage=60");
}

// 渲染缓存键命名空间：键为绝对 URL——workerd 的 Cache API 对相对字符串会抛
// `TypeError: Invalid URL`（match/put 双双抛错，被 catch 吞掉 → 缓存恒 miss，等于白写缓存）。
// `.invalid` 是 RFC 2606 保留 TLD，永不解析，仅作缓存键的占位 origin。
const RENDER_CACHE_BASE = "https://firedre.invalid/__post_render__";

// D1 有元数据但 R2 正文对象缺失（数据损坏）：区别于「文章不存在」，
// 供路由返回 500 友好错误页并带可监控标记，避免被伪装成 404
export class PostBodyMissingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PostBodyMissingError";
	}
}

export async function getPostBySlug(
	env: CloudflareEnv,
	slug: string,
	options: { includeUnpublished?: boolean; includeSource?: boolean } = {},
): Promise<PostDetail | null> {
	const decoded = decodePostSlug(slug);
	const row = await env.DB.prepare("SELECT * FROM posts WHERE slug = ?")
		.bind(decoded)
		.first<PostRecord>();
	if (!row) return null;
	if (!options.includeUnpublished && row.published !== 1) return null;

	// 渲染缓存：内容(r2_key) + 配置(settingsVersion) 双键，命中跳过整条 Markdown 管线。
	// f=2 为缓存负载结构版本段：结构变更时递增，旧条目键不同即自然失效
	const settingsVersion = await getSettingsVersionCached(env).catch(() => "");
	const renderCacheKey = `${RENDER_CACHE_BASE}/${row.r2_key}?v=${settingsVersion}&f=2`;
	const cachedRender = await getRenderCache(renderCacheKey);

	let rendered: RenderedMarkdown;
	let source: string | undefined;
	let content: string | undefined;

	if (cachedRender && !options.includeSource) {
		// 命中且无需源文 → 直接复用缓存组装，免读 R2
		rendered = cachedRender;
	} else {
		const object = await env.BUCKET.get(row.r2_key);
		if (!object) {
			throw new PostBodyMissingError(
				`R2 正文对象缺失（数据损坏）: slug=${decoded} r2_key=${row.r2_key}`,
			);
		}
		source = await object.text();
		const split = splitMarkdown(source);
		content = split.content;
		if (cachedRender) {
			// 仅缺源文：仍复用缓存渲染结果，避免重渲染
			rendered = cachedRender;
		} else {
			rendered = await renderMarkdown(content, {
				frontmatter: split.frontmatter,
				resolveWikiLink: buildWikiLinkResolver(env),
			});
			await setRenderCache(renderCacheKey, {
				html: rendered.html,
				headings: rendered.headings,
				words: rendered.words,
				minutes: rendered.minutes,
				excerpt: rendered.excerpt,
				frontmatter: rendered.frontmatter as PostFrontmatter,
			});
		}
	}

	const listItem = recordToListItem(row);
	return {
		...listItem,
		html: rendered.html,
		headings: rendered.headings,
		words: rendered.words || row.words || 0,
		minutes: rendered.minutes || row.minutes || 0,
		frontmatter: rendered.frontmatter as PostFrontmatter,
		description: row.description || row.excerpt || undefined,
		...(options.includeSource ? { source, markdown: content } : {}),
	};
}

function escapeFtsKeyword(keyword: string): string {
	return keyword
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.map((token) => `"${token.replace(/"/g, '""')}"`)
		.join(" AND ");
}

/** 转义 LIKE 通配符（配合 SQL 中的 ESCAPE '\' 使用） */
function escapeLikeKeyword(keyword: string): string {
	return keyword.replace(/([\\%_])/g, "\\$&");
}

export async function searchPosts(
	env: CloudflareEnv,
	keyword: string,
	limit = 20,
): Promise<PostListItem[]> {
	const q = keyword.trim();
	if (!q) return [];

	// 双通道：posts_fts 为 FTS5 trigram 分词，MATCH 只对 ≥3 个字符的查询有命中；
	// 不足 3 字符（双字中文词、单字、短 ASCII）走 LIKE 子串通道；≥3 字 MATCH 为空时
	// 也回退 LIKE（多关键词切分后含 <3 字 token 时 trigram 无法命中，但子串实际存在）
	const runLikeQuery = async () => {
		const likePattern = `%${escapeLikeKeyword(q)}%`;
		const { results } = await env.DB.prepare(`
    SELECT p.* FROM posts_fts f
    JOIN posts p ON p.slug = f.slug
    WHERE (
      f.title LIKE ? ESCAPE '\\' OR
      f.excerpt LIKE ? ESCAPE '\\' OR
      f.content LIKE ? ESCAPE '\\'
    ) AND p.published = 1
      AND (p.password IS NULL OR p.password = '')
    ORDER BY p.pin_order DESC, p.date DESC
    LIMIT ?
  `)
			.bind(likePattern, likePattern, likePattern, limit)
			.all<PostRecord>();
		return sortPosts((results || []).map(recordToListItem));
	};

	if ([...q].length < 3) return runLikeQuery();

	const { results } = await env.DB.prepare(`
    SELECT p.* FROM posts_fts f
    JOIN posts p ON p.slug = f.slug
    WHERE posts_fts MATCH ? AND p.published = 1
      AND (p.password IS NULL OR p.password = '')
    ORDER BY rank
    LIMIT ?
  `)
		.bind(escapeFtsKeyword(q), limit)
		.all<PostRecord>();

	if (results?.length) return sortPosts(results.map(recordToListItem));
	return runLikeQuery();
}

export async function getPostOwner(
	env: CloudflareEnv,
	slug: string,
): Promise<{ author_id: string | null; published: number } | null> {
	const decoded = decodePostSlug(slug);
	return env.DB.prepare("SELECT author_id, published FROM posts WHERE slug = ?")
		.bind(decoded)
		.first<{ author_id: string | null; published: number }>();
}

export async function upsertPost(
	env: CloudflareEnv,
	slug: string,
	source: string,
	authorId?: string | null,
) {
	const decoded = decodePostSlug(slug);
	const { frontmatter, content } = splitMarkdown(source);
	if (!frontmatter.title || !frontmatter.date)
		throw new UserError("文章 frontmatter 必须包含 title 与 published(date)");

	const mapped = mapFrontmatterToRecord(frontmatter);
	const published = isPublished(frontmatter) ? 1 : 0;
	// 正文哈希驱动版本化 key；内容未变时 hash 相同 → 复用既有对象（零写入）
	const r2Key = postR2Key(decoded, await sha256Hex(source));
	const categories = resolveCategories(frontmatter) ?? [];
	const tags = normalizeTags(frontmatter.tags) ?? [];
	const plain = stripMarkdown(content);
	const pinOrder = normalizePinOrder(frontmatter.pin_order ?? 0);

	// 渲染一次以获取 words/minutes（尽力而为，失败不阻断保存）
	let words = 0;
	let minutes = 0;
	try {
		const rendered = await renderMarkdown(content, {
			frontmatter,
			resolveWikiLink: buildWikiLinkResolver(env),
		});
		words = rendered.words;
		minutes = rendered.minutes;
	} catch {
		// 渲染失败不阻断保存
	}

	const postUpsert = env.DB.prepare(`
    INSERT INTO posts (
      slug, title, excerpt, description, date, updated, categories, tags, cover,
      pin_order, published, password, fm_json, words, minutes, r2_key, author_id, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      excerpt = excluded.excerpt,
      description = excluded.description,
      date = excluded.date,
      updated = excluded.updated,
      categories = excluded.categories,
      tags = excluded.tags,
      cover = excluded.cover,
      pin_order = excluded.pin_order,
      published = excluded.published,
      password = excluded.password,
      fm_json = excluded.fm_json,
      words = excluded.words,
      minutes = excluded.minutes,
      r2_key = excluded.r2_key,
      updated_at = datetime('now')
  `).bind(
		decoded,
		String(frontmatter.title),
		mapped.excerpt || null,
		mapped.description || null,
		mapped.date,
		mapped.updated || null,
		categories.length ? JSON.stringify(categories) : null,
		tags.length ? JSON.stringify(tags) : null,
		mapped.cover || null,
		pinOrder,
		published,
		mapped.password,
		JSON.stringify(frontmatter),
		words,
		minutes,
		r2Key,
		// 归属只在创建时写入；更新路径不触碰 author_id（DO UPDATE 不含该列）
		authorId ?? null,
	);

	const ftsDelete = env.DB.prepare("DELETE FROM posts_fts WHERE slug = ?").bind(
		decoded,
	);
	// 加密文章正文与摘要不进索引：FTS 行可被任意查询读出，写进去等于绕开口令保护
	const ftsVisible = !mapped.password;
	const ftsInsert = env.DB.prepare(`
    INSERT INTO posts_fts (slug, title, excerpt, content)
    VALUES (?, ?, ?, ?)
  `).bind(
		decoded,
		String(frontmatter.title),
		ftsVisible ? mapped.excerpt || "" : "",
		ftsVisible ? plain : "",
	);

	// 正文先写 R2 版本化 key，成功后才跑 D1 批量切换指针：R2 失败时旧指针/旧正文完整保留
	// （D1 批量失败仅残留本次新对象，无指针引用；旧对象此时仍被引用，不能提前删）
	// 内容未变时跳过写直接复用旧指针
	const prevRow = await env.DB.prepare(
		"SELECT r2_key FROM posts WHERE slug = ?",
	)
		.bind(decoded)
		.first<{ r2_key: string }>();
	if (prevRow?.r2_key !== r2Key) {
		await env.BUCKET.put(r2Key, source, {
			httpMetadata: { contentType: "text/markdown; charset=utf-8" },
		});
	}

	await runDbBatch(env.DB, [
		postUpsert,
		ftsDelete,
		ftsInsert,
		...buildTaxonomyStatements(env.DB, decoded, frontmatter),
	]);

	// 清除 WikiLink 缓存，确保后续请求获取最新数据
	clearWikiLinkCache();
	await bumpContentVersion(env);

	// 指针切换成功后才回收上一版对象：放最后一步，失败只留孤儿对象、不影响保存结果。
	// put 之前不能删（D1 批量失败会丢正文）；r2_key !== r2Key 保证不误删当前正在使用的 key。
	if (prevRow?.r2_key && prevRow.r2_key !== r2Key) {
		try {
			await env.BUCKET.delete(prevRow.r2_key);
		} catch (e) {
			console.warn(
				`[posts] R2 旧正文删除失败（孤儿对象）key=${prevRow.r2_key} slug=${decoded}`,
				e,
			);
		}
	}

	return { slug: decoded, r2Key };
}

export async function deletePost(env: CloudflareEnv, slug: string) {
	const decoded = decodePostSlug(slug);
	const row = await env.DB.prepare("SELECT r2_key FROM posts WHERE slug = ?")
		.bind(decoded)
		.first<{ r2_key: string }>();
	if (!row) return false;

	// 先删 D1 元数据与索引（单批），成功后清理 R2 正文：失败时仅残留孤儿对象，不影响列表与详情
	await runDbBatch(env.DB, [
		env.DB.prepare("DELETE FROM posts WHERE slug = ?").bind(decoded),
		env.DB.prepare("DELETE FROM posts_fts WHERE slug = ?").bind(decoded),
		env.DB.prepare("DELETE FROM post_likes WHERE post_slug = ?").bind(decoded),
		env.DB.prepare("DELETE FROM post_taxonomy WHERE post_slug = ?").bind(
			decoded,
		),
	]);
	await env.BUCKET.delete(row.r2_key).catch((e) => {
		// 仅遗留孤儿 R2 对象（D1 已删），不影响删除结果；记录以便后续清理
		console.warn(`[posts] R2 正文删除失败（孤儿对象）key=${row.r2_key}`, e);
	});

	// 清除 WikiLink 缓存，确保后续请求获取最新数据
	clearWikiLinkCache();
	await bumpContentVersion(env);

	return true;
}
