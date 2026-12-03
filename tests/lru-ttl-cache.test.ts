import { afterEach, describe, expect, it, vi } from "vitest";
import { createLruTtlCache } from "../server/utils/lruTtlCache";

afterEach(() => {
	vi.useRealTimers();
});

describe("createLruTtlCache 容量与 LRU 顺序", () => {
	it("超过容量淘汰最久未使用项", () => {
		const c = createLruTtlCache<number>(2);
		c.set("a", 1);
		c.set("b", 2);
		c.get("a"); // a 变最近使用
		c.set("c", 3);
		expect(c.get("a")).toBe(1);
		expect(c.get("b")).toBeUndefined();
		expect(c.get("c")).toBe(3);
	});

	it("同键覆盖不增长条目数", () => {
		const c = createLruTtlCache<number>(2);
		c.set("a", 1);
		c.set("a", 2);
		c.set("b", 3);
		expect(c.get("a")).toBe(2);
		expect(c.get("b")).toBe(3);
	});
});

describe("createLruTtlCache TTL", () => {
	it("缓存级 TTL 到期即 miss", () => {
		vi.useFakeTimers();
		const c = createLruTtlCache<string>(4, 1000);
		c.set("k", "v");
		vi.advanceTimersByTime(999);
		expect(c.get("k")).toBe("v");
		vi.advanceTimersByTime(1);
		expect(c.get("k")).toBeUndefined();
	});

	it("每项独立 TTL：覆盖条目级缺省", () => {
		vi.useFakeTimers();
		const c = createLruTtlCache<string>(4, 1000);
		c.set("short", "s", 100);
		c.set("long", "l", 5000);
		vi.advanceTimersByTime(200);
		expect(c.get("short")).toBeUndefined();
		expect(c.get("long")).toBe("l");
		vi.advanceTimersByTime(4800);
		expect(c.get("long")).toBeUndefined();
	});

	it("TTL <= 0：不过期（键本身含内容版本）", () => {
		vi.useFakeTimers();
		const c = createLruTtlCache<string>(4, 0);
		c.set("k", "v");
		vi.advanceTimersByTime(10 * 60_000);
		expect(c.get("k")).toBe("v");
		const d = createLruTtlCache<string>(4, 1000);
		d.set("k2", "v2", 0);
		vi.advanceTimersByTime(10 * 60_000);
		expect(d.get("k2")).toBe("v2");
	});
});

describe("createLruTtlCache invalidate", () => {
	it("无参清空全部", () => {
		const c = createLruTtlCache<number>(8);
		c.set("a", 1);
		c.set("b", 2);
		c.invalidate();
		expect(c.get("a")).toBeUndefined();
		expect(c.get("b")).toBeUndefined();
	});

	it("前缀只清匹配项（含全部匹配多个）", () => {
		const c = createLruTtlCache<number>(8);
		c.set("admin:user:1", 1);
		c.set("admin:user:2", 2);
		c.set("admin:post:1", 3);
		c.invalidate("admin:user:");
		expect(c.get("admin:user:1")).toBeUndefined();
		expect(c.get("admin:user:2")).toBeUndefined();
		expect(c.get("admin:post:1")).toBe(3);
	});

	it("空前缀等价于清空全部（startsWith('') 恒真）", () => {
		const c = createLruTtlCache<number>(8);
		c.set("a", 1);
		c.invalidate("");
		expect(c.get("a")).toBeUndefined();
	});
});
