import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchImgbedPhotos } from "../../server/gallery/imgbed";
import { setAlbumPhotos } from "../../server/gallery/service";
import {
	deleteAlbumWebDavConfig,
	getAlbumWebDavConfig,
	setAlbumWebDavConfig,
} from "../../server/gallery/webdavConfig";
import {
	buildExportMarkdown,
	exportFilename,
	listExportTargets,
} from "../../server/posts/export";
import {
	collectImportFiles,
	importMarkdownFiles,
} from "../../server/posts/import";
import { upsertPost } from "../../server/posts/service";
import { UserError } from "../../server/utils/userError";
import { buildZip } from "../../server/utils/zip";
import { randomSlug } from "../../src/lib/slug";
import { makeD1, makeNullD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";
import { makeR2, type R2Stub } from "../helpers/r2";

let db: DatabaseSync;

beforeEach(() => {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
});

const postEnv = () => ({ DB: makeD1(db), BUCKET: makeR2() });

function seedUser(id: string, role = "user") {
	db.prepare(
		"INSERT INTO users (id, email, name, role, password) VALUES (?,?,?,?,'x')",
	).run(id, `${id}@example.com`, id, role);
}

describe("导出 Markdown", () => {
	const fmSource = (title: string, extra = "") =>
		`---\ntitle: ${title}\ndate: 2026-01-01\npublished: true${extra}\n---\n\n# ${title}\n\n正文 ${title}\n`;

	let env: ReturnType<typeof postEnv>;
	beforeEach(() => {
		env = postEnv();
	});

	it("frontmatter 为通用格式且不含内部派生键", async () => {
		seedUser("u1");
		await upsertPost(
			env as never,
			"fff99999",
			"---\ntitle: 通用格式\ndate: 2026-03-01\ntags: [a, b]\ncategories: [技术]\ncover: https://x.test/c.png\nsummary: 摘要文本\n---\n\n正文\n",
			"u1",
		);
		const out = await buildExportMarkdown(env as never, "fff99999");
		const md = out?.markdown || "";
		expect(md).toMatch(/^date: 2026-03-01T00:00:00\+08:00$/m);
		expect(md).toMatch(/^slug: fff99999$/m);
		expect(md).toMatch(/^cover: /m);
		expect(md).toMatch(/^summary: 摘要文本$/m);
		for (const key of ["published", "words", "minutes", "excerpt", "image"]) {
			expect(md).not.toMatch(new RegExp(`^${key}:`, "m"));
		}

		const targets = await listExportTargets(env as never, {
			isAdmin: true,
			userId: "u1",
		});
		expect(targets.map((t) => t.slug)).toContain("fff99999");
		// 非站长只能导出自己的文章
		const own = await listExportTargets(env as never, {
			isAdmin: false,
			userId: "u1",
		});
		expect(own.map((t) => t.slug)).toEqual(["fff99999"]);
		expect(exportFilename("fff99999")).toBe("fff99999.md");
	});

	it("置顶以 pin_order 导出（未置顶不输出），草稿导出 draft: true", async () => {
		seedUser("u1");
		await upsertPost(env as never, "pin11111", fmSource("置顶文"));
		db.prepare("UPDATE posts SET pin_order = 5 WHERE slug = ?").run("pin11111");
		expect(
			(await buildExportMarkdown(env as never, "pin11111"))?.markdown,
		).toMatch(/^pin_order: 5$/m);

		await upsertPost(env as never, "pin22222", fmSource("普通文"));
		expect(
			(await buildExportMarkdown(env as never, "pin22222"))?.markdown,
		).not.toMatch(/^pin_order:/m);

		await upsertPost(
			env as never,
			"bbb22233",
			fmSource("草稿文", "\ndraft: true"),
		);
		const draft = await buildExportMarkdown(env as never, "bbb22233");
		expect(draft?.published).toBe(false);
		expect(draft?.markdown).toMatch(/^draft: true$/m);
	});

	it("文章不存在返回 null，正文缺失抛错", async () => {
		seedUser("u1");
		await expect(buildExportMarkdown(env as never, "nope")).resolves.toBeNull();

		await upsertPost(env as never, "ddd44455", fmSource("有正文"));
		const row = db
			.prepare("SELECT r2_key FROM posts WHERE slug = ?")
			.get("ddd44455") as { r2_key: string };
		env.BUCKET.store.delete(row.r2_key);
		await expect(buildExportMarkdown(env as never, "ddd44455")).rejects.toThrow(
			/R2/,
		);
	});
});

describe("导入 Markdown", () => {
	const md = (title: string, extra = "") =>
		`---\ntitle: ${title}\npublished: 2026-02-01${extra}\n---\n\n# ${title}\n\n正文 ${title}\n`;

	let env: ReturnType<typeof postEnv>;
	beforeEach(() => {
		env = postEnv();
	});

	const run = (
		userId: string,
		isAdmin: boolean,
		files: { name: string; text: string }[],
	) =>
		importMarkdownFiles({
			env: env as never,
			userId,
			isAdmin,
			files,
			randomSlug,
		});

	it("缺 title/date 时自动补全：title 取正文 H1、date 用当天", async () => {
		seedUser("u1");
		const r = await run("u1", false, [
			{ name: "FirPE 维护系统上手指南.md", text: "# FirPE 维护系统上手指南\n\n正文\n" },
		]);
		const slug = r.items[0].slug;
		expect(r.items[0].status).toBe("imported");
		const row = db
			.prepare("SELECT title, date FROM posts WHERE slug = ?")
			.get(slug) as { title: string; date: string };
		expect(row.title).toBe("FirPE 维护系统上手指南");
		expect(row.date).toBeTruthy();
	});

	it("只缺 date 时补当天，标题保持不变", async () => {
		seedUser("u1");
		const r = await run("u1", false, [
			{ name: "only-date.md", text: "---\ntitle: 只有标题\n---\n\n正文\n" },
		]);
		const row = db
			.prepare("SELECT title, date FROM posts WHERE slug = ?")
			.get(r.items[0].slug) as { title: string; date: string };
		expect(row.title).toBe("只有标题");
		expect(row.date).toBeTruthy();
	});

	it("单篇导入：slug 取文件名、作者为导入者、落库可回读；draft 导入为草稿", async () => {
		seedUser("u1");
		const r = await run("u1", false, [
			{ name: "hello-world.md", text: md("你好世界") },
			{ name: "draft-one.md", text: md("草稿篇", "\ndraft: true") },
		]);
		expect(r.imported).toBe(2);
		expect(r.items[0]).toMatchObject({
			slug: "hello-world",
			status: "imported",
		});
		const row = db
			.prepare("SELECT title, author_id, published FROM posts WHERE slug = ?")
			.get("hello-world") as {
			title: string;
			author_id: string;
			published: number;
		};
		expect(row.title).toBe("你好世界");
		expect(row.author_id).toBe("u1");
		expect(row.published).toBe(1);
		expect(
			(
				db
					.prepare("SELECT published FROM posts WHERE slug = 'draft-one'")
					.get() as { published: number }
			).published,
		).toBe(0);
	});

	it("同名文章：自己的覆盖且保留 author_id，他人的跳过", async () => {
		seedUser("u1");
		seedUser("u2");
		await run("u1", false, [{ name: "keep.md", text: md("第一版") }]);
		const own = await run("u1", false, [
			{ name: "keep.md", text: md("第二版") },
		]);
		expect(own.overwritten).toBe(1);
		expect(
			db
				.prepare("SELECT title, author_id FROM posts WHERE slug = 'keep'")
				.get(),
		).toMatchObject({ title: "第二版", author_id: "u1" });

		await run("u1", false, [{ name: "other.md", text: md("别人的") }]);
		const other = await run("u2", false, [
			{ name: "other.md", text: md("我要盖掉") },
		]);
		expect(other.skipped).toBe(1);
		expect(other.items[0].reason).toContain("其他作者");
		expect(
			(
				db.prepare("SELECT title FROM posts WHERE slug = 'other'").get() as {
					title: string;
				}
			).title,
		).toBe("别人的");
	});

	it("author_id 为空的历史文章仅站长可覆盖", async () => {
		seedUser("admin1", "admin");
		seedUser("u1");
		db.prepare(
			"INSERT INTO posts (slug, title, date, r2_key, published, author_id) VALUES ('legacy','旧','2026-01-01','r2/legacy',1,NULL)",
		).run();
		expect(
			(await run("u1", false, [{ name: "legacy.md", text: md("用户改") }]))
				.skipped,
		).toBe(1);
		expect(
			(await run("admin1", true, [{ name: "legacy.md", text: md("站长改") }]))
				.overwritten,
		).toBe(1);
	});

	it("zip 批量导入（STORE），忽略非 md", async () => {
		seedUser("u1");
		const enc = new TextEncoder();
		const zip = buildZip([
			{ name: "a.md", data: enc.encode(md("甲")) },
			{ name: "b.md", data: enc.encode(md("乙")) },
			{ name: "readme.txt", data: enc.encode("忽略") },
		]);
		const request = new Request("https://x.test/api/import/md/", {
			method: "POST",
			headers: { "content-type": "application/zip" },
			body: zip as unknown as BodyInit,
		});
		const { files, error } = await collectImportFiles(request);
		expect(error).toBeUndefined();
		expect(files.map((f) => f.name).sort()).toEqual(["a.md", "b.md"]);
		expect((await run("u1", false, files)).imported).toBe(2);
	});
});

describe("相册 WebDAV 配置", () => {
	const env = () => ({ DB: makeD1(db) });

	it("set 后可读取（username 可选），重复 set 为 upsert", async () => {
		await setAlbumWebDavConfig(
			env() as never,
			"album-a",
			"https://dav.example.com/files/user/a",
			"user-a",
		);
		expect(await getAlbumWebDavConfig(env() as never, "album-a")).toEqual({
			url: "https://dav.example.com/files/user/a",
			username: "user-a",
		});

		await setAlbumWebDavConfig(
			env() as never,
			"album-b",
			"https://dav.example.com/b",
		);
		expect(await getAlbumWebDavConfig(env() as never, "album-b")).toEqual({
			url: "https://dav.example.com/b",
		});

		await setAlbumWebDavConfig(
			env() as never,
			"album-a",
			"https://new.example.com",
			"new",
		);
		expect(await getAlbumWebDavConfig(env() as never, "album-a")).toEqual({
			url: "https://new.example.com",
			username: "new",
		});
	});

	it("空 url 与 delete 都清除记录，不存在的相册返回 null", async () => {
		await setAlbumWebDavConfig(
			env() as never,
			"album-d",
			"https://x.example.com",
		);
		await setAlbumWebDavConfig(env() as never, "album-d", "");
		expect(await getAlbumWebDavConfig(env() as never, "album-d")).toBeNull();

		await setAlbumWebDavConfig(
			env() as never,
			"album-e",
			"https://x.example.com",
		);
		await deleteAlbumWebDavConfig(env() as never, "album-e");
		expect(await getAlbumWebDavConfig(env() as never, "album-e")).toBeNull();
		expect(await getAlbumWebDavConfig(env() as never, "nope")).toBeNull();
	});
});

describe("图床相册拉取", () => {
	const LIST_URL = "https://cfbed.sanyue.de/api/manage/list";

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const jsonResponse = (body: unknown, status = 200): Response =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});

	const stubFetch = (response: Response) => {
		const fetchMock = vi.fn().mockResolvedValue(response);
		vi.stubGlobal("fetch", fetchMock);
		return fetchMock;
	};

	it("拉取文件列表并拼成公开直链（只保留图片，携带 Bearer）", async () => {
		const fetchMock = stubFetch(
			jsonResponse({
				files: [
					{ name: "a.jpg", metadata: { "File-Mime": "image/jpeg" } },
					{ name: "sub/b.png" },
					{ name: "notes.txt" },
				],
			}),
		);
		const photos = await fetchImgbedPhotos(
			LIST_URL,
			"test-token",
			"firefly-2026",
		);
		expect(fetchMock).toHaveBeenCalledWith(
			`${LIST_URL}?dir=firefly-2026&count=-1`,
			expect.objectContaining({
				headers: { Authorization: "Bearer test-token" },
			}),
		);
		expect(photos).toEqual([
			{ url: "https://cfbed.sanyue.de/file/a.jpg", type: "image" },
			{ url: "https://cfbed.sanyue.de/file/sub/b.png" },
		]);
	});

	it("目录留空不携带 dir 参数", async () => {
		const fetchMock = stubFetch(jsonResponse({ files: [{ name: "a.jpg" }] }));
		expect(await fetchImgbedPhotos(LIST_URL, "test-token", "")).toEqual([
			{ url: "https://cfbed.sanyue.de/file/a.jpg" },
		]);
		expect(fetchMock).toHaveBeenCalledWith(
			`${LIST_URL}?count=-1`,
			expect.objectContaining({
				headers: { Authorization: "Bearer test-token" },
			}),
		);
	});

	it("HTTP 非 2xx / 空目录 / 非法协议均抛 UserError", async () => {
		stubFetch(jsonResponse({}, 403));
		await expect(fetchImgbedPhotos(LIST_URL, "bad", "x")).rejects.toThrow(
			UserError,
		);

		stubFetch(jsonResponse({ files: [] }));
		await expect(fetchImgbedPhotos(LIST_URL, "t", "empty")).rejects.toThrow(
			/未找到文件/,
		);

		await expect(fetchImgbedPhotos("ftp://bad", "t", "x")).rejects.toThrow(
			/http\(s\)/,
		);
	});
});

