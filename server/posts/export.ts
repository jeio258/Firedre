import type { CloudflareEnv } from "../../types/env";
import type { PostFrontmatter } from "../../types/posts";
import {
	normalizeCategories,
	normalizeTags,
	serializeFrontmatter,
	splitMarkdown,
} from "./frontmatter";
import { resolvePostOwner } from "./ownership";

/** 站点默认时区（与 shared/config/defaults/site.ts 的 timezone 一致） */
const EXPORT_TZ_OFFSET = "+08:00";

/**
 * 日期归一为 ISO 8601：只写日期或缺少时区时补全，
 * 避免 Halo / Hexo 等按严格 ISO 解析时丢弃条目。
 */
function normalizeExportDate(raw: string): string {
	const value = raw.trim().replace(" ", "T");
	if (!value) return "";
	if (/^\d{4}-\d{2}-\d{2}$/.test(value))
		return `${value}T00:00:00${EXPORT_TZ_OFFSET}`;
	if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) {
		const withSeconds = /T\d{2}:\d{2}:\d{2}$/.test(value)
			? value
			: `${value}:00`;
		return `${withSeconds}${EXPORT_TZ_OFFSET}`;
	}
	return value;
}

export interface ExportedPost {
	slug: string;
	filename: string;
	markdown: string;
	published: boolean;
	updatedAt: string;
}

interface PostRow {
	slug: string;
	title: string;
	date: string;
	updated: string | null;
	published: number;
	password: string;
	fm_json: string;
	r2_key: string;
	author_id: string | null;
	pin_order: number;
	updated_at: string;
}

function parseFmJson(raw: string): PostFrontmatter {
	try {
		const parsed = JSON.parse(raw || "{}");
		return parsed && typeof parsed === "object"
			? (parsed as PostFrontmatter)
			: ({} as PostFrontmatter);
	} catch {
		return {} as PostFrontmatter;
	}
}

/**
 * 导出用文件名：slug + .md。
 * slug 只允许 [a-z0-9-]（见 frontmatter.isValidPostSlug 的写入口校验），
 * 但历史库里可能有中文/大写，这里按 RFC 5987 由调用方编码，不做丢弃。
 */
export function exportFilename(slug: string): string {
	return `${slug}.md`;
}

/**
 * 组装单篇导出内容：以 R2 源文为准（保证 round-trip），
 * 用 D1 元数据补齐源文缺失的 frontmatter 字段，并按发布状态写 draft。
 */
export async function buildExportMarkdown(
	env: CloudflareEnv,
	slug: string,
): Promise<ExportedPost | null> {
	const row = await env.DB.prepare(
		`SELECT slug, title, date, updated, published, password, fm_json, r2_key, author_id, pin_order, updated_at
		 FROM posts WHERE slug = ?`,
	)
		.bind(slug)
		.first<PostRow>();
	if (!row) return null;

	const object = await env.BUCKET.get(row.r2_key);
	if (!object) {
		throw new Error(`R2 正文对象缺失: slug=${slug} r2_key=${row.r2_key}`);
	}
	const source = await object.text();
	const { frontmatter: sourceFm, content } = splitMarkdown(source);
	const d1Fm = parseFmJson(row.fm_json);

	const categories =
		normalizeCategories(sourceFm.categories ?? d1Fm.categories) ?? [];
	const tags = normalizeTags(sourceFm.tags ?? d1Fm.tags) ?? [];

	// 导出用通用 frontmatter：只保留跨平台可识别的字段
	// （Halo / Hexo / Hugo 等按 title + date 校验，published 不是标准键）
	const title = String(sourceFm.title || d1Fm.title || row.title || "");
	const dateRaw = String(sourceFm.date || d1Fm.date || row.date || "");
	const updatedRaw = String(
		sourceFm.updated || d1Fm.updated || row.updated || "",
	);
	const cover = String(sourceFm.cover || d1Fm.cover || "");
	const summary = String(sourceFm.summary || d1Fm.summary || "");
	const password = String(
		sourceFm.password || d1Fm.password || row.password || "",
	);

	const merged: PostFrontmatter = { title };
	const dateIso = normalizeExportDate(dateRaw);
	const updatedIso = normalizeExportDate(updatedRaw);
	if (dateIso) merged.date = dateIso;
	if (updatedIso) merged.updated = updatedIso;
	if (categories.length) merged.categories = categories;
	if (tags.length) merged.tags = tags;
	if (cover) merged.cover = cover;
	if (summary) merged.summary = summary;
	if (password) merged.password = password;
	merged.slug = row.slug;
	if (row.pin_order > 0) merged.pin_order = row.pin_order;
	// 草稿状态以 D1 为准：库里有 draft 但已发布时移除，库里未发布时补 draft: true
	if (row.published !== 1) merged.draft = true;

	return {
		slug: row.slug,
		filename: exportFilename(row.slug),
		markdown: serializeFrontmatter(merged, content),
		published: row.published === 1,
		updatedAt: row.updated_at,
	};
}

export interface ExportTarget {
	slug: string;
	title: string;
	published: number;
	updated_at: string;
	author_id: string | null;
}

/**
 * 批量导出范围：管理员为全部文章；其他后台用户仅自己的文章（author_id 为空视同站长所有）。
 */
export async function listExportTargets(
	env: CloudflareEnv,
	options: { isAdmin: boolean; userId: string; limit?: number },
): Promise<ExportTarget[]> {
	const limit =
		options.limit !== undefined && Number.isFinite(options.limit)
			? Math.max(1, Math.floor(options.limit))
			: undefined;
	const sql = options.isAdmin
		? `SELECT slug, title, published, updated_at, author_id FROM posts ORDER BY date DESC${limit ? " LIMIT ?" : ""}`
		: `SELECT slug, title, published, updated_at, author_id FROM posts WHERE author_id = ? ORDER BY date DESC${limit ? " LIMIT ?" : ""}`;
	const stmt = env.DB.prepare(sql);
	const binds: Array<string | number> = [];
	if (!options.isAdmin) binds.push(options.userId);
	if (limit) binds.push(limit);
	const { results } = await stmt.bind(...binds).all<ExportTarget>();
	return (results ?? []).filter((row) =>
		resolvePostOwner(row.author_id, options.userId, options.isAdmin),
	);
}
