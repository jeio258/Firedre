import type {
	AlbumDetailFrontmatter,
	AlbumPhoto,
	AlbumSummary,
} from "../../types/album";
import type { CloudflareEnv } from "../../types/env";
import type { GalleryAlbumDetail, GalleryHubDetail } from "../../types/gallery";
import { bumpContentVersion } from "../settings/service";
import { runDbBatch } from "../utils/dbBatch";
import { constantTimeEqual } from "../utils/timingSafe";
import { UserError } from "../utils/userError";
import {
	GALLERY_HUB_R2_KEY,
	galleryAlbumR2Key,
	isValidGallerySlug,
} from "./constants";
import type { AlbumD1Data } from "./d1";
import { getAlbumFromD1, getAlbumsFromD1Map, upsertAlbumToD1 } from "./d1";
import {
	normalizeAlbumSlugs,
	parseAlbumSource,
	parseHubSource,
	serializeAlbumMarkdown,
	serializeFrontmatterBlock,
	serializeHubMarkdown,
	splitGalleryMarkdown,
	toAlbumSummary,
} from "./frontmatter";
import {
	getAlbumPassword,
	getAlbumPasswordsMap,
	setAlbumPassword,
} from "./password";
import { isAlbumLocked } from "./sanitize";
import { getAlbumWebDavConfig } from "./webdavConfig";

function summarizeAlbum(
	slug: string,
	frontmatter: AlbumDetailFrontmatter,
	albumPassword: string | undefined,
): AlbumSummary {
	const summary = toAlbumSummary(slug, frontmatter);
	// 加密状态由口令记录推导（统一判定：isAlbumLocked），encrypted 标记只是装饰性元数据
	const locked = isAlbumLocked({
		slug,
		hasPasswordRecord: Boolean(albumPassword),
		encryptedFlag: frontmatter.encrypted,
	});
	summary.encrypted = locked;
	if (locked) {
		summary.cover = undefined;
		summary.count = undefined;
	}
	return summary;
}

// 相册 frontmatter 读取：D1 优先，存量数据回落 R2 index.md
async function resolveAlbumFrontmatter(
	env: CloudflareEnv,
	slug: string,
	d1: AlbumD1Data | undefined,
): Promise<AlbumDetailFrontmatter | null> {
	if (d1) return d1.frontmatter;
	const object = await env.BUCKET.get(galleryAlbumR2Key(slug));
	if (!object) return null;
	return parseAlbumSource(await object.text()).frontmatter;
}

async function loadAlbumSummary(
	env: CloudflareEnv,
	slug: string,
): Promise<AlbumSummary | null> {
	const albumMap = await getAlbumsFromD1Map(env, [slug]);
	const passwordMap = await getAlbumPasswordsMap(env, [slug]);
	const frontmatter = await resolveAlbumFrontmatter(
		env,
		slug,
		albumMap.get(slug),
	);
	if (!frontmatter) return null;
	return summarizeAlbum(slug, frontmatter, passwordMap.get(slug));
}

export async function getGalleryHub(
	env: CloudflareEnv,
	options: { includeSource?: boolean } = {},
): Promise<GalleryHubDetail | null> {
	const object = await env.BUCKET.get(GALLERY_HUB_R2_KEY);
	if (!object) return null;

	const source = await object.text();
	const parsed = parseHubSource(source);
	const slugs = normalizeAlbumSlugs(parsed.frontmatter.albums);
	const [albumMap, passwordMap] = await Promise.all([
		getAlbumsFromD1Map(env, slugs),
		getAlbumPasswordsMap(env, slugs),
	]);

	// 相册 frontmatter 在 D1 缺失时逐个回源 R2；串行 await 会让首字节随相册数线性增长
	// （实测 10 个相册时 TTFB 3.5–5.8s）。并发读取 R2 后只受最慢一次限制。
	const resolved = await Promise.all(
		slugs.map(async (slug) => {
			const frontmatter = await resolveAlbumFrontmatter(
				env,
				slug,
				albumMap.get(slug),
			);
			if (!frontmatter) return null;
			return summarizeAlbum(slug, frontmatter, passwordMap.get(slug));
		}),
	);
	const summaries: AlbumSummary[] = resolved.filter(
		(x): x is AlbumSummary => x !== null,
	);

	return {
		frontmatter: parsed.frontmatter,
		albums: summaries,
		source: options.includeSource ? source : undefined,
	};
}

