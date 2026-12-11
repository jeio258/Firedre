import type { PostFrontmatter } from "../../types/posts";
import { FRONTMATTER_RE } from "../utils/frontmatter";

function parseSimpleYaml(yaml: string): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	let currentKey: string | null = null;
	let listItems: string[] | null = null;

	function flushList() {
		if (currentKey && listItems) result[currentKey] = listItems;
		listItems = null;
	}

	for (const rawLine of yaml.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		if (!line.trim() || line.trim().startsWith("#")) continue;

		const listMatch = line.match(/^\s*-\s+(.+)$/);
		if (listMatch && listItems) {
			listItems.push(unquote(listMatch[1].trim()));
			continue;
		}

		flushList();

		const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!kvMatch) continue;

		const key = kvMatch[1];
		const value = kvMatch[2].trim();
		currentKey = key;

		if (!value) {
			listItems = [];
			continue;
		}

		result[key] = parseScalar(value);
	}

	flushList();
	return result;
}

function unquote(value: string) {
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	) {
		return value.slice(1, -1);
	}
	return value;
}

type YamlScalar = string | number | boolean | YamlScalar[];

function parseScalar(value: string): YamlScalar {
	const unquoted = unquote(value);
	if (unquoted === "true") return true;
	if (unquoted === "false") return false;
	if (/^-?\d+$/.test(unquoted)) return Number(unquoted);
	// YAML 内联数组：tags: [a, b, "c"]
	if (unquoted.startsWith("[") && unquoted.endsWith("]")) {
		const inner = unquoted.slice(1, -1).trim();
		if (!inner) return [];
		const items: YamlScalar[] = inner
			.split(",")
			.map((item) => parseScalar(item.trim()))
			.filter((item) => item !== "");
		return items;
	}
	return unquoted;
}

/**
 * 统一到跨平台可识别的键：published→date、image→cover、excerpt/description→summary。
 * 站点专有键（password/series/comment/pinned 等）原样保留，外部平台忽略即可。
 * 读取端统一走这里，因此存量内容无需批量改写。
 */
export function canonicalizeFrontmatter(
	fm: PostFrontmatter,
): PostFrontmatter {
	const out: PostFrontmatter = { ...fm };

	const date = fm.date || fm.published;
	if (date) out.date = String(date);
	else delete out.date;
	delete out.published;

	const cover = fm.cover || fm.image;
	if (cover) out.cover = String(cover);
	else delete out.cover;
	delete out.image;

	const summary = fm.summary || fm.excerpt || fm.description;
	if (summary) out.summary = String(summary);
	else delete out.summary;
	delete out.excerpt;
	delete out.description;

	const categories = normalizeCategories(fm.categories ?? fm.category);
	if (categories) out.categories = categories;
	else delete out.categories;
	delete out.category;

	const tags = normalizeTags(fm.tags);
	if (tags) out.tags = tags;
	else delete out.tags;

	return out;
}

export function splitMarkdown(source: string) {
	const match = source.match(FRONTMATTER_RE);
	if (!match) return { frontmatter: {} as PostFrontmatter, content: source };

	const parsed = parseSimpleYaml(match[1]);
	return {
		frontmatter: canonicalizeFrontmatter(parsed as PostFrontmatter),
		content: match[2],
	};
}

// 版本化正文 key：内容哈希驱动，写新对象后原子切换 D1 指针，杜绝元数据/正文错位
// （存量行 r2_key 仍为 posts/{slug}.md，读取走行内值，懒迁移不受影响）
export function postR2Key(slug: string, hash: string) {
	return `posts/${slug}/${hash}.md`;
}

export function encodePostPath(slug: string) {
	const segments = slug
		.split("/")
		.filter(Boolean)
		.map((segment) => encodeURIComponent(segment));
	return `/posts/${segments.join("/")}`;
}

export function decodePostSlug(pathSegment: string) {
	try {
		return pathSegment
			.split("/")
			.map((segment) => decodeURIComponent(segment))
			.join("/");
	} catch {
		return pathSegment;
	}
}

