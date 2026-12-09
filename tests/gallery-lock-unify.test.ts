import { describe, expect, it, vi } from "vitest";
import { handleAlbumWebDavList } from "../server/gallery/albumWebdav";
import {
	GALLERY_HUB_R2_KEY,
	galleryAlbumR2Key,
} from "../server/gallery/constants";
import {
	isAlbumLocked,
	sanitizeGalleryAlbumForPublic,
} from "../server/gallery/sanitize";
import { getGalleryHub } from "../server/gallery/service";
import type { GalleryAlbumDetail } from "../types/gallery";
import { makeR2 } from "./helpers/r2";

const PROPFIND_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/files/user/</d:href></d:response>
  <d:response>
    <d:href>/files/user/photo1.jpg</d:href>
    <d:getlastmodified>Wed, 01 Jan 2025 00:00:00 GMT</d:getlastmodified>
    <d:getcontenttype>image/jpeg</d:getcontenttype>
  </d:response>
</d:multistatus>`;

function stubPropfind() {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(PROPFIND_XML, { status: 207 })),
	);
}

function makeAlbum(
	overrides: Record<string, unknown> = {},
): GalleryAlbumDetail {
	return {
		slug: "test",
		frontmatter: {
			layout: "gallery-album",
			title: "测试相册",
			source: "local",
			photos: [{ url: "/api/gallery-files/test/files/a.jpg" }],
			...overrides,
		},
	} as unknown as GalleryAlbumDetail;
}

describe("isAlbumLocked：上锁判定的唯一入口", () => {
	it("有口令记录即上锁（与 encrypted 标记无关）", () => {
		expect(
			isAlbumLocked({
				slug: "a",
				hasPasswordRecord: true,
				encryptedFlag: false,
			}),
		).toBe(true);
	});

	it("无口令记录即未上锁，即使 encrypted 标记为真（并告警）", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(
			isAlbumLocked({
				slug: "a",
				hasPasswordRecord: false,
				encryptedFlag: true,
			}),
		).toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0][0])).toContain("按未上锁处理");
		warn.mockRestore();
	});

	it("无口令记录且无 encrypted 标记：静默按未上锁处理", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(isAlbumLocked({ slug: "a", hasPasswordRecord: false })).toBe(false);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});
});

describe("sanitizeGalleryAlbumForPublic：锁门只看口令记录", () => {
	it("encrypted=true 但无口令记录：按未上锁放行照片并告警", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const out = sanitizeGalleryAlbumForPublic(
			makeAlbum({ encrypted: true }),
			false,
		);
		expect(out.frontmatter.photos).toHaveLength(1);
		expect(out.frontmatter.encrypted).toBe(false);
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});

	it("encrypted=false 但有口令记录：隐藏照片并强制 encrypted=true", () => {
		const out = sanitizeGalleryAlbumForPublic(
			makeAlbum({ encrypted: false }),
			true,
		);
		expect(out.frontmatter.photos).toEqual([]);
		expect(out.frontmatter.encrypted).toBe(true);
		expect(out.frontmatter.cover).toBeUndefined();
	});

	it("扩展 frontmatter 键不下发给匿名请求", () => {
		const out = sanitizeGalleryAlbumForPublic(
			makeAlbum({ privateNote: "内部备注" }),
			false,
		);
		expect(
			(out.frontmatter as Record<string, unknown>).privateNote,
		).toBeUndefined();
	});
});

describe("getGalleryHub：摘要加密状态由口令记录推导", () => {
	function makeEnv(password: string | null) {
		const r2 = makeR2({
			[GALLERY_HUB_R2_KEY]: "---\nlayout: gallery\nalbums:\n  - firefly\n---\n",
			[galleryAlbumR2Key("firefly")]:
				"---\nlayout: gallery-album\ntitle: 流萤\nsource: local\nencrypted: true\ncover: /cover.jpg\nphotos:\n  - url: /a.jpg\n  - url: /b.jpg\n---\n",
		});
		const db = {
			prepare(sql: string) {
				const stmt: Record<string, unknown> = {};
				stmt.bind = () => stmt;
				stmt.first = async () => null;
				stmt.all = async () => ({
					results:
						sql.includes("FROM album_passwords") && password
							? [{ album_slug: "firefly", password }]
							: [],
				});
				stmt.run = async () => ({ success: true, meta: { changes: 0 } });
				return stmt;
			},
		};
		return { env: { DB: db, BUCKET: r2 } as never, r2 };
	}

	it("encrypted=1 但无口令行：按未上锁，保留封面与数量", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { env } = makeEnv(null);
		const summary = (await getGalleryHub(env))?.albums?.[0];
		expect(summary?.encrypted).toBe(false);
		expect(summary?.cover).toBe("/cover.jpg");
		expect(summary?.count).toBe(2);
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});

	it("有口令行但 encrypted=0：判定上锁并隐藏封面与数量", async () => {
		const { env } = makeEnv("secret");
		const summary = (await getGalleryHub(env))?.albums?.[0];
		expect(summary?.encrypted).toBe(true);
		expect(summary?.cover).toBeUndefined();
		expect(summary?.count).toBeUndefined();
	});
});

describe("WebDAV 列表：列表与媒体共用同一上锁判定", () => {
	function makeEnv(password: string | null) {
		const albumMd =
			'---\nlayout: gallery-album\ntitle: DAV\nsource: webdav\nencrypted: true\nwebdav:\n  url: "https://dav.example.com/files/user"\n---\n';
		const r2 = makeR2({
			[GALLERY_HUB_R2_KEY]: "---\nlayout: gallery\nalbums:\n  - dav\n---\n",
			[galleryAlbumR2Key("dav")]: albumMd,
		});
		const db = {
			prepare(sql: string) {
				const stmt: Record<string, unknown> = {};
				stmt.bind = () => stmt;
				stmt.first = async () =>
					sql.includes("FROM album_passwords") && password
						? { password }
						: null;
				stmt.all = async () => ({ results: [] });
				stmt.run = async () => ({ success: true, meta: { changes: 0 } });
				return stmt;
			},
		};
		return {
			env: {
				DB: db,
				BUCKET: r2,
				WEBDAV_PASSWORD: "upstream",
			} as never,
		};
	}

	it("encrypted=1 但无口令行：按未上锁放行列表", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		stubPropfind();
		const { env } = makeEnv(null);
		const result = await handleAlbumWebDavList({ slug: "dav" }, { env });
		expect(result.photos).toHaveLength(1);
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
		vi.unstubAllGlobals();
	});

	it("有口令行：缺少访问口令拒绝，口令正确放行", async () => {
		stubPropfind();
		const { env } = makeEnv("secret");
		await expect(
			handleAlbumWebDavList({ slug: "dav" }, { env }),
		).rejects.toThrow("需要正确的相册访问密码");
		const result = await handleAlbumWebDavList(
			{ slug: "dav", accessPassword: "secret" },
			{ env },
		);
		expect(result.photos).toHaveLength(1);
		vi.unstubAllGlobals();
	});
});
