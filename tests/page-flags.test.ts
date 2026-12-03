import {
	isPageFlagEnabled,
	resolvePageFlags,
} from "@shared/config/runtime/page-flags";
import { describe, expect, it } from "vitest";

describe("页面开关单一映射", () => {
	it("无任何设置时按页面默认值", () => {
		const pages = resolvePageFlags({});
		expect(pages.friends).toBe(true);
		expect(pages.mal).toBe(true);
		expect(pages.bangumi).toBe(false);
		expect(pages.vndb).toBe(false);
	});

	it("扁平 pageXxx 优先于页面分组 enabled", () => {
		const pages = resolvePageFlags({
			pageFriends: false,
			friends: { enabled: true },
		});
		expect(pages.friends).toBe(false);
	});

	it("兼容历史字符串布尔值", () => {
		const pages = resolvePageFlags({
			pageFriends: "false",
			pageGallery: "true",
		});
		expect(pages.friends).toBe(false);
		expect(pages.gallery).toBe(true);
	});

	it("扁平键缺失时回退页面分组 enabled", () => {
		const pages = resolvePageFlags({ sponsor: { enabled: false } });
		expect(pages.sponsor).toBe(false);
	});

	it("导航未知 pageKey 回退分组 enabled，否则默认启用", () => {
		expect(isPageFlagEnabled("unknown", {})).toBe(true);
		expect(isPageFlagEnabled("unknown", { unknown: { enabled: false } })).toBe(
			false,
		);
	});
});