describe("setAlbumPhotos", () => {
	const makeR2Source = (source: string | null): R2Stub =>
		makeR2(source === null ? undefined : { "gallery/x/index.md": source });

	const envFor = (r2: R2Stub) => ({ BUCKET: r2, DB: makeNullD1() as unknown });

	it("把图床直链写入 photos，保留其他字段与正文，旧图被替换", async () => {
		const r2 = makeR2Source(`---
layout: gallery-album
title: "我的相册"
source: local
photos:
  - url: "https://old.example/a.jpg"
---

正文`);
		await setAlbumPhotos(envFor(r2), "x", [
			{ url: "https://cfbed.sanyue.de/file/1.jpg", type: "image" },
			{ url: "https://cfbed.sanyue.de/file/2.png" },
		]);

		const updated = r2.store.get("gallery/x/index.md") ?? "";
		expect(updated).toContain("https://cfbed.sanyue.de/file/1.jpg");
		expect(updated).toContain("https://cfbed.sanyue.de/file/2.png");
		expect(updated).toContain('title: "我的相册"');
		expect(updated).toContain('source: "local"');
		expect(updated).not.toContain("https://old.example/a.jpg");
		expect(updated).toContain("正文");
	});

	it("相册不存在时抛 UserError", async () => {
		await expect(
			setAlbumPhotos(envFor(makeR2Source(null)), "x", []),
		).rejects.toThrow(/不存在/);
	});
});
