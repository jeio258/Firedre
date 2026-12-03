import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCached, invalidate, setCached } from "../src/lib/adminViewCache";

beforeEach(() => {
	invalidate();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("adminViewCache（20 条 / 30s / 前缀失效）", () => {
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
