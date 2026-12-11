import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	version: "s.0",
	items: [] as unknown[],
	calls: 0,
	upsertResult: { slug: "hello-world" } as Record<string, unknown>,
	deleted: true,
	anonymous: false,
}));

// api.ts 顶层读取 cloudflare:workers 的 env，node 环境下需替换
vi.mock("cloudflare:workers", () => ({ env: {} }));

// 保留真实 json()（要断言它产出的 Cache-Control），只替换 cfEnv
vi.mock("../../src/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/lib/api")>();
	return { ...actual, cfEnv: {} };
});

// 统计缓存需要可控的设置版本；其余设置导出保持真实
vi.mock("@server/settings/service", async (importOriginal) => {
	const actual = await importOriginal<
		typeof import("../../server/settings/service")
	>();
	return { ...actual, getSettingsVersionCached: async () => h.version };
});

vi.mock("@server/posts/sanitize", async (importOriginal) => {
	const actual = await importOriginal<
		typeof import("../../server/posts/sanitize")
	>();
	return { ...actual, redactPostSecrets: (value: unknown) => value };
});

vi.mock("@server/auth/adminSession", () => ({
	verifyAdminRequest: async () => true,
}));

vi.mock("@server/auth/perms", () => ({
	resolveBackendActor: async () =>
		h.anonymous
			? null
			: {
					isAdmin: true,
					perms: ["post:create", "post:update", "post:delete"],
					username: "admin",
					user: { id: 1 },
					ability: { can: () => true },
				},
}));

vi.mock("@server/utils/rateLimiter", () => ({
	withRateLimit: async (
		_env: unknown,
		_request: unknown,
		_config: unknown,
		handler: () => Promise<Response>,
	) => handler(),
}));

// 统计与写接口用例替换服务层；真实读写用例通过 importActual 取原实现
vi.mock("@server/posts/service", () => ({
	listPosts: async () => {
		h.calls++;
		return { posts: h.items, total: h.items.length, page: 1, pageSize: 200 };
	},
	searchPosts: async () => [],
	getTaxonomyCategories: async () => [],
	getTaxonomyTags: async () => [],
	getPostOwner: async () => ({ author_id: 1 }),
	upsertPost: async () => h.upsertResult,
	deletePost: async () => h.deleted,
	getPostBySlug: async () => ({ slug: "hello-world", title: "t" }),
}));

import { renderMarkdown } from "../../server/posts/render";
import { fetchPostsForStats } from "../../src/utils/content-utils";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";
import { makeR2 } from "../helpers/r2";

type ServiceModule = typeof import("../../server/posts/service");

