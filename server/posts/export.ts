import type { PostFrontmatter } from "../../types/posts";
import type { CloudflareEnv } from "../../types/env";
import {
	normalizeCategories,
	normalizeTags,
	serializeFrontmatter,
	splitMarkdown,
} from "./frontmatter";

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
		`SELECT slug, title, date, updated, published, password, fm_json, r2_key, author_id, updated_at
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

	const merged: PostFrontmatter = {
		...d1Fm,
		...sourceFm,
		title: String(sourceFm.title || d1Fm.title || row.title || ""),
		published: String(
			sourceFm.published || sourceFm.date || d1Fm.published || row.date || "",
		),
	};

	const categories =
		normalizeCategories(merged.categories) ??
		(merged.category ? [String(merged.category)] : []);
	const tags = normalizeTags(merged.tags) ?? [];
	if (categories.length) merged.categories = categories;
	if (tags.length) merged.tags = tags;

	const password = String(merged.password || row.password || "");
	if (password) merged.password = password;

	// 草稿状态以 D1 为准：库里有 draft 但已发布时移除，库里未发布时补 draft: true
	if (row.published === 1) {
		delete merged.draft;
	} else {
		merged.draft = true;
	}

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
	options: { isAdmin: boolean; userId: string },
): Promise<ExportTarget[]> {
	const sql = options.isAdmin
		? `SELECT slug, title, published, updated_at, author_id FROM posts ORDER BY date DESC`
		: `SELECT slug, title, published, updated_at, author_id FROM posts WHERE author_id = ? ORDER BY date DESC`;
	const stmt = env.DB.prepare(sql);
	const { results } = options.isAdmin
		? await stmt.all<ExportTarget>()
		: await stmt.bind(options.userId).all<ExportTarget>();
	return results ?? [];
}