export async function getGalleryAlbum(
	env: CloudflareEnv,
	slug: string,
	options: { includeSource?: boolean } = {},
): Promise<GalleryAlbumDetail | null> {
	return getGalleryAlbumDetail(env, slug, options);
}

async function getGalleryAlbumDetail(
	env: CloudflareEnv,
	slug: string,
	options: { includeSource?: boolean } = {},
): Promise<GalleryAlbumDetail | null> {
	if (!isValidGallerySlug(slug)) return null;

	const d1 = await getAlbumFromD1(env, slug);
	if (d1) {
		return {
			slug,
			frontmatter: d1.frontmatter,
			source: options.includeSource
				? serializeAlbumMarkdown(d1.frontmatter, d1.content)
				: undefined,
		};
	}

	const object = await env.BUCKET.get(galleryAlbumR2Key(slug));
	if (!object) return null;

	const source = await object.text();
	const parsed = parseAlbumSource(source);

	return {
		slug,
		frontmatter: parsed.frontmatter,
		source: options.includeSource ? source : undefined,
	};
}

export async function unlockGalleryAlbum(
	env: CloudflareEnv,
	slug: string,
	password: string,
): Promise<{ ok: true; photos: AlbumPhoto[] } | { ok: false }> {
	const detail = await getGalleryAlbum(env, slug);
	if (!detail) return { ok: false };

	const albumPassword = await getAlbumPassword(env, slug);
	const locked = isAlbumLocked({
		slug,
		hasPasswordRecord: Boolean(albumPassword),
		encryptedFlag: detail.frontmatter.encrypted,
	});
	if (!locked) return { ok: true, photos: detail.frontmatter.photos || [] };

	if (!constantTimeEqual(password, albumPassword)) return { ok: false };

	return { ok: true, photos: detail.frontmatter.photos || [] };
}

async function updateAlbumFrontmatter(
	env: CloudflareEnv,
	slug: string,
	apply: (
		frontmatter: Record<string, unknown>,
	) => Record<string, unknown> | null,
): Promise<void> {
	if (!isValidGallerySlug(slug)) return;

	// D1 相册回写 D1；仅 R2 存量的相册回写 R2 frontmatter
	const d1 = await getAlbumFromD1(env, slug);
	if (d1) {
		const next = apply(d1.frontmatter as Record<string, unknown>);
		if (!next) return;
		await upsertAlbumToD1(
			env,
			slug,
			next as unknown as AlbumDetailFrontmatter,
			d1.content,
		);
		await bumpContentVersion(env);
		return;
	}

	const object = await env.BUCKET.get(galleryAlbumR2Key(slug));
	if (!object) {
		// D1 与 R2 均无该相册：本次 frontmatter 更新未生效（相册不存在），记录以便排查
		console.warn(
			`[gallery] 相册 frontmatter 更新跳过：D1/R2 均无 slug=${slug}`,
		);
		return;
	}
	const { frontmatter, content } = splitGalleryMarkdown(await object.text());
	const next = apply(frontmatter);
	if (!next) return;

	await env.BUCKET.put(
		galleryAlbumR2Key(slug),
		serializeFrontmatterBlock(next, content),
		{ httpMetadata: { contentType: "text/markdown; charset=utf-8" } },
	);
	await bumpContentVersion(env);
}

export async function setAlbumEncryptedFlag(
	env: CloudflareEnv,
	slug: string,
	encrypted: boolean,
): Promise<void> {
	await updateAlbumFrontmatter(env, slug, (frontmatter) =>
		frontmatter.encrypted === encrypted ? null : { ...frontmatter, encrypted },
	);
}

export async function setAlbumSourceFlag(
	env: CloudflareEnv,
	slug: string,
	source: "local" | "webdav",
): Promise<void> {
	await updateAlbumFrontmatter(env, slug, (frontmatter) =>
		frontmatter.source === source ? null : { ...frontmatter, source },
	);
}

