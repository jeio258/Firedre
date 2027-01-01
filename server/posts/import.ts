import type { CloudflareEnv } from "../../types/env";
import { readZip } from "../utils/zip";
import {
	isPublished,
	serializeFrontmatter,
	splitMarkdown,
} from "./frontmatter";
import { resolvePostOwner } from "./ownership";
import { upsertPost } from "./service";

/**
 * 导入时的格式转换：把常见外部写法转成本站通用键，
 * 之后统一按 date / cover / summary / categories / pin_order 落库。
 */
function convertExternalFrontmatter(source: string): string {
	const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return source;
	const lines = match[1].split(/\r?\n/);
	const map: Record<string, string> = {
		published: "date",
		image: "cover",
		excerpt: "summary",
		description: "summary",
		category: "categories",
		top: "pin_order",
	};
	const out: string[] = [];
	for (const line of lines) {
		const kv = line.match(/^([A-Za-z][\w-]*):(.*)$/);
		if (kv) {
			const key = kv[1];
			if (key === "pinned") {
				out.push(`pin_order: ${/true/i.test(kv[2]) ? 1 : 0}`);
				continue;
			}
			const mapped = map[key];
			if (mapped) {
				// 同名目标已存在时先写入者优先，避免 date/published 互相覆盖
				if (!out.some((l) => l.startsWith(`${mapped}:`))) {
					out.push(`${mapped}:${kv[2]}`);
				}
				continue;
			}
		}
		out.push(line);
	}
	return source.replace(match[1], out.join("\n"));
}

export const MAX_IMPORT_FILES = 20;
/** zip 内允许扫描的最大总条目数（含非 md），防止中央目录耗尽 CPU */
export const MAX_IMPORT_ZIP_ENTRIES = 200;
/** 上传压缩包最大字节数（10MB） */
export const MAX_IMPORT_ARCHIVE_BYTES = 10 * 1024 * 1024;
/** 解压后全部条目最大字节数（20MB），防 zip bomb */
export const MAX_IMPORT_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

const READ_ZIP_LIMITS = {
	maxEntries: MAX_IMPORT_ZIP_ENTRIES,
	maxUncompressedBytes: MAX_IMPORT_UNCOMPRESSED_BYTES,
};

function isOverBodyLimit(request: Request): boolean {
	const declared = Number(request.headers.get("content-length") || "0");
	return (
		Number.isFinite(declared) && declared > MAX_IMPORT_ARCHIVE_BYTES + 64 * 1024
	);
}

export interface ImportOutcome {
	file: string;
	slug: string;
	status: "imported" | "overwritten" | "skipped" | "failed";
	reason?: string;
}

export interface ImportResult {
	imported: number;
	overwritten: number;
	skipped: number;
	failed: number;
	items: ImportOutcome[];
}

interface ImportFile {
	name: string;
	text: string;
}

function baseName(path: string): string {
	const clean = path.split("/").pop() ?? path;
	return clean.replace(/\.md$/i, "");
}

/**
 * 文件名转 slug：保留合法字符，非法字符折叠为连字符。
 * 结果为空时用随机 slug 兜底（与后台新建文章的生成规则一致）。
 */
function slugFromFilename(name: string, fallback: () => string): string {
	const normalized = baseName(name)
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-_]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-");
	return normalized || fallback();
}

/** 从文件名取标题：去目录、去 .md、去首尾空白 */
function titleFromFilename(name: string): string {
	return baseName(name)
		.trim()
		.replace(/^[\d.\s_-]+/, "")
		.replace(/[-_\s]+/g, " ")
		.trim();
}

/** 导入补全：缺 title 时取正文首个 H1，再回落文件名；缺 date 时用当天。
 *  走 splitMarkdown/serializeFrontmatter，与站内格式共用同一套读写。 */
