// 后台接口契约：合并自 admin-api-401 / admin-get-errors / admin-view-cache。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCached, invalidate, setCached } from "../../src/lib/adminViewCache";

const h = vi.hoisted(() => ({ verifyThrows: false, verified: true }));

vi.mock("../../src/lib/api", () => ({
	cfEnv: {},
	json: (data: unknown, status = 200) =>
		new Response(JSON.stringify(data), { status }),
	serverError: () => new Response("server error", { status: 500 }),
	unauthorized: () => new Response(null, { status: 401 }),
	methodNotAllowed: () => new Response(null, { status: 405 }),
}));

vi.mock("@server/auth/adminSession", () => ({
	verifyAdminRequest: async () => {
		if (h.verifyThrows) throw new Error("SESSION_SECRET 未配置");
		return h.verified;
	},
}));

vi.mock("@server/admin/stats", () => ({
	collectAdminStats: async () => ({ ok: true }),
}));

// adminApi 的模块级「只跳一次」标记：每个用例重新导入，拿到干净状态
async function loadApi() {
	vi.resetModules();
	return import("../../src/lib/adminApi");
}

function stubWindow(pathname = "/admin/posts") {
	const assign = vi.fn();
	vi.stubGlobal("window", { location: { pathname, assign } });
	return assign;
}

function stubFetch(status: number, body: unknown, statusText = "") {
	const fetchMock = vi.fn(
		async () => new Response(JSON.stringify(body), { status, statusText }),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

async function callStats() {
	const mod = await import("../../src/pages/api/admin/[...path].ts");
	return mod.GET({
		params: { path: "stats" },
		request: new Request("https://x/api/admin/stats/"),
	} as never);
}

describe("adminApi 401 统一跳登录", () => {
	beforeEach(() => {
		vi.resetModules();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("401 → 跳 /login/?next=<当前 pathname>，错误仍带状态抛出", async () => {
		const assign = stubWindow("/admin/posts-edit/");
		stubFetch(401, { message: "未授权" });
		const { apiJson } = await loadApi();

		await expect(apiJson("/api/posts/?mine=1")).rejects.toMatchObject({
			message: "未授权",
			status: 401,
		});
		expect(assign).toHaveBeenCalledTimes(1);
		expect(assign).toHaveBeenCalledWith(
			`/login/?next=${encodeURIComponent("/admin/posts-edit/")}`,
		);
	});

	it("并发多个 401 只跳一次", async () => {
		const assign = stubWindow("/admin/settings/");
		stubFetch(401, { message: "未授权" });
		const { apiJson } = await loadApi();

		const results = await Promise.allSettled([
			apiJson("/api/admin/a/"),
			apiJson("/api/admin/b/"),
			apiJson("/api/admin/c/"),
			apiJson("/api/admin/d/"),
		]);

		expect(results.every((r) => r.status === "rejected")).toBe(true);
		expect(assign).toHaveBeenCalledTimes(1);
	});

	it("首次跳转后同会话不再重复 assign", async () => {
		const assign = stubWindow("/admin/users/");
		stubFetch(401, { message: "未授权" });
		const { apiJson } = await loadApi();

		await expect(apiJson("/api/admin/users/")).rejects.toBeTruthy();
		await expect(apiJson("/api/admin/users/")).rejects.toBeTruthy();
		expect(assign).toHaveBeenCalledTimes(1);
	});

	it("apiJsonCached 遇到 401 同样跳登录且不写缓存", async () => {
		const assign = stubWindow("/admin/posts/");
		const fetchMock = stubFetch(401, { message: "会话已过期" });
		const { apiJsonCached } = await loadApi();

		await expect(apiJsonCached("/api/posts/?mine=1")).rejects.toMatchObject({
			status: 401,
		});
		await expect(apiJsonCached("/api/posts/?mine=1")).rejects.toMatchObject({
			status: 401,
		});
		// 未命中缓存 → 每次真的发请求，但只跳一次
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(assign).toHaveBeenCalledTimes(1);
	});

	it.each([403, 404, 500])(
		"%i 不跳转，仅按原语义抛错",
		async (status) => {
			const assign = stubWindow();
			stubFetch(status, { message: `err-${status}` });
			const { apiJson } = await loadApi();

			await expect(apiJson("/api/admin/x/")).rejects.toMatchObject({
				message: `err-${status}`,
				status,
			});
			expect(assign).not.toHaveBeenCalled();
		},
	);

	it("200 正常返回且不跳转", async () => {
		const assign = stubWindow();
		stubFetch(200, { ok: true, value: 42 });
		const { apiJson } = await loadApi();

		await expect(apiJson("/api/admin/x/")).resolves.toEqual({
			ok: true,
			value: 42,
		});
		expect(assign).not.toHaveBeenCalled();
	});

	it("200 但 ok:false 不跳转（不是会话过期）", async () => {
		const assign = stubWindow();
		stubFetch(200, { ok: false, message: "保存失败" });
		const { apiJson } = await loadApi();

		await expect(apiJson("/api/admin/x/")).rejects.toMatchObject({
			message: "保存失败",
			status: 200,
		});
		expect(assign).not.toHaveBeenCalled();
	});

	it("401 无 message 时错误信息回退 statusText", async () => {
		const assign = stubWindow();
		stubFetch(401, {}, "Unauthorized");
		const { apiJson } = await loadApi();

		await expect(apiJson("/api/admin/x/")).rejects.toMatchObject({
			message: "Unauthorized",
			status: 401,
		});
		expect(assign).toHaveBeenCalledTimes(1);
	});

	it("非浏览器环境（无 window）不抛异常，仅照常抛 401 错误", async () => {
		stubFetch(401, { message: "未授权" });
		const { apiJson } = await loadApi();

		await expect(apiJson("/api/admin/x/")).rejects.toMatchObject({
			status: 401,
		});
	});
});

describe("admin API GET /stats 错误语义（P7）", () => {
	afterEach(() => {
		h.verifyThrows = false;
		h.verified = true;
	});

	it("鉴权依赖抛错 → 500（不再伪装成 401）", async () => {
		h.verifyThrows = true;
		const res = await callStats();
		expect(res.status).toBe(500);
	});

	it("未认证 → 401", async () => {
		h.verified = false;
		const res = await callStats();
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ authenticated: false });
	});

	it("正常鉴权 → 200 且返回聚合数据", async () => {
		const res = await callStats();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true });
	});
});