export function isValidPostSlug(slug: string) {
	if (!slug || slug.trim() !== slug) return false;
	if (slug.includes("..") || slug.includes("\\")) return false;
	if (slug.startsWith("/") || slug.endsWith("/") || slug.includes("//"))
		return false;
	return slug.split("/").every((segment) => /^[a-zA-Z0-9._-]+$/.test(segment));
}

export function normalizeTags(
	tags: PostFrontmatter["tags"],
): string[] | undefined {
	if (!tags) return undefined;
	if (Array.isArray(tags)) return tags.map(String).filter(Boolean);
	return [String(tags)].filter(Boolean);
}

export function normalizeCategories(categories: PostFrontmatter["categories"]) {
	if (!categories) return undefined;
	if (Array.isArray(categories)) return categories.map(String).filter(Boolean);
	return [String(categories)].filter(Boolean);
}

export function resolveCategories(
	frontmatter: PostFrontmatter,
): string[] | undefined {
	const normalized = normalizeCategories(frontmatter.categories);
	if (normalized && normalized.length > 0) return normalized;
	if (frontmatter.category) {
		const single = String(frontmatter.category).trim();
		return single ? [single] : undefined;
	}
	return undefined;
}

export function categoryPathFromFrontmatter(
	categories: PostFrontmatter["categories"],
): string {
	if (!categories) return "Uncategorized";
	if (typeof categories === "string")
		return categories.trim() || "Uncategorized";
	const parts = categories.map(String).filter(Boolean);
	return parts.length ? parts.join("/") : "Uncategorized";
}

export function isPublished(fm: PostFrontmatter) {
	if (fm.draft === true || fm.hidden === true) return false;
	return true;
}

export function serializeFrontmatter(fm: PostFrontmatter, content: string) {
	const lines = ["---"];
	for (const [key, value] of Object.entries(fm)) {
		if (value === undefined || value === null) continue;
		if (Array.isArray(value)) {
			lines.push(`${key}:`);
			for (const item of value) lines.push(`  - ${item}`);
			continue;
		}
		// 仅在会破坏 YAML 纯量时才加引号：开头特殊字符、`冒号+空格`、`空格+井号`、结尾冒号
		if (typeof value === "string" && /^[-?:,\[\]{}#&*!|>'"%@`]|: | #|:$/.test(value))
			lines.push(`${key}: "${value.replace(/"/g, '\\"')}"`);
		else lines.push(`${key}: ${value}`);
	}
	lines.push("---", "");
	return `${lines.join("\n")}${content}`;
}

export function mapFrontmatterToRecord(frontmatter: PostFrontmatter) {
	const categories =
		normalizeCategories(frontmatter.categories) ??
		(frontmatter.category ? [String(frontmatter.category)] : []);
	const tags = normalizeTags(frontmatter.tags) ?? [];
	// 日期规范化：非法日期置空不写入 D1（RSS 处 new Date(post.date || 0) 已兜底）；合法保留原串
	const rawDate = String(frontmatter.published || frontmatter.date || "");
	const date =
		rawDate && !Number.isNaN(new Date(rawDate).getTime()) ? rawDate : "";
	const cover = frontmatter.image || frontmatter.cover || "";
	const description = frontmatter.description || frontmatter.excerpt || "";
	const excerpt = frontmatter.excerpt || frontmatter.description || "";
	const password = String(frontmatter.password || "");
	const pinOrder = normalizePinOrderValue(
		frontmatter.pin_order ?? (frontmatter.pinned ? 1 : frontmatter.top),
	);
	const published = isPublished(frontmatter) ? 1 : 0;

	return {
		title: String(frontmatter.title || ""),
		date,
		updated: frontmatter.updated ? String(frontmatter.updated) : undefined,
		description,
		excerpt,
		categories,
		tags,
		cover,
		password,
		pinOrder,
		published,
	};
}

function normalizePinOrderValue(value: unknown): number {
	if (value === undefined || value === null || value === "" || value === false)
		return 0;
	if (value === true) return 1;
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return Math.floor(n);
}
