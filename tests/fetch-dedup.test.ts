import { describe, expect, it, vi } from "vitest";
import { dedupByKey, fetchWithDedup } from "../src/utils/fetch-dedup";

describe("dedupByKey", () => {
	it("并发同 key 只调用一次 factory", async () => {
		const factory = vi.fn(async () => "v");
		const [a, b] = await Promise.all([
			dedupByKey("k1", factory),
			dedupByKey("k1", factory),
		]);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(a).toBe("v");
		expect(b).toBe("v");
	});

	it("settled 后清除 → 串行调用重新取数", async () => {
		const factory = vi.fn(async () => "v");
		await dedupByKey("k2", factory);
		await dedupByKey("k2", factory);
		expect(factory).toHaveBeenCalledTimes(2);
	});

	it("失败同样清除 → 后续调用不受旧拒绝影响", async () => {
		const failing = vi.fn(async () => {
			throw new Error("boom");
		});
		await expect(dedupByKey("k3", failing)).rejects.toThrow("boom");
		await expect(dedupByKey("k3", async () => "ok")).resolves.toBe("ok");
		expect(failing).toHaveBeenCalledTimes(1);
	});

	it("不同 key 互不去重", async () => {
		const a = vi.fn(async () => "a");
		const b = vi.fn(async () => "b");
		await Promise.all([dedupByKey("k4", a), dedupByKey("k5", b)]);
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).toHaveBeenCalledTimes(1);
	});
});

describe("fetchWithDedup", () => {
	it("同 URL 并发只发一次请求", async () => {
		const original = globalThis.fetch;
		const fetchMock = vi.fn(
			async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
		);
		globalThis.fetch = fetchMock;
		try {
			const [a, b] = await Promise.all([
				fetchWithDedup<{ ok: number }>("https://x/api"),
				fetchWithDedup<{ ok: number }>("https://x/api"),
			]);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(a).toEqual({ ok: 1 });
			expect(b).toEqual({ ok: 1 });
		} finally {
			globalThis.fetch = original;
		}
	});
});