describe("adminViewCache（20 条 / 30s / 前缀失效）", () => {
	beforeEach(() => {
		invalidate();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("缺省 TTL 30s：29.999s 命中、30s 过期", () => {
		vi.useFakeTimers();
		setCached("k", { a: 1 });
		vi.advanceTimersByTime(29_999);
		expect(getCached("k")).toEqual({ a: 1 });
		vi.advanceTimersByTime(1);
		expect(getCached("k")).toBeUndefined();
	});

	it("调用方可自定义 TTL", () => {
		vi.useFakeTimers();
		setCached("k", "v", 1000);
		vi.advanceTimersByTime(1000);
		expect(getCached("k")).toBeUndefined();
	});

	it("容量 20 条：第 21 条淘汰最久未使用项", () => {
		for (let i = 0; i < 20; i++) setCached(`k${i}`, i);
		expect(getCached("k0")).toBe(0); // k0 变最近使用
		setCached("k20", 20);
		expect(getCached("k1")).toBeUndefined();
		expect(getCached("k0")).toBe(0);
		expect(getCached("k20")).toBe(20);
	});

	it("前缀失效只清匹配项，其余保留", () => {
		setCached("posts:1", "p1");
		setCached("posts:2", "p2");
		setCached("users:1", "u1");
		invalidate("posts:");
		expect(getCached("posts:1")).toBeUndefined();
		expect(getCached("posts:2")).toBeUndefined();
		expect(getCached("users:1")).toBe("u1");
	});

	it("无参清空全部", () => {
		setCached("a", 1);
		invalidate();
		expect(getCached("a")).toBeUndefined();
	});
});
