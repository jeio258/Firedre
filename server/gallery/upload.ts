import type { CloudflareEnv } from "../../types/env";
import { UserError } from "../utils/userError";

export const GALLERY_UPLOAD_MAX_SIZE = 25 * 1024 * 1024;

const GALLERY_IMAGE_EXT = new Set([
	"jpg",
	"jpeg",
	"png",
	"webp",
	"avif",
	"gif",
]);

const GALLERY_VIDEO_EXT = new Set(["mp4", "webm", "mov"]);

const MIME_BY_EXT: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	webp: "image/webp",
	avif: "image/avif",
	gif: "image/gif",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
};

export type GalleryUploadMediaType = "image" | "video";

export function detectGalleryUploadType(
	fileName: string,
): GalleryUploadMediaType | null {
	const ext = /\.([a-zA-Z0-9]+)$/.exec(fileName || "")?.[1].toLowerCase();
	if (!ext) return null;
	if (GALLERY_IMAGE_EXT.has(ext)) return "image";
	if (GALLERY_VIDEO_EXT.has(ext)) return "video";
	return null;
}

export function sanitizeGalleryUploadName(fileName: string): string {
	const trimmed = (fileName || "").trim();
	const dot = trimmed.lastIndexOf(".");
	const base = dot > 0 ? trimmed.slice(0, dot) : trimmed;
	const ext = dot > 0 ? trimmed.slice(dot + 1) : "";
	const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "-");
	const cleanBase = clean(base) || "file";
	const cleanExt = clean(ext);
	return cleanExt ? `${cleanBase}.${cleanExt}` : cleanBase;
}

export async function putGalleryFile(
	env: CloudflareEnv,
	slug: string,
	file: File,
	safeName: string,
): Promise<string> {
	const ext = (
		/\.([a-z0-9]+)$/i.exec(safeName)?.[1] ||
		/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ||
		""
	).toLowerCase();
	const contentType = MIME_BY_EXT[ext];
	if (!contentType || !detectGalleryUploadType(safeName))
		throw new UserError("不支持的文件扩展名");
	const objectName = `${Date.now()}-${safeName}`;
	await env.BUCKET.put(
		`gallery/${slug}/files/${objectName}`,
		await file.arrayBuffer(),
		{
			httpMetadata: { contentType },
		},
	);
	return `/api/gallery-files/${slug}/files/${objectName}`;
}
