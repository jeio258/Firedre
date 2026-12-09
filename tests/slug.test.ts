import { describe, expect, it } from "vitest";
import { isRandomSlug, randomSlug } from "../src/lib/slug";

describe("randomSlug", () => {
	it("长度在 8–10 且只含 [a-z0-9]", () => {
		for (let i = 0; i < 200; i++) {
			const slug = randomSlug();
			expect(slug).toMatch(/^[a-z0-9]{8,10}$/);
			expect(slug.length).toBeGreaterThanOrEqual(8);
			expect(slug.length).toBeLessThanOrEqual(10);
		}
	});

	it("自定义长度区间生效", () => {
		for (let i = 0; i < 50; i++) {
			expect(randomSlug(8, 8)).toHaveLength(8);
		}
	});

	it("大量生成不重复（碰撞率足够低）", () => {
		const set = new Set<string>();
		for (let i = 0; i < 2000; i++) set.add(randomSlug());
		expect(set.size).toBe(2000);
	});

	it("非法参数抛错", () => {
		expect(() => randomSlug(0)).toThrow();
		expect(() => randomSlug(10, 8)).toThrow();
	});

	it("isRandomSlug 只认 8–10 位小写字母数字", () => {
		expect(isRandomSlug("a1b2c3d4")).toBe(true);
		expect(isRandomSlug("a1b2c3d4e5")).toBe(true);
		expect(isRandomSlug("a1b2c3d")).toBe(false);
		expect(isRandomSlug("a1b2c3d4e5f6")).toBe(false);
		expect(isRandomSlug("ABC12345")).toBe(false);
		expect(isRandomSlug("a1b2-c3d4")).toBe(false);
	});
});
