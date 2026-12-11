import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleAlbumWebdavHttp } from "../../server/gallery/albumWebdavHttp";
import {
	GALLERY_HUB_R2_KEY,
	galleryAlbumR2Key,
} from "../../server/gallery/constants";
import {
	getAlbumFromD1,
	getAlbumsFromD1Map,
	upsertAlbumToD1,
} from "../../server/gallery/d1";
import {
	parseAlbumSource,
	serializeAlbumMarkdown,
} from "../../server/gallery/frontmatter";
import { setAlbumPassword } from "../../server/gallery/password";
import {
	updateGalleryAlbumOrder,
	upsertGalleryAlbum,
} from "../../server/gallery/service";
import { setAlbumWebDavConfig } from "../../server/gallery/webdavConfig";
import { type D1Like, makeD1, makeNullD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";
import { makeR2, type R2Stub } from "../helpers/r2";

let d1Db: DatabaseSync;
let d1Env: { DB: D1Like };

beforeAll(() => {
	d1Db = new DatabaseSync(":memory:");
	d1Db.exec("PRAGMA foreign_keys = ON");
	applyMigrations(d1Db, ["0001_init.sql"]);
	d1Env = { DB: makeD1(d1Db) };
});

describe("相册 D1 数据层", () => {
	it("upsert 写入元数据 + 照片，get 读回结构一致", async () => {
		await upsertAlbumToD1(
			d1Env,
			"test-album",
			{
				title: "我的相册",
				desc: "测试描述",
				date: "2026-08-31",
				location: "杭州市",
				tags: ["旅行", "风景"],
				cover: "https://x/cover.jpg",
				encrypted: true,
				source: "local",
				photos: [
					{ url: "https://x/1.jpg", type: "image" },
					{
						url: "https://x/video.mp4",
						type: "video",
						poster: "https://x/p.jpg",
					},
					{ url: "https://x/2.jpg" },
				],
			},
			"# 正文内容",
		);

		const data = await getAlbumFromD1(d1Env, "test-album");
		expect(data).not.toBeNull();
		expect(data!.frontmatter.title).toBe("我的相册");
		expect(data!.frontmatter.desc).toBe("测试描述");
		expect(data!.frontmatter.date).toBe("2026-08-31");
		expect(data!.frontmatter.location).toBe("杭州市");
		expect(data!.frontmatter.tags).toEqual(["旅行", "风景"]);
		expect(data!.frontmatter.cover).toBe("https://x/cover.jpg");
		expect(data!.frontmatter.encrypted).toBe(true);
		expect(data!.frontmatter.photos).toHaveLength(3);
		expect(data!.frontmatter.photos![0].url).toBe("https://x/1.jpg");
		expect(data!.frontmatter.photos![2].url).toBe("https://x/2.jpg");
		expect(data!.content).toBe("# 正文内容");
	});

	it("upsert 覆盖已有相册并更新照片列表", async () => {
		await upsertAlbumToD1(
			d1Env,
			"test-album",
			{
				title: "改后",
				source: "local",
				photos: [{ url: "https://x/new.jpg" }],
			},
			"新正文",
		);
		const data = await getAlbumFromD1(d1Env, "test-album");
		expect(data!.frontmatter.title).toBe("改后");
		expect(data!.frontmatter.photos).toHaveLength(1);
		expect(data!.frontmatter.photos![0].url).toBe("https://x/new.jpg");
		expect(data!.content).toBe("新正文");
	});

	it("delete 级联删除照片", async () => {
		await d1Env.DB.prepare("DELETE FROM albums WHERE slug = ?")
			.bind("test-album")
			.run();
		expect(await getAlbumFromD1(d1Env, "test-album")).toBeNull();
		const photos = await d1Env.DB.prepare(
			"SELECT COUNT(*) AS total FROM album_photos WHERE album_slug = ?",
		)
			.bind("test-album")
			.first<{ total: number }>();
		expect(photos?.total).toBe(0);
	});

	it("getAlbumsFromD1Map 批量读取与逐个一致", async () => {
		await upsertAlbumToD1(
			d1Env,
			"batch-a",
			{ title: "A", source: "local", photos: [{ url: "https://x/a1.jpg" }] },
			"A 正文",
		);
		await upsertAlbumToD1(
			d1Env,
			"batch-b",
			{
				title: "B",
				source: "local",
				photos: [{ url: "https://x/b1.jpg" }, { url: "https://x/b2.jpg" }],
			},
			"B 正文",
		);

		const map = await getAlbumsFromD1Map(d1Env as never, [
			"batch-a",
			"batch-b",
			"missing",
		]);
		expect(map.has("missing")).toBe(false);
		expect(map.get("batch-a")).toEqual(await getAlbumFromD1(d1Env, "batch-a"));
		expect(map.get("batch-b")).toEqual(await getAlbumFromD1(d1Env, "batch-b"));
	});
});

/** 在第 failAt 次 run() 时抛错的 D1 包装（模拟批写中途失败） */
function failingD1(inner: D1Like, failAt: number): D1Like {
	let runs = 0;
	return {
		prepare(sql: string) {
			const stmt = inner.prepare(sql);
			const chain = {
				bind(...args: unknown[]) {
					stmt.bind(...args);
					return chain as unknown as ReturnType<D1Like["prepare"]>;
				},
				async run() {
					runs++;
					if (runs === failAt) throw new Error("injected D1 failure");
					return stmt.run();
				},
				first: <T = Record<string, unknown>>() => stmt.first<T>(),
				all: <T = Record<string, unknown>>() => stmt.all<T>(),
			};
			return chain as unknown as ReturnType<D1Like["prepare"]>;
		},
	};
}

describe("相册批写原子性（超过单批 100 条时不得丢数据）", () => {
	const manyPhotos = (n: number, tag: string) =>
		Array.from({ length: n }, (_, i) => ({ url: `https://x/${tag}${i}.jpg` }));

	it("超单批写入完整有序，重复保存后收敛无残留", async () => {
		await upsertAlbumToD1(
			d1Env,
			"big-album",
			{ title: "大相册", source: "local", photos: manyPhotos(150, "v") },
			"",
		);
		const full = await getAlbumFromD1(d1Env, "big-album");
		expect(full!.frontmatter.photos).toHaveLength(150);
		expect(full!.frontmatter.photos![0].url).toBe("https://x/v0.jpg");
		expect(full!.frontmatter.photos![149].url).toBe("https://x/v149.jpg");

		// 再次超过单批（旧 150 行须被清理）：不得新旧并存
		await upsertAlbumToD1(
			d1Env,
			"big-album",
			{ title: "大相册", source: "local", photos: manyPhotos(150, "s") },
			"",
		);
		const replaced = (await getAlbumFromD1(d1Env, "big-album"))!.frontmatter;
		expect(replaced.photos).toHaveLength(150);
		expect(replaced.photos![0].url).toBe("https://x/s0.jpg");
		expect((replaced.photos ?? []).some((p) => p.url.includes("/v"))).toBe(
			false,
		);
	});

	it("批写中途失败 → 旧照片不丢；重跑后收敛", async () => {
		// 先建 20 张的小相册（单批完成）
		await upsertAlbumToD1(
			d1Env,
			"fault-album",
			{ title: "故障", source: "local", photos: manyPhotos(20, "old") },
			"",
		);
		expect(
			(await getAlbumFromD1(d1Env, "fault-album"))!.frontmatter.photos,
		).toHaveLength(20);

		// 注入失败：第 1 次 run = 相册行；第 12 次 = 新照片写至第 11 张时抛错
		await expect(
			upsertAlbumToD1(
				{ DB: failingD1(makeD1(d1Db), 12) } as never,
				"fault-album",
				{ title: "故障", source: "local", photos: manyPhotos(150, "new") },
				"",
			),
		).rejects.toThrow();

		const urls = (
			(await getAlbumFromD1(d1Env, "fault-album"))!.frontmatter.photos ?? []
		).map((p) => p.url);
		expect(urls.length).toBeGreaterThanOrEqual(20); // 一条都没丢
		expect(urls.some((u) => u.includes("/old0.jpg"))).toBe(true); // 旧数据仍在

		// 不带故障重跑 → 收敛为 150 张新照片
		await upsertAlbumToD1(
			d1Env,
			"fault-album",
			{ title: "故障", source: "local", photos: manyPhotos(150, "new") },
			"",
		);
		const after = (await getAlbumFromD1(d1Env, "fault-album"))!.frontmatter
			.photos;
		expect(after).toHaveLength(150);
		expect(after!.every((p) => p.url.includes("/new"))).toBe(true);
	});
});

const HUB_KEY = "gallery/index.md";

type R2Like = R2Stub;

const envFor = (r2: R2Like) => ({ BUCKET: r2, DB: makeNullD1() });

const hubSource = `---
layout: gallery
title: 相册
albums:
  - existing-album
---

# 相册
`;

const albumSource = (slug: string, title: string) =>
	`---
layout: gallery-album
title: ${title}
source: local
---

正文 ${slug}
`;

function albumsIn(r2: R2Like): string[] {
	const hub = r2.store.get(HUB_KEY);
	if (!hub) return [];
	const fm = hub.split("---")[1] || "";
	const match = fm.match(/albums:\n([\s\S]*?)(?=\n\S|$)/);
	if (!match) return [];
	return Array.from(match[1].matchAll(/^\s*-\s+(.+?)\s*$/gm)).map((m) =>
		m[1].trim().replace(/^"|"$/g, "").trim(),
	);
}

describe("upsertGalleryAlbum 创建相册自动进列表", () => {
	it("创建新相册时，slug 自动追加到 hub albums 末尾", async () => {
		const r2 = makeR2({ [HUB_KEY]: hubSource });
		const env = envFor(r2);

		await upsertGalleryAlbum(
			env,
			"new-album",
			albumSource("new-album", "新相册"),
		);

		expect(albumsIn(r2)).toEqual(["existing-album", "new-album"]);
		expect(r2.store.has("gallery/new-album/index.md")).toBe(true);
	});

	it("已存在的相册保存时不重复加入列表、不改顺序", async () => {
		const r2 = makeR2({ [HUB_KEY]: hubSource });
		const env = envFor(r2);

		await upsertGalleryAlbum(
			env,
			"existing-album",
			albumSource("existing-album", "已有"),
		);

		expect(albumsIn(r2)).toEqual(["existing-album"]);
	});
});

describe("updateGalleryAlbumOrder 排序", () => {
	it("按给定顺序更新 albums，过滤不存在的相册、去重", async () => {
		const r2 = makeR2({
			[HUB_KEY]: hubSource,
			"gallery/existing-album/index.md": albumSource("existing-album", "已有"),
			"gallery/other/index.md": albumSource("other", "另一个"),
		});
		const env = envFor(r2);

		const result = await updateGalleryAlbumOrder(env, [
			"other",
			"existing-album",
			"ghost-not-exist",
			"other",
		]);

		expect(result.albums.map((a) => a.slug)).toEqual([
			"other",
			"existing-album",
		]);
		expect(albumsIn(r2)).toEqual(["other", "existing-album"]);
	});

	it("空 slug 数组时清空列表", async () => {
		const r2 = makeR2({ [HUB_KEY]: hubSource });
		const env = envFor(r2);

		await updateGalleryAlbumOrder(env, []);

		expect(albumsIn(r2)).toEqual([]);
	});
});

const ALBUM_MD = [
	"---",
	"layout: gallery-album",
	"title: 流萤",
	"source: local",
	"customKey: custom-value",
	"keepMe:",
	"  nested: 1",
	"photos:",
	"  - url: /api/gallery-files/a/files/1.jpg",
	"    type: video",
	"    poster: /api/gallery-files/a/files/1.jpg",
	"    date: 2026-08-31",
	"---",
	"正文",
].join("\n");

describe("相册 frontmatter：未知键合并保留（不重建白名单）", () => {
	it("扩展键与照片字段解析、序列化往返不丢", () => {
		const { frontmatter, content } = parseAlbumSource(ALBUM_MD);
		const raw = frontmatter as Record<string, unknown>;
		expect(raw.customKey).toBe("custom-value");
		expect(raw.keepMe).toEqual({ nested: 1 });
		expect(raw.title).toBe("流萤");

		const serialized = serializeAlbumMarkdown(frontmatter, content);
		const reparsed = parseAlbumSource(serialized);
		expect(reparsed.content).toBe("正文");
		expect(serialized).toContain("customKey");
		expect(serialized).toContain("keepMe");
		expect(reparsed.frontmatter.photos?.[0]).toEqual({
			url: "/api/gallery-files/a/files/1.jpg",
			type: "video",
			poster: "/api/gallery-files/a/files/1.jpg",
			date: "2026-08-31",
		});
	});

	it("口令与危险键不落盘、不污染原型", () => {
		const raw = JSON.parse(
			'{"title":"t","password":"plain-secret","__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1}}',
		) as Record<string, unknown>;
		const out = serializeAlbumMarkdown(raw as never, "");
		expect(out).not.toContain("plain-secret");
		expect(out).not.toContain("__proto__");
		expect(out).not.toContain("constructor");
		expect(out).not.toContain("prototype");
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();

		const md = [
			"---",
			"layout: gallery-album",
			"title: 恶意",
			'"__proto__":',
			"  polluted: true",
			"---",
			"",
		].join("\n");
		const { frontmatter } = parseAlbumSource(md);
		expect(Object.prototype).not.toHaveProperty("polluted");
		expect(serializeAlbumMarkdown(frontmatter, "")).not.toContain("__proto__");
	});
});

describe("upsertGalleryAlbum：R2 相册写盘保留客户端未知键", () => {
	const HUB_MD = "---\nlayout: gallery\nalbums:\n  - firefly\n---\n";

	it("保存后 index.md 保留未知键、丢弃 password 字段", async () => {
		const r2 = makeR2({ [GALLERY_HUB_R2_KEY]: HUB_MD });
		const env = {
			DB: makeNullD1(),
			BUCKET: r2,
			SESSION_SECRET: "s".repeat(40),
		} as never;

		await upsertGalleryAlbum(
			env,
			"firefly",
			[
				"---",
				"layout: gallery-album",
				"title: 流萤",
				"source: local",
				"password: plain-secret",
				"customKey: custom-value",
				"photos:",
				"  - url: /1.jpg",
				"    poster: /poster.jpg",
				"    date: 2026-01-02",
				"---",
				"",
			].join("\n"),
		);

		const stored = r2.store.get(galleryAlbumR2Key("firefly")) ?? "";
		const parsed = parseAlbumSource(stored).frontmatter as Record<
			string,
			unknown
		>;
		expect(parsed.customKey).toBe("custom-value");
		expect(parsed.photos).toEqual([
			{ url: "/1.jpg", poster: "/poster.jpg", date: "2026-01-02" },
		]);
		expect(stored).not.toContain("plain-secret");
	});
});

// 真环境回归：真 node:sqlite D1 + 真 R2 桩 + 真 WebDAV HTTP 桩 + 真调用链，
// 不 mock 被测逻辑；哨兵由真 decryptPassword 触发（密钥轮换），非手工伪造返回值。
const OK_SLUG = "dav-ok";
const BROKEN_SLUG = "dav-broken";
const ALBUM_PASSWORD = "correct-secret";
const LIVE_SECRET = "l".repeat(40);
const ROTATED_SECRET = "r".repeat(40);
const DAV_PATH = "/files/user/a";

const PROPFIND_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>${DAV_PATH}/</d:href></d:response>
  <d:response>
    <d:href>${DAV_PATH}/photo1.jpg</d:href>
    <d:getlastmodified>Wed, 01 Jan 2025 00:00:00 GMT</d:getlastmodified>
    <d:getcontenttype>image/jpeg</d:getcontenttype>
  </d:response>
</d:multistatus>`;

let davDb: DatabaseSync;
let davServer: Server;
let davEnv: Record<string, unknown>;

beforeAll(async () => {
	davDb = new DatabaseSync(":memory:");
	davDb.exec("PRAGMA foreign_keys = ON");
	applyMigrations(davDb);

	davServer = createServer((_req, res) => {
		res.statusCode = 207;
		res.setHeader("Content-Type", "application/xml; charset=utf-8");
		res.end(PROPFIND_XML);
	});
	await new Promise<void>((resolve) => {
		davServer.listen(0, "127.0.0.1", resolve);
	});
	const address = davServer.address();
	if (!address || typeof address === "string")
		throw new Error("WebDAV 桩启动失败");

	davEnv = {
		DB: makeD1(davDb),
		BUCKET: makeR2({}),
		SESSION_SECRET: LIVE_SECRET,
		WEBDAV_PASSWORD: "upstream-password",
	};

	const davUrl = `http://127.0.0.1:${address.port}${DAV_PATH}`;
	for (const slug of [OK_SLUG, BROKEN_SLUG]) {
		await upsertAlbumToD1(
			davEnv as never,
			slug,
			{
				title: "加密 WebDAV 相册",
				source: "webdav",
				encrypted: true,
				photos: [],
			},
			"正文",
		);
		await setAlbumWebDavConfig(davEnv as never, slug, davUrl, "user");
	}

	// 正常相册：当前密钥加密，可解密
	await setAlbumPassword(davEnv as never, OK_SLUG, ALBUM_PASSWORD);

	// 异常相册：用另一把密钥加密（模拟 SESSION_SECRET 轮换）→ 当前密钥解密失败 → 哨兵
	await setAlbumPassword(
		{ ...davEnv, SESSION_SECRET: ROTATED_SECRET } as never,
		BROKEN_SLUG,
		ALBUM_PASSWORD,
	);
});

