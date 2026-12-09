import type { GalleryAlbumDetail } from "../../types/gallery";

/**
 * 相册「是否上锁」的唯一判定入口（service / sanitize / albumWebdav 三处共用）。
 *
 * 判据只有一个：album_passwords 是否存在该相册的口令记录（列为 album_passwords.password，
 * 解密失败哨兵同样代表记录存在）。albums.encrypted 列与 frontmatter.encrypted 只是装饰性
 * 元数据，不参与判定 —— 否则会出现「列表显示加密、实际可直接访问」或反过来的两套真相源。
 *
 * 发现 encrypted=1 却无口令记录的脏数据：按未上锁处理并告警，不静默锁死公开内容。
 */
export function isAlbumLocked(params: {
	slug: string;
	hasPasswordRecord: boolean;
	encryptedFlag?: boolean;
}): boolean {
	if (params.hasPasswordRecord) return true;
	if (params.encryptedFlag === true) {
		console.warn(
			`[gallery] 相册 ${params.slug} 标了 encrypted 但 album_passwords 无口令记录，按未上锁处理`,
		);
	}
	return false;
}

// 匿名可见字段白名单：后台编辑链路保留的扩展 frontmatter 键不下发给匿名请求，
// 避免手写 frontmatter 里的私有字段随公开接口外泄
const PUBLIC_ALBUM_FIELDS = [
	"layout",
	"title",
	"cover",
	"desc",
	"date",
	"location",
	"tags",
	"comment",
	"encrypted",
	"source",
	"webdav",
	"photos",
	"passwordHint",
] as const;

export function sanitizeGalleryAlbumForPublic(
	detail: GalleryAlbumDetail,
	hasPasswordRecord: boolean,
): GalleryAlbumDetail {
	const locked = isAlbumLocked({
		slug: detail.slug,
		hasPasswordRecord,
		encryptedFlag: detail.frontmatter.encrypted,
	});

	const source = detail.frontmatter as Record<string, unknown>;
	const frontmatter: Record<string, unknown> = {};
	for (const key of PUBLIC_ALBUM_FIELDS) {
		if (source[key] !== undefined) frontmatter[key] = source[key];
	}
	// 加密状态对外只暴露判定结果，不暴露装饰性标记
	frontmatter.encrypted = locked;

	if (locked) {
		frontmatter.cover = undefined; // 与列表摘要一致：加密相册不暴露封面
		frontmatter.photos = [];
		// 加密相册对外最小暴露：不返回 WebDAV 服务器地址/账号，避免便于定向攻击
		frontmatter.webdav = undefined;
	}

	return {
		slug: detail.slug,
		frontmatter: frontmatter as GalleryAlbumDetail["frontmatter"],
		source: undefined,
	};
}
