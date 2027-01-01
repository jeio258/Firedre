import type {
	AlbumPhoto,
	AlbumWebDavConfig,
	AlbumWebDavRuntimeOptions,
} from "../../types/album";
import { type AlbumAccessParams, verifyAlbumAccess } from "../utils/albumAuth";
import {
	detectMediaTypeFromMime,
	detectMediaTypeFromUrl,
	MEDIA_EXT,
} from "../utils/albumMedia";
import { UserError } from "../utils/userError";
import {
	assertTargetInWebDavScope,
	resolveWebDavConfig,
} from "./albumWebdavEnv";
import { ALBUM_PASSWORD_DECRYPT_FAILED } from "./password";
import { isAlbumLocked } from "./sanitize";

export class AlbumAccessDeniedError extends UserError {}

function assertAlbumAccess(access: AlbumAccessParams) {
	if (!verifyAlbumAccess(access))
		throw new AlbumAccessDeniedError("需要正确的相册访问密码");
}

// 口令密文不可解密（密钥缺失/轮换/损坏）：显式拒绝，不依赖下游空口令回退
function assertAlbumPasswordReadable(albumPassword?: string) {
	if (albumPassword === ALBUM_PASSWORD_DECRYPT_FAILED)
		throw new AlbumAccessDeniedError("相册口令校验不可用，已拒绝访问");
}

export function basicAuthHeader(username?: string, password?: string) {
	if (!username) return undefined;
	return `Basic ${Buffer.from(`${username}:${password ?? ""}`, "utf-8").toString("base64")}`;
}

function decodeHref(href: string) {
	try {
		return decodeURIComponent(href);
	} catch {
		return href;
	}
}

