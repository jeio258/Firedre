import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleAlbumWebDavList } from "../../server/gallery/albumWebdav";
import {
	GALLERY_HUB_R2_KEY,
	galleryAlbumR2Key,
} from "../../server/gallery/constants";
import {
	ALBUM_PASSWORD_DECRYPT_FAILED,
	deleteAlbumPassword,
	getAlbumPassword,
	setAlbumPassword,
} from "../../server/gallery/password";
import { sanitizeGalleryAlbumForPublic } from "../../server/gallery/sanitize";
import {
	getGalleryHub,
	unlockGalleryAlbum,
	upsertGalleryAlbum,
} from "../../server/gallery/service";
import type { GalleryAlbumDetail } from "../../types/gallery";
import { makeR2 } from "../helpers/r2";

function makePasswordDb(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	return {
		store,
		prepare(sql: string) {
			return {
				bind: (...args: unknown[]) => ({
					first: async () =>
						sql.includes("SELECT password FROM album_passwords") &&
						store.has(String(args[0]))
							? { password: store.get(String(args[0])) }
							: null,
					all: async () => ({ results: [] }),
					run: async () => {
						if (sql.includes("INSERT INTO album_passwords"))
							store.set(String(args[0]), String(args[1]));
						else if (sql.includes("DELETE FROM album_passwords"))
							store.delete(String(args[0]));
						return { success: true, meta: { changes: 0 } };
					},
				}),
			};
		},
	};
}

describe("album_passwords（相册密码 D1 存储）", () => {
	const env = {
		DB: makePasswordDb(),
		SESSION_SECRET: "unit-test-secret-0123456789abcdef0123456789abcdef",
	} as unknown as Parameters<typeof getAlbumPassword>[0];
	let db: ReturnType<typeof makePasswordDb>;

	beforeEach(() => {
		db = makePasswordDb();
		(env as { DB: unknown }).DB = db;
	});

	it("未设置、空密码或删除后均视为无口令", async () => {
		expect(await getAlbumPassword(env, "none")).toBe("");
		await setAlbumPassword(env, "test", "123456");
		await setAlbumPassword(env, "test", "   ");
		expect(await getAlbumPassword(env, "test")).toBe("");
		await setAlbumPassword(env, "test", "123456");
		await deleteAlbumPassword(env, "test");
		expect(await getAlbumPassword(env, "test")).toBe("");
	});

	it("设置后可读取回口令（落库为密文）", async () => {
		await setAlbumPassword(env, "test", "123456");
		expect(db.store.get("test")).not.toBe("123456");
		expect(await getAlbumPassword(env, "test")).toBe("123456");
	});

	it("不同相册密码互相隔离", async () => {
		await setAlbumPassword(env, "a", "aaa");
		await setAlbumPassword(env, "b", "bbb");
		expect(await getAlbumPassword(env, "a")).toBe("aaa");
		expect(await getAlbumPassword(env, "b")).toBe("bbb");
	});

	it("历史明文值兼容读取", async () => {
		db.store.set("legacy", "old-plain");
		expect(await getAlbumPassword(env, "legacy")).toBe("old-plain");
	});

	it("无密钥时拒绝明文写入（报错，不降级落库）", async () => {
		const weakEnv = { DB: db } as unknown as Parameters<
			typeof getAlbumPassword
		>[0];
		await expect(setAlbumPassword(weakEnv, "noKey", "pwd")).rejects.toThrow(
			/SESSION_SECRET/,
		);
		expect(db.store.get("noKey")).toBeUndefined();
	});

	it("不同 secret 无法解密（返回失败哨兵，调用方按上锁处理）", async () => {
		await setAlbumPassword(env, "enc", "plain-pwd");
		const otherEnv = {
			DB: db,
			SESSION_SECRET: "another-secret-0123456789abcdef0123456789abcd",
		} as unknown as Parameters<typeof getAlbumPassword>[0];
		expect(await getAlbumPassword(otherEnv, "enc")).toBe(
			ALBUM_PASSWORD_DECRYPT_FAILED,
		);
	});
});

function makeUnlockBucket(sourceBySlug: Record<string, string>) {
	return {
		get: async (key: string) => {
			const slug = key.match(/^gallery\/([^/]+)\/index\.md$/)?.[1];
			const source = slug ? sourceBySlug[slug] : undefined;
			return source ? { text: async () => source } : null;
		},
		put: async (key: string, source: string) => {
			const slug = key.match(/^gallery\/([^/]+)\/index\.md$/)?.[1];
			if (slug) sourceBySlug[slug] = source;
		},
	};
}