describe("posts-service", () => {
	let db: DatabaseSync;
	let env: { DB: unknown; BUCKET: ReturnType<typeof makeR2> };
	let svc: ServiceModule;

	beforeAll(async () => {
		db = new DatabaseSync(":memory:");
		applyMigrations(db);
		svc = await vi.importActual<ServiceModule>(
			"../../server/posts/service",
		);
	});

	beforeEach(() => {
		db.exec(
			"DELETE FROM posts; DELETE FROM posts_fts; DELETE FROM post_taxonomy;",
		);
		env = { DB: makeD1(db), BUCKET: makeR2() };
	});

	const source = (title: string) =>
		`---\ntitle: ${title}\ndate: 2026-01-01\npublished: true\ncategories:\n  - Tech/前端\ntags: [a, b]\n---\n\n# Hello\n\n正文内容 world\n`;

	it("upsertPost 写入 D1/R2 并可按 slug 回读详情与 taxonomy", async () => {
		const r = await svc.upsertPost(
			env as never,
			"hello-world",
			source("Hello World"),
		);
		expect(r.slug).toBe("hello-world");
		expect(r.r2Key).toMatch(/^posts\/hello-world\/[0-9a-f]{64}\.md$/);
		expect(env.BUCKET.store.get(r.r2Key)).toContain("Hello World");

		const detail = await svc.getPostBySlug(env as never, "hello-world", {
			includeUnpublished: true,
		});
		expect(detail).not.toBeNull();
		expect(detail!.title).toBe("Hello World");
		expect(detail!.html).toContain("Hello");
		expect(detail!.frontmatter.tags).toEqual(["a", "b"]);
		expect(detail!.frontmatter.categories).toContain("Tech/前端");
	});

	it("重复 upsert 覆盖同 slug 且不产生重复行", async () => {
		await svc.upsertPost(env as never, "hello-world", source("V1"));
		await svc.upsertPost(env as never, "hello-world", source("V2"));
		const count = db.prepare("SELECT COUNT(*) AS c FROM posts").get() as {
			c: number;
		};
		expect(count.c).toBe(1);
		const detail = await svc.getPostBySlug(env as never, "hello-world", {
			includeUnpublished: true,
		});
		expect(detail!.title).toBe("V2");
	});

	it("缺少 title 时拒绝保存", async () => {
		await expect(
			svc.upsertPost(env as never, "bad", "---\nfoo: bar\n---\n\nx"),
		).rejects.toThrow();
	});

	it("listPosts 分页并支持 tag/category 过滤且不重复计数", async () => {
		await svc.upsertPost(env as never, "p1", source("P1"));
		await svc.upsertPost(env as never, "p2", source("P2"));

		const all = await svc.listPosts(env as never, {
			includeUnpublished: true,
		});
		expect(all.posts).toHaveLength(2);
		const page1 = await svc.listPosts(env as never, {
			includeUnpublished: true,
			page: 1,
			pageSize: 1,
		});
		expect(page1.posts).toHaveLength(1);

		const byTag = await svc.listPosts(env as never, {
			tag: "a",
			includeUnpublished: true,
		});
		expect(byTag.posts.map((p) => p.slug).sort()).toEqual(["p1", "p2"]);
		expect(byTag.total).toBe(2);

		const byCategory = await svc.listPosts(env as never, {
			category: "Tech",
			includeUnpublished: true,
		});
		expect(byCategory.posts.map((p) => p.slug).sort()).toEqual(["p1", "p2"]);
		expect(byCategory.total).toBe(2);
	});

	it("searchPosts 通过 FTS 命中关键词", async () => {
		await svc.upsertPost(env as never, "hello-world", source("Hello"));
		const hits = await svc.searchPosts(env as never, "world", 20);
		expect(hits.some((p) => p.slug === "hello-world")).toBe(true);
	});

	it("deletePost 删除文章、FTS 与 taxonomy，再次删除返回 false", async () => {
		await svc.upsertPost(env as never, "hello-world", source("Hello"));
		expect(await svc.deletePost(env as never, "hello-world")).toBe(true);
		expect(
			await svc.getPostBySlug(env as never, "hello-world", {
				includeUnpublished: true,
			}),
		).toBeNull();
		const fts = db
			.prepare(
				"SELECT COUNT(*) AS c FROM posts_fts WHERE slug = 'hello-world'",
			)
			.get() as { c: number };
		const tax = db
			.prepare(
				"SELECT COUNT(*) AS c FROM post_taxonomy WHERE post_slug = 'hello-world'",
			)
			.get() as { c: number };
		expect(fts.c).toBe(0);
		expect(tax.c).toBe(0);
		expect(await svc.deletePost(env as never, "hello-world")).toBe(false);
	});

	it("内容变更产生新 key 并回收旧 key，D1 指针指向最新", async () => {
		const v1 = await svc.upsertPost(env as never, "hello-world", source("V1"));
		const v2 = await svc.upsertPost(env as never, "hello-world", source("V2"));
		expect(v2.r2Key).not.toBe(v1.r2Key);
		expect(env.BUCKET.store.has(v1.r2Key)).toBe(false);
		expect(env.BUCKET.store.get(v2.r2Key)).toContain("V2");
		const row = db
			.prepare("SELECT r2_key FROM posts WHERE slug = 'hello-world'")
			.get() as { r2_key: string };
		expect(row.r2_key).toBe(v2.r2Key);
	});

	it("R2 写失败时 D1 指针保持旧版（无 torn write）", async () => {
		await svc.upsertPost(env as never, "hello-world", source("V1"));
		const failing = {
			...env.BUCKET,
			put: async (_key: string, _body: string) => {
				throw new Error("r2 故障");
			},
		};
		await expect(
			svc.upsertPost(
				{ DB: env.DB, BUCKET: failing } as never,
				"hello-world",
				source("V2"),
			),
		).rejects.toThrow("r2 故障");
		const row = db
			.prepare("SELECT title FROM posts WHERE slug = 'hello-world'")
			.get() as { title: string };
		expect(row.title).toBe("V1");
	});
});