export function resolvePhotoUrl(baseUrl: string, href: string) {
	if (/^https?:\/\//i.test(href)) return href;

	if (href.startsWith("/")) {
		const origin = new URL(baseUrl).origin;
		return `${origin}${href}`;
	}

	const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
	return new URL(href, base).href;
}

export function parseWebDavPropfindXml(
	xml: string,
	baseUrl: string,
): AlbumPhoto[] {
	const entries: {
		href: string;
		lastModified?: string;
		contentType?: string;
	}[] = [];
	const responseBlocks =
		xml.match(
			/<(?:[a-z0-9]+:)?response[\s\S]*?<\/(?:[a-z0-9]+:)?response>/gi,
		) ?? [];

	for (const block of responseBlocks) {
		const hrefMatch = block.match(
			/<(?:[a-z0-9]+:)?href>([\s\S]*?)<\/(?:[a-z0-9]+:)?href>/i,
		);
		if (!hrefMatch) continue;

		const href = decodeHref(hrefMatch[1].trim());
		const modifiedMatch = block.match(
			/<(?:[a-z0-9]+:)?getlastmodified>([\s\S]*?)<\/(?:[a-z0-9]+:)?getlastmodified>/i,
		);
		const contentTypeMatch = block.match(
			/<(?:[a-z0-9]+:)?getcontenttype>([\s\S]*?)<\/(?:[a-z0-9]+:)?getcontenttype>/i,
		);
		entries.push({
			href,
			lastModified: modifiedMatch?.[1]?.trim(),
			contentType: contentTypeMatch?.[1]?.trim(),
		});
	}

	const photos: AlbumPhoto[] = [];
	const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

	for (const entry of entries) {
		const name = fileNameFromHref(entry.href);
		if (!name || !MEDIA_EXT.test(name)) continue;

		const photoUrl = resolvePhotoUrl(normalizedBase, entry.href);
		if (photoUrl.replace(/\/$/, "") === normalizedBase.replace(/\/$/, ""))
			continue;

		const type =
			detectMediaTypeFromMime(entry.contentType) ||
			detectMediaTypeFromUrl(photoUrl) ||
			undefined;
		if (!type) continue;

		photos.push({
			url: photoUrl,
			type,
			date: toPhotoDate(entry.lastModified),
		});
	}

	return photos.sort((a, b) => {
		const ta = a.date ? Date.parse(a.date) : 0;
		const tb = b.date ? Date.parse(b.date) : 0;
		return tb - ta;
	});
}

function toPhotoDate(lastModified?: string) {
	if (!lastModified) return undefined;
	const parsed = Date.parse(lastModified);
	if (Number.isNaN(parsed)) return undefined;
	return new Date(parsed).toISOString().slice(0, 10);
}

function fileNameFromHref(href: string) {
	const clean = href.split("?")[0].replace(/\/$/, "");
	const parts = clean.split("/");
	return decodeHref(parts[parts.length - 1] || "");
}

export async function propfindWebDavAlbum(
	config: AlbumWebDavConfig,
): Promise<AlbumPhoto[]> {
	const url = config.url.endsWith("/") ? config.url : `${config.url}/`;
	const headers: Record<string, string> = {
		Depth: "1",
		"Content-Type": "application/xml; charset=utf-8",
	};

	const auth = basicAuthHeader(config.username, config.password);
	if (auth) headers.Authorization = auth;

	const body = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:getlastmodified/>
    <d:getcontenttype/>
  </d:prop>
</d:propfind>`;

	const response = await fetch(url, {
		method: "PROPFIND",
		headers,
		body,
		signal: AbortSignal.timeout(10000),
	});

	if (!response.ok && response.status !== 207)
		throw new Error(`WebDAV 请求失败 (${response.status})`);

	const xml = await response.text();
	const photos = parseWebDavPropfindXml(xml, url);

	if (!photos.length) throw new Error("WebDAV 目录中未找到图片或视频文件");

	return photos;
}

export async function fetchWebDavFile(
	url: string,
	config: Pick<AlbumWebDavConfig, "username" | "password">,
	options?: { range?: string },
) {
	const headers: Record<string, string> = {};
	const auth = basicAuthHeader(config.username, config.password);
	if (auth) headers.Authorization = auth;
	if (options?.range) headers.Range = options.range;

	const response = await fetch(url, {
		headers,
		redirect: "manual",
		signal: AbortSignal.timeout(10000),
	});
	if (response.status >= 300 && response.status < 400) {
		throw new Error("WebDAV 源返回重定向，出于安全已拒绝跟随");
	}
	if (!response.ok && response.status !== 206)
		throw new Error(`媒体文件加载失败 (${response.status})`);

	return response;
}

export interface AlbumWebDavListRequest {
	slug: string;
	encrypted?: boolean | string;
	albumPassword?: string;
	accessPassword?: string;
}

export async function handleAlbumWebDavList(
	body: AlbumWebDavListRequest,
	options?: AlbumWebDavRuntimeOptions,
) {
	const config = await resolveWebDavConfig(body.slug, options);

	assertAlbumPasswordReadable(config.albumPassword);
	// 上锁判定唯一入口：只看 album_passwords 是否有口令行，encrypted 标记仅装饰
	const locked = isAlbumLocked({
		slug: body.slug,
		hasPasswordRecord: Boolean(config.albumPassword),
		encryptedFlag: config.encrypted,
	});
	assertAlbumAccess({
		encrypted: locked,
		password: config.albumPassword,
		accessPassword: body.accessPassword,
	});
	const photos = await propfindWebDavAlbum(config);
	return { photos };
}

export async function handleAlbumWebDavFile(
	slug: string,
	targetUrl: string,
	accessQuery: {
		encrypted?: boolean | string;
		albumPassword?: string;
		accessPassword?: string;
	},
	range?: string,
	options?: AlbumWebDavRuntimeOptions,
) {
	if (!targetUrl) throw new UserError("缺少媒体地址");

	const config = await resolveWebDavConfig(slug, options);

	assertAlbumPasswordReadable(config.albumPassword);
	// 与列表接口同一判定入口：口令行不存在即未上锁，不再看 encrypted 标记
	const locked = isAlbumLocked({
		slug,
		hasPasswordRecord: Boolean(config.albumPassword),
		encryptedFlag: config.encrypted,
	});
	assertAlbumAccess({
		encrypted: locked,
		password: config.albumPassword,
		accessPassword: accessQuery.accessPassword,
	});
	assertTargetInWebDavScope(targetUrl, config.url);

	const response = await fetchWebDavFile(targetUrl, config, { range });
	const rawContentType = response.headers.get("content-type") || "";
	const contentType = rawContentType.split(";")[0].trim().toLowerCase();
	// 位图仅放行无脚本风险的固定白名单，SVG 一律拒绝；保留相册视频播放所需的固定视频 MIME
	const allowedBitmaps = new Set([
		"image/jpeg",
		"image/png",
		"image/webp",
		"image/avif",
		"image/gif",
	]);
	const allowedVideos = new Set(["video/mp4", "video/webm", "video/quicktime"]);
	if (!allowedBitmaps.has(contentType) && !allowedVideos.has(contentType)) {
		response.body?.cancel().catch(() => {});
		throw new UserError("不支持的媒体类型（仅支持位图与常见视频）");
	}

	// 流式转发：整包 arrayBuffer 缓冲会被大文件撑爆 Worker 内存（Range 请求仅缓冲分片，
	// 但上游忽略 Range 返回 200 时会读入全量）
	if (!response.body) throw new Error("WebDAV 源未返回内容");
	return {
		contentType,
		body: response.body,
		status: response.status,
		contentRange: response.headers.get("content-range"),
		contentLength: response.headers.get("content-length"),
	};
}