export async function upsertGalleryHub(env: CloudflareEnv, source: string) {
	const parsed = parseHubSource(source);
	const normalized = serializeHubMarkdown(parsed.frontmatter, parsed.content);

	await env.BUCKET.put(GALLERY_HUB_R2_KEY, normalized, {
		httpMetadata: { contentType: "text/markdown; charset=utf-8" },
	});

	const slugs = normalizeAlbumSlugs(parsed.frontmatter.albums);
	const albums: AlbumSummary[] = [];
	for (const slug of slugs) {
		const summary = await loadAlbumSummary(env, slug);
		if (summary) albums.push(summary);
	}

	await bumpContentVersion(env);
	return {
		r2Key: GALLERY_HUB_R2_KEY,
		frontmatter: parsed.frontmatter,
		albums,
	};
}

async function ensureAlbumInHub(env: CloudflareEnv, slug: string) {
	const hub = await getGalleryHub(env, { includeSource: true });
	if (!hub?.source) return;
	const parsed = parseHubSource(hub.source);
	const slugs = normalizeAlbumSlugs(parsed.frontmatter.albums);
	if (slugs.includes(slug)) return; // 已在列表，不重复、不改顺序
	slugs.push(slug);
	parsed.frontmatter.albums = slugs;
	await upsertGalleryHub(
		env,
		serializeHubMarkdown(parsed.frontmatter, parsed.content),
	);
}

export async function updateGalleryAlbumOrder(
	env: CloudflareEnv,
	slugs: string[],
) {
	const clean = slugs.filter(isValidGallerySlug);
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const s of clean) {
		if (seen.has(s)) continue;
		seen.add(s);
		// 仅保留真实存在的相册
		const detail = await getGalleryAlbum(env, s);
		if (detail) unique.push(s);
	}

	const hub = await getGalleryHub(env, { includeSource: true });
	if (!hub?.source) {
		throw new UserError("相册数据不存在");
	}
	const parsed = parseHubSource(hub.source);
	parsed.frontmatter.albums = unique;
	const result = await upsertGalleryHub(
		env,
		serializeHubMarkdown(parsed.frontmatter, parsed.content),
	);
	return result;
}

export async function upsertGalleryAlbum(
	env: CloudflareEnv,
	slug: string,
	source: string,
) {
	if (!isValidGallerySlug(slug)) throw new UserError("相册 slug 格式无效");

	const parsed = parseAlbumSource(source);

	const rawFm = splitGalleryMarkdown(source).frontmatter as Record<
		string,
		unknown
	>;
	const rawPassword =
		typeof rawFm.password === "string" && rawFm.password.trim()
			? rawFm.password.trim()
			: "";
	if (rawPassword) {
		await setAlbumPassword(env, slug, rawPassword);
		parsed.frontmatter.encrypted = true;
	}
	const normalized = serializeAlbumMarkdown(parsed.frontmatter, parsed.content);

	await upsertAlbumToD1(env, slug, parsed.frontmatter, parsed.content);

	await env.BUCKET.put(galleryAlbumR2Key(slug), normalized, {
		httpMetadata: { contentType: "text/markdown; charset=utf-8" },
	});
	// 创建相册：确保该相册进入前端/后台列表（自动追加到末尾）
	await ensureAlbumInHub(env, slug);

	await bumpContentVersion(env);
	return {
		r2Key: galleryAlbumR2Key(slug),
		slug,
		frontmatter: parsed.frontmatter,
	};
}