describe("posts-render", () => {
	it("renderMarkdown 渲染标题/强调/链接/代码并产出标题树", async () => {
		const out = await renderMarkdown(
			"# 标题一\n\n**加粗** 与 [链接](https://example.com)\n\n`code()`\n",
			{},
		);
		expect(out.html).toContain("<h1");
		expect(out.html).toContain("<strong>加粗</strong>");
		expect(out.html).toContain('href="https://example.com"');
		expect(out.html).toContain("<code>code()</code>");
		expect(out.headings.some((h) => h.text?.includes("标题一"))).toBe(true);
	});

	it("不执行 script 标签（净化生效）", async () => {
		const out = await renderMarkdown(
			"前文\n\n<script>alert(1)</script>\n\n后文\n",
			{},
		);
		expect(out.html).not.toContain("<script");
		expect(out.html).toContain("后文");
	});
});

describe("posts-for-stats", () => {
	const ITEM = {
		slug: "a",
		title: "A",
		date: "2026-01-02T00:00:00.000Z",
		description: "d",
		path: "/posts/a/",
	};

	beforeEach(() => {
		h.items = [ITEM];
		h.calls = 0;
	});

	it("同版本二次调用命中缓存（不再打 D1）", async () => {
		h.version = "st.v1";
		const a = await fetchPostsForStats();
		expect(h.calls).toBe(1);
		expect(a[0].id).toBe("a");
		const b = await fetchPostsForStats();
		expect(h.calls).toBe(1);
		expect(b).toEqual(a);
	});

	it("版本变化后失效并重查", async () => {
		h.version = "st.v2";
		await fetchPostsForStats();
		h.version = "st.v3";
		await fetchPostsForStats();
		expect(h.calls).toBe(2);
	});
});

describe("posts-write-cache", () => {
	type RouteModule = typeof import("../../src/pages/api/posts/[...path]");

	async function route() {
		return (await import("../../src/pages/api/posts/[...path]")) as RouteModule;
	}

	beforeEach(() => {
		h.deleted = true;
		h.anonymous = false;
		h.upsertResult = { slug: "hello-world" };
	});

	it("PUT 成功 → Cache-Control: private, no-store", async () => {
		const mod = await route();
		const res = await mod.PUT({
			params: { path: "hello-world" },
			request: new Request("https://x/api/posts/hello-world/", {
				method: "PUT",
				body: "---\ntitle: t\n---\n正文",
			}),
		} as never);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await res.json()).toMatchObject({ ok: true, slug: "hello-world" });
	});

	it("DELETE 成功 → Cache-Control: private, no-store", async () => {
		const mod = await route();
		const res = await mod.DELETE({
			params: { path: "hello-world" },
			request: new Request("https://x/api/posts/hello-world/", {
				method: "DELETE",
			}),
		} as never);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await res.json()).toEqual({ ok: true });
	});

	it("PUT 空正文 400 → no-store", async () => {
		const mod = await route();
		const res = await mod.PUT({
			params: { path: "hello-world" },
			request: new Request("https://x/api/posts/hello-world/", {
				method: "PUT",
				body: "   ",
			}),
		} as never);
		expect(res.status).toBe(400);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("DELETE 不存在 404 → no-store", async () => {
		h.deleted = false;
		const mod = await route();
		const res = await mod.DELETE({
			params: { path: "hello-world" },
			request: new Request("https://x/api/posts/hello-world/", {
				method: "DELETE",
			}),
		} as never);
		expect(res.status).toBe(404);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("GET 匿名列表仍走 list 缓存，mine=1 后台列表不可缓存", async () => {
		const mod = await route();

		h.anonymous = true;
		const pub = await mod.GET({
			params: { path: "" },
			request: new Request("https://x/api/posts/"),
		} as never);
		expect(pub.status).toBe(200);
		expect(pub.headers.get("Cache-Control")).toBe(
			"public, max-age=0, must-revalidate",
		);

		h.anonymous = false;
		const mine = await mod.GET({
			params: { path: "" },
			request: new Request("https://x/api/posts/?mine=1"),
		} as never);
		expect(mine.status).toBe(200);
		expect(mine.headers.get("Cache-Control")).toBe("private, no-store");
	});
});