function makeUnlockEnv(
	albums: Record<string, string>,
	passwords: Record<string, string>,
) {
	return {
		BUCKET: makeUnlockBucket(albums),
		DB: makePasswordDb(passwords),
		SESSION_SECRET: "unit-test-secret-0123456789abcdef0123456789abcdef",
	} as unknown as Parameters<typeof unlockGalleryAlbum>[0];
}

const UNENCRYPTED_ALBUM =
	"---\nlayout: gallery-album\ntitle: Test\nalbums: []\nencrypted: false\nphotos:\n  - url: /api/gallery-files/a/files/1.jpg\n---\n";
const ENCRYPTED_ALBUM =
	"---\nlayout: gallery-album\ntitle: Test\nencrypted: true\nphotos:\n  - url: /api/gallery-files/b/files/1.jpg\n---\n";
const EDIT_WITHOUT_PASSWORD =
	"---\nlayout: gallery-album\ntitle: 改名\nencrypted: true\nphotos:\n  - url: /api/gallery-files/a/files/1.jpg\n---\n新内容\n";
const EDIT_WITH_PASSWORD =
	"---\nlayout: gallery-album\ntitle: 改名\npassword: newpass\nphotos:\n  - url: /api/gallery-files/a/files/1.jpg\n---\n";

describe("upsertGalleryAlbum 不应清除 D1 相册密码（P1 回归）", () => {
	it("通用编辑不改写 D1 口令：保留已设、不凭空写入", async () => {
		const env = makeUnlockEnv(
			{ a: UNENCRYPTED_ALBUM, b: UNENCRYPTED_ALBUM },
			{ a: "secret123" },
		);
		await upsertGalleryAlbum(env, "a", EDIT_WITHOUT_PASSWORD);
		// 密码框设的密码必须保留，否则普通编辑后加密相册变公开
		expect((await unlockGalleryAlbum(env, "a", "secret123")).ok).toBe(true);
		expect((await unlockGalleryAlbum(env, "a", "wrong")).ok).toBe(false);

		await upsertGalleryAlbum(env, "b", EDIT_WITHOUT_PASSWORD);
		expect((await unlockGalleryAlbum(env, "b", "")).ok).toBe(true);
	});

	it("markdown 显式含 password 时（旧手写相册兼容）仍同步到 D1 并带锁", async () => {
		const env = makeUnlockEnv({ a: UNENCRYPTED_ALBUM }, {});
		await upsertGalleryAlbum(env, "a", EDIT_WITH_PASSWORD);
		expect((await unlockGalleryAlbum(env, "a", "nope")).ok).toBe(false);
		expect((await unlockGalleryAlbum(env, "a", "newpass")).ok).toBe(true);
	});
});

describe("unlockGalleryAlbum 锁门判定以 D1 密码为准（R1 两套真相源修复）", () => {
	it("无 D1 密码即未锁定：encrypted 标记不参与判定", async () => {
		const plain = await unlockGalleryAlbum(
			makeUnlockEnv({ a: UNENCRYPTED_ALBUM }, {}),
			"a",
			"",
		);
		expect(plain.ok).toBe(true);
		if (plain.ok) expect(plain.photos).toHaveLength(1);

		const flagged = await unlockGalleryAlbum(
			makeUnlockEnv({ a: ENCRYPTED_ALBUM }, {}),
			"a",
			"",
		);
		expect(flagged.ok).toBe(true);
		if (flagged.ok) expect(flagged.photos).toHaveLength(1);
	});

	it("有 D1 密码即锁定：encrypted=false 也拒绝错误口令、正确口令放行", async () => {
		const env = makeUnlockEnv({ a: UNENCRYPTED_ALBUM }, { a: "secret123" });
		expect((await unlockGalleryAlbum(env, "a", "wrong")).ok).toBe(false);
		expect((await unlockGalleryAlbum(env, "a", "secret123")).ok).toBe(true);

		const flagged = makeUnlockEnv({ b: ENCRYPTED_ALBUM }, { b: "pw" });
		expect((await unlockGalleryAlbum(flagged, "b", "nope")).ok).toBe(false);
		const right = await unlockGalleryAlbum(flagged, "b", "pw");
		expect(right.ok).toBe(true);
		if (right.ok) expect(right.photos).toHaveLength(1);
	});

	it("密文损坏（enc1 前缀但无法解密）→ 拒绝解锁", async () => {
		const env = makeUnlockEnv(
			{ b: ENCRYPTED_ALBUM },
			{
				b: "enc1:corrupt:corrupt",
			},
		);
		expect((await unlockGalleryAlbum(env, "b", "whatever")).ok).toBe(false);
	});
});

