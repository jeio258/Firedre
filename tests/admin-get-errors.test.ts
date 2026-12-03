import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ verifyThrows: false, verified: true }));

vi.mock("../src/lib/api", () => ({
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
	getAuthenticatedAdminUsername: async () => "admin",
}));

vi.mock("@server/admin/stats", () => ({
	collectAdminStats: async () => ({ ok: true }),
}));

async function callStats() {
	const mod = await import("../src/pages/api/admin/[...path].ts");
	return mod.GET({
		params: { path: "stats" },
		request: new Request("https://x/api/admin/stats/"),
	} as never);
}

afterEach(() => {
	h.verifyThrows = false;
	h.verified = true;
});

describe("admin API GET /stats 错误语义（P7）", () => {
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
