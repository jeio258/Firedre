import YAML from "yaml";
import type {
	AlbumDetailFrontmatter,
	AlbumPhoto,
	AlbumSource,
	AlbumSummary,
	AlbumWebDavFrontmatterConfig,
	GalleryHubFrontmatter,
} from "../../types/album";
import { FRONTMATTER_RE } from "../utils/frontmatter";

// 由 buildAlbumPayload 负责重建的键：值以规范化结果为准，不参与「未知键原样保留」
const ALBUM_MANAGED_KEYS = new Set([
	"layout",
	"title",
	"source",
	"date",
	"cover",
	"desc",
	"location",
	"tags",
	"comment",
	"encrypted",
	"webdav",
	"photos",
	// 口令只存 album_passwords（加密），绝不写回文件
	"password",
]);

// 原型污染入口：任何来源都不落盘、不拷入结果对象
const FORBIDDEN_FRONTMATTER_KEYS = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

/** 白名单外字段（客户端提交的扩展键）：保存时合并保留，不重建丢弃 */
function pickExtraFrontmatter(
	raw: Record<string, unknown>,
): Record<string, unknown> {
	const extras: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (ALBUM_MANAGED_KEYS.has(key) || FORBIDDEN_FRONTMATTER_KEYS.has(key))
			continue;
		if (value === undefined) continue;
		extras[key] = value;
	}
	return extras;
}

function normalizePhoto(raw: Record<string, unknown>): AlbumPhoto {
	const type =
		raw.type === "video" || raw.type === "image" ? raw.type : undefined;
	return {
		url: String(raw.url || ""),
		date: raw.date ? String(raw.date) : undefined,
		type,
		poster: raw.poster ? String(raw.poster) : undefined,
	};
}

export function splitGalleryMarkdown(source: string) {
	const match = source.match(FRONTMATTER_RE);
	if (!match) {
		return {
			frontmatter: {} as Record<string, unknown>,
			content: source,
		};
	}

	const parsed = YAML.parse(match[1]);
	return {
		frontmatter: (parsed && typeof parsed === "object" ? parsed : {}) as Record<
			string,
			unknown
		>,
		content: match[2],
	};
}

export function normalizeAlbumSlugs(value: unknown): string[] {
	if (!Array.isArray(value)) return [];

	return value
		.map((item) => {
			if (typeof item === "string") return item.trim();
			if (item && typeof item === "object" && "slug" in item)
				return String((item as { slug?: string }).slug || "").trim();
			return "";
		})
		.filter(Boolean);
}

export function normalizeAlbumFrontmatter(
	raw: Record<string, unknown>,
): AlbumDetailFrontmatter & { layout?: string } {
	const source = raw.source === "webdav" ? "webdav" : "local";
	const photosRaw = Array.isArray(raw.photos) ? raw.photos : [];
	const photos =
		source === "local"
			? photosRaw
					.filter((item) => item && typeof item === "object")
					.map((item) => normalizePhoto(item as Record<string, unknown>))
					.filter((photo) => photo.url)
			: undefined;

	let webdav: AlbumWebDavFrontmatterConfig | undefined;
	if (source === "webdav" && raw.webdav && typeof raw.webdav === "object") {
		const block = raw.webdav as Record<string, unknown>;
		const url = String(block.url || "").trim();
		if (url) {
			webdav = {
				url,
				username: block.username ? String(block.username) : undefined,
			};
		}
	}

	return {
		layout: "gallery-album",
		title: raw.title ? String(raw.title) : undefined,
		cover: raw.cover ? String(raw.cover) : undefined,
		desc: raw.desc ? String(raw.desc) : undefined,
		date: raw.date ? String(raw.date) : undefined,
		location: raw.location ? String(raw.location) : undefined,
		tags: Array.isArray(raw.tags) ? raw.tags.map(String) : undefined,
		comment: raw.comment === true ? true : undefined,
		encrypted: raw.encrypted === true,
		source,
		webdav,
		photos,
		// 白名单外字段随规范化结果带出：后台回显后可原样回写，保存不丢扩展键
		...pickExtraFrontmatter(raw),
	} as AlbumDetailFrontmatter & { layout?: string };
}

export function normalizeHubFrontmatter(
	raw: Record<string, unknown>,
): GalleryHubFrontmatter & {
	title?: string;
	icon?: string;
	layout?: string;
	comment?: boolean;
} {
	return {
		layout: "gallery",
		title: raw.title ? String(raw.title) : "相册",
		icon: raw.icon ? String(raw.icon) : "i-ri-gallery-line",
		cover: raw.cover ? String(raw.cover) : undefined,
		comment: raw.comment === true ? true : undefined,
		albums: normalizeAlbumSlugs(raw.albums),
	};
}