function makeAlbumFixture(
	overrides: Record<string, unknown> = {},
): GalleryAlbumDetail {
	return {
		slug: "test",
		frontmatter: {
			layout: "gallery-album",
			title: "测试相册",
			encrypted: false,
			source: "local",
			password: "secret-123",
			photos: [{ url: "/api/gallery-files/test/files/a.jpg" }],
			...overrides,
		},
		source: undefined,
	} as unknown as GalleryAlbumDetail;
}

describe("sanitizeGalleryAlbumForPublic：锁门只看口令记录", () => {
	it("未锁定相册对外：剔除 password 与扩展键、保留照片", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const out = sanitizeGalleryAlbumForPublic(
			makeAlbumFixture({ encrypted: true, privateNote: "内部备注" }),
			false,
		);
		expect(out.frontmatter.photos).toHaveLength(1);
		expect(out.frontmatter.encrypted).toBe(false);
		expect(out.frontmatter.password).toBeUndefined();
		expect(
			(out.frontmatter as Record<string, unknown>).privateNote,
		).toBeUndefined();
		expect(out.source).toBeUndefined();
		warn.mockRestore();
	});

	it("encrypted=false 但有口令记录：隐藏照片与封面、强制 encrypted=true", () => {
		const out = sanitizeGalleryAlbumForPublic(
			makeAlbumFixture({ encrypted: false, cover: "/cover.jpg" }),
			true,
		);
		expect(out.frontmatter.photos).toEqual([]);
		expect(out.frontmatter.cover).toBeUndefined();
		expect(out.frontmatter.encrypted).toBe(true);
		expect(out.frontmatter.password).toBeUndefined();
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
		return { DB: db, BUCKET: r2 } as never;
	}

	it("encrypted=1 但无口令行：按未上锁，保留封面与数量", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const summary = (await getGalleryHub(makeEnv(null)))?.albums?.[0];
		expect(summary?.encrypted).toBe(false);
		expect(summary?.cover).toBe("/cover.jpg");
		expect(summary?.count).toBe(2);
		warn.mockRestore();
	});

	it("有口令行但 encrypted=0：判定上锁并隐藏封面与数量", async () => {
		const summary = (await getGalleryHub(makeEnv("secret")))?.albums?.[0];
		expect(summary?.encrypted).toBe(true);
		expect(summary?.cover).toBeUndefined();
		expect(summary?.count).toBeUndefined();
	});
});

const PROPFIND_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/files/user/</d:href></d:response>
  <d:response>
    <d:href>/files/user/photo1.jpg</d:href>
    <d:getlastmodified>Wed, 01 Jan 2025 00:00:00 GMT</d:getlastmodified>
    <d:getcontenttype>image/jpeg</d:getcontenttype>
  </d:response>
</d:multistatus>`;

describe("WebDAV 列表：列表与媒体共用同一上锁判定", () => {
	function makeEnv(password: string | null) {
		const r2 = makeR2({
			[GALLERY_HUB_R2_KEY]: "---\nlayout: gallery\nalbums:\n  - dav\n---\n",
			[galleryAlbumR2Key("dav")]:
				'---\nlayout: gallery-album\ntitle: DAV\nsource: webdav\nencrypted: true\nwebdav:\n  url: "https://dav.example.com/files/user"\n---\n',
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
			DB: db,
			BUCKET: r2,
			WEBDAV_PASSWORD: "upstream",
		} as never;
	}

	function stubPropfind() {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(PROPFIND_XML, { status: 207 })),
		);
	}

	it("encrypted=1 但无口令行：按未上锁放行列表", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		stubPropfind();
		const result = await handleAlbumWebDavList(
			{ slug: "dav" },
			{ env: makeEnv(null) },
		);
		expect(result.photos).toHaveLength(1);
		warn.mockRestore();
		vi.unstubAllGlobals();
	});

	it("有口令行：缺少访问口令拒绝，口令正确放行", async () => {
		stubPropfind();
		const env = makeEnv("secret");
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