function fillMissingFrontmatter(source: string, fallbackTitle: string): string {
	const { frontmatter, content } = splitMarkdown(source);
	let changed = false;
	if (!frontmatter.title) {
		const h1 = content.match(/^#\s+(.+)$/m);
		frontmatter.title = (h1 ? h1[1].trim() : fallbackTitle) || "未命名文章";
		changed = true;
	}
	if (!frontmatter.date) {
		const now = new Date(Date.now() + 8 * 3600_000)
			.toISOString()
			.replace("Z", "+08:00");
		frontmatter.date = now;
		changed = true;
	}
	return changed ? serializeFrontmatter(frontmatter, content) : source;
}

/**
 * 导入 Markdown：按本站格式解析 frontmatter 并写入。
 * 冲突规则：slug 已存在时，仅当该文章归属当前用户（author_id 相同，或为空且本人是站长）才覆盖，
 * 覆盖时保留原 author_id 与原创建时间；其余情况记为 skipped，不覆盖他人文章。
 */
export async function importMarkdownFiles(input: {
	env: CloudflareEnv;
	userId: string;
	isAdmin: boolean;
	files: ImportFile[];
	randomSlug: () => string;
}): Promise<ImportResult> {
	const { env, userId, isAdmin, files, randomSlug } = input;
	const result: ImportResult = {
		imported: 0,
		overwritten: 0,
		skipped: 0,
		failed: 0,
		items: [],
	};

	for (const file of files) {
		const slug = slugFromFilename(file.name, randomSlug);
		try {
			const normalized = fillMissingFrontmatter(
				convertExternalFrontmatter(file.text),
				titleFromFilename(file.name),
			);

			const existing = await env.DB.prepare(
				"SELECT author_id FROM posts WHERE slug = ?",
			)
				.bind(slug)
				.first<{ author_id: string | null }>();

			if (existing) {
				if (!resolvePostOwner(existing.author_id, userId, isAdmin)) {
					result.skipped++;
					result.items.push({
						file: file.name,
						slug,
						status: "skipped",
						reason: "同名文章属于其他作者，未覆盖",
					});
					continue;
				}
			}

			await upsertPost(env, slug, normalized, userId);
			if (existing) {
				result.overwritten++;
				result.items.push({ file: file.name, slug, status: "overwritten" });
			} else {
				result.imported++;
				result.items.push({ file: file.name, slug, status: "imported" });
			}
			void isPublished;
		} catch (error) {
			result.failed++;
			result.items.push({
				file: file.name,
				slug,
				status: "failed",
				reason: error instanceof Error ? error.message : "写入失败",
			});
		}
	}

	return result;
}

/** 从上传请求中取出待导入的 Markdown 文件（单/多文件或 zip） */
export async function collectImportFiles(
	request: Request,
): Promise<{ files: ImportFile[]; error?: string }> {
	if (isOverBodyLimit(request))
		return { files: [], error: "导入文件超过大小上限（10MB）" };

	const contentType = request.headers.get("content-type") || "";
	const decoder = new TextDecoder();
	let textBytes = 0;

	const toImportFile = (name: string, data: Uint8Array): ImportFile | null => {
		textBytes += data.byteLength;
		if (textBytes > MAX_IMPORT_UNCOMPRESSED_BYTES) return null;
		return { name, text: decoder.decode(data) };
	};

	if (
		contentType.includes("application/zip") ||
		contentType.includes("application/octet-stream")
	) {
		const buffer = new Uint8Array(await request.arrayBuffer());
		if (buffer.byteLength > MAX_IMPORT_ARCHIVE_BYTES)
			return { files: [], error: "导入文件超过大小上限（10MB）" };
		if (buffer.length < 22)
			return { files: [], error: "文件为空或不是有效的 zip" };
		let entries: Awaited<ReturnType<typeof readZip>>;
		try {
			entries = await readZip(buffer, READ_ZIP_LIMITS);
		} catch (error) {
			return {
				files: [],
				error: error instanceof Error ? error.message : "zip 解析失败",
			};
		}
		const files: ImportFile[] = [];
		for (const entry of entries) {
			if (!/\.md$/i.test(entry.name) || entry.name.startsWith("__MACOSX/"))
				continue;
			const file = toImportFile(entry.name, entry.data);
			if (!file) return { files: [], error: "导入正文总大小超过上限（20MB）" };
			files.push(file);
		}
		if (files.length > MAX_IMPORT_FILES)
			return { files: [], error: `单次最多导入 ${MAX_IMPORT_FILES} 篇` };
		if (!files.length) return { files: [], error: "zip 内没有 .md 文件" };
		return { files };
	}

	if (contentType.includes("multipart/form-data")) {
		const form = await request.formData();
		const files: ImportFile[] = [];
		const uploads: File[] = [];
		for (const value of form.getAll("files")) {
			if (typeof value !== "string") uploads.push(value);
		}
		const single = form.get("file");
		if (single && typeof single !== "string") uploads.push(single);

		for (const upload of uploads) {
			if (upload.size > MAX_IMPORT_ARCHIVE_BYTES)
				return { files: [], error: "导入文件超过大小上限（10MB）" };
			if (/\.md$/i.test(upload.name)) {
				const file = toImportFile(
					upload.name,
					new Uint8Array(await upload.arrayBuffer()),
				);
				if (!file)
					return { files: [], error: "导入正文总大小超过上限（20MB）" };
				files.push(file);
				continue;
			}
			if (/\.zip$/i.test(upload.name)) {
				const buffer = new Uint8Array(await upload.arrayBuffer());
				let entries: Awaited<ReturnType<typeof readZip>>;
				try {
					entries = await readZip(buffer, READ_ZIP_LIMITS);
				} catch (error) {
					return {
						files: [],
						error: error instanceof Error ? error.message : "zip 解析失败",
					};
				}
				for (const entry of entries) {
					if (!/\.md$/i.test(entry.name) || entry.name.startsWith("__MACOSX/"))
						continue;
					const file = toImportFile(entry.name, entry.data);
					if (!file)
						return { files: [], error: "导入正文总大小超过上限（20MB）" };
					files.push(file);
				}
			}
		}

		if (files.length > MAX_IMPORT_FILES)
			return { files: [], error: `单次最多导入 ${MAX_IMPORT_FILES} 篇` };
		if (!files.length)
			return { files: [], error: "没有可导入的 .md 或 .zip 文件" };
		return { files };
	}

	return { files: [], error: "不支持的请求类型" };
}