export function toAlbumSummary(
	slug: string,
	frontmatter: AlbumDetailFrontmatter,
): AlbumSummary {
	const photos = Array.isArray(frontmatter.photos) ? frontmatter.photos : [];
	const isWebDav = frontmatter.source === "webdav";

	return {
		slug,
		title: frontmatter.title || slug,
		date: frontmatter.date || "",
		cover: frontmatter.cover,
		desc: frontmatter.desc,
		// 加密相册不向外泄露照片数量（避免信息泄漏），count 置 undefined；
		// 是否上锁由调用方按口令记录判定（isAlbumLocked），不在此处看 encrypted 标记
		count: isWebDav ? undefined : photos.length || undefined,
		location: frontmatter.location,
		tags: Array.isArray(frontmatter.tags) ? frontmatter.tags : undefined,
		encrypted: !!frontmatter.encrypted,
		source: frontmatter.source as AlbumSource | undefined,
	};
}

function buildAlbumPayload(
	frontmatter: AlbumDetailFrontmatter & { layout?: string },
) {
	const payload: Record<string, unknown> = {
		// 合并而非按白名单重建：客户端提交的未知键原样保留（不丢扩展字段），
		// 仅过滤由本函数重建的管理键、口令与原型污染危险键
		...pickExtraFrontmatter(frontmatter as unknown as Record<string, unknown>),
		layout: "gallery-album",
		title: frontmatter.title || "",
		source: frontmatter.source || "local",
	};

	if (frontmatter.date?.trim()) payload.date = frontmatter.date.trim();
	if (frontmatter.cover?.trim()) payload.cover = frontmatter.cover.trim();
	if (frontmatter.desc?.trim()) payload.desc = frontmatter.desc.trim();
	if (frontmatter.location?.trim())
		payload.location = frontmatter.location.trim();
	if (Array.isArray(frontmatter.tags) && frontmatter.tags.length)
		payload.tags = frontmatter.tags.map(String);
	if (frontmatter.comment === true) payload.comment = true;

	payload.encrypted = frontmatter.encrypted === true;

	if (frontmatter.source === "webdav" && frontmatter.webdav?.url) {
		payload.webdav = {
			url: frontmatter.webdav.url.trim(),
			...(frontmatter.webdav.username?.trim()
				? { username: frontmatter.webdav.username.trim() }
				: {}),
		};
	} else if (frontmatter.source !== "webdav") {
		payload.photos = Array.isArray(frontmatter.photos)
			? frontmatter.photos.map((photo) => {
					const item: Record<string, string> = { url: photo.url.trim() };
					if (photo.date?.trim()) item.date = photo.date.trim();
					if (photo.type) item.type = photo.type;
					if (photo.poster?.trim()) item.poster = photo.poster.trim();
					return item;
				})
			: [];
	}

	return payload;
}

const YAML_OPTIONS = {
	lineWidth: 0,
	defaultKeyType: "PLAIN",
	defaultStringType: "QUOTE_DOUBLE",
} as const;

export function serializeFrontmatterBlock(
	payload: unknown,
	content = "",
): string {
	const yaml = YAML.stringify(payload, YAML_OPTIONS).trimEnd();
	return `---\n${yaml}\n---\n${content}`;
}

export function serializeHubMarkdown(
	frontmatter: GalleryHubFrontmatter & {
		title?: string;
		icon?: string;
		layout?: string;
		comment?: boolean;
	},
	content = "",
) {
	const payload: Record<string, unknown> = {
		layout: "gallery",
		title: frontmatter.title || "相册",
		icon: frontmatter.icon || "i-ri-gallery-line",
	};

	if (frontmatter.cover?.trim()) payload.cover = frontmatter.cover.trim();
	if (frontmatter.comment === true) payload.comment = true;

	const slugs = normalizeAlbumSlugs(frontmatter.albums);
	if (slugs.length) payload.albums = slugs;

	return serializeFrontmatterBlock(payload, content);
}

export function serializeAlbumMarkdown(
	frontmatter: AlbumDetailFrontmatter & { layout?: string },
	content = "",
) {
	return serializeFrontmatterBlock(buildAlbumPayload(frontmatter), content);
}

export function parseHubSource(source: string) {
	const { frontmatter, content } = splitGalleryMarkdown(source);
	return {
		frontmatter: normalizeHubFrontmatter(frontmatter),
		content,
	};
}

export function parseAlbumSource(source: string) {
	const { frontmatter, content } = splitGalleryMarkdown(source);
	return {
		frontmatter: normalizeAlbumFrontmatter(frontmatter),
		content,
	};
}