afterAll(async () => {
	await new Promise<void>((resolve) => {
		davServer.close(() => resolve());
	});
});

function requestAlbumList(slug: string, accessPassword?: string) {
	const url = new URL("https://site.test/api/album-webdav/list");
	url.searchParams.set("slug", slug);
	if (accessPassword !== undefined) {
		url.searchParams.set("accessPassword", accessPassword);
	}
	return handleAlbumWebdavHttp(new Request(url, { method: "GET" }), {
		env: davEnv as never,
	});
}

describe("WebDAV 相册口令解密失败必须 fail-closed", () => {
	it("哨兵（密钥轮换致解密失败）→ 403，且未走到放行分支", async () => {
		// WebDAV 桩可用：若走放行分支会拿到 200 + 照片列表（即口令保护被绕过）
		const res = await requestAlbumList(BROKEN_SLUG);
		const body = (await res.json()) as { message?: string; photos?: unknown };

		expect(res.status).toBe(403);
		expect(body.photos).toBeUndefined();
		expect(body.message).toContain("口令校验不可用");
	});

	it("口令可解密但 accessPassword 错误 → 403", async () => {
		const res = await requestAlbumList(OK_SLUG, "wrong-secret");
		const body = (await res.json()) as { message?: string; photos?: unknown };

		expect(res.status).toBe(403);
		expect(body.photos).toBeUndefined();
		expect(body.message).toContain("需要正确的相册访问密码");
	});

	it("口令可解密且 accessPassword 正确 → 200 并返回照片（未被误拦）", async () => {
		const res = await requestAlbumList(OK_SLUG, ALBUM_PASSWORD);
		const body = (await res.json()) as {
			photos?: Array<{ url: string; type?: string }>;
		};

		expect(res.status).toBe(200);
		expect(body.photos).toHaveLength(1);
		expect(body.photos?.[0]?.url).toContain("photo1.jpg");
		expect(body.photos?.[0]?.type).toBe("image");
	});
});