export async function deleteGalleryAlbum(env: CloudflareEnv, slug: string) {
	if (!isValidGallerySlug(slug)) throw new UserError("相册 slug 格式无效");

	// D1 为权威：先删库（album_webdav 无外键、album_passwords 同理，必须同批显式删，
	// 否则同 slug 重建会继承旧 WebDAV 源与旧口令），
	// 成功后再清 R2；反向操作一旦 R2 失败会留下「库已删、R2 残留」的假成功
	await runDbBatch(env.DB, [
		env.DB.prepare("DELETE FROM albums WHERE slug = ?").bind(slug),
		env.DB.prepare("DELETE FROM album_webdav WHERE album_slug = ?").bind(slug),
		env.DB.prepare("DELETE FROM album_passwords WHERE album_slug = ?").bind(
			slug,
		),
	]);

	// 级联清理相册专属照片对象（_uploads 共享池不受影响）与 index.md，防 R2 孤儿累积；
	// 失败只告警：D1 已删，残留对象可由运维按前缀补删
	const prefix = `gallery/${slug}/files/`;
	let removedFiles = 0;
	try {
		let cursor: string | undefined;
		do {
			const page = await env.BUCKET.list({ prefix, cursor });
			for (const obj of page.objects ?? []) {
				await env.BUCKET.delete(obj.key);
				removedFiles++;
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		await env.BUCKET.delete(galleryAlbumR2Key(slug));
	} catch (e) {
		console.warn(`[gallery] 相册 ${slug} R2 对象清理失败（D1 已删除）`, e);
	}

	await bumpContentVersion(env);

	const hub = await getGalleryHub(env, { includeSource: true });
	if (!hub?.source) return { slug, removedFromHub: false, removedFiles };

	const parsed = parseHubSource(hub.source);
	const nextSlugs = normalizeAlbumSlugs(parsed.frontmatter.albums).filter(
		(item) => item !== slug,
	);
	parsed.frontmatter.albums = nextSlugs;
	await upsertGalleryHub(
		env,
		serializeHubMarkdown(parsed.frontmatter, parsed.content),
	);

	return { slug, removedFromHub: true, removedFiles };
}

export async function setAlbumPhotos(
	env: CloudflareEnv,
	slug: string,
	photos: AlbumPhoto[],
): Promise<void> {
	if (!isValidGallerySlug(slug)) throw new UserError("相册 slug 格式无效");
	const detail = await getGalleryAlbum(env, slug, { includeSource: true });
	if (!detail) throw new UserError("相册不存在");

	const normalizedPhotos = photos.map((p) => ({
		url: p.url,
		...(p.type ? { type: p.type } : {}),
		...(p.poster ? { poster: p.poster } : {}),
		...(p.date ? { date: p.date } : {}),
	}));

	const nextFrontmatter: AlbumDetailFrontmatter = {
		...detail.frontmatter,
		photos: normalizedPhotos,
	};

	// D1 相册：直接写 D1。
	const d1 = await getAlbumFromD1(env, slug);
	if (d1) {
		await upsertAlbumToD1(env, slug, nextFrontmatter, d1.content);
		await bumpContentVersion(env);
		return;
	}

	// 存量 R2 相册：仍走 R2 index.md 更新（保留其他字段）。
	if (!detail.source) throw new UserError("相册不存在");
	const { frontmatter, content } = splitGalleryMarkdown(detail.source);
	frontmatter.photos = normalizedPhotos;
	const normalized = serializeAlbumMarkdown(
		frontmatter as AlbumDetailFrontmatter & { layout?: string },
		content,
	);
	await env.BUCKET.put(galleryAlbumR2Key(slug), normalized, {
		httpMetadata: { contentType: "text/markdown; charset=utf-8" },
	});
	await bumpContentVersion(env);
}

export async function getAlbumWebDavConfigFromR2(
	env: CloudflareEnv,
	slug: string,
) {
	const album = await getGalleryAlbum(env, slug);
	if (!album || album.frontmatter.source !== "webdav") return null;

	const d1 = await getAlbumWebDavConfig(env, slug);
	const url = d1?.url || album.frontmatter.webdav?.url;
	if (!url) return null;

	const albumPassword = await getAlbumPassword(env, slug);
	return {
		url,
		...(d1?.username || album.frontmatter.webdav?.username
			? {
					username: d1?.username || album.frontmatter.webdav?.username,
				}
			: {}),
		encrypted: album.frontmatter.encrypted === true, // 装饰性标记，锁门判定由 isAlbumLocked 以 albumPassword 为准
		// 解密失败哨兵保持非空：消费方据此判定「已上锁」并拒绝，不再塌陷为 undefined
		albumPassword: albumPassword || undefined,
	};
}

export type { AlbumDetailFrontmatter };
