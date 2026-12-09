import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	upsertResult: { slug: "hello-world" } as Record<string, unknown>,
	deleted: true,
	anonymous: false,
}));

// api.ts 顶层读取 cloudflare:workers 的 env，node 环境下必须替换
vi.mock("cloudflare:workers", () => ({ env: {} }));

// 保留真实 json()（要断言它产出的 Cache-Control），只替换 cfEnv
vi.mock("../src/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/api")>();
	return { ...actual, cfEnv: {} };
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

vi.mock("@server/posts/frontmatter", () => ({
	isValidPostSlug: () => true,
	decodePostSlug: (slug: string) => slug,
}));

vi.mock("@server/posts/sanitize", () => ({
	redactPostSecrets: (value: unknown) => value,
}));

vi.mock("@server/posts/service", () => ({
	upsertPost: async () => h.upsertResult,
	deletePost: async () => h.deleted,
	getPostOwner: async () => ({ author_id: 1 }),
	getPostBySlug: async () => ({ slug: "hello-world", title: "t" }),
	listPosts: async () => ({ posts: [], total: 0 }),
	searchPosts: async () => [],
	getTaxonomyCategories: async () => [],
	getTaxonomyTags: async () => [],
}));

vi.mock("@server/utils/rateLimiter", () => ({
	withRateLimit: async (
		_env: unknown,
		_request: unknown,
		_config: unknown,
		handler: () => Promise<Response>,
	) => handler(),
}));

type RouteModule = typeof import("../src/pages/api/posts/[...path]");

async function callPut(body = "---\ntitle: t\n---\n正文") {
	const mod: RouteModule = await import("../src/pages/api/posts/[...path]");
	return mod.PUT({
		params: { path: "hello-world" },
		request: new Request("https://x/api/posts/hello-world/", {
			method: "PUT",
			body,
		}),
	} as never);
}

async function callDelete() {
	const mod: RouteModule = await import("../src/pages/api/posts/[...path]");
	return mod.DELETE({
		params: { path: "hello-world" },
		request: new Request("https://x/api/posts/hello-world/", {
			method: "DELETE",
		}),
	} as never);
}

beforeEach(() => {
	h.deleted = true;
	h.anonymous = false;
	h.upsertResult = { slug: "hello-world" };
});

describe("posts 写路径响应缓存头（不可缓存）", () => {
	it("PUT 成功 → Cache-Control: private, no-store", async () => {
		const res = await callPut();
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await res.json()).toMatchObject({ ok: true, slug: "hello-world" });
	});

	it("DELETE 成功 → Cache-Control: private, no-store", async () => {
		const res = await callDelete();
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await res.json()).toEqual({ ok: true });
	});

	it("PUT 空正文 400 → no-store（沿用错误响应语义）", async () => {
		const res = await callPut("   ");
		expect(res.status).toBe(400);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("DELETE 不存在 404 → no-store", async () => {
		h.deleted = false;
		const res = await callDelete();
		expect(res.status).toBe(404);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("GET 列表缓存语义不变：匿名公开列表仍走 list 缓存", async () => {
		h.anonymous = true;
		const mod: RouteModule = await import("../src/pages/api/posts/[...path]");
		const res = await mod.GET({
			params: { path: "" },
			request: new Request("https://x/api/posts/"),
		} as never);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe(
			"public, max-age=0, must-revalidate",
		);
	});

	it("GET 详情缓存语义不变：匿名仍走 default 缓存", async () => {
		h.anonymous = true;
		const mod: RouteModule = await import("../src/pages/api/posts/[...path]");
		const res = await mod.GET({
			params: { path: "hello-world" },
			request: new Request("https://x/api/posts/hello-world/"),
		} as never);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe(
			"public, max-age=60, stale-while-revalidate=300",
		);
	});

	it("GET 后台列表（mine=1）仍不可缓存", async () => {
		const mod: RouteModule = await import("../src/pages/api/posts/[...path]");
		const res = await mod.GET({
			params: { path: "" },
			request: new Request("https://x/api/posts/?mine=1"),
		} as never);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
	});
});
