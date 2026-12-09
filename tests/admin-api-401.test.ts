import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// adminApi 的模块级「只跳一次」标记：每个用例重新导入，拿到干净状态
async function loadApi() {
	vi.resetModules();
	return import("../src/lib/adminApi");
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

beforeEach(() => {
	vi.resetModules();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("adminApi 401 统一跳登录", () => {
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

	it.each([400, 403, 404, 405, 429, 500])(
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
